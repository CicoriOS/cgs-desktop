import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "desktop", "plugins", "win-sandbox");
const output = path.join(root, "build", "win-sandbox");

function windowsSdkEnvironment(env) {
  if (env.WindowsSdkDir && env.VCToolsInstallDir && (!env.VSCMD_ARG_TGT_ARCH || env.VSCMD_ARG_TGT_ARCH === "x64")) return env;
  const vswhere = path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) return env;
  const install = execFileSync(vswhere, [
    "-utf8", "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath",
  ], { encoding: "utf8", windowsHide: true }).trim();
  if (!install) return env;
  const setup = path.join(install, "Common7", "Tools", "VsDevCmd.bat");
  // cmd is only needed to read the trusted VS installation's build environment,
  // not to run the compiler or handle checkout paths.
  const variables = execFileSync(env.ComSpec ?? "cmd.exe", [
    "/d", "/u", "/s", "/c", `""${setup}" -no_logo -arch=x64 -host_arch=x64 >nul && set"`,
  ], { encoding: "utf16le", windowsHide: true, windowsVerbatimArguments: true });
  return Object.fromEntries(variables.split(/\r?\n/).flatMap((line) => {
    const equal = line.indexOf("=");
    return equal > 0 ? [[line.slice(0, equal), line.slice(equal + 1)]] : [];
  }));
}

function main() {
  if (process.platform !== "win32") throw new Error("The Windows plugin sandbox must be compiled on Windows with a Windows SDK.");
  const env = windowsSdkEnvironment(process.env);
  mkdirSync(output, { recursive: true });
  const work = mkdtempSync(path.join(output, "compile-"));
  try {
    const exe = path.join(work, "cgs-plugin-sandbox.exe");
    const args = [
      "/nologo", "/TC", "/std:c11", "/W4", "/WX", "/O2", "/MT", "/utf-8",
      "/DUNICODE", "/D_UNICODE", "/DWIN32_LEAN_AND_MEAN", "/D_WIN32_WINNT=0x0A00",
      path.join(source, "main.c"), path.join(source, "files.c"),
      "/link", "/SUBSYSTEM:WINDOWS", "/MACHINE:X64", `/OUT:${exe}`,
      "kernel32.lib", "advapi32.lib", "shell32.lib", "userenv.lib",
    ];
    for (const [command, prefix] of [["cl.exe", []], ["clang-cl.exe", []], ["clang.exe", ["--driver-mode=cl"]]]) {
      const result = spawnSync(command, [...prefix, ...args], { cwd: work, env, stdio: "inherit", windowsHide: true });
      if (result.error?.code === "ENOENT") continue;
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`${command} could not compile the sandbox (${result.signal ?? result.status}).`);
      const destination = path.join(output, path.basename(exe));
      renameSync(exe, destination);
      console.log(`Built ${path.relative(root, destination)} with ${command}`);
      return;
    }
    throw new Error("Install the Visual Studio C++ Build Tools and Windows SDK (MSVC cl or clang-cl).");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`build-win-sandbox: ${error.message}`);
  process.exitCode = 1;
}
