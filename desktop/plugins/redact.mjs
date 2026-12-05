// Strict redaction and bounded truncation for `session:content` (ADR 0074 §4B, ADR 0077 §2).
// Never forwards raw conversation text, code blocks, credentials, tokens, emails, URLs, paths, or tool arguments.
export const MAX_CONTENT_SUMMARY_CHARS = 160;

const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const INLINE_CODE = /`[^`\n]+`/g;
const AUTH_SCHEME = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN = /\b(?:cgc_|cgr_|sk-|pk_|rk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})[A-Za-z0-9._~+/=-]*/g;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b/g;
const SECRET_ASSIGNMENT = /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret(?:[_-]?key)?|password|passwd|pwd|cookie|session[_-]?id|private[_-]?key)\b\s*[:=]\s*[^\s,;]+/gi;
const OPAQUE_TOKEN = /\b(?=[A-Za-z0-9_/+=-]{24,}\b)(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_/+=-]{24,}\b|\b[0-9a-fA-F]{32,}\b/g;
const URL_PATTERN = /\b(?:https?|wss?|ftp|file|ssh):\/\/[^\s<>()"']+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\[^\s"'`<>|]+/g;
const TILDE_PATH = /~\/[^\s"'`<>|]+/g;
const UNIX_PATH = /(?:^|(?<=[\s(\[{"',:]))\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LONG_DIGITS = /\b\d[\d-]{7,}\d\b/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export function redactContentSummary(raw, maxChars = MAX_CONTENT_SUMMARY_CHARS) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let text = raw
    .replace(PEM_BLOCK, " [redacted] ")
    .replace(FENCED_CODE, " [code] ")
    .replace(INLINE_CODE, " [code] ")
    .replace(AUTH_SCHEME, " [redacted] ")
    .replace(KNOWN_TOKEN, " [redacted] ")
    .replace(JWT_TOKEN, " [redacted] ")
    .replace(SECRET_ASSIGNMENT, " [redacted] ")
    .replace(URL_PATTERN, " [url] ")
    .replace(EMAIL_PATTERN, " [email] ")
    .replace(WINDOWS_PATH, " [path] ")
    .replace(TILDE_PATH, " [path] ")
    .replace(UNIX_PATH, " [path] ")
    .replace(OPAQUE_TOKEN, " [redacted] ")
    .replace(IPV4_PATTERN, " [redacted] ")
    .replace(LONG_DIGITS, " [redacted] ")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();

  text = text
    .replace(/(?:\[redacted\]\s*){2,}/g, "[redacted] ")
    .replace(/(?:\[code\]\s*){2,}/g, "[code] ")
    .trim();

  if (!text) return "";
  const chars = Array.from(text);
  const limit = Math.max(1, Math.min(maxChars, MAX_CONTENT_SUMMARY_CHARS));
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}
