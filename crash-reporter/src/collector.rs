use flate2::{Compression, write::GzEncoder};
use regex::{Regex, bytes::Regex as BytesRegex};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::SystemTime,
};
use sysinfo::System;
use tar::{Builder, Header};

pub const MAX_BYTES: u64 = 16 * 1024 * 1024;
const DUMP_READ_LIMIT: usize = 32 * 1024 * 1024;
const TAIL_LIMIT: usize = 2 * 1024 * 1024;
const PREVIEW_LIMIT: usize = 12 * 1024;
const STACK_LIMIT: usize = 32 * 1024;

#[derive(Debug, Deserialize)]
pub struct Context {
    pub source: String,
    pub reason: String,
    pub exit_code: Option<i64>,
    pub signal: Option<String>,
    pub observed_at_ms: u64,
    pub desktop_version: String,
    pub desktop_executable: PathBuf,
    pub desktop_args: Vec<String>,
    pub development_root: Option<PathBuf>,
    pub parent_pid: u32,
    pub state_dir: PathBuf,
    pub agent_dir: PathBuf,
    pub daemon_dir: PathBuf,
    pub log_dir: PathBuf,
    pub omp_log_dir: PathBuf,
    pub dump: Option<PathBuf>,
}

impl Context {
    pub fn read(path: &Path) -> io::Result<Self> {
        let mut data = Vec::new();
        File::open(path)?.take(64 * 1024).read_to_end(&mut data)?;
        let context: Self = serde_json::from_slice(&data)?;
        if !context.desktop_executable.is_absolute() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid desktop executable"));
        }
        Ok(context)
    }
}

#[derive(Debug)]
pub struct Package {
    file: File,
    pub size: u64,
    pub sha256: String,
    pub items: Vec<Item>,
    pub trimmed: bool,
}

impl Package {
    pub fn open(&self) -> io::Result<File> {
        let mut upload = self.file.try_clone()?;
        upload.rewind()?;
        Ok(upload)
    }
}

#[derive(Debug)]
pub struct Item {
    pub name: &'static str,
    pub description_zh: &'static str,
    pub description_en: &'static str,
    pub size: u64,
    pub preview: String,
}

struct Artifact {
    name: &'static str,
    zh: &'static str,
    en: &'static str,
    data: Vec<u8>,
}

impl Artifact {
    fn new(name: &'static str, zh: &'static str, en: &'static str, data: Vec<u8>) -> Self {
        Self { name, zh, en, data }
    }

    fn manifest(self, dump_preview: &str) -> Item {
        let bytes = &self.data;
        let preview = if self.name.ends_with(".dmp") {
            dump_preview.to_owned()
        } else if bytes.len() > PREVIEW_LIMIT {
            let newer = tail_boundary(bytes, PREVIEW_LIMIT);
            format!("…\n{}", String::from_utf8_lossy(&bytes[newer..]))
        } else {
            String::from_utf8_lossy(bytes).into_owned()
        };
        Item {
            name: self.name,
            description_zh: self.zh,
            description_en: self.en,
            size: bytes.len() as u64,
            preview,
        }
    }
}

