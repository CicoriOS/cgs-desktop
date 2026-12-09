#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod auth;
mod collector;
mod i18n;
mod pow;
mod uploader;

use collector::{Context, Item, Package};
use i18n::Lang;
use iced::{
    Alignment, Color, Element, Length, Size, Task, Theme,
    widget::{
        button, column, container, horizontal_rule, horizontal_space, image, row, scrollable,
        text, text_editor, text_input,
    },
    window,
};
use std::{
    io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use uploader::{Failure, Progress};

const BRAND_LOGO: &[u8] = include_bytes!("../../assets/icons/64.png");
const COLLECTION_FAILED: Failure = Failure::new(
    "无法打包诊断数据。请检查磁盘空间或文件权限后重试。",
    "Could not package diagnostics. Check free disk space and file permissions, then retry.",
);
const RESTART_FAILED: Failure = Failure::new(
    "未能重启 CGS Desktop。请重试，或从系统应用菜单启动桌面端。",
    "Could not restart CGS Desktop. Retry, or launch it from the system application menu.",
);
const WORKER_FAILED: Failure = Failure::new(
    "后台操作未完成。请重试。",
    "The background operation did not finish. Retry.",
);

fn main() -> iced::Result {
    let lang = Lang::detect();
    let mode = match std::env::args_os().skip(1).collect::<Vec<_>>().as_slice() {
        [] => Mode::Preview,
        [arg] if arg == "--preview" => Mode::Preview,
        [arg, path] if arg == "--context" => match Context::read(Path::new(path)) {
            Ok(context) => Mode::Real(Arc::new(context), PathBuf::from(path)),
            Err(_) => Mode::Invalid,
        },
        _ => Mode::Invalid,
    };
    iced::application(
        lang.pick("CGS Desktop 崩溃报告", "CGS Desktop Crash Report"),
        CrashReporter::update, CrashReporter::view,
    )
    .default_font(lang.font())
    .theme(|_| Theme::Light)
    .window(window::Settings {
        size: Size::new(560.0, 560.0),
        resizable: false,
        decorations: true,
        exit_on_close_request: false,
        ..Default::default()
    })
    .subscription(|_| window::close_requests().map(|_| Message::CloseWindow))
    .run_with(move || CrashReporter::new(lang, mode))
}

enum Mode {
    Preview,
    Real(Arc<Context>, PathBuf),
    Invalid,
}

#[derive(Debug, Clone)]
enum Message {
    TitleChanged(String),
    NoteAction(text_editor::Action),
    OpenPreview(usize),
    ClosePreview,
    CloseWindow,
    CancelAndRestart,
    UploadAndRestart,
    Collected(Result<Arc<Package>, Failure>),
    Uploaded(Result<String, Failure>),
    Restarted(Result<(), Failure>),
}

struct CrashReporter {
    lang: Lang,
    mode: Mode,
    logo: image::Handle,
    title: String,
    note: text_editor::Content,
    demo_items: Vec<Item>,
    package: Option<Arc<Package>>,
    progress: Arc<Mutex<Progress>>,
    preview_index: Option<usize>,
    collecting: bool,
    busy: bool,
    receipt: Option<String>,
    status_hint: Option<String>,
}

impl CrashReporter {
    fn new(lang: Lang, mode: Mode) -> (Self, Task<Message>) {
        let mut app = Self {
            lang,
            mode,
            logo: image::Handle::from_bytes(BRAND_LOGO),
            title: String::new(),
            note: text_editor::Content::new(),
            demo_items: Vec::new(),
            package: None,
            progress: Arc::new(Mutex::new(Progress::default())),
            preview_index: None,
            collecting: false,
            busy: false,
            receipt: None,
            status_hint: None,
        };
        let mut task = Task::none();
        match &app.mode {
            Mode::Preview => {
                app.title = lang.pick(
                    "[Desktop Crash] Bun sidecar 异常退出 (code 139)",
                    "[Desktop Crash] Bun sidecar exited unexpectedly (code 139)",
                ).into();
                app.demo_items = preview_items();
            }
            Mode::Real(context, handshake) => {
                let source = match context.source.as_str() {
                    "renderer" => lang.pick("渲染进程", "Renderer"),
                    "gpu" => lang.pick("GPU 进程", "GPU process"),
                    "utility" => lang.pick("实用程序进程", "Utility process"),
                    "sidecar" => "Bun sidecar",
                    _ => "CGS Desktop",
                };
                app.title = format!("[Desktop Crash] {source} ({})", collector::redact(&context.reason));
                // Electron only quits once Iced has initialized and read the private
                // one-shot context. Failed dev builds leave the app running.
                if handshake.parent() == Some(context.state_dir.as_path())
                    && handshake.file_stem().and_then(|stem| stem.to_str())
                        .and_then(|stem| stem.strip_prefix("crash-"))
                        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                {
                    let _ = std::fs::remove_file(handshake);
                }
                task = app.collect();
            }
            Mode::Invalid => {
                app.status_hint = Some(lang.pick(
                    "无法打开崩溃上下文。请关闭此窗口并从系统应用菜单启动 CGS Desktop。",
                    "Could not open the crash context. Close this window and open CGS Desktop from the application menu.",
                ).into());
            }
        }
        (app, task)
    }

    fn collect(&mut self) -> Task<Message> {
        let Mode::Real(context, _) = &self.mode else { return Task::none() };
        let context = Arc::clone(context);
        self.collecting = true;
        self.status_hint = Some(self.lang.pick("正在收集诊断数据…", "Collecting diagnostics…").into());
        in_background(move || collector::collect(&context).map(Arc::new).map_err(|_| COLLECTION_FAILED), Message::Collected)
    }

    fn restart(&mut self) -> Task<Message> {
        let Mode::Real(context, _) = &self.mode else { return Task::none() };
        let context = Arc::clone(context);
        let delay = self.receipt.is_some();
        self.busy = true;
        in_background(move || {
            if delay {
                thread::sleep(Duration::from_millis(1600));
            }
            restart_desktop(&context).map_err(|_| RESTART_FAILED)
        }, Message::Restarted)
    }

    fn update(&mut self, message: Message) -> Task<Message> {
        let lang = self.lang;
        match message {
            Message::TitleChanged(value) => self.title = value,
            Message::NoteAction(action) => self.note.perform(action),
            Message::OpenPreview(index) => self.preview_index = Some(index),
            Message::ClosePreview => self.preview_index = None,
            Message::CloseWindow if !self.busy => return iced::exit(),
            Message::CloseWindow => {}
            Message::CancelAndRestart if !self.busy => match self.mode {
                Mode::Preview => self.status_hint = Some(lang.pick(
                    "预览模式：已取消上报，准备重启 CGS Desktop",
                    "Preview: cancelled, restarting CGS Desktop",
                ).into()),
                Mode::Real(..) => return self.restart(),
                Mode::Invalid => return iced::exit(),
            },
            Message::UploadAndRestart if !self.busy && !self.collecting => match &self.mode {
                Mode::Preview => self.status_hint = Some(lang.pick(
                    "预览模式：开始打包、求解 PoW 并直传 R2…",
                    "Preview: packing, solving PoW, and uploading to R2…",
                ).into()),
                Mode::Real(..) if self.receipt.is_some() => return self.restart(),
                Mode::Real(context, _) => {
                    let Some(package) = &self.package else { return self.collect() };
                    let subject = self.title.trim();
                    let note = self.note.text();
                    if subject.is_empty() || subject.chars().count() > 200
                        || note.chars().count() > 20_000 || subject.contains('\0') || note.contains('\0')
                    {
                        self.status_hint = Some(lang.pick(
                            "请输入标题（最多 200 字），并缩短补充说明（最多 20,000 字）。",
                            "Enter a title (up to 200 characters) and keep notes within 20,000 characters.",
                        ).into());
                        return Task::none();
                    }
                    let subject = subject.to_owned();
                    let context = Arc::clone(context);
                    let package = Arc::clone(package);
                    let progress = Arc::clone(&self.progress);
                    self.preview_index = None;
                    self.busy = true;
                    self.status_hint = Some(lang.pick("正在验证并上传诊断包…", "Verifying and uploading diagnostics…").into());
                    return in_background(move || {
                        let mut progress = progress.lock().map_err(|_| WORKER_FAILED)?;
                        uploader::submit(&context, &package, &subject, &note, lang, &mut progress)
                    }, Message::Uploaded);
                }
                Mode::Invalid => {}
            },
            Message::CancelAndRestart | Message::UploadAndRestart => {}
            Message::Collected(result) => {
                self.collecting = false;
                match result {
                    Ok(package) => {
                        if !self.busy {
                            self.status_hint = package.trimmed.then(|| lang.pick(
                                "为减小大小，已省略部分诊断数据。",
                                "Some diagnostics were omitted to reduce the report size.",
                            ).into());
                        }
                        self.package = Some(package);
                    }
                    Err(error) if !self.busy => self.status_hint = Some(error.message(lang)),
                    Err(_) => {}
                }
            }
            Message::Uploaded(Ok(ticket)) => {
                self.status_hint = Some(format!("{} {ticket}", lang.pick("已提交工单", "Ticket submitted:")));
                self.receipt = Some(ticket);
                return self.restart();
            }
            Message::Uploaded(Err(error)) => {
                self.busy = false;
                self.status_hint = Some(error.message(lang));
            }
            Message::Restarted(Ok(())) => return iced::exit(),
            Message::Restarted(Err(error)) => {
                self.busy = false;
                let message = error.message(lang);
                self.status_hint = Some(self.receipt.as_ref().map_or_else(
                    || message.clone(),
                    |ticket| format!("{} {ticket} · {message}", lang.pick("已提交工单", "Ticket submitted:")),
                ));
            }
        }
        Task::none()
    }

    fn view(&self) -> Element<'_, Message> {
        let lang = self.lang;
        let red = Color::from_rgb8(210, 48, 48);
        let muted = Color::from_rgb8(110, 114, 125);
        let accent = Color::from_rgb8(124, 92, 224);
        let items = self.package.as_ref().map_or(self.demo_items.as_slice(), |report| report.items.as_slice());
        if let Some(item) = self.preview_index.and_then(|index| items.get(index)) {
            return container(column![
                row![
                    text(item.name).size(16),
                    horizontal_space(),
                    button(text(lang.pick("返回", "Back")).size(13)).on_press(Message::ClosePreview),
                ].align_y(Alignment::Center),
                horizontal_rule(1),
                scrollable(container(text(item.preview.as_str()).size(13)).padding(10)).height(Length::Fill),
            ].spacing(12).padding(20)).width(Length::Fill).height(Length::Fill).into();
        }

        let header = row![
            image(self.logo.clone()).width(32).height(32),
            column![
                text(lang.pick("检测到CGS核心服务崩溃", "CGS Core Service Crash Detected")).size(18).color(red),
                text(lang.pick(
                    "日志中的凭据已脱敏。小型转储含原生堆栈，请先预览采集清单。",
                    "Log credentials are redacted. Minidumps contain native stacks; review the diagnostics below.",
                )).size(12).color(muted),
            ].spacing(2),
        ].spacing(12).align_y(Alignment::Center);

        let form_enabled = !self.busy && self.receipt.is_none() && !matches!(self.mode, Mode::Invalid);
        let title_section = column![
            text(lang.pick("工单标题", "Title")).size(13),
            text_input("", &self.title).on_input_maybe(form_enabled.then_some(Message::TitleChanged)).padding(8).size(13),
        ].spacing(6);
        let mut editor = text_editor(&self.note).height(64).padding(8);
        if form_enabled {
            editor = editor.on_action(Message::NoteAction);
        }
        let note_section = column![
            text(lang.pick("补充说明（可选）", "Additional Notes (Optional)")).size(13),
            editor,
        ].spacing(6);

        let mut manifest = column![].spacing(6);
        for (index, item) in items.iter().enumerate() {
            manifest = manifest.push(row![
                text(item.name).size(13).width(140),
                text(lang.pick(item.description_zh, item.description_en)).size(12).color(muted).width(Length::Fill),
                text(size_label(item.size)).size(12).color(muted),
                button(text(lang.pick("预览", "Preview")).size(12).color(accent))
                    .style(button::text)
                    .on_press_maybe((!self.busy).then_some(Message::OpenPreview(index))),
            ].spacing(8).align_y(Alignment::Center));
        }
        if items.is_empty() {
            manifest = manifest.push(text(if self.collecting {
                lang.pick("正在收集…", "Collecting…")
            } else {
                lang.pick("暂无诊断数据", "No diagnostics available")
            }).size(12).color(muted));
        }
        let estimate = self.package.as_ref().map(|report| report.size)
            .or_else(|| matches!(self.mode, Mode::Preview).then_some(1_887_437))
            .map_or_else(String::new, |bytes| format!("{}{}", lang.pick("约 ", "~"), size_label(bytes)));
        let manifest_section = column![
            row![
                text(lang.pick("采集清单", "Diagnostics")).size(13),
                horizontal_space(),
                text(estimate).size(12).color(muted),
            ].align_y(Alignment::Center),
            container(manifest).width(Length::Fill).padding(10).style(container::bordered_box),
        ].spacing(6);

        let footer = row![
            horizontal_space(),
            button(text(lang.pick("取消并重启", "Cancel & Restart")).size(13))
                .style(button::secondary).padding([8, 16])
                .on_press_maybe((!self.busy && !matches!(self.mode, Mode::Invalid)).then_some(Message::CancelAndRestart)),
            button(text(lang.pick("上传并重启", "Upload & Restart")).size(13))
                .style(button::primary).padding([8, 16])
                .on_press_maybe((!self.busy && !self.collecting && !matches!(self.mode, Mode::Invalid)).then_some(Message::UploadAndRestart)),
        ].spacing(10).align_y(Alignment::Center);

        container(column![
            scrollable(column![
                header, horizontal_rule(1), title_section, note_section, manifest_section,
            ].spacing(12)).height(Length::Fill),
            text(self.status_hint.as_deref().unwrap_or("")).size(12).color(accent),
            horizontal_rule(1),
            footer,
        ].spacing(12).padding(20)).width(Length::Fill).height(Length::Fill).into()
    }
}

