import type { WorkspaceApi } from "../core/types";

type Request = (path: string, body: unknown, mutates: boolean) => Promise<unknown>;

export function remoteWorkspace(request: Request): WorkspaceApi {
  async function call<T>(cwd: string, operation: keyof WorkspaceApi | "revision", args: unknown[], write = false): Promise<T> {
    const result = await request("/api/workspace", { cwd, operation, args }, write);
    return (result ?? undefined) as T;
  }
  return {
    list: (cwd, dir) => call(cwd, "list", [dir]),
    read: (cwd, path) => call(cwd, "read", [path]),
    gitStatus: cwd => call(cwd, "gitStatus", []),
    gitDiff: (cwd, path, target) => call(cwd, "gitDiff", [path, target]),
    gitStage: (cwd, paths) => call(cwd, "gitStage", [paths], true),
    gitUnstage: (cwd, paths) => call(cwd, "gitUnstage", [paths], true),
    gitDiscard: (cwd, paths) => call(cwd, "gitDiscard", [paths], true),
    gitCommit: (cwd, message) => call(cwd, "gitCommit", [message], true),
    gitFetch: cwd => call(cwd, "gitFetch", [], true),
    gitPull: cwd => call(cwd, "gitPull", [], true),
    gitPush: cwd => call(cwd, "gitPush", [], true),
    gitBranches: cwd => call(cwd, "gitBranches", []),
    gitCheckout: (cwd, branch, create = false) => call(cwd, "gitCheckout", [branch, create], true),
    gitLog: (cwd, limit) => call(cwd, "gitLog", [limit]),
    gitCommitFiles: (cwd, hash) => call(cwd, "gitCommitFiles", [hash]),
    watch(cwd, listener) {
      let previous: number | undefined;
      let stopped = false;
      let timer: ReturnType<typeof setTimeout>;
      async function poll() {
        try {
          const revision = await call<number>(cwd, "revision", []);
          if (!stopped && previous !== undefined && revision !== previous) listener();
          previous = revision;
        } catch {
          // A disconnected mux rejects the probe. Only retry this read, never a write.
        }
        if (!stopped) timer = setTimeout(poll, 2000);
      }
      void poll();
      return () => { stopped = true; clearTimeout(timer); };
    },
  };
}
