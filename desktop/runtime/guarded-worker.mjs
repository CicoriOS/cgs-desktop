import { pathToFileURL } from "node:url";

// Run in the selected CLI, before importing its sidecar or daemon-control. Old CLIs must not connect automatically.
export async function main(host) {
  const [mode, file, ...argv] = host.argv;
  if (typeof host.desktopDaemonClient !== "function" || typeof host.probeDaemon !== "function") {
    if (mode !== "sidecar") throw new Error("daemon_guard_required");
    process.stdout.write('{"type":"hello","error":"daemon_guard_required"}\n');
    return;
  }
  const worker = await import(pathToFileURL(file).href);
  // Neither worker may accidentally use P19's automatically upgrading client.
  await worker.main({ ...host, argv, daemonClient: undefined });
}