pub fn collect(context: &Context) -> io::Result<Package> {
    let mut system = System::new();
    system.refresh_cpu_all();
    system.refresh_memory();
    let gpu = limited_file(&context.state_dir.join("gpu-info.json"), TAIL_LIMIT)
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .map(redact_json);
    let summary = serde_json::to_vec_pretty(&json!({
        "os": System::long_os_version(),
        "kernel": System::kernel_version(),
        "arch": std::env::consts::ARCH,
        "cpu": system.cpus().first().map(|cpu| cpu.brand()),
        "logical_cpus": system.cpus().len(),
        "memory_total_bytes": system.total_memory(),
        "memory_available_bytes": system.available_memory(),
        "gpu": gpu,
        "crash": {
            "source": redact(&context.source),
            "reason": redact(&context.reason),
            "exit_code": context.exit_code,
            "signal": context.signal.as_deref().map(redact),
            "observed_at_ms": context.observed_at_ms,
            "desktop_version": redact(&context.desktop_version),
        },
    }))?;
    let mut essential = vec![Artifact::new(
        "system.json", "OS / 内存 / CPU / GPU 驱动快照", "OS / Memory / CPU / GPU snapshot", summary,
    )];
    let mut dump_preview = String::new();
    if let Some((mut data, streams)) = context.dump.as_deref()
        .and_then(|path| limited_file(path, DUMP_READ_LIMIT))
        .and_then(|data| minidump_streams(&data).map(|streams| (data, streams)))
    {
        scrub_dump(&mut data);
        dump_preview = format!("MDMP · {} bytes · {streams} streams", data.len());
        essential.push(Artifact::new(
            "latest.dmp", "Chromium Crashpad 标准小型转储", "Chromium Crashpad standard minidump", data,
        ));
    }

    let mut log_files = vec![
        (context.log_dir.join("sidecar.log"), "sidecar.log", "Bun 核心尾部日志", "Bun core log tail"),
        (context.log_dir.join("electron-main.log"), "electron-main.log", "主进程生命周期与崩溃事件", "Main process lifecycle and crash events"),
    ];
    if let Some(path) = latest_omp_log(&context.omp_log_dir) {
        log_files.push((path, "omp.log", "omp 尾部日志", "omp log tail"));
    }
    let mut logs = Vec::new();
    let mut stack = None;
    for (path, name, zh, en) in log_files {
        let Some((updated, data)) = read_tail(&path) else { continue };
        if let Some(trace) = stack_trace(&data)
            && stack.as_ref().is_none_or(|(at, _)| updated > *at)
        {
            stack = Some((updated, trace.to_owned()));
        }
        if !data.is_empty() {
            logs.push(Artifact::new(name, zh, en, data.into_bytes()));
        }
    }
    if let Some((_, stack)) = stack {
        essential.push(Artifact::new(
            "stack-trace.log", "最近一次崩溃的堆栈", "Latest crash stack trace", stack.into_bytes(),
        ));
    }

    let mut file = tempfile::tempfile()?;
    let mut size = pack(&mut file, &essential, &logs)?;
    let trimmed = size > MAX_BYTES;
    if trimmed {
        for log in &mut logs {
            let start = tail_boundary(&log.data, 64 * 1024);
            log.data.drain(..start);
        }
        size = pack(&mut file, &essential, &logs)?;
    }
    if size > MAX_BYTES {
        logs.clear();
        size = pack(&mut file, &essential, &logs)?;
    }
    if size > MAX_BYTES {
        // A partial minidump cannot be parsed. Omit it rather than slicing
        // its binary streams, retaining the system summary and textual stack.
        essential.retain(|item| item.name != "latest.dmp");
        size = pack(&mut file, &essential, &logs)?;
    }
    if size > MAX_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "crash package too large"));
    }
    let mut hasher = Sha256::new();
    file.rewind()?;
    io::copy(&mut file, &mut hasher)?;
    Ok(Package {
        file,
        size,
        sha256: format!("{:x}", hasher.finalize()),
        items: essential.into_iter().chain(logs).map(|item| item.manifest(&dump_preview)).collect(),
        trimmed,
    })
}

fn pack(file: &mut File, essential: &[Artifact], logs: &[Artifact]) -> io::Result<u64> {
    file.set_len(0)?;
    file.rewind()?;
    let mut tar = Builder::new(GzEncoder::new(&mut *file, Compression::fast()));
    for item in essential.iter().chain(logs) {
        let mut header = Header::new_gnu();
        header.set_mode(0o600);
        header.set_size(item.data.len() as u64);
        tar.append_data(&mut header, item.name, item.data.as_slice())?;
    }
    tar.into_inner()?.finish()?;
    file.stream_position()
}

