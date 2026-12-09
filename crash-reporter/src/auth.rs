use crate::{collector::Context, uploader::Failure};
use reqwest::{StatusCode, Url, blocking::Client};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tempfile::NamedTempFile;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufStream};
use url::Host;
use uuid::Uuid;
use xxhash_rust::xxh64::xxh64;

const PROBE: Duration = Duration::from_millis(250);
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const LOCK_WAIT: Duration = Duration::from_secs(20);
const LOCK_STALE: Duration = Duration::from_secs(30);
const SIGN_IN: Failure = Failure::new(
    "请重启 CGS Desktop 并重新登录后再上报。",
    "Restart CGS Desktop and sign in again before submitting a report.",
);
const DAEMON_BUSY: Failure = Failure::new(
    "本地核心服务无法提供登录凭据。请重试，或重启桌面端后重新登录。",
    "The local core service could not provide a login token. Retry, or restart Desktop and sign in again.",
);
const LOCKED: Failure = Failure::new(
    "无法锁定或更新本地登录凭据。请检查目录权限后重试。",
    "Could not lock or update local credentials. Check directory permissions and retry.",
);
const REFRESH_FAILED: Failure = Failure::new(
    "无法刷新登录凭据。请检查网络后重试。",
    "Could not refresh your login. Check your connection and retry.",
);

pub struct Credential {
    pub base: Url,
    pub access_token: String,
}

impl Credential {
    fn new(base_url: &str, access_token: &str) -> Result<Self, Failure> {
        if !access_token.starts_with("cgc_") || access_token.len() <= 4 {
            return Err(SIGN_IN);
        }
        let base = Url::parse(base_url).map_err(|_| SIGN_IN)?;
        if !trusted_transport(&base)
            || base.query().is_some()
            || base.fragment().is_some()
            || base.path() != "/"
        {
            return Err(SIGN_IN);
        }
        Ok(Self { base, access_token: access_token.to_owned() })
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

pub fn credential(context: &Context, http: &Client, failed: Option<&str>) -> Result<Credential, Failure> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| DAEMON_BUSY)?;
    if let Some(credential) = runtime.block_on(probe_daemon(&context.daemon_dir, failed))? {
        return Ok(credential);
    }
    let directory = context.agent_dir.join("cgs");
    let path = directory.join("credentials.json");
    let _lock = CredentialLock::acquire(directory.join("credentials.lock")).map_err(|_| LOCKED)?;
    let mut account: Value = fs::read(&path).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok()).ok_or(SIGN_IN)?;
    let current = Credential::new(
        account["baseUrl"].as_str().ok_or(SIGN_IN)?,
        account["accessToken"].as_str().ok_or(SIGN_IN)?,
    )?;
    let refresh = account["refreshToken"].as_str()
        .filter(|token| token.starts_with("cgr_") && token.len() > 4).ok_or(SIGN_IN)?;
    if failed.is_none_or(|failed| {
        failed != current.access_token
            && account["expiresAt"].as_u64().is_some_and(|expiry| expiry > now_ms() + 60_000)
    }) {
        return Ok(current);
    }

    let response = http.post(current.base.join("/cgi/client/auth/token").expect("absolute API path"))
        .timeout(Duration::from_secs(15))
        .json(&json!({ "grant_type": "refresh_token", "refresh_token": refresh }))
        .send().map_err(|_| REFRESH_FAILED)?;
    if matches!(response.status(), StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        fs::remove_file(&path).map_err(|_| LOCKED)?;
        return Err(SIGN_IN);
    }
    #[derive(Deserialize)]
    struct Rotated {
        access_token: String,
        refresh_token: String,
        expires_in: u64,
        scope: Option<String>,
        user_id: Option<u64>,
        device_id: Option<u64>,
        device_name: Option<String>,
    }
    let rotated: Rotated = response.error_for_status().and_then(reqwest::blocking::Response::json)
        .map_err(|_| REFRESH_FAILED)?;
    if !rotated.refresh_token.starts_with("cgr_") || rotated.refresh_token.len() <= 4 || rotated.expires_in == 0 {
        return Err(REFRESH_FAILED);
    }
    let next = Credential::new(current.base.as_str(), &rotated.access_token)?;
    account["accessToken"] = json!(rotated.access_token);
    account["refreshToken"] = json!(rotated.refresh_token);
    account["expiresAt"] = json!(now_ms().saturating_add(rotated.expires_in.saturating_mul(1000)));
    if let Some(scope) = rotated.scope { account["scope"] = json!(scope); }
    if let Some(user_id) = rotated.user_id { account["userId"] = json!(user_id); }
    if let Some(device_id) = rotated.device_id { account["deviceId"] = json!(device_id); }
    if let Some(device_name) = rotated.device_name { account["deviceName"] = json!(device_name); }
    let mut tmp = NamedTempFile::new_in(directory).map_err(|_| LOCKED)?;
    serde_json::to_writer_pretty(&mut tmp, &account).map_err(|_| LOCKED)?;
    tmp.write_all(b"\n").and_then(|()| tmp.as_file().sync_all()).map_err(|_| LOCKED)?;
    tmp.persist(path).map_err(|_| LOCKED)?;
    Ok(next)
}

