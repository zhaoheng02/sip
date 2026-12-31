// Official reference sip-plugin/v2 exporter for Obsidian / local Markdown vaults.
// Zero network access. File writes are strictly jailed to the user-picked directory.

function trim(val) {
  return String(val == null ? "" : val).trim();
}

function stripColorTag(note) {
  return trim(note).replace(/^\s*\[color:[^\]]+\]\s*/i, "");
}

function cleanText(raw) {
  var s = String(raw == null ? "" : raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  var lines = s.split("\n");
  var cleaned = [];
  for (var i = 0; i < lines.length; i++) {
    cleaned.push(lines[i].replace(/\s+$/g, ""));
  }
  return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function safeHttpUrl(raw) {
  var u = trim(raw);
  return /^https?:\/\//i.test(u) ? u : "";
}

function escapeMdLinkText(str) {
  return String(str == null ? "" : str)
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\r?\n/g, " ");
}

function padTwo(n) {
  return n < 10 ? "0" + n : String(n);
}

function sanitizeFileName(raw) {
  var s = String(raw || "sip-note")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) s = "sip-note";
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s;
}

function sanitizeSubfolder(raw) {
  var parts = String(raw || "")
    .replace(/\\/g, "/")
    .split("/")
    .map(function (p) { return p.trim(); })
    .filter(function (p) { return p && p !== "." && p !== ".."; });
  return parts.join("/");
}

function yamlEscape(val) {
  var s = String(val || "").replace(/\r?\n/g, " ").replace(/"/g, '\\"');
  return '"' + s + '"';
}

function normalizeTags(tags) {
  var out = [];
  var seen = {};
  if (!Array.isArray(tags)) return out;
  for (var i = 0; i < tags.length; i++) {
    var clean = trim(tags[i]).replace(/^#+/, "");
    if (!clean) continue;
    var key = clean.toLowerCase();
    if (seen[key]) continue;
    seen[key] = true;
    out.push(clean);
  }
  return out;
}

function formatBlockquote(text) {
  var cleaned = cleanText(text);
  if (!cleaned) return "";
  var lines = cleaned.split("\n");
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line) out.push("> " + line);
  }
  return out.join("\n");
}

function formatHighlightEntry(hl, index) {
  var title = trim(hl && hl.title);
  var url = safeHttpUrl(hl && hl.url);
  var author = trim(hl && hl.author);
  var num = padTwo(index + 1);
  var heading = "";
  if (title && url) {
    heading = "### " + num + " · [" + escapeMdLinkText(title) + "](" + url + ")";
  } else if (title) {
    heading = "### " + num + " · " + title;
  } else if (url) {
    heading = "### " + num + " · [查看原文](" + url + ")";
  } else {
    heading = "### " + num;
  }

  var parts = [heading];
  if (author) parts.push("作者：" + author);
  var qOrig = formatBlockquote(hl && hl.quoteOrig);
  var qZh = cleanText(hl && hl.quoteZh);
  var note = cleanText(stripColorTag(hl && hl.note));
  if (qOrig) parts.push(qOrig);
  if (qZh) parts.push(qZh);
  if (note) parts.push("**批注**：" + note);
  return parts.join("\n\n").trim();
}

