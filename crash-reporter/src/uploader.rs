use crate::{
    auth,
    collector::{Context, Package, redact},
    i18n::Lang,
    pow, routes,
};
use chrono::{DateTime, Utc};
use reqwest::{
    StatusCode, Url,
    blocking::{Body, Client, ClientBuilder, Response},
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    future::pending,
    io::{Read, Write},
    path::Path,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::Duration,
};
use tower::filter::AsyncFilterLayer;

#[derive(Clone, Copy, Debug)]
pub struct Failure {
    zh: &'static str,
    en: &'static str,
    status: Option<StatusCode>,
    code: Option<&'static str>,
}

impl Failure {
    pub const fn new(zh: &'static str, en: &'static str) -> Self {
        Self { zh, en, status: None, code: None }
    }

    pub fn with_status(mut self, status: StatusCode) -> Self {
        self.status = Some(status);
        self
    }

    pub fn message(self, lang: Lang) -> String {
        let text = match self.status {
            Some(StatusCode::UNAUTHORIZED) => lang.pick(
                "登录已失效。请重启桌面端并重新登录。",
                "Your login expired. Restart Desktop and sign in again.",
            ),
            Some(StatusCode::TOO_MANY_REQUESTS) => lang.pick(
                "当前上报已达限额。请稍后重试。",
                "The report limit has been reached. Try again later.",
            ),
            _ => lang.pick(self.zh, self.en),
        };
        match (self.status, self.code) {
            (Some(status), Some(code)) => format!("{text} (HTTP {}, {code})", status.as_u16()),
            (Some(status), None) => format!("{text} (HTTP {})", status.as_u16()),
            (None, _) => text.to_owned(),
        }
    }
}

const PRESIGN_FAILED: Failure = Failure::new(
    "无法取得上传链接。请检查网络后重试。",
    "Could not get an upload link. Check your connection and retry.",
);
const INVALID_RISK_PROOF: Failure = Failure {
    code: Some("invalid_risk_proof"),
    ..Failure::new(
        "无法取得上传链接：安全校验未通过。请重试；若仍失败，请联系支持人员。",
        "Could not get an upload link: the security check failed. Retry, or contact support if it keeps failing.",
    )
};
const DESKTOP_REQUIRED: Failure = Failure::new(
    "此登录不能提交崩溃报告。请重启桌面端并使用桌面端重新登录。",
    "This login cannot submit crash reports. Restart and sign in using CGS Desktop.",
);
const PUT_FAILED: Failure = Failure::new(
    "无法上传诊断包。请检查网络后重试。",
    "Could not upload the diagnostics. Check your connection and retry.",
);
const COMPLETE_FAILED: Failure = Failure::new(
    "诊断包已上传，但未能确认工单。请重试以完成上报。",
    "Diagnostics were uploaded, but the ticket could not be confirmed. Retry to finish submitting.",
);
const UPLOAD_EXPIRED: Failure = Failure::new(
    "上传会话已失效。请检查是否已收到工单，再重试上传。",
    "The upload session is no longer available. Check whether a ticket was created before uploading again.",
);
const INVALID_REPLY: Failure = Failure::new(
    "上报服务返回无效响应。请重试，或联系支持人员。",
    "The reporting service returned an invalid response. Retry or contact support.",
);
const ACCOUNT_CHANGED: Failure = Failure::new(
    "账号服务器已更改。请重启桌面端后重新上报。",
    "The account server changed. Restart Desktop before submitting again.",
);

#[derive(Deserialize)]
struct Presigned {
    report_id: String,
    upload_url: Url,
    expires_at: DateTime<Utc>,
    required_headers: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct Receipt {
    ticket_no: String,
}

#[derive(Default)]
pub struct Progress {
    pending: Option<Pending>,
    origins: Vec<Url>,
}

impl Progress {
    fn route_number(&mut self, origin: &Url) -> usize {
        if let Some(index) = self.origins.iter().position(|seen| seen == origin) {
            return index + 1;
        }
        self.origins.push(origin.clone());
        self.origins.len()
    }
}

struct Trace(Option<File>);

impl Trace {
    fn open(directory: &Path) -> Self {
        Self(OpenOptions::new().create(true).append(true).open(directory.join("crash-reporter.log")).ok())
    }

