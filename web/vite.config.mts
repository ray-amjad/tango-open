import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { defineConfig, type Plugin } from "vite";

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const api = `http://localhost:${process.env.API_PORT ?? 8788}`;

/** Builds web/sw.js to /sw.js with this build's own file list. TANGO_SW=off builds the one that removes itself. */
const serviceWorker = (): Plugin => ({
  name: "tango-sw",
  apply: "build",
  generateBundle(_, bundle) {
    const files = [...Object.keys(bundle).filter((f) => /^assets\/.*\.(js|css)$/.test(f)).map((f) => `/${f}`).sort(), "/apple-touch-icon.png", "/icon.svg", "/manifest.webmanifest"];
    // What index.html itself loads: the version, and the worker's check that the page it keeps is its own.
    const own = Object.values(bundle).filter((f) => f.fileName.endsWith(".css") || (f.type === "chunk" && f.isEntry)).map((f) => `/${f.fileName}`).sort();
    // The page's own text and headers count too: a build that changes only those must reach the phone as well.
    const source = readFileSync(at("./sw.js"), "utf8")
      .replace("__FILES__", JSON.stringify(files))
      .replace("__PAGE__", JSON.stringify(own))
      .replace("__OFF__", String(process.env.TANGO_SW === "off"))
      .replace("__HASH__", JSON.stringify(createHash("sha256").update(files.join()).update(readFileSync(at("./index.html"))).update(readFileSync(at("./public/_headers"))).digest("hex").slice(0, 12)));
    this.emitFile({ type: "asset", fileName: "sw.js", source });
  },
});

// The SPA: web/ → dist/, served by Workers static assets (wrangler.jsonc "assets"); /api and /m go to the Worker.
export default defineConfig({
  root: at("."),
  plugins: [preact(), serviceWorker()],
  resolve: { alias: { "@": at("../src") } },
  build: { outDir: at("../dist"), emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
  server: { port: 5173, strictPort: true, proxy: { "/api": api, "/m": api } },
});
