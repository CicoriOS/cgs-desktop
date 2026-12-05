import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../run-process.mjs";
import { pluginError } from "./errors.mjs";

const BWRAP = "/usr/bin/bwrap";
const BUN = "/cgs/bun";
const FILES = ["host.mjs", "errors.mjs", "files.mjs", "locale.mjs", "protocol.mjs", "rpc-child.mjs", "plugin-context.mjs", "settings-schema.mjs"];
const ISOLATION_PROBE = `
import { existsSync, readFileSync, readlinkSync } from "node:fs";
for (const kind of ["mnt", "net", "pid", "user"]) {
  if (readlinkSync("/proc/self/ns/" + kind) === process.argv.pop()) throw new Error("Shared namespace: " + kind);
}
const status = readFileSync("/proc/self/status", "utf8");
if (existsSync("/etc/passwd") || !/^CapEff:\\s+0+$/m.test(status) || process.env.HOME !== "/data" ||
    process.env.PWD !== "/" || Object.keys(process.env).some((key) => !["PATH", "HOME", "TMPDIR", "PWD"].includes(key))) {
  throw new Error("Sandbox exposed host files, environment or capabilities");
}
console.log("cgs-plugin-isolated");
`;

async function bubblewrapArgs(bun) {
  if (process.platform !== "linux") throw pluginError("sandbox_unsupported_platform");
  if (!fs.existsSync(BWRAP)) throw pluginError("bubblewrap_required");
  const result = await runProcess({ command: "/usr/bin/ldd", args: [bun], timeoutMs: 2_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } });
  if (result.code !== 0 || result.stdout.includes("not found")) throw pluginError("sandbox_probe_failed");
  const libraries = result.stdout.split("\n").map((line) => /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s+\(0x[0-9a-f]+\)/.exec(line)?.[1]).filter(Boolean);
  if (!libraries.some((file) => /\/ld[^/]*\.so/.test(file))) throw pluginError("sandbox_probe_failed");
  const args = [
    "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
    "--cap-drop", "ALL", "--clearenv", "--setenv", "PATH", "/cgs", "--setenv", "HOME", "/data",
    "--setenv", "TMPDIR", "/tmp", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", fs.realpathSync(bun), BUN,
  ];
  for (const file of libraries) args.push("--ro-bind", file, file);
  return args;
}

/** Verify that this specific runtime can really start in the constrained namespaces. No unsandboxed fallback. */
export function createPluginSandbox(runtimeDir, resolveBun) {
  let cached;
  async function check() {
    const bun = resolveBun();
    if (!bun) throw pluginError("bun_not_found");
    if (cached?.bun === bun) return cached.args;
    const args = await bubblewrapArgs(bun);
    const namespaces = ["user", "pid", "net", "mnt"].map((kind) => fs.readlinkSync(`/proc/self/ns/${kind}`));
    const probe = await runProcess({ command: BWRAP, args: [...args, "--chdir", "/", "--", BUN, "--no-env-file", "-e", ISOLATION_PROBE, "--", ...namespaces], timeoutMs: 3_000 });
    if (probe.code !== 0 || probe.stdout.trim() !== "cgs-plugin-isolated") {
      throw pluginError("sandbox_probe_failed");
    }
    cached = { bun, args };
    return args;
  }
  return {
    check,
    async command(plugin, dataDir, idleMs) {
      const args = [...await check()];
      for (const name of FILES) args.push("--ro-bind", path.join(runtimeDir, name), `/cgs/${name}`);
      args.push("--ro-bind", plugin.root, "/bundle", "--bind", dataDir, "/data", "--chdir", "/bundle");
      args.push("--", BUN, "--no-env-file", "/cgs/host.mjs", String(idleMs), "--sandboxed");
      return { command: BWRAP, args, entry: `/bundle/${path.relative(plugin.root, plugin.entry).split(path.sep).join("/")}` };
    },
  };
}
