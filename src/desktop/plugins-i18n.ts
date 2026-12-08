// Desktop-only plugin UI copy and cross-process error translation (zh-CN & en).
// Kept outside src/i18n/{zh,en}.ts so Web and `/connect` PWA bundles contain zero plugin strings.
import type { Locale } from "../i18n";
import type { PluginErrorCode, PluginErrorPayload } from "./plugins";

const ERROR_PREFIX = "cgs-plugin-error:";

export const pluginText = {
  zh: {
    title: "桌面体验插件",
    migration: {
      title: "会话迁移",
      description: "通过桌面插件导入此设备上的历史会话。",
      open: "打开会话迁移",
    },
    empty: "没有已安装的插件。",
    back: "返回插件列表",
    builtin: "内置",
    settings: "设置",
    noSettings: "此插件没有可配置项。",
    loading: "正在加载插件设置…",
    failed: "插件操作失败",
    manager: "插件包管理器",
    installed: "第三方",
    overlay: "样式",
    normal: "普通",
    source: "插件来源",
    sourceGit: "Git 仓库",
    sourceBun: "Bun / npm 包",
    review: "检查软件包",
    sandboxReview: "第三方插件只能在经验证的系统沙箱中运行：Linux 使用 Bubblewrap，macOS 使用 sandbox-exec，Windows 使用 AppContainer。下列额外权限由桌面宿主代理。",
    confirm: "查看权限并确认",
    confirmInstall: "确认安装",
    confirmUpgrade: "确认升级",
    cancel: "取消",
    uninstall: "卸载",
    reviewAction: {
      install: "安装",
      upgrade: "升级",
    },
    reviewFields: {
      id: "插件标识",
      source: "来源",
      commit: "Git 提交",
      packageVersion: "包版本",
      permissions: "请求的权限",
      noPermissions: "不请求额外权限",
      highImpact: "高影响权限",
      fsReadScopes: "只读目录白名单（已展开真实路径）",
      network: "允许访问的域名",
    },
    sensitivePathReasons: {
      "ssh-keys": "SSH 密钥目录",
      "gpg-keys": "GPG 密钥目录",
      "cloud-credentials": "云服务凭据目录",
      "cluster-credentials": "集群凭据目录",
      "password-store": "密码库目录",
      "keyrings": "系统密钥环目录",
      "cgs-data": "CGS 数据目录",
      "plugin-data": "插件数据目录",
      "plugin-code": "插件安装目录",
      "system": "系统目录",
      "home": "用户主目录",
    } as Record<string, string>,
    permissions: {
      "window:overlay": "创建独立桌面窗口",
      "ui:style": "修改主窗口样式",
      "session:read": "读取桌面会话状态与活动计数",
      "session:content": "读取当前对话的脱敏摘要",
      "session:control": "聚焦窗口、选择会话和填写草稿；不能发送消息",
      "sessions:import": "通过受控接口导入本地历史会话（只新增不覆盖）",
      "fs:read": "读取已批准路径下的本地文件",
      "account:balance": "读取账号余额",
      "network": "向已批准域名发出请求",
      "agent:tools": "注册模型可在桌面会话中调用的工具",
    } as Record<string, string>,
    toolProblem: {
      conflict: "其他插件已注册此工具",
      builtin: "此工具名由内置工具保留",
      invalid: "工具声明无效",
      unsupported: "当前核心不支持桌面插件工具",
      injection: "当前会话未能注册工具",
    },
    errors: {
      ipc_main_window_required: "仅允许桌面主窗口调用插件管理接口。",
      ipc_app_page_required: "仅允许应用主页面调用插件管理接口。",
      install_in_progress: "当前窗口已有进行中的插件安装。",
      no_pending_install: "没有待确认的插件安装。",
      cannot_uninstall: "此插件无法卸载。",
      invalid_source: "插件来源格式无效。",
      unsafe_source: "插件来源包含不允许的链接或检出配置。",
      invalid_manifest: "插件清单无效或不符合权限约束。",
      conflict: "插件目录与现有内容冲突。",
      install_failed: "插件准备或安装失败。",
      commit_failed: "插件提交发布失败，原有版本未受破坏。",
      cancelled: "操作已取消。",
      unknown_token: "安装确认会话已失效，请重新检查软件包。",
      chromium_sandbox_required: "禁用 Chromium 沙箱时不允许安装或运行第三方插件。",
      bubblewrap_required: "Linux 第三方插件隔离需要安装 Bubblewrap（bwrap）。",
      sandbox_unsupported_platform: "当前平台没有可用的系统沙箱，已拒绝安装或运行第三方插件。Linux 需要 Bubblewrap，macOS 需要 sandbox-exec，Windows 需要随应用附带的 AppContainer 启动器。",
      sandbox_probe_failed: "第三方插件隔离检查未通过，已拒绝安装或运行。",
      bun_not_found: "未找到可用的 Bun 运行时。",
      host_not_running: "桌面插件宿主未运行。",
      host_exited: "桌面插件进程意外退出。",
      host_timeout: "桌面插件进程响应超时。",
      plugin_disabled: "插件已停用。",
      plugin_inactive: "插件当前未激活。",
      invalid_plugin_change: "无效的插件状态变更。",
      invalid_plugin_state: "插件状态文件格式无效。",
      invalid_data_dir: "插件数据目录无效。",
      settings_not_open: "插件设置页尚未打开。",
      invalid_settings_action: "无效的插件设置操作。",
      invalid_settings_schema: "插件声明的设置界面格式无效。",
      overlay_invalid: "样式插件声明无效。",
      overlay_css_rejected: "样式表包含不受支持或被禁止的 CSS 规则。",
      overlay_css_read_failed: "无法读取样式插件的 CSS 文件。",
      permission_required: "缺少必需权限：{permission}。",
      invalid_payload: "插件请求参数无效。",
      session_import_invalid: "会话数据不符合导入格式或超出大小限制。",
      session_import_failed: "无法保存导入的会话。",
      activate_failed: "插件启动失败。",
      unknown_error: "发生未知插件错误。",
    } satisfies Record<PluginErrorCode, string>,
  },
  en: {
    title: "Desktop experience plugins",
    migration: {
      title: "Session migration",
      description: "Import conversation history from this device using a desktop plugin.",
      open: "Open session migration",
    },
    empty: "No installed plugins.",
    back: "Back to plugins",
    builtin: "Built-in",
    settings: "Settings",
    noSettings: "This plugin has no configurable options.",
    loading: "Loading plugin settings…",
    failed: "Plugin operation failed",
    manager: "Plugin package manager",
    installed: "Third-party",
    overlay: "Style",
    normal: "Normal",
    source: "Plugin source",
    sourceGit: "Git repository",
    sourceBun: "Bun / npm package",
    review: "Inspect package",
    sandboxReview: "Third-party plugins require a verified system sandbox: Bubblewrap on Linux, sandbox-exec on macOS, or AppContainer on Windows. The desktop host brokers the permissions below.",
    confirm: "Review permissions and confirm",
    confirmInstall: "Confirm install",
    confirmUpgrade: "Confirm upgrade",
    cancel: "Cancel",
    uninstall: "Uninstall",
    reviewAction: {
      install: "Install",
      upgrade: "Upgrade",
    },
    reviewFields: {
      id: "Plugin ID",
      source: "Source",
      commit: "Git commit",
      packageVersion: "Package version",
      permissions: "Requested permissions",
      noPermissions: "No extra permissions requested",
      highImpact: "High-impact permission",
      fsReadScopes: "Read-only directory allowlist (expanded paths)",
      network: "Allowed network domains",
    },
    sensitivePathReasons: {
      "ssh-keys": "SSH keys directory",
      "gpg-keys": "GPG keys directory",
      "cloud-credentials": "Cloud credentials directory",
      "cluster-credentials": "Cluster credentials directory",
      "password-store": "Password store directory",
      "keyrings": "System keyrings directory",
      "cgs-data": "CGS data directory",
      "plugin-data": "Plugin data directory",
      "plugin-code": "Plugin install directory",
      "system": "System directory",
      "home": "User home directory",
    } as Record<string, string>,
    permissions: {
      "window:overlay": "Create separate desktop windows",
      "ui:style": "Modify the main window's styles",
      "session:read": "Read desktop session status and activity counts",
      "session:content": "Read redacted summaries of the active conversation",
      "session:control": "Focus windows, select sessions and fill drafts; cannot send messages",
      "sessions:import": "Import local conversation history through the controlled host interface (append-only)",
      "fs:read": "Read local files under the approved paths",
      "account:balance": "Read the account balance",
      "network": "Send requests to approved domains",
      "agent:tools": "Register tools the model can call in desktop sessions",
    } as Record<string, string>,
    toolProblem: {
      conflict: "Another plugin already registered this tool",
      builtin: "This name is reserved for a built-in tool",
      invalid: "Invalid tool declaration",
      unsupported: "This core does not support desktop plugin tools",
      injection: "The tool could not be registered in this session",
    },
    errors: {
      ipc_main_window_required: "Only a desktop main window can manage plugins.",
      ipc_app_page_required: "Only the application page can manage plugins.",
      install_in_progress: "This window already has a plugin installation in progress.",
      no_pending_install: "No reviewed plugin installation is pending.",
      cannot_uninstall: "This plugin cannot be uninstalled.",
      invalid_source: "The plugin source format is invalid.",
      unsafe_source: "The plugin source contains disallowed links or checkout settings.",
      invalid_manifest: "The plugin manifest is invalid or violates permission rules.",
      conflict: "The plugin directory conflicts with existing files.",
      install_failed: "Preparing or installing the plugin failed.",
      commit_failed: "Publishing the staged plugin failed; the previous version was preserved.",
      cancelled: "Operation cancelled.",
      unknown_token: "The reviewed install session expired; inspect the package again.",
      chromium_sandbox_required: "Third-party plugins require the Chromium sandbox.",
      bubblewrap_required: "Third-party plugin isolation on Linux requires Bubblewrap (bwrap).",
      sandbox_unsupported_platform: "No system sandbox is available on this platform. Third-party plugins require Bubblewrap on Linux, sandbox-exec on macOS, or the bundled AppContainer launcher on Windows.",
      sandbox_probe_failed: "The third-party plugin isolation check failed. Installation and execution are blocked.",
      bun_not_found: "No usable Bun runtime was found.",
      host_not_running: "The desktop plugin host is not running.",
      host_exited: "The desktop plugin process exited unexpectedly.",
      host_timeout: "The desktop plugin process timed out.",
      plugin_disabled: "This plugin is disabled.",
      plugin_inactive: "This plugin is inactive.",
      invalid_plugin_change: "Invalid plugin state change.",
      invalid_plugin_state: "The desktop plugin state file is invalid.",
      invalid_data_dir: "The plugin data directory is invalid.",
      settings_not_open: "Plugin settings are not open.",
      invalid_settings_action: "Invalid plugin settings action.",
      invalid_settings_schema: "The plugin declared an invalid settings schema.",
      overlay_invalid: "The overlay plugin declaration is invalid.",
      overlay_css_rejected: "The overlay stylesheet contains unsupported or disallowed CSS.",
      overlay_css_read_failed: "Could not read the overlay CSS file.",
      permission_required: "Missing required permission: {permission}.",
      invalid_payload: "The plugin request has invalid parameters.",
      session_import_invalid: "The session data has an invalid format or exceeds the import limits.",
      session_import_failed: "The imported session could not be saved.",
      activate_failed: "The plugin failed to start.",
      unknown_error: "An unexpected plugin error occurred.",
    } satisfies Record<PluginErrorCode, string>,
  },
};