    fn record(&self, stage: &'static str, route: Option<usize>, status: Option<StatusCode>, code: Option<&'static str>) {
        let Some(mut file) = self.0.as_ref() else { return };
        let _ = write!(file, "{} pid={} report route stage={stage} ", Utc::now(), std::process::id());
        if let Some(route) = route {
            let _ = write!(file, "mode=native route={route} ");
        } else {
            let _ = write!(file, "mode=object-storage route=- ");
        }
        if let Some(status) = status {
            let _ = write!(file, "status={}", status.as_u16());
        } else {
            let _ = write!(file, "status=-");
        }
        let _ = writeln!(file, " code={}", code.unwrap_or("-"));
    }
}

struct Pending {
    /// The credential's logical origin, so a login that changed underneath this upload is detected.
    login: Url,
    /// The candidate this upload's presign went through; complete must return to the same server.
    origin: Url,
    route: usize,
    presigned: Presigned,
    uploaded: bool,
}

fn http_client() -> ClientBuilder {
    Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(HeaderValue::from_static(concat!("CGS-Desktop-Crash-Reporter/", env!("CARGO_PKG_VERSION"))))
}

fn presign_client(builder: ClientBuilder) -> Result<Client, reqwest::Error> {
    // Scope one reqwest pool to one challenge/presign pair and let its normal proxy and TLS
    // connector run only once. If the pool cannot reuse that socket, it must not redial.
    let dial_started = Arc::new(AtomicBool::new(false));
    builder
        .retry(reqwest::retry::never())
        .connector_layer(AsyncFilterLayer::new(move |request| {
            let already_started = dial_started.swap(true, Ordering::Relaxed);
            async move {
                if already_started {
                    // The pool races checkout against dialing. Don't fail the race while the
                    // first connection is still being returned to the pool; let timeout bound it.
                    pending().await
                } else {
                    Ok::<_, tower::BoxError>(request)
                }
            }
        }))
        .build()
}

pub fn submit(
    context: &Context,
    package: &Package,
    subject: &str,
    note: &str,
    lang: Lang,
    progress: &mut Progress,
) -> Result<String, Failure> {
    let trace = Trace::open(&context.log_dir);
    let http = http_client().build().map_err(|_| PRESIGN_FAILED)?;
    let mut login = auth::credential(context, &http, None)?;
    let mut refreshed = false;

    if progress.pending.as_ref().is_some_and(|pending| !pending.uploaded && pending.presigned.expires_at <= Utc::now()) {
        progress.pending = None;
    }
    if progress.pending.is_none() {
        let mut origin = routes::select(&http, &login.base).ok_or(PRESIGN_FAILED)?;
        let mut route = progress.route_number(&origin);
        let mut result = presign(http_client(), &origin, &login.access_token, package.size, &package.sha256, &trace, route);
        if is_unauthorized(&result) {
            login = auth::credential(context, &http, Some(&login.access_token))?;
            refreshed = true;
            origin = routes::select(&http, &login.base).ok_or(PRESIGN_FAILED)?;
            route = progress.route_number(&origin);
            result = presign(http_client(), &origin, &login.access_token, package.size, &package.sha256, &trace, route);
        }
        progress.pending = Some(Pending { login: login.base.clone(), origin, route, presigned: result?, uploaded: false });
    }
    let pending = progress.pending.as_mut().expect("a signed upload");
    if pending.login != login.base {
        return Err(ACCOUNT_CHANGED);
    }
    if !pending.uploaded {
        upload(&http, &pending.presigned, package, &trace)?;
        pending.uploaded = true;
    }

    let body = if note.trim().is_empty() {
        lang.pick("CGS Desktop 非正常退出。诊断包已附于工单。", "CGS Desktop exited unexpectedly. Diagnostics are attached.").to_owned()
    } else {
        redact(note.trim())
    };
    let ticket = json!({
        "subject": redact(subject.trim()),
        "category": "crash",
        "body": body,
    });
    let mut result = complete(&http, pending, &login.access_token, &ticket, &trace);
    if is_unauthorized(&result) && !refreshed {
        login = auth::credential(context, &http, Some(&login.access_token))?;
        if login.base != pending.login {
            return Err(ACCOUNT_CHANGED);
        }
        // The report record was created through `pending.origin`; complete must reach that same server.
        result = complete(&http, pending, &login.access_token, &ticket, &trace);
    }
    if result.as_ref().is_err_and(|failure| failure.status == Some(StatusCode::NOT_FOUND)) {
        progress.pending = None;
        return Err(UPLOAD_EXPIRED);
    }
    result
}

fn is_unauthorized<T>(result: &Result<T, Failure>) -> bool {
    result.as_ref().is_err_and(|failure| failure.status == Some(StatusCode::UNAUTHORIZED))
}

fn presign(
    builder: ClientBuilder,
    origin: &Url,
    access_token: &str,
    size: u64,
    sha256: &str,
    trace: &Trace,
    route: usize,
) -> Result<Presigned, Failure> {
    let http = presign_client(builder).map_err(|_| PRESIGN_FAILED)?;
    let proof = pow::solve(&http, origin, |status| trace.record("challenge", Some(route), status, None))?;
    let response = http.post(origin.join("/cgi/client/reports/presign").expect("absolute API path"))
        .bearer_auth(access_token)
        .json(&json!({
            "report_type": "crash",
            "size_bytes": size,
            "sha256": sha256,
            "risk": proof,
        }))
        .send();
    let Ok(response) = response else {
        trace.record("presign", Some(route), None, None);
        return Err(PRESIGN_FAILED);
    };
    let status = response.status();
    if !status.is_success() {
        let failure = presign_failure(status, response);
        trace.record("presign", Some(route), Some(status), failure.code);
        return Err(failure);
    }
    trace.record("presign", Some(route), Some(status), None);
    let signed: Presigned = response.json().map_err(|_| INVALID_REPLY)?;
    if signed.report_id.is_empty()
        || signed.report_id.len() > 128
        || !signed.report_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || !routes::trusted_transport(&signed.upload_url)
    {
        return Err(INVALID_REPLY);
    }
    Ok(signed)
}

fn presign_failure(status: StatusCode, body: impl Read) -> Failure {
    #[derive(Deserialize)]
    struct ErrorReply {
        error: ErrorCode,
    }
    #[derive(Deserialize)]
    struct ErrorCode {
        code: String,
    }

    // Only interpret known codes on their expected statuses; never display server-provided text.
    let failure = if matches!(status, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN) {
        let reply = serde_json::from_reader::<_, ErrorReply>(body.take(4096)).ok();
        match (status, reply.as_ref().map(|reply| reply.error.code.as_str())) {
            (StatusCode::BAD_REQUEST, Some("invalid_risk_proof")) => INVALID_RISK_PROOF,
            (StatusCode::FORBIDDEN, Some("crash_report_desktop_only")) => DESKTOP_REQUIRED,
            _ => PRESIGN_FAILED,
        }
    } else {
        PRESIGN_FAILED
    };
    failure.with_status(status)
}

fn upload(http: &Client, signed: &Presigned, package: &Package, trace: &Trace) -> Result<(), Failure> {
    let mut headers = HeaderMap::with_capacity(signed.required_headers.len());
    for (name, value) in &signed.required_headers {
        let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| INVALID_REPLY)?;
        if !matches!(name.as_str(), "content-type" | "content-length" | "x-amz-checksum-sha256") {
            return Err(INVALID_REPLY);
        }
        headers.insert(name, HeaderValue::from_str(value).map_err(|_| INVALID_REPLY)?);
    }
    let data = package.open().map_err(|_| PUT_FAILED)?;
    let response = http.put(signed.upload_url.clone())
        .timeout(Duration::from_secs(150))
        .headers(headers)
        .body(Body::sized(data, package.size))
        .send();
    trace.record("upload", None, response.as_ref().ok().map(Response::status), None);
    let response = response.map_err(|_| PUT_FAILED)?;
    checked(response, PUT_FAILED)?;
    Ok(())
}

