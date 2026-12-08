import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import builder from "electron-builder";
import { validatePlugin } from "../desktop/plugins/files.mjs";

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error("The Whale Musume test AppImage must be built with Linux x64 Bun.");
}

const root = fileURLToPath(new URL("../", import.meta.url));
const source = process.env.CGS_WHALE_DIR ? path.resolve(process.env.CGS_WHALE_DIR) : path.resolve(root, "../cgs-whale-musume");
const baseUrl = "https://ai.cicori.com";
const bun = await fs.realpath(process.execPath);
const staging = await fs.mkdtemp(path.join(os.tmpdir(), "cgs-whale-appimage-"));
const plugin = path.join(staging, "whale-musume");
const command = { cwd: root, stdio: "inherit" };

try {
  await fs.mkdir(plugin);
  await Promise.all([
    fs.copyFile(path.join(source, "cgs-plugin.json"), path.join(plugin, "cgs-plugin.json")),
    fs.copyFile(path.join(source, "LICENSE"), path.join(plugin, "LICENSE")),
    fs.cp(path.join(source, "assets"), path.join(plugin, "assets"), { recursive: true }),
  ]);
  execFileSync(bun, ["build", path.join(source, "src/index.ts"), "--outfile", path.join(plugin, "dist/index.mjs"), "--target", "bun", "--format", "esm"], command);
  await validatePlugin(plugin, "whale-musume");

  const license = path.join(staging, "BUN-LICENSE.md");
  const bunRef = `bun-v${Bun.version}`;
  const response = await fetch(`https://api.github.com/repos/oven-sh/bun/contents/LICENSE.md?ref=${bunRef}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Bun license download failed: HTTP ${response.status}`);
  const { content, encoding } = await response.json();
  if (encoding !== "base64" || !content) throw new Error("Bun license is missing");
  await fs.writeFile(license, Buffer.concat([
    Buffer.from(`Source: https://github.com/oven-sh/bun/tree/${bunRef}\n\n`),
    Buffer.from(content, "base64"),
  ]));

  execFileSync(bun, ["--bun", "run", "build:desktop"], { ...command, env: { ...process.env, VITE_CGS_BASE_URL: baseUrl } });
  await builder.build({
    projectDir: root,
    targets: builder.Platform.LINUX.createTarget("AppImage", builder.Arch.x64),
    publish: "never",
    config: {
      directories: { output: "dist-desktop/whale" },
      // Omit extraMetadata.cgsBaseUrl so cgsconnect uses dynamic /cgi/domains discovery & Cloudflare preferred IP.
      linux: {
        artifactName: "CGS-Desktop-Whale-${version}-${arch}.${ext}",
        extraResources: [
          { from: bun, to: "tools/bun" },
          { from: license, to: "tools/BUN-LICENSE.md" },
          { from: plugin, to: "app.asar.unpacked/desktop/plugins/bundled/whale-musume" },
        ],
      },
    },
  });
} finally {
  await fs.rm(staging, { recursive: true, force: true });
}
