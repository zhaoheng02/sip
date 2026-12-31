#!/usr/bin/env node
/**
 * Zero-dependency single-file builder for plugins-marketplace/web/dist.
 * Inlines CSS, JS, fresh official bootstrap registry JSON, and a tiny 72px WebP logo
 * into dist/index.html so the first screen loads in 1 HTTP request with zero blockers.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(webDir, "dist");
const registryPath = path.resolve(webDir, "../registry/registry.json");

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\r?\n/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s*([{};,])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, "<\\/script");
}

function buildLogoDataUri() {
  const pngPath = path.join(webDir, "sip-logo.png");
  const webpPath = path.join(os.tmpdir(), `sip-logo-${process.pid}.webp`);
  const cwebpBin = fs.existsSync("/opt/homebrew/bin/cwebp") ? "/opt/homebrew/bin/cwebp" : "cwebp";
  try {
    execFileSync(cwebpBin, ["-q", "82", "-resize", "72", "72", pngPath, "-o", webpPath], {
      stdio: "ignore",
    });
    const buf = fs.readFileSync(webpPath);
    fs.unlinkSync(webpPath);
    return `data:image/webp;base64,${buf.toString("base64")}`;
  } catch {
    try { fs.unlinkSync(webpPath); } catch { /* ignore */ }
    const buf = fs.readFileSync(pngPath);
    return `data:image/png;base64,${buf.toString("base64")}`;
  }
}

fs.mkdirSync(distDir, { recursive: true });

let html = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
const rawCss = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");
const rawJs = fs.readFileSync(path.join(webDir, "app.js"), "utf8");
const regDoc = JSON.parse(fs.readFileSync(registryPath, "utf8"));
const compactPlugins = JSON.stringify({
  plugins: (regDoc.plugins ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    tagline: p.tagline,
    description: p.description,
    version: p.version,
    author: p.author,
    repository: p.repository,
    homepage: p.homepage,
    license: p.license,
    category: p.category,
    runtime: p.runtime,
    capabilities: p.capabilities,
    exportTargets: p.exportTargets,
    mobileCompatible: p.mobileCompatible,
    permissions: p.permissions,
    manifestUrl: p.manifestUrl,
    scriptUrl: p.scriptUrl,
    sha256: p.sha256,
    updatedAt: p.updatedAt,
    tags: p.tags,
    officialStarter: p.officialStarter,
    protocolVersion: p.protocolVersion,
    minSipVersion: p.minSipVersion,
    fundingUrl: p.fundingUrl,
    hookEvents: p.hookEvents,
  })),
}).replace(/<\/script/gi, "<\\/script");

const minCss = minifyCss(rawCss);
const logoDataUri = buildLogoDataUri();

// 1. Inline minified CSS
html = html.replace(
  /<link\s+rel="stylesheet"\s+href="styles\.css(?:\?[^"]*)?"\s*\/?>/i,
  () => `<style>${minCss}</style>`
);

// 2. Remove async Google/LXGW font link from <head> (app.js loads LXGW WenKai post-load on idle)
html = html.replace(
  /\s*<link\s+rel="stylesheet"\s+href="https:\/\/fontsapi\.zeoseven\.com\/[^"]*"[^>]*>/i,
  ""
);

// 3. Inline tiny 72x72 WebP logo in header
html = html.replace(
  /(<img\s+[^>]*src=")sip-logo\.png(?:\?[^"]*)?(")/i,
  (_m, pre, post) => `${pre}${logoDataUri}${post}`
);

// 4. Refresh embedded bootstrap registry JSON
html = html.replace(
  /<script\s+id="bootstrap-registry"\s+type="application\/json">[\s\S]*?<\/script>/i,
  () => `<script id="bootstrap-registry" type="application/json">${compactPlugins}</script>`
);

// 5. Remove <script src="app.js" defer> from <head> and inline right before </body>
html = html.replace(
  /\s*<script\s+src="app\.js(?:\?[^"]*)?"\s+defer\s*><\/script>/i,
  ""
);
html = html.replace(
  /<\/body>/i,
  () => `  <script>${escapeInlineScript(rawJs)}</script>\n</body>`
);

fs.writeFileSync(path.join(distDir, "index.html"), html, "utf8");
fs.copyFileSync(path.join(webDir, "_headers"), path.join(distDir, "_headers"));
fs.copyFileSync(path.join(webDir, "sip-logo.png"), path.join(distDir, "sip-logo.png"));
fs.writeFileSync(path.join(distDir, "styles.css"), minCss, "utf8");
fs.writeFileSync(path.join(distDir, "app.js"), rawJs, "utf8");

console.log(`Built ${path.relative(process.cwd(), distDir)}/index.html (${Buffer.byteLength(html)} B raw, logo URI ${logoDataUri.length} chars)`);