fn complete(http: &Client, pending: &Pending, access_token: &str, ticket: &Value, trace: &Trace) -> Result<String, Failure> {
    let id = &pending.presigned.report_id;
    let response = http.post(pending.origin.join(&format!("/cgi/client/reports/{id}/complete")).expect("validated report ID"))
        .bearer_auth(access_token)
        .json(ticket)
        .send();
    trace.record("complete", Some(pending.route), response.as_ref().ok().map(Response::status), None);
    let response = response.map_err(|_| COMPLETE_FAILED)?;
    let receipt: Receipt = checked(response, COMPLETE_FAILED)?.json().map_err(|_| INVALID_REPLY)?;
    if receipt.ticket_no.trim().is_empty() {
        return Err(INVALID_REPLY);
    }
    Ok(receipt.ticket_no)
}

fn checked(response: Response, failure: Failure) -> Result<Response, Failure> {
    let status = response.status();
    if status.is_success() { Ok(response) } else { Err(failure.with_status(status)) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, ErrorKind},
        net::{TcpListener, TcpStream},
        thread,
        time::Instant,
    };

    fn accept(listener: &TcpListener) -> TcpStream {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match listener.accept() {
                Ok((socket, _)) => {
                    socket.set_nonblocking(false).unwrap();
                    socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    return socket;
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                    thread::sleep(Duration::from_millis(1));
                }
                Err(error) => panic!("could not accept the first connection: {error}"),
            }
        }
    }

    fn read_post(request: &mut BufReader<TcpStream>, path: &str, auth: Option<&str>) -> Value {
        let mut line = String::new();
        request.read_line(&mut line).unwrap();
        assert_eq!(line.trim_end(), format!("POST {path} HTTP/1.1"));
        let mut content_length = None;
        let mut authorization = None;
        loop {
            line.clear();
            assert_ne!(request.read_line(&mut line).unwrap(), 0);
            if line == "\r\n" {
                break;
            }
            let (name, value) = line.split_once(':').unwrap();
            if name.eq_ignore_ascii_case("content-length") {
                content_length = Some(value.trim().parse().unwrap());
            } else if name.eq_ignore_ascii_case("authorization") {
                authorization = Some(value.trim().to_owned());
            }
        }
        assert_eq!(authorization.as_deref(), auth);
        let mut body = vec![0; content_length.unwrap()];
        request.read_exact(&mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[test]
    fn presign_pair_never_uses_a_second_connection() {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum End {
            Success,
            CloseAfterChallenge,
            CloseAfterPresign,
        }

        for end in [End::Success, End::CloseAfterChallenge, End::CloseAfterPresign] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
            let server = thread::spawn(move || {
                let mut request = BufReader::new(accept(&listener));
                assert_eq!(read_post(&mut request, "/cgi/risk/challenge", None), json!({"action": "support_ticket"}));
                let expires_at = Utc::now() + chrono::TimeDelta::seconds(60);
                let challenge = json!({"challenge": "bound", "difficulty": 0, "expires_at": expires_at}).to_string();
                let close = if end == End::CloseAfterChallenge { "Connection: close\r\n" } else { "" };
                write!(request.get_mut(), "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n{close}\r\n{challenge}", challenge.len()).unwrap();

                if end != End::CloseAfterChallenge {
                    let body = read_post(&mut request, "/cgi/client/reports/presign", Some("Bearer test"));
                    assert_eq!(body["risk"]["challenge"], "bound");
                    assert_eq!(body["risk"]["nonce"], "0");
                    assert_eq!(body["size_bytes"], 123);
                    if end == End::Success {
                        let reply = json!({
                            "report_id": "report",
                            "upload_url": "https://objects.example.test/upload",
                            "expires_at": expires_at,
                            "required_headers": {},
                        }).to_string();
                        write!(request.get_mut(), "HTTP/1.1 201 Created\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).unwrap();
                    }
                }
                listener
            });

            let result = presign(
                http_client().no_proxy().timeout(Duration::from_secs(1)),
                &origin, "test", 123, "hash", &Trace(None), 1,
            );
            let listener = server.join().unwrap();
            assert!(
                matches!(listener.accept(), Err(error) if error.kind() == ErrorKind::WouldBlock),
                "opened a second connection in {end:?}",
            );
            if end == End::Success {
                assert_eq!(result.unwrap().report_id, "report");
            } else {
                let Err(failure) = result else { panic!("unexpected success after {end:?}") };
                assert_eq!(failure.en, PRESIGN_FAILED.en);
                assert_eq!(failure.status, None);
            }
        }
    }

    #[test]
    fn records_a_rejected_challenge_without_logging_server_data() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let server = thread::spawn(move || {
            let mut request = BufReader::new(accept(&listener));
            read_post(&mut request, "/cgi/risk/challenge", None);
            request.get_mut().write_all(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 7\r\nConnection: close\r\n\r\nprivate").unwrap();
        });

        let mut progress = Progress::default();
        let route = progress.route_number(&origin);
        let trace = Trace::open(dir.path());
        let http = presign_client(http_client().no_proxy().timeout(Duration::from_secs(2))).unwrap();
        let result = pow::solve(&http, &origin, |status| trace.record("challenge", Some(route), status, None));
        let Err(failure) = result else { panic!("the challenge should have been rejected") };
        assert_eq!(failure.status, Some(StatusCode::TOO_MANY_REQUESTS));
        server.join().unwrap();
        let log = std::fs::read_to_string(dir.path().join("crash-reporter.log")).unwrap();
        assert_eq!(
            log.split_once(" report route ").unwrap().1,
            "stage=challenge mode=native route=1 status=429 code=-\n"
        );
    }

    #[test]
    fn presign_risk_failure_shows_stage_status_and_only_known_code() {
        let body = br#"{"error":{"code":"invalid_risk_proof","message":"https://example.test/?token=private"}}"#;
        let failure = presign_failure(StatusCode::BAD_REQUEST, &body[..]);
        assert_eq!(
            failure.message(Lang::En),
            "Could not get an upload link: the security check failed. Retry, or contact support if it keeps failing. (HTTP 400, invalid_risk_proof)"
        );
        assert_eq!(
            failure.message(Lang::Zh),
            "无法取得上传链接：安全校验未通过。请重试；若仍失败，请联系支持人员。 (HTTP 400, invalid_risk_proof)"
        );

        let body = br#"{"error":{"code":"private"}}"#;
        assert_eq!(
            presign_failure(StatusCode::BAD_REQUEST, &body[..]).message(Lang::En),
            "Could not get an upload link. Check your connection and retry. (HTTP 400)"
        );
    }

    #[test]
    fn presign_auth_failures_keep_existing_behavior() {
        let body = br#"{"error":{"code":"crash_report_desktop_only"}}"#;
        assert_eq!(
            presign_failure(StatusCode::FORBIDDEN, &body[..]).message(Lang::En),
            "This login cannot submit crash reports. Restart and sign in using CGS Desktop. (HTTP 403)"
        );
        assert!(is_unauthorized(&Err::<(), _>(presign_failure(StatusCode::UNAUTHORIZED, &body[..]))));
    }
}