fn in_background<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Failure> + Send + 'static,
    message: fn(Result<T, Failure>) -> Message,
) -> Task<Message> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let _ = thread::Builder::new().spawn(move || { let _ = send.send(work()); });
    Task::perform(async move { receive.await.unwrap_or(Err(WORKER_FAILED)) }, message)
}

fn restart_desktop(context: &Context) -> io::Result<()> {
    let start = Instant::now();
    while auth::process_alive(context.parent_pid) {
        if start.elapsed() > Duration::from_secs(12) {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "the previous desktop is still running"));
        }
        thread::sleep(Duration::from_millis(50));
    }
    let mut command = match &context.development_root {
        Some(root) => {
            // The dev launcher owns the Vite server and stops it when the old Electron exits.
            let mut command = Command::new("bun");
            command.current_dir(root).args(["scripts/dev-desktop.mjs", "--real"]);
            command
        }
        None => {
            let mut command = Command::new(&context.desktop_executable);
            command.args(&context.desktop_args);
            command
        }
    };
    for key in ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "ELECTRON_RUN_AS_NODE"] {
        command.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    Ok(())
}

fn size_label(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KB", bytes as f64 / 1024.0),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

fn preview_items() -> Vec<Item> {
    [
        ("system.json", "OS / 内存 / CPU / GPU 驱动快照", "OS / Memory / CPU / GPU snapshot", 4300,
            "{\n  \"os\": \"linux 6.12 x86_64\",\n  \"memory_total_mb\": 16384,\n  \"gpu\": \"ANGLE (Mesa Intel UHD)\"\n}"),
        ("latest.dmp", "Chromium Crashpad 标准小型转储", "Chromium Crashpad standard minidump", 1_468_006,
            "MDMP · 1468006 bytes\nException: SIGSEGV (0x0b)\nModules: 142 loaded"),
        ("sidecar-omp.log", "Bun 核心与 omp 尾部日志（已脱敏）", "Bun core & omp log tails (redacted)", 389_120,
            "ERROR sidecar: panic at runtime\nAuthorization: [REDACTED]"),
        ("electron-main.log", "主进程生命周期与 GPU 故障事件", "Main process lifecycle and GPU events", 43_008,
            "[main] child-process-gone type=Utility reason=crashed exitCode=139"),
    ].into_iter().map(|(name, description_zh, description_en, size, preview)| Item {
        name, description_zh, description_en, size, preview: preview.into(),
    }).collect()
}
