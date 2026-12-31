// Official reference sip-plugin/v2 catalog browser for OpenList/AList and OPDS 1.2.
// Runs inside Sip's isolated Boa JS sandbox.

var BOOK_EXTS = {
  epub: true,
  pdf: true,
  mobi: true,
  azw3: true,
  txt: true,
  md: true,
  fb2: true,
  cbz: true,
  docx: true,
};

function trimSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

function getExt(name) {
  var m = String(name || "").toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : "";
}

function formatBytes(size) {
  var n = Number(size || 0);
  if (!n || n <= 0) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

function buildHeaders(settings) {
  var headers = { Accept: "application/json, application/atom+xml, text/xml;q=0.9, */*;q=0.8" };
  var mode = String(settings.mode || "openlist");
  if (mode === "openlist" && settings.token) {
    headers.Authorization = String(settings.token).trim();
  } else if (settings.username || settings.password) {
    var raw = String(settings.username || "") + ":" + String(settings.password || "");
    headers.Authorization = "Basic " + sip.utils.base64Encode(raw);
  }
  return headers;
}

function decodeXml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractTag(xml, tag) {
  var re = new RegExp("<(?:[a-z0-9_-]+:)?" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?" + tag + ">", "i");
  var m = String(xml || "").match(re);
  return m ? decodeXml(m[1].replace(/<[^>]+>/g, "").trim()) : "";
}

function resolveUrl(base, href) {
  var h = decodeXml(href || "").trim();
  if (!h) return "";
  if (/^https?:\/\//i.test(h)) return h;
  var b = trimSlash(base);
  if (h.charAt(0) === "/") {
    var originMatch = b.match(/^(https?:\/\/[^/]+)/i);
    return (originMatch ? originMatch[1] : b) + h;
  }
  return b + "/" + h;
}

function parseOpdsFeed(xml, baseUrl) {
  var items = [];
  var entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  var m;
  while ((m = entryRe.exec(String(xml || ""))) !== null) {
    var block = m[1];
    var title = extractTag(block, "title") || "未命名条目";
    var id = extractTag(block, "id") || title;
    var author = extractTag(block, "name");
    var summary = extractTag(block, "summary") || extractTag(block, "content");
    var downloadUrl = "";
    var navUrl = "";
    var format = "";

    var linkRe = /<link\s+([^>]*?)\/?\s*>/gi;
    var lm;
    while ((lm = linkRe.exec(block)) !== null) {
      var attrs = lm[1];
      var hrefM = attrs.match(/href="([^"]+)"/i) || attrs.match(/href='([^']+)'/i);
      if (!hrefM) continue;
      var href = resolveUrl(baseUrl, hrefM[1]);
      var relM = attrs.match(/rel="([^"]+)"/i) || attrs.match(/rel='([^']+)'/i);
      var typeM = attrs.match(/type="([^"]+)"/i) || attrs.match(/type='([^']+)'/i);
      var rel = relM ? relM[1].toLowerCase() : "";
      var mime = typeM ? typeM[1].toLowerCase() : "";
      if (rel.indexOf("opds-spec.org/acquisition") !== -1) {
        if (!downloadUrl || mime.indexOf("epub") !== -1) {
          downloadUrl = href;
          if (mime.indexOf("epub") !== -1) format = "epub";
          else if (mime.indexOf("pdf") !== -1) format = "pdf";
          else if (mime.indexOf("mobi") !== -1) format = "mobi";
          else if (mime.indexOf("plain") !== -1) format = "txt";
        }
      } else if (mime.indexOf("atom+xml") !== -1 && !navUrl) {
        navUrl = href;
      }
    }

    if (downloadUrl) {
      items.push({
        id: downloadUrl,
        name: title,
        isFolder: false,
        format: format || getExt(downloadUrl) || "epub",
        author: author,
        description: summary.slice(0, 180),
        downloadUrl: downloadUrl,
      });
    } else if (navUrl) {
      items.push({
        id: navUrl,
        name: title,
        isFolder: true,
        path: navUrl,
        description: summary.slice(0, 140),
      });
    }
  }
  return items;
}

