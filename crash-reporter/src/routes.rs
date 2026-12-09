// API origin selection for the native crash reporter (ADR 0015, ADR 0029, ADR 0093, ADR 0100).
//
// The credential records the server's logical origin, not the entry that reaches it from this network; the incident behind
// ADR 0093 was exactly that. The reporter therefore dials the same build-time seeds as the client: every candidate is
// probed at once with the client's direct-reachability test (status < 300 and the origin marker), and the first healthy one
// in seed order carries the PoW challenge, the token refresh and the presign/complete calls. There is no relay or Cloudflare
// pinned-IP fallback here: this process must work while the core service is down, so it only ever dials candidates directly.
use reqwest::{StatusCode, Url, blocking::Client};
use std::{
    env,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use url::Host;

/// The cgscli seeds embedded by build.rs, in the server's order.
const DEFAULT_SEEDS: &[&str] = include!(concat!(env!("OUT_DIR"), "/seeds.rs"));

pub const HEALTH_PATH: &str = "/cgi/tunnel/health";
pub const ORIGIN_HEADER: &str = "x-cgs-origin";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a better-ranked candidate may still answer once a lower-ranked one has passed (client: `patienceMs`).
const PATIENCE: Duration = Duration::from_secs(3);

/// The origin requests may go to. `CGS_BASE_URL` replaces the whole list (a test server must never fall back to
/// production); otherwise the client's seeds, with the credential's logical origin appended when it is not among them.
pub fn select(http: &Client, logical: &Url) -> Option<Url> {
    let override_base = env::var("CGS_BASE_URL").ok();
    select_with(http, logical, override_base.as_deref())
}

fn select_with(http: &Client, logical: &Url, override_base: Option<&str>) -> Option<Url> {
    let override_base = override_base.map(str::trim).filter(|value| !value.is_empty());
    let list = candidates(logical, override_base);
    if list.is_empty() {
        return None;
    }
    select_among(http, &list).or_else(|| Some(list[0].clone()))
}

pub fn candidates(logical: &Url, override_base: Option<&str>) -> Vec<Url> {
    if let Some(value) = override_base {
        return parse_origin(value).into_iter().collect();
    }
    let mut list: Vec<Url> = DEFAULT_SEEDS.iter().filter_map(|seed| parse_origin(seed)).collect();
    if !list.contains(logical) {
        list.push(logical.clone());
    }
    list
}

fn parse_origin(value: &str) -> Option<Url> {
    let url = Url::parse(value.trim().trim_end_matches('/')).ok()?;
    (url.query().is_none() && url.fragment().is_none() && url.path() == "/" && trusted_transport(&url)).then_some(url)
}

/// The first healthy candidate in order, or none when every probe failed.
pub fn select_among(http: &Client, candidates: &[Url]) -> Option<Url> {
    if candidates.is_empty() {
        return None;
    }
    let (sender, receiver) = mpsc::channel();
    for (index, candidate) in candidates.iter().cloned().enumerate() {
        let sender = sender.clone();
        let http = http.clone();
        // Detached on purpose: once a winner is final the remaining probes must not hold up the upload. Each one is bounded
        // by PROBE_TIMEOUT and dies with the process.
        thread::spawn(move || {
            let _ = sender.send((index, healthy(&http, &candidate)));
        });
    }
    drop(sender);

    let mut state: Vec<Option<bool>> = vec![None; candidates.len()];
    let mut settled = 0;
    let mut patience: Option<Instant> = None;
    loop {
        if let Some(best) = state.iter().position(|probe| *probe == Some(true)) {
            if state[..best].iter().all(Option::is_some) {
                return Some(candidates[best].clone());
            }
        } else if settled == candidates.len() {
            return None;
        }
        let received = match patience {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                if wait.is_zero() {
                    // A better-ranked candidate is still pending, but it has had its patience: the healthy one wins.
                    return state.iter().position(|probe| *probe == Some(true)).map(|index| candidates[index].clone());
                }
                receiver.recv_timeout(wait).ok()
            }
            None => receiver.recv().ok(),
        };
        let Some((index, ok)) = received else {
            return state.iter().position(|probe| *probe == Some(true)).map(|index| candidates[index].clone());
        };
        if state[index].is_some() {
            continue;
        }
        state[index] = Some(ok);
        settled += 1;
        if ok && patience.is_none() {
            patience = Some(Instant::now() + PATIENCE);
        }
    }
}

fn healthy(http: &Client, candidate: &Url) -> bool {
    if !trusted_transport(candidate) {
        return false;
    }
    let Ok(url) = candidate.join(HEALTH_PATH) else {
        return false;
    };
    match http.get(url).timeout(PROBE_TIMEOUT).send() {
        Ok(response) => {
            response.status() < StatusCode::MULTIPLE_CHOICES && response.headers().contains_key(ORIGIN_HEADER)
        }
        Err(_) => false,
    }
}

