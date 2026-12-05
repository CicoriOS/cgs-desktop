// Structured cross-process error codes for desktop plugins (ADR 0074).
// Business logic passes only stable error codes and scalar parameters; presentation layers translate them.
export const PLUGIN_ERROR_PREFIX = "cgs-plugin-error:";

export class PluginError extends Error {
  constructor(code, params = {}, options) {
    super(code, options);
    this.name = "PluginError";
    this.code = code;
    this.params = sanitizeParams(params);
  }
}

export function pluginError(code, params = {}, options) {
  return new PluginError(code, params, options);
}

function sanitizeParams(params) {
  const out = {};
  if (!params || typeof params !== "object") return out;
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string") out[key] = value.slice(0, 256);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

const KNOWN_CODES = new Set([
  "ipc_main_window_required",
  "ipc_app_page_required",
  "install_in_progress",
  "no_pending_install",
  "cannot_uninstall",
  "invalid_source",
  "unsafe_source",
  "invalid_manifest",
  "conflict",
  "install_failed",
  "commit_failed",
  "cancelled",
  "unknown_token",
  "chromium_sandbox_required",
  "bubblewrap_required",
  "sandbox_unsupported_platform",
  "sandbox_probe_failed",
  "bun_not_found",
  "host_not_running",
  "host_exited",
  "host_timeout",
  "plugin_disabled",
  "plugin_inactive",
  "invalid_plugin_change",
  "invalid_plugin_state",
  "invalid_data_dir",
  "settings_not_open",
  "invalid_settings_action",
  "invalid_settings_schema",
  "overlay_invalid",
  "overlay_css_rejected",
  "overlay_css_read_failed",
  "permission_required",
  "invalid_payload",
  "session_import_invalid",
  "session_import_failed",
  "activate_failed",
  "unknown_error",
]);

export function toPluginError(error) {
  if (error && typeof error === "object" && typeof error.code === "string" && KNOWN_CODES.has(error.code)) {
    const params = sanitizeParams(error.params);
    if (error.code === "conflict" && typeof error.pluginId === "string") params.id = error.pluginId;
    return Object.keys(params).length ? { code: error.code, params } : { code: error.code };
  }
  if (error?.name === "AbortError") return { code: "cancelled" };
  const raw = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "";
  const marker = raw.indexOf(PLUGIN_ERROR_PREFIX);
  if (marker >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(marker + PLUGIN_ERROR_PREFIX.length));
      if (parsed && typeof parsed.code === "string" && KNOWN_CODES.has(parsed.code)) {
        const params = sanitizeParams(parsed.params);
        return Object.keys(params).length ? { code: parsed.code, params } : { code: parsed.code };
      }
    } catch {
      /* fall through to heuristics */
    }
  }
  if (/^Plugin is disabled$/i.test(raw)) return { code: "plugin_disabled" };
  if (/^Plugin is inactive$/i.test(raw)) return { code: "plugin_inactive" };
  if (/^Plugin settings are not open$/i.test(raw)) return { code: "settings_not_open" };
  if (/^Invalid plugin settings action$/i.test(raw)) return { code: "invalid_settings_action" };
  if (/plugin settings/i.test(raw)) return { code: "invalid_settings_schema" };
  if (/timed out/i.test(raw)) return { code: "host_timeout" };
  if (/exited/i.test(raw)) return { code: "host_exited" };
  if (/activate/i.test(raw)) return { code: "activate_failed" };
  return { code: "unknown_error" };
}

export function encodePluginError(error) {
  return `${PLUGIN_ERROR_PREFIX}${JSON.stringify(toPluginError(error))}`;
}
