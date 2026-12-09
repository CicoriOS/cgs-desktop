use crate::{
    auth,
    collector::{Context, Package, redact},
    i18n::Lang,
    pow, routes,
};
use chrono::{DateTime, Utc};
use reqwest::{
    StatusCode, Url,
    blocking::{Body, Client, Response},
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, time::Duration};

#[derive(Clone, Copy, Debug)]
pub struct Failure {
    zh: &'static str,
    en: &'static str,
    status: Option<StatusCode>,
}

impl Failure {
    pub const fn new(zh: &'static str, en: &'static str) -> Self {
        Self { zh, en, status: None }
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
        self.status.map_or_else(|| text.to_owned(), |status| format!("{text} (HTTP {})", status.as_u16()))
    }
}

const PRESIGN_FAILED: Failure = Failure::new(
    "无法取得上传链接。请检查网络后重试。",
    "Could not get an upload link. Check your connection and retry.",
);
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
pub struct Progress(Option<Pending>);

struct Pending {
    /// The credential's logical origin, so a login that changed underneath this upload is detected.
    login: Url,
    /// The candidate this upload's presign went through; complete must return to the same server.
    origin: Url,
    presigned: Presigned,
    uploaded: bool,
}

pub fn submit(
    context: &Context,
    package: &Package,
    subject: &str,
    note: &str,
    lang: Lang,
    progress: &mut Progress,
) -> Result<String, Failure> {
    let http = Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("CGS-Desktop-Crash-Reporter/{}", env!("CARGO_PKG_VERSION")))
        .build().map_err(|_| PRESIGN_FAILED)?;
    let mut login = auth::credential(context, &http, None)?;
    let mut refreshed = false;

    if progress.0.as_ref().is_some_and(|pending| !pending.uploaded && pending.presigned.expires_at <= Utc::now()) {
        progress.0 = None;
    }
    if progress.0.is_none() {
        let mut origin = routes::select(&http, &login.base).ok_or(PRESIGN_FAILED)?;
        let mut result = presign(&http, &origin, &login.access_token, package);
        if is_unauthorized(&result) {
            login = auth::credential(context, &http, Some(&login.access_token))?;
            refreshed = true;
            origin = routes::select(&http, &login.base).ok_or(PRESIGN_FAILED)?;
            result = presign(&http, &origin, &login.access_token, package);
        }
        progress.0 = Some(Pending { login: login.base.clone(), origin, presigned: result?, uploaded: false });
    }
    let pending = progress.0.as_mut().expect("a signed upload");
    if pending.login != login.base {
        return Err(ACCOUNT_CHANGED);
    }
    if !pending.uploaded {
        upload(&http, &pending.presigned, package)?;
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
    let id = pending.presigned.report_id.clone();
    let mut result = complete(&http, &pending.origin, &login.access_token, &id, &ticket);
    if is_unauthorized(&result) && !refreshed {
        login = auth::credential(context, &http, Some(&login.access_token))?;
        if login.base != pending.login {
            return Err(ACCOUNT_CHANGED);
        }
        // The report record was created through `pending.origin`; complete must reach that same server.
        result = complete(&http, &pending.origin, &login.access_token, &id, &ticket);
    }
    if result.as_ref().is_err_and(|failure| failure.status == Some(StatusCode::NOT_FOUND)) {
        progress.0 = None;
        return Err(UPLOAD_EXPIRED);
    }
    result
}

fn is_unauthorized<T>(result: &Result<T, Failure>) -> bool {
    result.as_ref().is_err_and(|failure| failure.status == Some(StatusCode::UNAUTHORIZED))
}

fn presign(http: &Client, origin: &Url, access_token: &str, package: &Package) -> Result<Presigned, Failure> {
    let proof = pow::solve(http, origin)?;
    let response = http.post(origin.join("/cgi/client/reports/presign").expect("absolute API path"))
        .bearer_auth(access_token)
        .json(&json!({
            "report_type": "crash",
            "size_bytes": package.size,
            "sha256": package.sha256,
            "risk": proof,
        }))
        .send().map_err(|_| PRESIGN_FAILED)?;
    if response.status() == StatusCode::FORBIDDEN {
        let status = response.status();
        let error = response.json::<Value>().ok();
        return Err(if error.as_ref().and_then(|value| value["error"]["code"].as_str()) == Some("crash_report_desktop_only") {
            DESKTOP_REQUIRED.with_status(status)
        } else {
            PRESIGN_FAILED.with_status(status)
        });
    }
    let signed: Presigned = checked(response, PRESIGN_FAILED)?.json().map_err(|_| INVALID_REPLY)?;
    if signed.report_id.is_empty()
        || signed.report_id.len() > 128
        || !signed.report_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        || !routes::trusted_transport(&signed.upload_url)
    {
        return Err(INVALID_REPLY);
    }
    Ok(signed)
}

fn upload(http: &Client, signed: &Presigned, package: &Package) -> Result<(), Failure> {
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
        .send().map_err(|_| PUT_FAILED)?;
    checked(response, PUT_FAILED)?;
    Ok(())
}

fn complete(http: &Client, origin: &Url, access_token: &str, id: &str, ticket: &Value) -> Result<String, Failure> {
    let response = http.post(origin.join(&format!("/cgi/client/reports/{id}/complete")).expect("validated report ID"))
        .bearer_auth(access_token)
        .json(ticket)
        .send().map_err(|_| COMPLETE_FAILED)?;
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