function testConnection(ctx) {
  var settings = (ctx && ctx.settings) || {};
  var server = trimSlash(settings.serverUrl);
  if (!server) {
    throw new Error("请先填写服务地址");
  }
  var mode = String(settings.mode || "openlist");
  if (mode === "opds") {
    var res = sip.http.fetch({
      url: server,
      method: "GET",
      headers: buildHeaders(settings),
    });
    if (!res.ok) {
      throw new Error("OPDS 连接失败 (HTTP " + res.status + ")");
    }
    var body = String(res.body || "");
    if (body.indexOf("<feed") === -1 && body.indexOf("<OpenSearchDescription") === -1) {
      throw new Error("返回内容不是有效的 OPDS Atom XML 目录");
    }
    var items = parseOpdsFeed(body, server);
    return { ok: true, message: "OPDS 目录连通（读取到 " + items.length + " 项）" };
  }

  var root = String(settings.rootPath || "/").trim() || "/";
  var apiRes = sip.http.fetch({
    url: server + "/api/fs/list",
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, buildHeaders(settings)),
    body: JSON.stringify({ path: root, page: 1, per_page: 5, refresh: false }),
  });
  if (!apiRes.ok) {
    throw new Error("OpenList 连接失败 (HTTP " + apiRes.status + ")");
  }
  var parsed = JSON.parse(apiRes.body || "{}");
  if (parsed.code && parsed.code !== 200) {
    throw new Error("OpenList 返回错误：" + String(parsed.message || parsed.code));
  }
  var count = (parsed.data && Array.isArray(parsed.data.content)) ? parsed.data.content.length : 0;
  return { ok: true, message: "OpenList 连通（根目录示例 " + count + " 项）" };
}

function catalogList(ctx, input) {
  var settings = (ctx && ctx.settings) || {};
  var server = trimSlash(settings.serverUrl);
  if (!server) throw new Error("请先填写服务地址");
  var mode = String(settings.mode || "openlist");
  var reqPath = String((input && input.path) || settings.rootPath || "/").trim() || "/";

  if (mode === "opds") {
    var target = /^https?:\/\//i.test(reqPath) ? reqPath : server;
    var res = sip.http.fetch({
      url: target,
      method: "GET",
      headers: buildHeaders(settings),
    });
    if (!res.ok) throw new Error("读取 OPDS 目录失败 (HTTP " + res.status + ")");
    return {
      path: target,
      items: parseOpdsFeed(res.body || "", target),
      hasMore: false,
    };
  }

  var listRes = sip.http.fetch({
    url: server + "/api/fs/list",
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, buildHeaders(settings)),
    body: JSON.stringify({ path: reqPath, page: 1, per_page: 100, refresh: false }),
  });
  if (!listRes.ok) throw new Error("读取 OpenList 目录失败 (HTTP " + listRes.status + ")");
  var parsed = JSON.parse(listRes.body || "{}");
  if (parsed.code && parsed.code !== 200) {
    throw new Error("OpenList 返回错误：" + String(parsed.message || parsed.code));
  }
  var content = (parsed.data && Array.isArray(parsed.data.content)) ? parsed.data.content : [];
  var items = content.map(function (entry) {
    var fullPath = (reqPath === "/" ? "" : trimSlash(reqPath)) + "/" + entry.name;
    var ext = entry.is_dir ? "" : getExt(entry.name);
    return {
      id: fullPath,
      name: entry.name,
      isFolder: Boolean(entry.is_dir),
      path: fullPath,
      size: entry.is_dir ? "" : formatBytes(entry.size),
      format: ext,
      supported: Boolean(entry.is_dir || BOOK_EXTS[ext]),
    };
  });
  return {
    path: reqPath,
    items: items,
    hasMore: false,
  };
}