function buildMarkdown(item, includeFrontmatter) {
  var kind = trim(item && item.kind) || "article";
  var title = trim(item && item.title) || "未命名笔记";
  var url = safeHttpUrl(item && item.url);
  var author = trim(item && item.author);
  var tags = normalizeTags(item && item.tags);
  var lines = [];

  if (includeFrontmatter) {
    lines.push("---");
    lines.push("title: " + yamlEscape(title));
    if (url) lines.push("source: " + yamlEscape(url));
    if (author) lines.push("author: " + yamlEscape(author));
    if (kind) lines.push("type: " + yamlEscape(kind));
    if (kind === "highlights_batch") {
      var total = Number(item && item.totalCount) || (Array.isArray(item && item.highlights) ? item.highlights.length : 0);
      lines.push("count: " + total);
    }
    if (tags.length > 0) {
      lines.push("tags:");
      for (var t = 0; t < tags.length; t++) {
        lines.push("  - " + yamlEscape(tags[t]));
      }
    }
    lines.push("exported_at: " + yamlEscape(new Date().toISOString()));
    lines.push("---");
    lines.push("");
  }

  lines.push("# " + title);
  lines.push("");

  if (kind === "highlights_batch") {
    var list = Array.isArray(item && item.highlights) ? item.highlights : [];
    var totalCount = Number(item && item.totalCount) || list.length;
    lines.push("共 " + totalCount + " 条摘录");
    lines.push("");
    for (var b = 0; b < list.length; b++) {
      if (b > 0) {
        lines.push("---");
        lines.push("");
      }
      lines.push(formatHighlightEntry(list[b], b));
      lines.push("");
    }
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  if (url || author) {
    var meta = [];
    if (author) meta.push("作者：" + author);
    if (url) meta.push("[原文链接](" + url + ")");
    lines.push(meta.join(" · "));
    lines.push("");
  }

  var qOrig = formatBlockquote(item && item.quoteOrig);
  var qZh = cleanText(item && item.quoteZh);
  var note = cleanText(stripColorTag(item && item.note));
  if (qOrig) {
    lines.push(qOrig);
    lines.push("");
  }
  if (qZh) {
    lines.push(qZh);
    lines.push("");
  }
  if (note) {
    lines.push("## 批注");
    lines.push("");
    lines.push(note);
    lines.push("");
  }

  if (Array.isArray(item && item.highlights) && item.highlights.length > 0) {
    lines.push("## 划线与批注");
    lines.push("");
    for (var i = 0; i < item.highlights.length; i++) {
      if (i > 0) {
        lines.push("---");
        lines.push("");
      }
      lines.push(formatHighlightEntry(item.highlights[i], i));
      lines.push("");
    }
  }

  if (item && item.markdown) {
    lines.push("## 正文");
    lines.push("");
    lines.push(cleanText(item.markdown));
    lines.push("");
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function resolveTargetPath(baseDir, baseName, conflictMode) {
  var rel = baseDir ? baseDir + "/" + baseName + ".md" : baseName + ".md";
  if (conflictMode === "overwrite" || conflictMode === "append") {
    return rel;
  }
  if (!sip.fs.exists(rel)) {
    return rel;
  }
  for (var n = 2; n <= 99; n++) {
    var candidate = baseDir
      ? baseDir + "/" + baseName + " (" + n + ").md"
      : baseName + " (" + n + ").md";
    if (!sip.fs.exists(candidate)) {
      return candidate;
    }
  }
  return baseDir
    ? baseDir + "/" + baseName + "-" + Date.now() + ".md"
    : baseName + "-" + Date.now() + ".md";
}

function testConnection(ctx) {
  var settings = (ctx && ctx.settings) || {};
  if (!ctx || !ctx.userDir) {
    throw new Error("请先通过系统选择器选择 Obsidian Vault 目录");
  }
  var sub = sanitizeSubfolder(settings.subfolder || "Sip Clips");
  if (sub) {
    sip.fs.mkdir(sub);
  }
  sip.log.info("Verified writable vault subfolder: " + (sub || "/"));
  return {
    ok: true,
    message: sub ? "目录可写（子文件夹：" + sub + "）" : "目录可写",
    subfolder: sub,
  };
}

function exportItem(ctx, item) {
  var settings = (ctx && ctx.settings) || {};
  if (!ctx || !ctx.userDir) {
    throw new Error("请先在插件设置中选择 Obsidian Vault 目录");
  }
  var sub = sanitizeSubfolder(settings.subfolder || "Sip Clips");
  if (sub) {
    sip.fs.mkdir(sub);
  }
  var mode = String(settings.conflictMode || "unique");
  var includeFm = settings.includeFrontmatter !== false;
  var name = sanitizeFileName((item && item.title) || "sip-note");
  var relPath = resolveTargetPath(sub, name, mode);
  var md = buildMarkdown(item || {}, includeFm);

  if (mode === "append" && sip.fs.exists(relPath)) {
    var existing = sip.fs.readText(relPath) || "";
    md = existing.trimEnd() + "\n\n---\n\n" + md;
  }

  sip.fs.writeText(relPath, md);
  sip.log.info("Wrote Markdown note: " + relPath);
  return {
    ok: true,
    message: "已写入 " + relPath,
    path: relPath,
  };
}

function exportBatch(ctx, payload) {
  var items = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.items) ? payload.items : []);
  if (items.length === 0) {
    return { ok: true, count: 0, message: "没有可导出的条目" };
  }
  var dateStr = new Date().toISOString().slice(0, 10);
  var combined = {
    title: "Sip 划线精选 · " + dateStr,
    kind: "highlights_batch",
    date: dateStr,
    totalCount: items.length,
    tags: ["Sip", "划线"],
    highlights: items.map(function (it) {
      return {
        title: trim(it && it.title),
        url: safeHttpUrl(it && it.url),
        author: trim(it && it.author),
        quoteOrig: cleanText((it && (it.quoteOrig || it.markdown)) || ""),
        quoteZh: cleanText((it && it.quoteZh) || ""),
        note: cleanText(stripColorTag((it && it.note) || "")),
        tags: normalizeTags(it && it.tags),
      };
    }),
  };
  var res = exportItem(ctx, combined);
  return {
    ok: true,
    count: items.length,
    totalCount: items.length,
    path: res.path,
    message: "已合并导出 " + items.length + " 条到 " + res.path,
  };
}

globalThis.plugin = {
  testConnection: testConnection,
  exportItem: exportItem,
  exportBatch: exportBatch,
};