async fn probe_daemon(dir: &Path, failed: Option<&str>) -> Result<Option<Credential>, Failure> {
    if let Ok(address) = std::env::var("CGS_DAEMON_TCP") {
        let address = address.trim();
        if !address.is_empty() {
            let address = address.strip_prefix("localhost:")
                .map_or_else(
                    || address.parse::<SocketAddr>().ok(),
                    |port| port.parse::<u16>().ok().map(|port| SocketAddr::from(([127, 0, 0, 1], port))),
                )
                .ok_or(DAEMON_BUSY)?;
            if !address.ip().is_loopback() {
                return Err(DAEMON_BUSY);
            }
            return match tokio::time::timeout(PROBE, tokio::net::TcpStream::connect(address)).await {
                Ok(Ok(stream)) => token_from_daemon(stream, dir, failed).await.map(Some),
                _ => Ok(None),
            };
        }
    }
    #[cfg(unix)]
    let stream = tokio::time::timeout(PROBE, tokio::net::UnixStream::connect(socket_path(dir))).await;
    #[cfg(windows)]
    let stream = tokio::time::timeout(PROBE, connect_pipe(dir)).await;
    match stream {
        Ok(Ok(stream)) => token_from_daemon(stream, dir, failed).await.map(Some),
        _ => Ok(None),
    }
}

#[cfg(unix)]
fn socket_path(dir: &Path) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    let direct = dir.join("daemon.sock");
    let limit = if cfg!(target_os = "linux") { 108 } else { 104 };
    if direct.as_os_str().as_bytes().len() < limit {
        return direct;
    }
    let mut key = dir.as_os_str().as_bytes().to_vec();
    key.extend_from_slice(b"\0daemon");
    // Matches omp's ipcEndpoint for Unix socket paths too long for sockaddr_un.
    let uid = unsafe { libc::geteuid() };
    PathBuf::from(format!("/tmp/omp-{uid}/{:016x}.sock", xxh64(&key, 0)))
}

#[cfg(windows)]
async fn connect_pipe(dir: &Path) -> io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    let name = format!(r"\\.\pipe\omp-daemon-{:016x}", xxh64(dir.to_string_lossy().to_lowercase().as_bytes(), 0));
    loop {
        match ClientOptions::new().open(&name) {
            Err(error) if error.raw_os_error() == Some(231) => tokio::time::sleep(Duration::from_millis(10)).await,
            other => return other,
        }
    }
}