pub fn trusted_transport(url: &Url) -> bool {
    let with_host = url.host().is_some() && url.username().is_empty() && url.password().is_none();
    with_host
        && (url.scheme() == "https"
            || url.scheme() == "http"
                && match url.host() {
                    Some(Host::Ipv4(ip)) => ip.is_loopback(),
                    Some(Host::Ipv6(ip)) => ip.is_loopback(),
                    Some(Host::Domain("localhost")) => true,
                    _ => false,
                })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicBool, Ordering},
    };

    /// A loopback server answering every request with one status and optionally the origin marker. Requests may hang until
    /// the test server is dropped, which reproduces a blocked candidate.
    fn server(status: u16, marker: bool, hang: bool) -> Url {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let hang = hang.then(|| std::sync::Arc::new(AtomicBool::new(true)));
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request);
                if let Some(hang) = &hang {
                    while hang.load(Ordering::Relaxed) {
                        thread::sleep(Duration::from_millis(5));
                    }
                }
                let reason = if status < 300 { "OK" } else { "Error" };
                let marker = if marker { "X-CGS-Origin: test\r\n" } else { "" };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\n{marker}Content-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        Url::parse(&format!("http://{address}")).unwrap()
    }

    fn client() -> Client {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap()
    }

    fn address(url: &str) -> Url {
        Url::parse(url).unwrap()
    }

    #[test]
    fn skips_unhealthy_candidates() {
        let broken = server(500, true, false);
        let healthy = server(200, true, false);
        let winner = select_among(&client(), &[broken, healthy.clone()]).unwrap();
        assert_eq!(winner, healthy);
    }

    #[test]
    fn keeps_seed_order_when_several_answer() {
        let first = server(200, true, false);
        let second = server(200, true, false);
        let winner = select_among(&client(), &[first.clone(), second]).unwrap();
        assert_eq!(winner, first);
    }

    #[test]
    fn requires_the_origin_marker() {
        let error_page = server(200, false, false);
        let healthy = server(200, true, false);
        let winner = select_among(&client(), &[error_page, healthy.clone()]).unwrap();
        assert_eq!(winner, healthy);
    }

    #[test]
    fn rejects_redirects_even_with_the_marker() {
        let redirect = server(302, true, false);
        assert!(select_among(&client(), &[redirect]).is_none());
    }

    #[test]
    fn none_healthy_is_none() {
        let first = server(500, true, false);
        let second = server(404, true, false);
        assert!(select_among(&client(), &[first, second]).is_none());
    }

    #[test]
    fn a_blocked_higher_priority_candidate_does_not_stall_a_healthy_one() {
        let blocked = server(200, true, true);
        let healthy = server(200, true, false);
        let started = Instant::now();
        let winner = select_among(&client(), &[blocked, healthy.clone()]).unwrap();
        assert_eq!(winner, healthy);
        assert!(started.elapsed() < Duration::from_secs(5), "waited {:?}", started.elapsed());
    }

    #[test]
    fn falls_back_to_the_first_candidate_when_health_is_unavailable() {
        // An older server without /cgi/tunnel/health is still worth one attempt, exactly like the Router keeping candidates[0].
        let candidate = server(404, false, false);
        let logical = address("https://ai.cicori.com");
        let winner = select_with(&client(), &logical, Some(candidate.as_str())).unwrap();
        assert_eq!(winner, candidate);
    }

    #[test]
    fn override_replaces_the_whole_list() {
        let logical = address("https://ai.cicori.com");
        let local = address("http://127.0.0.1:28791");
        assert_eq!(candidates(&logical, Some("http://127.0.0.1:28791/")), [local]);
        let unparsable = candidates(&logical, Some("http://192.0.2.10"));
        assert!(unparsable.is_empty(), "an insecure override must never fall back to production");
    }

    #[test]
    fn default_list_holds_the_embedded_seeds_and_the_logical_origin() {
        let logical = address("https://ai.cicori.com");
        let list = candidates(&logical, None);
        assert!(!list.is_empty());
        assert!(list.iter().all(|url| url.scheme() == "https"));
        assert!(list.contains(&logical));
        assert!(list.iter().all(|url| url.path() == "/" && url.query().is_none() && url.fragment().is_none()));
    }

    #[test]
    fn trusted_transports_only() {
        assert!(trusted_transport(&address("https://ai.cicori.com")));
        assert!(trusted_transport(&address("http://127.0.0.1:1234")));
        assert!(trusted_transport(&address("http://localhost:1234")));
        assert!(!trusted_transport(&address("http://ai.cicori.com")));
        assert!(!trusted_transport(&address("https://user@ai.cicori.com")));
    }

    #[test]
    fn embedded_seeds_are_https_origins() {
        for seed in DEFAULT_SEEDS {
            let url = address(seed);
            assert_eq!(url.scheme(), "https", "{seed}");
            assert!(url.host().is_some(), "{seed}");
            assert_eq!(url.path(), "/", "{seed}");
            assert!(url.query().is_none() && url.fragment().is_none(), "{seed}");
        }
    }

    #[test]
    fn select_without_candidates_is_none() {
        assert!(select_among(&client(), &[]).is_none());
    }
}