function catalogSearch(ctx, input) {
  var settings = (ctx && ctx.settings) || {};
  var server = trimSlash(settings.serverUrl);
  var query = String((input && input.query) || "").trim();
  if (!server) throw new Error("请先填写服务地址");
  if (!query) return catalogList(ctx, { path: settings.rootPath || "/" });

  var mode = String(settings.mode || "openlist");
  if (mode === "opds") {
    var sep = server.indexOf("?") === -1 ? "?" : "&";
    var searchUrl = server + sep + "query=" + encodeURIComponent(query);
    var res = sip.http.fetch({
      url: searchUrl,
      method: "GET",
      headers: buildHeaders(settings),
    });
    if (!res.ok) throw new Error("OPDS 搜索失败 (HTTP " + res.status + ")");
    return {
      path: searchUrl,
      items: parseOpdsFeed(res.body || "", searchUrl),
      hasMore: false,
    };
  }

  var searchRes = sip.http.fetch({
    url: server + "/api/fs/search",
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, buildHeaders(settings)),
    body: JSON.stringify({
      parent: String(settings.rootPath || "/").trim() || "/",
      keywords: query,
      scope: 0,
      page: Number((input && input.page) || 1),
      per_page: 50,
    }),
  });
  if (!searchRes.ok) throw new Error("OpenList 搜索失败 (HTTP " + searchRes.status + ")");
  var parsed = JSON.parse(searchRes.body || "{}");
  if (parsed.code && parsed.code !== 200) {
    throw new Error("OpenList 搜索返回错误：" + String(parsed.message || parsed.code));
  }
  var content = (parsed.data && Array.isArray(parsed.data.content)) ? parsed.data.content : [];
  var items = content.map(function (entry) {
    var parent = trimSlash(entry.parent || "");
    var fullPath = (parent ? parent : "") + "/" + entry.name;
    var ext = entry.is_dir ? "" : getExt(entry.name);
    return {
      id: fullPath,
      name: entry.name,
      isFolder: Boolean(entry.is_dir),
      path: fullPath,
      size: entry.is_dir ? "" : formatBytes(entry.size),
      format: ext,
      supported: Boolean(entry.is_dir || BOOK_EXTS[ext]),
    };
  });
  return {
    path: "search:" + query,
    items: items,
    hasMore: false,
  };
}

function catalogResolveDownload(ctx, input) {
  var settings = (ctx && ctx.settings) || {};
  var server = trimSlash(settings.serverUrl);
  var itemId = String((input && input.id) || "").trim();
  if (!itemId) throw new Error("缺少目标文件标识");

  var mode = String(settings.mode || "openlist");
  if (mode === "opds" || /^https?:\/\//i.test(itemId)) {
    return {
      url: itemId,
      headers: buildHeaders(settings),
      fileName: String((input && input.name) || "book.epub"),
    };
  }

  var getRes = sip.http.fetch({
    url: server + "/api/fs/get",
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, buildHeaders(settings)),
    body: JSON.stringify({ path: itemId }),
  });
  if (!getRes.ok) throw new Error("获取文件下载地址失败 (HTTP " + getRes.status + ")");
  var parsed = JSON.parse(getRes.body || "{}");
  if (parsed.code && parsed.code !== 200) {
    throw new Error("OpenList 返回错误：" + String(parsed.message || parsed.code));
  }
  var data = parsed.data || {};
  var url = String(data.raw_url || "");
  if (!url) {
    throw new Error("未返回可下载直链，请检查 OpenList 权限");
  }
  return {
    url: url,
    fileName: String(data.name || itemId.split("/").pop() || "book.epub"),
    size: data.size || 0,
  };
}

globalThis.plugin = {
  testConnection: testConnection,
  catalogList: catalogList,
  catalogSearch: catalogSearch,
  catalogResolveDownload: catalogResolveDownload,
};