async fn token_from_daemon<T: AsyncRead + AsyncWrite + Unpin>(
    stream: T, dir: &Path, failed: Option<&str>,
) -> Result<Credential, Failure> {
    let mut stream = BufStream::new(stream);
    let daemon_token = fs::read_to_string(dir.join("token")).map_err(|_| DAEMON_BUSY)?;
    let welcome = tokio::time::timeout(PROBE, exchange(&mut stream, json!({
        "v": 1,
        "token": daemon_token.trim(),
        "client": { "pid": std::process::id(), "build": env!("CARGO_PKG_VERSION"), "exe": [] },
    }))).await.map_err(|_| DAEMON_BUSY)??;
    if welcome["v"] != 1 || !welcome["daemon"].is_object() {
        return Err(DAEMON_BUSY);
    }
    let params = failed.map_or_else(|| json!({}), |token| json!({ "failedAccessToken": token }));
    let reply = tokio::time::timeout(RPC_TIMEOUT, exchange(&mut stream, json!({
        "id": "crash-reporter",
        "op": "call",
        "module": "cgsconnect",
        "method": "reports.accessToken",
        "unit": { "kind": "cgsconnect", "scope": { "kind": "global" }, "key": "device" },
        "params": params,
    }))).await.map_err(|_| DAEMON_BUSY)??;
    if reply["id"] != "crash-reporter" || reply["ok"] != true {
        return Err(DAEMON_BUSY);
    }
    let token = &reply["result"]["result"];
    Credential::new(token["baseUrl"].as_str().ok_or(SIGN_IN)?, token["accessToken"].as_str().ok_or(SIGN_IN)?)
}

async fn exchange<T: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut BufStream<T>, message: Value,
) -> Result<Value, Failure> {
    let mut bytes = serde_json::to_vec(&message).map_err(|_| DAEMON_BUSY)?;
    bytes.push(b'\n');
    stream.write_all(&bytes).await.map_err(|_| DAEMON_BUSY)?;
    stream.flush().await.map_err(|_| DAEMON_BUSY)?;
    let mut reply = String::new();
    stream.take(8192).read_line(&mut reply).await.map_err(|_| DAEMON_BUSY)?;
    if !reply.ends_with('\n') {
        return Err(DAEMON_BUSY);
    }
    serde_json::from_str(&reply).map_err(|_| DAEMON_BUSY)
}

struct CredentialLock {
    path: PathBuf,
    nonce: String,
}

impl CredentialLock {
    fn acquire(path: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(path.parent().expect("credentials directory"))?;
        let nonce = format!("{}:{}:{}\n", std::process::id(), now_ms(), Uuid::new_v4());
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let start = Instant::now();
        loop {
            match options.open(&path) {
                Ok(mut file) => {
                    let lock = Self { path, nonce };
                    if let Err(error) = file.write_all(lock.nonce.as_bytes()) {
                        drop(file);
                        let _ = fs::remove_file(&lock.path);
                        return Err(error);
                    }
                    return Ok(lock);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    if start.elapsed() >= LOCK_WAIT {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "credentials lock is busy"));
                    }
                    clear_abandoned_lock(&path);
                    thread::sleep(Duration::from_millis(25));
                }
                Err(error) => return Err(error),
            }
        }
    }
}

impl Drop for CredentialLock {
    fn drop(&mut self) {
        if fs::read_to_string(&self.path).is_ok_and(|value| value == self.nonce) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn clear_abandoned_lock(path: &Path) {
    let Ok(value) = fs::read_to_string(path) else { return };
    let pid = value.split(':').next().and_then(|part| part.parse::<u32>().ok()).filter(|pid| *pid > 0);
    let abandoned = pid.map_or_else(
        || fs::metadata(path).and_then(|meta| meta.modified())
            .is_ok_and(|time| time.elapsed().is_ok_and(|elapsed| elapsed > LOCK_STALE)),
        |pid| !process_alive(pid),
    );
    if abandoned && fs::read_to_string(path).is_ok_and(|current| current == value) {
        let _ = fs::remove_file(path);
    }
}

pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
        // Signal 0 checks for a process without actually sending it a signal.
        (unsafe { libc::kill(pid, 0) }) == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        use sysinfo::{Pid, ProcessesToUpdate, System};
        let mut system = System::new();
        system.refresh_processes(ProcessesToUpdate::Some(&[Pid::from_u32(pid)]), true) != 0
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
