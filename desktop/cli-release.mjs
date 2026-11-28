// Which CLI version a Windows first launch installs, and which npm registries serve it (ADR 0053). The version is the newest
// formal GitHub Release of cgscli, not a registry's `latest` tag: a mirror can lag behind the release for hours.

const RELEASES_API = "https://api.github.com/repos/CicoriOS/cgscli/releases/latest";
/** Redirects to `/releases/tag/<tag>`; not subject to the API's anonymous rate limit. */
const RELEASES_LATEST = "https://github.com/CicoriOS/cgscli/releases/latest";
const TAG = /^v(\d+\.\d+\.\d+-cgs\.[1-9]\d*(?:\.[1-9]\d*)?)$/;
const LOOKUP_TIMEOUT_MS = 10_000;

/** `code` is a `CliSyncErrorCode`: `offline`, `cli_version_unknown` or `cli_version_unavailable`. */
export class CliReleaseError extends Error {
  constructor(code, message, log) {
    super(message);
    this.name = "CliReleaseError";
    this.code = code;
    this.log = log;
  }
}

/** The npm version of a release tag (`v19.2.1-cgs.5.5` → `19.2.1-cgs.5.5`), or undefined for any other tag. */
export function versionFromTag(tag) {
  return TAG.exec(String(tag ?? "").trim())?.[1];
}

async function viaApi(fetch) {
  const response = await fetch(RELEASES_API, {
    headers: { accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`${RELEASES_API}: HTTP ${response.status}`);
  }
  const release = await response.json();
  if (release.draft || release.prerelease) throw new Error(`${RELEASES_API}: not a formal release (${release.tag_name})`);
  return release.tag_name;
}

async function viaRedirect(fetch) {
  const response = await fetch(RELEASES_LATEST, { redirect: "follow", signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  await response.body?.cancel?.().catch(() => {});
  if (!response.ok) throw new Error(`${RELEASES_LATEST}: HTTP ${response.status}`);
  return decodeURIComponent(new URL(response.url).pathname.split("/").pop() ?? "");
}

/**
 * The version of the newest formal (not draft, not prerelease) cgscli GitHub Release. The API answers first; the redirect is
 * the second way to read the same fact, for when the API is rate limited or blocked. Never a guess: no answer is an error.
 */
export async function latestCliVersion({ fetch }) {
  const failures = [];
  for (const read of [viaApi, viaRedirect]) {
    try {
      const tag = await read(fetch);
      const version = versionFromTag(tag);
      if (version) return version;
      failures.push(`${read.name}: unexpected tag ${JSON.stringify(tag)}`);
    } catch (error) {
      failures.push(`${read.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const log = failures.join("\n");
  // Every failure is a transport one when no source produced even a wrong answer.
  const unreachable = failures.every((line) => /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timed out|aborted|network/i.test(line));
  throw new CliReleaseError(
    unreachable ? "offline" : "cli_version_unknown",
    "Could not determine the newest CGS CLI release from GitHub.",
    log,
  );
}

/**
 * The registries that have `@cicori/cgs@<version>`, fastest first. A registry without it is out of the race even when its
 * `latest` tag is fine; one that has it is usable even when its `latest` is stale. No registry has it: an error, never an older
 * version.
 */
export async function registriesWithCli({ racer, registries, version }) {
  const serving = await racer.available(registries, (registry) => `${registry}/@cicori%2Fcgs/${version}`);
  if (serving.length === 0) {
    throw new CliReleaseError(
      "cli_version_unavailable",
      `No npm registry has @cicori/cgs@${version} yet.`,
      `checked: ${registries.join(", ")}`,
    );
  }
  return serving;
}
