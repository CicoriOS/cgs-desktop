# Windows plugin sandbox launcher

From a Windows checkout, run `node scripts/build-win-sandbox.mjs`. The build uses
local x64 MSVC or Clang with the Windows SDK and produces
`build/win-sandbox/cgs-plugin-sandbox.exe`. Do not check in that executable.

The trusted plugin host invokes the helper without a shell, with
`windowsHide: true` and redirected stdin/stdout/stderr:

```text
cgs-plugin-sandbox.exe <app-container-name> <bun.exe> <runtimeDir> <plugin.root> <dataDir> -- <bun args...>
```

- Use a stable name per plugin and installation, e.g. `cgs.plugin.` followed
  by the first 48 lowercase hex characters of a SHA-256 hash of the canonical
  `dataDir`. Do not reuse a name for two plugins or for the isolation probe.
- Pass canonical absolute NTFS paths. Directories must already exist, and the
  data directory must not overlap a read-only target. Symlinks, junctions and
  hard-linked files are rejected. Installation locations where the desktop
  account cannot update the target ACLs are not supported; never elevate or
  grant access to a parent directory to make them work.
- Bun starts in `plugin.root` and sees only the explicitly constructed
  environment. `HOME`, `USERPROFILE`, `TEMP` and `TMP` point at `dataDir`.
  Pass `--no-env-file` and the absolute path to the trusted plugin entrypoint
  as Bun arguments.
- The launcher preserves unrelated DACL entries and grants access only to the
  selected AppContainer SID. The profile and its narrow ACL additions persist
  for reuse. Windows itself provides the AppContainer's private profile and
  any OS resources exposed to least-privilege AppContainers.
- The parent and Bun are held by process handles; the launcher exits with
  Bun's status or `125` for launch failure. The job is assigned at process
  creation and closed on parent exit, launcher termination, or normal exit.
  Only the three stdio handles are passed through.

Launch success is not the isolation probe: the broker must still independently
verify out-of-scope read/write, network and child-process denial before allowing
third-party plugins. A launch error must never cause unsandboxed execution.
