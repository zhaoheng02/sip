// Official reference sip-plugin/v2 exporter for Notion Databases.
// Runs inside Sip's isolated Boa JS sandbox. Only api.notion.com is allowed.

var NOTION_API = "https://api.notion.com/v1";
var NOTION_VERSION = "2022-06-28";
var MAX_TEXT_CHUNK = 1850;
var MAX_BLOCKS_PER_PAGE = 95;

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

function padTwo(n) {
  return n < 10 ? "0" + n : String(n);
}

function normalizeDatabaseId(raw) {
  var s = trim(raw);
  if (!s) return "";
  var match = s.match(/([0-9a-fA-F]{32})/);
  if (match) return match[1].toLowerCase();
  var dashed = s.replace(/-/g, "");
  if (/^[0-9a-fA-F]{32}$/.test(dashed)) return dashed.toLowerCase();
  return s;
}

function notionHeaders(settings) {
  var token = trim(settings.notionToken);
  if (!token) {
    throw new Error("请先填写 Notion Integration Token");
  }
  return {
    Authorization: "Bearer " + token,
    "Notion-Version": NOTION_VERSION,
    "Content-Type": "application/json",
  };
}

function chunkString(text, limit) {
  var clean = String(text || "");
  if (!clean) return [];
  var out = [];
  var i = 0;
  while (i < clean.length) {
    out.push(clean.slice(i, i + limit));
    i += limit;
  }
  return out;
}

function dividerBlock() {
  return {
    object: "block",
    type: "divider",
    divider: {},
  };
}

function paragraphBlock(text) {
  return {
    object: "block",
    type: "paragraph",
    paragraph: {
      rich_text: [{ type: "text", text: { content: text } }],
    },
  };
}

function grayParagraphBlock(text) {
  return {
    object: "block",
    type: "paragraph",
    paragraph: {
      rich_text: [{
        type: "text",
        text: { content: text },
        annotations: { color: "gray" },
      }],
    },
  };
}

function linkParagraphBlock(prefix, label, url) {
  var rich = [];
  if (prefix) rich.push({ type: "text", text: { content: prefix } });
  rich.push({
    type: "text",
    text: { content: label, link: { url: url } },
  });
  return {
    object: "block",
    type: "paragraph",
    paragraph: { rich_text: rich },
  };
}

function boldLabelParagraph(label, body) {
  return {
    object: "block",
    type: "paragraph",
    paragraph: {
      rich_text: [
        { type: "text", text: { content: label }, annotations: { bold: true } },
        { type: "text", text: { content: body } },
      ],
    },
  };
}

function quoteBlock(text) {
  return {
    object: "block",
    type: "quote",
    quote: {
      rich_text: [{ type: "text", text: { content: text } }],
    },
  };
}

function headingBlock(text) {
  return {
    object: "block",
    type: "heading_2",
    heading_2: {
      rich_text: [{ type: "text", text: { content: text.slice(0, 1800) } }],
    },
  };
}

function heading3Block(text, url) {
  var content = String(text || "").slice(0, 1800);
  var item = { type: "text", text: { content: content } };
  if (url) item.text.link = { url: url };
  return {
    object: "block",
    type: "heading_3",
    heading_3: { rich_text: [item] },
  };
}

function buildTextBlocks(raw, asQuote, asGray) {
  var out = [];
  var cleaned = cleanText(raw);
  if (!cleaned) return out;
  var lines = cleaned.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (!asQuote && line.indexOf("## ") === 0) {
      out.push(headingBlock(line.slice(3)));
      continue;
    }
    if (!asQuote && line.indexOf("# ") === 0) {
      out.push(headingBlock(line.slice(2)));
      continue;
    }
    var isQuote = asQuote || line.indexOf("> ") === 0;
    var body = line.indexOf("> ") === 0 ? line.slice(2).trim() : line;
    if (!body) continue;
    var chunks = chunkString(body, MAX_TEXT_CHUNK);
    for (var c = 0; c < chunks.length; c++) {
      if (isQuote) out.push(quoteBlock(chunks[c]));
      else if (asGray) out.push(grayParagraphBlock(chunks[c]));
      else out.push(paragraphBlock(chunks[c]));
    }
  }
  return out;
}