function isErrorCode(value: unknown): value is PluginErrorCode {
  return typeof value === "string" && Object.hasOwn(pluginText.en.errors, value);
}

function extractParams(value: unknown): Record<string, string | number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseErrorPayload(input: unknown): PluginErrorPayload {
  if (input && typeof input === "object" && "code" in input && isErrorCode(input.code)) {
    const params = "params" in input ? extractParams(input.params) : undefined;
    return params ? { code: input.code, params } : { code: input.code };
  }
  const raw = input instanceof Error ? input.message : typeof input === "string" ? input : "";
  const at = raw.indexOf(ERROR_PREFIX);
  if (at >= 0) {
    try {
      const parsed: unknown = JSON.parse(raw.slice(at + ERROR_PREFIX.length));
      if (parsed && typeof parsed === "object" && "code" in parsed && isErrorCode(parsed.code)) {
        const params = "params" in parsed ? extractParams(parsed.params) : undefined;
        return params ? { code: parsed.code, params } : { code: parsed.code };
      }
    } catch {
      /* fall through */
    }
  }
  return { code: "unknown_error" };
}

export function formatPluginError(locale: Locale, input: unknown): string {
  const payload = parseErrorPayload(input);
  const template = pluginText[locale].errors[payload.code] ?? pluginText[locale].errors.unknown_error;
  const params = payload.params;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match: string, key: string) => (Object.hasOwn(params, key) ? String(params[key]) : match));
}

