import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// One source, two products (ADR 0032): `vite build` -> web dist; `vite build --mode connect` -> remote `/connect` SPA.
// Public assets copied by Vite keep their source mode; ensure built dist trees stay world-readable (0755/0644)
// so packaged containers, AppImages, and reverse proxies never serve 403/404 for cgs-logo.svg.
function normalizeOutputPermissions(outDir: string) {
  return {
    name: "normalize-output-permissions",
    closeBundle() {
      const root = path.resolve(import.meta.dirname, outDir);
      const walk = (dir: string): void => {
        if (!fs.existsSync(dir)) return;
        fs.chmodSync(dir, 0o755);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) {
            const mode = fs.statSync(full).mode & 0o777;
            fs.chmodSync(full, mode & 0o100 ? 0o755 : 0o644);
          }
        }
      };
      walk(root);
    },
  };
}

export default defineConfig(({ mode }) => {
  const outDir = mode === "connect" ? "dist-connect" : "dist";
  const desktopPluginAliases = mode === "desktop" ? [] : [
    { find: "../../desktop/plugins-i18n", replacement: path.resolve(__dirname, "src/desktop/plugin-stub.ts") },
    { find: "../../desktop/settings/PluginsPanel", replacement: path.resolve(__dirname, "src/desktop/plugin-stub.ts") },
  ];
  return {
    plugins: [react(), normalizeOutputPermissions(outDir)],
    // The connect wire library is shared with the cgscli daemon: one source, in the sibling checkout (ADR 0036).
    // CI has no sibling directory; it checks cgscli out inside the workspace and names it in CGSCLI_DIR.
    resolve: { alias: [
      { find: "@cgs/wire", replacement: path.resolve(__dirname, process.env.CGSCLI_DIR ?? "../cgscli", "packages/connect/src/remote/wire/index.ts") },
      ...desktopPluginAliases,
    ] },
    base: mode === "connect" ? "/connect/" : "/",
    root: ".",
    // `vendor/` holds sources of the old ompweb; scanning it for imports only produces errors.
    optimizeDeps: { entries: ["index.html", "index-connect.html"] },
    build: mode === "connect"
      ? { outDir, emptyOutDir: true, rollupOptions: { input: "index-connect.html" } }
      // The preview window is its own light entry (ADR 0071); the connect SPA never builds or ships it.
      : { outDir, rollupOptions: { input: { index: "index.html", preview: "preview.html" } } },
    server: { proxy: { "/cgi/relay": { target: "ws://127.0.0.1:18787", ws: true }, "/cgi": "http://127.0.0.1:18787", "/ws": { target: "ws://127.0.0.1:18787", ws: true } } },
    test: { environment: "node", include: ["test/**/*.test.ts", "test/**/*.test.tsx", "test/**/*.test.mjs", "src/**/*.test.ts"] },
  };
});