const SECRET: &str = r#"(?ix)
    ["']?(?:authorization|proxy-authorization|set-cookie|cookie)["']? [\x20\t]* [:=] [^\r\n]*
    | ["']?(?:[\w-]*(?:token|api[_-]?key|secret|password|ticket)[\w-]*|prompt|model_output)["']?
      [\x20\t]* [:=] [\x20\t]* (?: "(?:\\.|[^"\\\r\n])*" | '(?:\\.|[^'\\\r\n])*' | [^&\s,;}\]]+ )
    | \bbearer[\x20\t]+[a-z0-9._~+/\-=]+
    | (?:sk-|cgc_|cgr_)[a-z0-9_-]+
"#;
static SECRETS: LazyLock<Regex> = LazyLock::new(|| Regex::new(SECRET).unwrap());
static DUMP_SECRETS: LazyLock<BytesRegex> = LazyLock::new(|| {
    BytesRegex::new(
        r"(?i-u)(?:sk-|cgc_|cgr_)[a-z0-9_-]+|\bbearer[ \t]+[a-z0-9._~+/\-=]+|(?:authorization|cookie|token)[ \t]*[:=][ \t]*[\x20-\x7e]+",
    ).unwrap()
});
static WIDE_TOKENS: LazyLock<BytesRegex> = LazyLock::new(|| {
    BytesRegex::new(concat!(
        r"(?i-u)(?:s\x00k\x00-\x00|c\x00g\x00[cr]\x00_\x00)(?:[a-z0-9_-]\x00)+",
        r"|b\x00e\x00a\x00r\x00e\x00r\x00(?:[ \t]\x00)+(?:[a-z0-9._~+/\-=]\x00)+",
        r"|(?:a\x00u\x00t\x00h\x00o\x00r\x00i\x00z\x00a\x00t\x00i\x00o\x00n\x00",
        r"|c\x00o\x00o\x00k\x00i\x00e\x00|t\x00o\x00k\x00e\x00n\x00)",
        r"(?:[ \t]\x00)*[:=]\x00(?:[\x20-\x7e]\x00)+",
    )).unwrap()
});

pub fn redact(text: &str) -> String {
    SECRETS.replace_all(text, "[REDACTED]").into_owned()
}

fn redact_json(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact(&text)),
        Value::Array(items) => Value::Array(items.into_iter().map(redact_json).collect()),
        Value::Object(items) => Value::Object(
            items.into_iter().map(|(key, value)| {
                let lower = key.to_ascii_lowercase();
                let secret = ["authorization", "cookie", "token", "password", "secret", "apikey", "api_key", "ticket", "prompt"]
                    .iter().any(|term| lower.contains(term))
                    || matches!(lower.as_str(), "modeloutput" | "model_output" | "messages" | "completion");
                (redact(&key), if secret { json!("[REDACTED]") } else { redact_json(value) })
            }).collect(),
        ),
        value => value,
    }
}

fn limited_file(path: &Path, limit: usize) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return None;
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    File::open(path).ok()?.take(limit as u64 + 1).read_to_end(&mut data).ok()?;
    (data.len() <= limit).then_some(data)
}

fn minidump_streams(data: &[u8]) -> Option<usize> {
    let word = |start| {
        data.get(start..start + 4).and_then(|word| word.try_into().ok()).map(u32::from_le_bytes)
    };
    if word(0)? != 0x504d_444d || word(4)? & 0xffff != 0xa793 || word(24)? & 2 != 0 {
        return None;
    }
    let count = word(8)? as usize;
    let table = word(12)? as usize;
    let end = table.checked_add(count.checked_mul(12)?)?;
    if count == 0 || table < 32 || end > data.len() {
        return None;
    }
    for row in (table..end).step_by(12) {
        // Memory64List carries process memory, not the standard per-thread stack dump.
        if word(row)? == 9 || (word(row + 8)? as usize).checked_add(word(row + 4)? as usize)? > data.len() {
            return None;
        }
    }
    Some(count)
}

fn scrub_dump(data: &mut [u8]) {
    // Keep all directory offsets and string lengths intact. Match only recognizable
    // credential forms; a small dump still contains native stack bytes.
    let ranges: Vec<_> = DUMP_SECRETS.find_iter(data).map(|m| m.range()).collect();
    for range in ranges {
        data[range].fill(b'*');
    }
    let wide: Vec<_> = WIDE_TOKENS.find_iter(data).map(|m| m.range()).collect();
    for range in wide {
        for byte in data[range].iter_mut().step_by(2) {
            *byte = b'*';
        }
    }
}

