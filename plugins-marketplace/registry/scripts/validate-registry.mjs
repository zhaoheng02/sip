#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const registryPath = path.join(__dirname, "../registry.json");
const checkLocal = process.argv.includes("--local");

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const BANNED_CODE_PATTERNS = [
  { name: "eval(", re: /\beval\s*\(/ },
  { name: "new Function", re: /\bnew\s+Function\b/ },
  { name: "dynamic import()", re: /\bimport\s*\(/ },
  { name: "require()", re: /\brequire\s*\(/ },
  { name: "process.*", re: /\bprocess\./ },
  { name: "child_process", re: /\bchild_process\b/ },
];

const UNPINNED_REF_RE = /\/(refs\/heads\/)?(main|master|HEAD)\//i;

const ALLOWED_CAPABILITIES = new Set([
  "exporter",
  "catalog",
  "feed",
  "importer",
  "sync",
  "comic",
  "translator",
  "assistant_tool",
  "hook",
]);

const ALLOWED_CATEGORIES = new Set([
  "export",
  "catalog",
  "feed",
  "import",
  "sync",
  "comic",
  "translate",
  "assistant",
  "automation",
]);

const ALLOWED_HOOK_EVENTS = new Set([
  "onArticleIngest",
  "onHighlightCreated",
  "onArticleRead",
  "onBookImported",
]);

function isValidHttpsUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function validateOptionalV22Fields(obj, prefix, targetErrors) {
  if (obj.protocolVersion !== undefined) {
    if (typeof obj.protocolVersion !== "string" || !obj.protocolVersion.trim()) {
      targetErrors.push(`${prefix} protocolVersion must be a non-empty string`);
    }
  }
  if (obj.minSipVersion !== undefined) {
    if (typeof obj.minSipVersion !== "string" || !obj.minSipVersion.trim()) {
      targetErrors.push(`${prefix} minSipVersion must be a non-empty string`);
    }
  }
  if (obj.fundingUrl !== undefined && obj.fundingUrl !== null && String(obj.fundingUrl).trim() !== "") {
    if (!isValidHttpsUrl(String(obj.fundingUrl))) {
      targetErrors.push(`${prefix} fundingUrl must be a valid HTTPS URL without credentials`);
    }
  }
  if (obj.hookEvents !== undefined) {
    if (!Array.isArray(obj.hookEvents)) {
      targetErrors.push(`${prefix} hookEvents must be an array`);
    } else {
      for (const ev of obj.hookEvents) {
        if (!ALLOWED_HOOK_EVENTS.has(ev)) {
          targetErrors.push(`${prefix} unknown hookEvent: ${ev}`);
        }
      }
    }
  }
}

function sha256Bundle(manifestJson, scriptJs) {
  const hash = crypto.createHash("sha256");
  hash.update(manifestJson);
  if (scriptJs !== null && scriptJs !== undefined) {
    hash.update("\n---\n");
    hash.update(scriptJs);
  }
  return hash.digest("hex");
}

const raw = fs.readFileSync(registryPath, "utf8");
const doc = JSON.parse(raw);
const errors = [];

if (doc.schemaVersion !== 2) {
  errors.push(`schemaVersion must be 2, got ${doc.schemaVersion}`);
}
if (!Array.isArray(doc.plugins) || doc.plugins.length === 0) {
  errors.push("plugins array must be non-empty");
}

const seenIds = new Set();
for (const entry of doc.plugins || []) {
  const prefix = `[${entry.id || "unknown"}]`;
  if (!ID_RE.test(entry.id || "")) errors.push(`${prefix} invalid id`);
  if (seenIds.has(entry.id)) errors.push(`${prefix} duplicate id`);
  seenIds.add(entry.id);

  for (const field of ["name", "version", "author", "category", "runtime", "manifestUrl", "sha256"]) {
    if (!entry[field] || String(entry[field]).trim() === "") {
      errors.push(`${prefix} missing required field: ${field}`);
    }
  }
  if (!SHA_RE.test(entry.sha256 || "")) {
    errors.push(`${prefix} sha256 must be 64 lowercase hex chars`);
  }
  for (const urlField of ["manifestUrl", "scriptUrl"]) {
    const val = entry[urlField];
    if (!val) continue;
    if (!/^https:\/\//i.test(val)) errors.push(`${prefix} ${urlField} must use HTTPS`);
    if (UNPINNED_REF_RE.test(val)) errors.push(`${prefix} ${urlField} must not point to floating branch main/master/HEAD`);
  }
  if (entry.category && !ALLOWED_CATEGORIES.has(entry.category)) {
    errors.push(`${prefix} unknown category: ${entry.category}`);
  }
  if (!Array.isArray(entry.capabilities) || entry.capabilities.length === 0) {
    errors.push(`${prefix} capabilities must be a non-empty array`);
  } else {
    for (const cap of entry.capabilities) {
      if (!ALLOWED_CAPABILITIES.has(cap)) {
        errors.push(`${prefix} unknown capability: ${cap}`);
      }
    }
  }
  validateOptionalV22Fields(entry, prefix, errors);
  if (!entry.permissions || typeof entry.permissions !== "object") {
    errors.push(`${prefix} missing permissions object`);
  }

  if (checkLocal && entry.localPath) {
    const pluginDir = path.join(repoRoot, entry.localPath);
    const manifestPath = path.join(pluginDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      errors.push(`${prefix} localPath manifest missing: ${manifestPath}`);
      continue;
    }
    const manifestRaw = fs.readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(manifestRaw);
    if (manifest.id !== entry.id) errors.push(`${prefix} manifest.id mismatch`);
    if (manifest.schemaVersion !== 2) errors.push(`${prefix} manifest.schemaVersion must be 2`);
    if (manifest.category && !ALLOWED_CATEGORIES.has(manifest.category)) {
      errors.push(`${prefix} manifest unknown category: ${manifest.category}`);
    }
    if (Array.isArray(manifest.capabilities)) {
      for (const cap of manifest.capabilities) {
        if (!ALLOWED_CAPABILITIES.has(cap)) {
          errors.push(`${prefix} manifest unknown capability: ${cap}`);
        }
      }
    }
    validateOptionalV22Fields(manifest, `${prefix} manifest`, errors);
    let scriptRaw = null;
    if (manifest.runtime === "js-sandbox") {
      const entryFile = path.join(pluginDir, manifest.entry || "main.js");
      if (!fs.existsSync(entryFile)) {
        errors.push(`${prefix} entry script missing: ${entryFile}`);
        continue;
      }
      scriptRaw = fs.readFileSync(entryFile, "utf8");
      if (Buffer.byteLength(scriptRaw, "utf8") > 512 * 1024) {
        errors.push(`${prefix} script exceeds 512 KB`);
      }
      for (const pat of BANNED_CODE_PATTERNS) {
        if (pat.re.test(scriptRaw)) {
          errors.push(`${prefix} banned pattern detected in script: ${pat.name}`);
        }
      }
    }
    const computed = sha256Bundle(manifestRaw, scriptRaw);
    if (computed !== entry.sha256) {
      errors.push(`${prefix} sha256 mismatch: expected ${entry.sha256}, computed ${computed}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`Registry validation failed (${errors.length} error(s)):`);
  for (const err of errors) console.error("  - " + err);
  process.exit(1);
}

console.log(`Registry valid: ${doc.plugins.length} plugin(s) checked${checkLocal ? " (with local SHA-256 & static scan)" : ""}.`);