/** Resolve localized plugin manifest `name`/`description` for a BCP-47 locale tag with English fallback. */
export function localizePluginMeta(
  meta: { name: string; description?: string; i18n?: Record<string, { name?: string; description?: string }> },
  localeTag: string,
): { name: string; description?: string } {
  const entries = meta.i18n ? Object.entries(meta.i18n) : [];
  if (!entries.length) return { name: meta.name, description: meta.description };
  const normalized = (localeTag || "en").trim().replaceAll("_", "-").toLowerCase();
  const parts = normalized.split("-");
  const candidates: string[] = [];
  for (let i = parts.length; i >= 1; i--) {
    const c = parts.slice(0, i).join("-");
    if (!candidates.includes(c)) candidates.push(c);
  }
  if (!candidates.includes("en")) candidates.push("en");
  const byKey = new Map(entries.map(([k, v]) => [k.trim().replaceAll("_", "-").toLowerCase(), v]));
  const pick = (field: "name" | "description", fallback?: string) => {
    for (const c of candidates) {
      const val = byKey.get(c)?.[field];
      if (typeof val === "string" && val.trim()) return val;
    }
    for (const [k, v] of byKey) {
      const val = v?.[field];
      if (k.startsWith("en-") && typeof val === "string" && val.trim()) return val;
    }
    return fallback;
  };
  return { name: pick("name", meta.name) ?? meta.name, description: pick("description", meta.description) };
}