fn tail_boundary(bytes: &[u8], limit: usize) -> usize {
    let start = bytes.len().saturating_sub(limit);
    if start == 0 {
        return 0;
    }
    bytes[start..].iter().position(|b| *b == b'\n').map_or(bytes.len(), |offset| start + offset + 1)
}

fn read_tail(path: &Path) -> Option<(SystemTime, String)> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let start = meta.len().saturating_sub(TAIL_LIMIT as u64);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity((meta.len() - start) as usize);
    file.take(TAIL_LIMIT as u64).read_to_end(&mut bytes).ok()?;
    let offset = if start == 0 { 0 } else { bytes.iter().position(|b| *b == b'\n')? + 1 };
    let raw = String::from_utf8_lossy(&bytes[offset..]);
    let mut text = String::with_capacity(raw.len());
    for line in raw.lines() {
        if line.trim_start().starts_with('{')
            && let Ok(value) = serde_json::from_str(line)
        {
            text.push_str(&redact_json(value).to_string());
        } else {
            text.push_str(&redact(line));
        }
        text.push('\n');
    }
    Some((meta.modified().ok()?, text))
}

fn latest_omp_log(dir: &Path) -> Option<PathBuf> {
    fs::read_dir(dir).ok()?.filter_map(|item| {
        let item = item.ok()?;
        let name = item.file_name();
        let name = name.to_str()?;
        if !name.starts_with("omp.") || !name.ends_with(".log") || !item.file_type().ok()?.is_file() {
            return None;
        }
        Some((item.metadata().ok()?.modified().ok()?, item.path()))
    }).max().map(|(_, path)| path)
}

static STACK_MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new("(?im)^.*(?:stack trace|stack backtrace|panic(?:ked)? at|sigsegv|segmentation fault|fatal error).*$").unwrap()
});

fn stack_trace(log: &str) -> Option<&str> {
    let start = STACK_MARKER.find_iter(log).last()?.start();
    let mut end = (start + STACK_LIMIT).min(log.len());
    while !log.is_char_boundary(end) {
        end -= 1;
    }
    Some(&log[start..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_report_credentials_in_text_and_minidump() {
        let line = r#"{"accessToken":"opaque-value","url":"?ticket=query-value","password":"hidden","Authorization":"Bearer auth-value"}"#;
        let scrubbed = redact(line);
        for secret in ["opaque-value", "query-value", "hidden", "auth-value"] {
            assert!(!scrubbed.contains(secret));
        }
        assert_eq!(redact("Bearer sensitive-token"), "[REDACTED]");
        assert_eq!(redact("token : 'opaque value'"), "[REDACTED]");
        assert_eq!(redact("Cookie : opaque=value; session=also-private"), "[REDACTED]");
        let mut bytes = b"\0sk-test \0c\0g\0r\0_\0x\0y\0z\0\0".to_vec();
        let len = bytes.len();
        scrub_dump(&mut bytes);
        assert_eq!(bytes.len(), len);
        assert!(!bytes.contains(&b'z'));
        assert!(!bytes.windows(3).any(|w| w == b"sk-"));
    }

    #[test]
    fn rejects_full_and_malformed_minidumps() {
        let mut dump = [0u8; 44];
        dump[..4].copy_from_slice(b"MDMP");
        dump[4..6].copy_from_slice(&0xa793_u16.to_le_bytes());
        dump[8] = 1;
        dump[12] = 32;
        dump[32] = 3;
        assert_eq!(minidump_streams(&dump), Some(1));
        dump[32] = 9;
        assert_eq!(minidump_streams(&dump), None);
        dump[32] = 3;
        dump[24] = 2;
        assert_eq!(minidump_streams(&dump), None);
        assert_eq!(minidump_streams(&dump[..10]), None);
    }
}