function buildHighlightBlocks(hl, index) {
  var blocks = [];
  var num = padTwo(index + 1);
  var title = trim(hl && hl.title);
  var url = safeHttpUrl(hl && hl.url);
  var label = num + " · " + (title || (url ? "查看原文" : "摘录"));
  blocks.push(heading3Block(label, url));

  var origBlocks = buildTextBlocks(hl && hl.quoteOrig, true, false);
  for (var i = 0; i < origBlocks.length; i++) blocks.push(origBlocks[i]);

  var zhBlocks = buildTextBlocks(hl && hl.quoteZh, false, true);
  for (var j = 0; j < zhBlocks.length; j++) blocks.push(zhBlocks[j]);

  var note = cleanText(stripColorTag(hl && hl.note));
  if (note) {
    var chunks = chunkString(note, MAX_TEXT_CHUNK - 10);
    if (chunks.length > 0) {
      blocks.push(boldLabelParagraph("批注：", chunks[0]));
      for (var k = 1; k < chunks.length; k++) blocks.push(paragraphBlock(chunks[k]));
    }
  }
  return blocks;
}

function buildBlocksResult(item) {
  var kind = trim(item && item.kind) || "article";
  var blocks = [];
  var url = safeHttpUrl(item && item.url);
  var author = trim(item && item.author);

  if (kind === "highlights_batch") {
    var list = Array.isArray(item && item.highlights) ? item.highlights : [];
    var total = Number(item && item.totalCount) || list.length;
    var dateStr = trim(item && item.date) || new Date().toISOString().slice(0, 10);
    blocks.push(grayParagraphBlock("共 " + total + " 条摘录 · " + dateStr));

    var budget = MAX_BLOCKS_PER_PAGE - 2; // reserve divider + footer
    var shown = 0;
    for (var b = 0; b < list.length; b++) {
      var entry = buildHighlightBlocks(list[b], b);
      var sepCost = shown > 0 ? 1 : 0;
      if (shown > 0 && blocks.length + sepCost + entry.length > budget) {
        break;
      }
      if (shown === 0 && blocks.length + entry.length > budget) {
        entry = entry.slice(0, Math.max(1, budget - blocks.length));
      }
      if (shown > 0) blocks.push(dividerBlock());
      for (var e = 0; e < entry.length; e++) blocks.push(entry[e]);
      shown += 1;
    }

    blocks.push(dividerBlock());
    blocks.push(
      grayParagraphBlock(
        shown < total
          ? "已展示最新 " + shown + " 条（共 " + total + " 条），单条划线可在知识本卡片中单独导出 · 来自 Sip · 细品"
          : "来自 Sip · 细品"
      )
    );
    return { blocks: blocks.slice(0, MAX_BLOCKS_PER_PAGE), shownCount: shown };
  }

  if (url) {
    blocks.push(linkParagraphBlock("来源：", url.length > 80 ? url.slice(0, 77) + "…" : url, url));
  }
  if (author) {
    blocks.push(grayParagraphBlock("作者：" + author));
  }

  var qOrigBlocks = buildTextBlocks(item && item.quoteOrig, true, false);
  for (var i = 0; i < qOrigBlocks.length && blocks.length < MAX_BLOCKS_PER_PAGE; i++) {
    blocks.push(qOrigBlocks[i]);
  }
  var qZhBlocks = buildTextBlocks(item && item.quoteZh, false, true);
  for (var j = 0; j < qZhBlocks.length && blocks.length < MAX_BLOCKS_PER_PAGE; j++) {
    blocks.push(qZhBlocks[j]);
  }

  var note = cleanText(stripColorTag(item && item.note));
  if (note && blocks.length < MAX_BLOCKS_PER_PAGE - 1) {
    if (qOrigBlocks.length > 0 || qZhBlocks.length > 0) blocks.push(dividerBlock());
    blocks.push(headingBlock("批注"));
    var noteBlocks = buildTextBlocks(note, false, false);
    for (var n = 0; n < noteBlocks.length && blocks.length < MAX_BLOCKS_PER_PAGE; n++) {
      blocks.push(noteBlocks[n]);
    }
  }

  if (Array.isArray(item && item.highlights) && item.highlights.length > 0 && blocks.length < MAX_BLOCKS_PER_PAGE - 1) {
    blocks.push(headingBlock("划线与笔记"));
    for (var h = 0; h < item.highlights.length; h++) {
      var hBlocks = buildHighlightBlocks(item.highlights[h], h);
      var hSep = h > 0 ? 1 : 0;
      if (h > 0 && blocks.length + hSep + hBlocks.length > MAX_BLOCKS_PER_PAGE) break;
      if (h > 0) blocks.push(dividerBlock());
      for (var hb = 0; hb < hBlocks.length && blocks.length < MAX_BLOCKS_PER_PAGE; hb++) {
        blocks.push(hBlocks[hb]);
      }
    }
  }

  if (item && item.markdown && blocks.length < MAX_BLOCKS_PER_PAGE - 1) {
    blocks.push(headingBlock("正文"));
    var mdBlocks = buildTextBlocks(item.markdown, false, false);
    for (var m = 0; m < mdBlocks.length && blocks.length < MAX_BLOCKS_PER_PAGE; m++) {
      blocks.push(mdBlocks[m]);
    }
  }

  if (blocks.length === 0) {
    blocks.push(paragraphBlock(trim(item && item.title) || "Sip 导出条目"));
  }
  return { blocks: blocks.slice(0, MAX_BLOCKS_PER_PAGE), shownCount: 1 };
}

