/**
 * [INPUT]: SIP_READER_ROOT 可指定已有源码目录。相邻的 qiaomu-reader 源码、依赖和 Sip 阅读器入口。Binaryen 将 OpenJPEG 转为标准 SIMD。
 * [OUTPUT]: 支持指定阅读器源码根目录。构建时阻止 Foliate 在正文就绪前分页。离线阅读页面、脚本（含 book-engine.js.gz）、样式和 Kindle 转换器。校验阅读脚本语法。
 * [POS]: 只在更新阅读引擎时运行。普通构建使用已提交的产物。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { execFileSync } from "node:child_process";
import { Script } from "node:vm";
import { gzipSync } from "node:zlib";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createPdfjsPatchPlugin } from "./pdfjs-patch-plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
function resolveMainRepoRoot() {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    if (commonDir) {
      const absCommon = path.resolve(repoRoot, commonDir);
      return path.basename(absCommon) === ".git" ? path.dirname(absCommon) : absCommon;
    }
  } catch {}
  return repoRoot;
}

const mainRepoRoot = resolveMainRepoRoot();
const qiaomuCandidates = [
  process.env.SIP_READER_ROOT,
  process.env.QIAOMU_READER_ROOT,
  path.resolve(repoRoot, "..", "qiaomu-reader"),
  path.resolve(mainRepoRoot, "..", "qiaomu-reader"),
].filter(Boolean);
const qiaomuReaderRoot =
  qiaomuCandidates.find((dir) => fs.existsSync(path.join(dir, "package.json"))) ||
  path.resolve(repoRoot, "..", "qiaomu-reader");
const qiaomuNodeModules = path.join(qiaomuReaderRoot, "node_modules");
const bookEngineNodeModules = [
  path.join(__dirname, "node_modules"),
  path.join(mainRepoRoot, "book-engine", "node_modules"),
].filter((dir, idx, arr) => arr.indexOf(dir) === idx && fs.existsSync(dir));
const bookEngineRequireBase = fs.existsSync(path.join(__dirname, "node_modules", "binaryen"))
  ? path.join(__dirname, "package.json")
  : path.join(mainRepoRoot, "book-engine", "package.json");
const requireFromQiaomu = createRequire(path.join(qiaomuReaderRoot, "package.json"));
const requireFromBookEngine = createRequire(bookEngineRequireBase);
const esbuild = requireFromQiaomu("esbuild");

const qiaomuRelativeResolve = {
  name: "sip-qiaomu-reader-resolve",
  setup(build) {
    build.onResolve({ filter: /qiaomu-reader[\\/]/ }, (args) => {
      const marker = "qiaomu-reader/";
      const normalized = args.path.replaceAll("\\", "/");
      const idx = normalized.indexOf(marker);
      if (idx === -1) return null;
      const candidate = path.join(qiaomuReaderRoot, normalized.slice(idx + marker.length));
      if (fs.existsSync(candidate)) return { path: candidate };
      return null;
    });
  },
};

const outDir = path.join(repoRoot, "ext", "sip-native", "assets", "book-engine");
fs.mkdirSync(outDir, { recursive: true });

// ---------- Foliate 1.0.1 ----------
// 构建期修复 4 个已知引擎缺陷：
// 1. paginator.js: 正文就绪前不排版、禁用拖选 700ms 误翻页、切换模式重置另一轴 overlayer 尺寸、挂载 overlayer 即同步几何、暴露 redrawOverlayer()
// 2. overlayer.js: 修复 #splitRangeByParagraph 丢弃 div/h/li/blockquote 选区的问题，过滤零面积矩形
// 3. view.js: 拖选经过已有划线时不误触发 show-annotation 清空选区
// 4. epubcfi.js: 默认忽略 .sip-bilingual-zh 与 .sip-vocab-mark，防止 DOM 增强节点破坏 CFI 定位，并对旧偏移做越界夹紧
function replaceRequired(code, pattern, replacement, label) {
  if (!pattern.test(code)) {
    throw new Error(`Foliate 补丁失效（${label}），请复核上游源码`);
  }
  return code.replace(pattern, replacement);
}

const foliateLayout = {
  name: "sip-foliate-layout",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/\.\.\/\.\.\/qiaomu-reader\// }, (args) => {
      const rel = args.path.replace(/^\.\.\/\.\.\/\.\.\/qiaomu-reader\//, "");
      return { path: path.join(qiaomuReaderRoot, rel) };
    });
    build.onLoad({ filter: /[\\/]foliate-js[\\/]paginator\.js$/ }, ({ path: source }) => {
      let code = fs.readFileSync(source, "utf8");
      code = replaceRequired(
        code,
        /if \(!this\.#view\) return(?=\s+this\.#view\.render\()/,
        "if (!this.#view?.document?.body) return",
        "paginator initial layout guard"
      );
      code = replaceRequired(
        code,
        /if \(isPointerSelecting && sel\.type === 'Range'\)\s+checkPointerSelection\(range, sel\)/,
        "if (isPointerSelecting && sel.type === 'Range') { /* disabled auto-turn on drag selection */ }",
        "paginator disable drag auto-turn"
      );
      code = replaceRequired(
        code,
        /this\.#overlayer\.element\.style\[side\] = `\$\{expandedSize\}px`\s+this\.#overlayer\.redraw\(\)\s+\}\s+\} else \{\s+const side = this\.#vertical \? 'width' : 'height'\s+const otherSide = this\.#vertical \? 'height' : 'width'/,
        `this.#overlayer.element.style[side] = \`\${expandedSize}px\`
                this.#overlayer.element.style[otherSide] = '100%'
                this.#overlayer.redraw()
            }
        } else {
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'`,
        "paginator column overlayer cross-axis"
      );
      code = replaceRequired(
        code,
        /this\.#overlayer\.element\.style\.top = '0'\s+this\.#overlayer\.element\.style\[side\] = `\$\{expandedSize\}px`\s+this\.#overlayer\.redraw\(\)/,
        `this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = \`\${expandedSize}px\`
                this.#overlayer.element.style[otherSide] = '100%'
                this.#overlayer.redraw()`,
        "paginator scrolled overlayer cross-axis"
      );
      code = replaceRequired(
        code,
        /set overlayer\(overlayer\) \{\s+this\.#overlayer = overlayer\s+this\.#element\.append\(overlayer\.element\)\s+\}/,
        `set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
        if (this.document?.body) this.expand()
    }
    redrawOverlayer() {
        if (this.#overlayer && this.document?.body) this.#overlayer.redraw()
    }`,
        "paginator View overlayer init & redrawOverlayer"
      );
      code = replaceRequired(
        code,
        /focusView\(\) \{\s+this\.#view\.document\.defaultView\.focus\(\)\s+\}/,
        `redrawOverlayer() {
        this.#view?.redrawOverlayer?.()
    }
    focusView() {
        this.#view.document.defaultView.focus()
    }`,
        "paginator Paginator.redrawOverlayer"
      );
      return { contents: code, loader: "js" };
    });

    build.onLoad({ filter: /[\\/]foliate-js[\\/]overlayer\.js$/ }, ({ path: source }) => {
      let code = fs.readFileSync(source, "utf8");
      code = replaceRequired(
        code,
        /#splitRangeByParagraph\(range\) \{[\s\S]*?return splitRanges\s+\}/,
        `#splitRangeByParagraph(range) {
        if (!range) return []
        const doc = range.startContainer?.ownerDocument || this.#doc
        if (range.startContainer === range.endContainer && range.startContainer.nodeType === 3) {
            return [range]
        }
        const ancestor = range.commonAncestorContainer
        const root = ancestor?.nodeType === 3 ? ancestor.parentNode : ancestor
        if (!root || !doc) return [range]
        const splitRanges = []
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT
                const p = node.parentElement
                if (p && (p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.closest?.('.sip-bilingual-zh'))) {
                    return NodeFilter.FILTER_REJECT
                }
                return NodeFilter.FILTER_ACCEPT
            },
        })
        let tn
        while ((tn = walker.nextNode())) {
            try {
                if (!range.intersectsNode(tn)) continue
                const r = doc.createRange()
                r.setStart(tn, tn === range.startContainer ? range.startOffset : 0)
                r.setEnd(tn, tn === range.endContainer ? range.endOffset : tn.nodeValue.length)
                if (!r.collapsed) splitRanges.push(r)
            } catch {}
        }
        return splitRanges.length ? splitRanges : [range]
    }`,
        "overlayer splitRangeByParagraph text walker"
      );
      code = replaceRequired(
        code,
        /const pRects = Array\.from\(pRange\.getClientRects\(\)\)\.map\(rect => \(\{/g,
        "const pRects = Array.from(pRange.getClientRects()).filter(rect => rect.width >= 0.5 && rect.height >= 0.5).map(rect => ({",
        "overlayer filter zero-area rects"
      );
      return { contents: code, loader: "js" };
    });

    build.onLoad({ filter: /[\\/]foliate-js[\\/]view\.js$/ }, ({ path: source }) => {
      let code = fs.readFileSync(source, "utf8");
      code = replaceRequired(
        code,
        /doc\.addEventListener\('click', e => \{\s+const \[value, range\] = overlayer\.hitTest\(e\)/,
        `doc.addEventListener('click', e => {
            const sel = doc.getSelection()
            if (sel && !sel.isCollapsed && sel.toString().trim()) return
            const [value, range] = overlayer.hitTest(e)`,
        "view ignore highlight click during drag selection"
      );
      return { contents: code, loader: "js" };
    });

    build.onLoad({ filter: /[\\/]foliate-js[\\/]epubcfi\.js$/ }, ({ path: source }) => {
      let code = fs.readFileSync(source, "utf8");
      code = replaceRequired(
        code,
        /const isTextNode = \(\{ nodeType \}\) => nodeType === 3 \|\| nodeType === 4/,
        `const defaultSipCfiFilter = node => {
    if (node?.nodeType === 1) {
        if (node.classList?.contains('sip-bilingual-zh')) return NodeFilter.FILTER_REJECT
        if (node.classList?.contains('sip-vocab-mark') || node.classList?.contains('sip-tts-inline')) return NodeFilter.FILTER_SKIP
    }
    return NodeFilter.FILTER_ACCEPT
}

const isTextNode = ({ nodeType }) => nodeType === 3 || nodeType === 4`,
        "epubcfi default filter"
      );
      code = replaceRequired(
        code,
        /const nodeToParts = \(node, offset, filter\) => \{\s+const \{ parentNode, id \} = node/,
        `const nodeToParts = (node, offset, filter) => {
    let parentNode = node.parentNode
    const id = node.id
    const docEl = node.ownerDocument.documentElement
    while (filter && parentNode && parentNode !== docEl && filter(parentNode) === NodeFilter.FILTER_SKIP) {
        parentNode = parentNode.parentNode
    }`,
        "epubcfi nodeToParts skip wrapper"
      );
      code = replaceRequired(
        code,
        /export const fromRange = \(range, filter\) => \{/,
        "export const fromRange = (range, filter = defaultSipCfiFilter) => {",
        "epubcfi fromRange default filter"
      );
      code = replaceRequired(
        code,
        /export const toRange = \(doc, parts, filter\) => \{[\s\S]*?return range\s+\}/,
        `export const toRange = (doc, parts, filter = defaultSipCfiFilter) => {
    const startParts = collapse(parts)
    const endParts = collapse(parts, true)

    const root = doc.documentElement
    const start = partsToNode(root, startParts[0], filter)
    const end = partsToNode(root, endParts[0], filter)

    const range = doc.createRange()
    const clamp = (node, off) => {
        if (!node) return 0
        const max = isTextNode(node) ? (node.nodeValue?.length ?? 0) : (node.childNodes?.length ?? 0)
        return Math.max(0, Math.min(max, Number(off) || 0))
    }

    if (start.before) range.setStartBefore(start.node)
    else if (start.after) range.setStartAfter(start.node)
    else range.setStart(start.node, clamp(start.node, start.offset))

    if (end.before) range.setEndBefore(end.node)
    else if (end.after) range.setEndAfter(end.node)
    else range.setEnd(end.node, clamp(end.node, end.offset))
    return range
}`,
        "epubcfi toRange default filter and clamp"
      );
      return { contents: code, loader: "js" };
    });
  },
};

// WebKit 支持标准 SIMD，但部分版本无法编译 OpenJPEG 的 relaxed_madd。
// 只转换归档中的 OpenJPEG。保留原有离线加载、缓存和失败回退。
const pdfImageArchive = {
  name: "sip-pdf-image-archive",
  setup(build) {
    build.onLoad({ filter: /[\\/]pdf-wasm-data\.js$/ }, async ({ path: source }) => {
      const { EMBEDDED_PDF_WASM_ARCHIVE } = await import(pathToFileURL(source).href);
      const zip = await requireFromQiaomu("jszip").loadAsync(EMBEDDED_PDF_WASM_ARCHIVE, { base64: true });
      const jpeg = zip.file("openjpeg.wasm");
      const wasmOpt = requireFromBookEngine.resolve("binaryen/bin/wasm-opt");
      const bytes = execFileSync(process.execPath, [
        wasmOpt, "-", "--enable-simd", "--enable-relaxed-simd", "--enable-bulk-memory",
        "--enable-nontrapping-float-to-int", "--enable-sign-ext", "--remove-relaxed-simd", "-o", "-",
      ], { input: await jpeg.async("nodebuffer") });
      if (!WebAssembly.validate(bytes)) throw new Error("OpenJPEG 转换后未通过 WebAssembly 校验");
      zip.file(jpeg.name, bytes, { date: jpeg.date });
      const data = await zip.generateAsync({
        type: "base64", compression: "DEFLATE", compressionOptions: { level: 9 }, platform: "UNIX",
      });
      return { contents: `export const EMBEDDED_PDF_WASM_ARCHIVE = ${JSON.stringify(data)};`, loader: "js" };
    });
  },
};

// Build main offline Book Engine bundle (Foliate + PDF.js + CMaps/WASM + Marked + Bridge)
await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "sip-book-engine.js")],
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["safari16", "chrome118"],
  minify: true,
  outfile: path.join(outDir, "book-engine.js"),
  nodePaths: [...bookEngineNodeModules, qiaomuNodeModules],
  plugins: [qiaomuRelativeResolve, foliateLayout, pdfImageArchive, createPdfjsPatchPlugin()],
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  logLevel: "info",
});

// Build standalone offline Kindle EPUB -> AZW3 converter (from qiaomu-reader)
await esbuild.build({
  entryPoints: [path.join(qiaomuReaderRoot, "src", "kindle-converter-worker.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node20"],
  minify: true,
  alias: {
    setimmediate: path.join(qiaomuReaderRoot, "src", "kindle-zip-scheduler.js"),
    immediate: path.join(qiaomuReaderRoot, "src", "kindle-zip-scheduler.js"),
  },
  outfile: path.join(outDir, "kindle-converter.cjs"),
  nodePaths: [qiaomuNodeModules],
  logLevel: "info",
});

fs.copyFileSync(path.join(__dirname, "src", "index.html"), path.join(outDir, "index.html"));
fs.copyFileSync(path.join(__dirname, "src", "book-engine.css"), path.join(outDir, "book-engine.css"));

// 脚本包含二进制字典。只解析，不在构建进程执行阅读器。
const enginePath = path.join(outDir, "book-engine.js");
const engineBuf = fs.readFileSync(enginePath);
new Script(engineBuf.toString("utf8"), { filename: enginePath });
const engineGzPath = path.join(outDir, "book-engine.js.gz");
fs.writeFileSync(engineGzPath, gzipSync(engineBuf, { level: 9 }));
const stat = fs.statSync(enginePath);
const gzStat = fs.statSync(engineGzPath);
const kStat = fs.statSync(path.join(outDir, "kindle-converter.cjs"));
console.log(
  `Built book-engine.js (${(stat.size / 1024 / 1024).toFixed(2)} MB) + book-engine.js.gz (${(gzStat.size / 1024).toFixed(0)} KB) + kindle-converter.cjs (${(kStat.size / 1024).toFixed(0)} KB)`
);