function buildProperties(settings, item) {
  var titleProp = trim(settings.titleProperty || "Name") || "Name";
  var title = trim(item.title || "未命名条目").slice(0, 200);
  var props = {};
  props[titleProp] = {
    title: [{ text: { content: title } }],
  };
  var urlProp = trim(settings.urlProperty);
  var url = safeHttpUrl(item && item.url);
  if (urlProp && url) {
    props[urlProp] = { url: url };
  }
  var tagsProp = trim(settings.tagsProperty);
  if (tagsProp && Array.isArray(item.tags) && item.tags.length > 0) {
    props[tagsProp] = {
      multi_select: item.tags
        .map(function (t) { return trim(t).replace(/^#+/, "").replace(/,/g, " "); })
        .filter(Boolean)
        .slice(0, 12)
        .map(function (name) { return { name: name }; }),
    };
  }
  return props;
}

function testConnection(ctx) {
  var settings = (ctx && ctx.settings) || {};
  var dbId = normalizeDatabaseId(settings.databaseId);
  if (!dbId) {
    throw new Error("请先填写目标 Notion 数据库 ID");
  }
  var res = sip.http.fetch({
    url: NOTION_API + "/databases/" + encodeURIComponent(dbId),
    method: "GET",
    headers: notionHeaders(settings),
  });
  if (!res.ok) {
    var body = String(res.body || "").slice(0, 240);
    throw new Error("Notion 连接失败 (HTTP " + res.status + ")：" + body);
  }
  var data = JSON.parse(res.body || "{}");
  var dbTitle = "";
  if (Array.isArray(data.title) && data.title.length > 0) {
    dbTitle = data.title.map(function (p) { return p.plain_text || ""; }).join("");
  }
  sip.log.info("Connected to Notion database: " + (dbTitle || dbId));
  return {
    ok: true,
    message: dbTitle ? "已连接数据库「" + dbTitle + "」" : "已连接 Notion 数据库",
    databaseId: dbId,
    title: dbTitle,
  };
}

function exportItem(ctx, item) {
  var settings = (ctx && ctx.settings) || {};
  var dbId = normalizeDatabaseId(settings.databaseId);
  if (!dbId) {
    throw new Error("请先填写目标 Notion 数据库 ID");
  }
  var built = buildBlocksResult(item || {});
  var payload = {
    parent: { database_id: dbId },
    properties: buildProperties(settings, item || {}),
    children: built.blocks,
  };
  var res = sip.http.fetch({
    url: NOTION_API + "/pages",
    method: "POST",
    headers: notionHeaders(settings),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error("写入 Notion 失败 (HTTP " + res.status + ")：" + String(res.body || "").slice(0, 240));
  }
  var created = JSON.parse(res.body || "{}");
  return {
    ok: true,
    shownCount: built.shownCount,
    message: "已导出到 Notion",
    url: created.url || "",
    externalId: created.id || "",
  };
}

function exportBatch(ctx, payload) {
  var items = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.items) ? payload.items : []);
  if (items.length === 0) {
    return { ok: true, count: 0, message: "没有可导出的条目" };
  }
  var dateStr = new Date().toISOString().slice(0, 10);
  var combined = {
    kind: "highlights_batch",
    title: "Sip 划线精选 · " + dateStr + "（共 " + items.length + " 条）",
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
        tags: Array.isArray(it && it.tags) ? it.tags : [],
      };
    }),
  };
  var created = exportItem(ctx, combined);
  var shown = created.shownCount || items.length;
  return {
    ok: true,
    count: shown,
    totalCount: items.length,
    url: created.url || "",
    externalId: created.externalId || "",
    message:
      shown < items.length
        ? "已创建精选页，展示最新 " + shown + " 条（共 " + items.length + " 条）"
        : "已合并导出 " + shown + " 条到 Notion",
  };
}

globalThis.plugin = {
  testConnection: testConnection,
  exportItem: exportItem,
  exportBatch: exportBatch,
};
