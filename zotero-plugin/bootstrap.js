/* global Services, Components, ChromeUtils, APP_SHUTDOWN, Zotero */

// ── 常量 ────────────────────────────────────────────────────────────────────

const ADDON_ID    = "inkbridge@maipeng.com";
const ADDON_REF   = "inkbridge";
const PREF_KEY    = "extensions.inkbridge.";
// 后端（tools/gateway.py）负责提示词、采样参数、翻译方向、长度控制、查词规则、截图预处理和朗读文本整理；
// 插件只负责界面：取选中文字 / 截图 / 论文全文，发给后端，渲染返回的事件流
const DEFAULT_API     = "http://192.168.60.122:8001";   // 翻译服务：/translate /ocr /summarize
const DEFAULT_TTS_API = "http://192.168.60.122:8002";   // 发音+查词服务：/tts /dict
const LEGACY_API      = "http://127.0.0.1:8000";        // 旧版 FastAPI 后端地址，自动迁移到 DEFAULT_API
const HTML_NS         = "http://www.w3.org/1999/xhtml";

// ── 输入框命令：输入 / 弹出列表，Enter 执行 ──
const COMMANDS = [
  { name: "summary", desc: "总结当前打开的论文", needsModel: true, run: panel => summarizePaper(panel) },
  { name: "clear",   desc: "清空面板",           run: panel => panelClear(panel) },
];

const TTS_ACCENTS = [["uk", "英"], ["us", "美"]];   // 发音按钮顺序与标签

// ── 设置（在 Zotero「设置 → 墨桥·InkBridge」中修改，面板不再显示）──
const ENDPOINT_DEFAULTS = { apiBase: DEFAULT_API, ttsApiBase: DEFAULT_TTS_API };
const SETTING_KEYS = Object.keys(ENDPOINT_DEFAULTS);
var settingObservers = [];

// 服务地址：去掉末尾 /，省略协议时补 http://；为空或是旧版 8000 端口时用默认值
function endpointPref(key) {
  const def = ENDPOINT_DEFAULTS[key];
  const v = String(getPref(key, def) || "").trim().replace(/\/+$/, "");
  if (!v || v === LEGACY_API) return def;
  return /^https?:\/\//.test(v) ? v : "http://" + v;
}

function readSettings() {
  return {
    apiBase:    endpointPref("apiBase"),
    ttsApiBase: endpointPref("ttsApiBase"),
  };
}

// 设置页修改后立即同步到所有已打开的面板
function watchSettings() {
  const apply = () => { for (const panel of panels.values()) Object.assign(panel.state, readSettings()); };
  settingObservers = SETTING_KEYS.map(key => Zotero.Prefs.registerObserver(PREF_KEY + key, apply, true));
}

function unwatchSettings() {
  for (const symbol of settingObservers) {
    try { Zotero.Prefs.unregisterObserver(symbol); } catch (_) {}
  }
  settingObservers = [];
}

var chromeHandle = null;
var styleSheetSvc = null;
var styleURI = null;
var katex = null;   // 启动时从 chrome/content/lib/katex.min.js 加载，用于渲染 LaTeX 公式

// 每个 pane 实例的状态（key = body 上的 data-uid）
const panels = new Map();

// ── 插件生命周期 ─────────────────────────────────────────────────────────────

function install() {}
function uninstall() {}

async function startup({ id, version, resourceURI, rootURI }, reason) {
  await Zotero.initializationPromise;
  if (!rootURI) rootURI = resourceURI.spec;
  if (!rootURI.endsWith("/")) rootURI += "/";

  // 1. 注册 chrome URI，使 chrome://inkbridge/content/... 可访问
  const aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
    .getService(Components.interfaces.amIAddonManagerStartup);
  chromeHandle = aomStartup.registerChrome(
    Services.io.newURI(rootURI + "manifest.json"),
    [["content", ADDON_REF, rootURI + "chrome/content/"]]
  );

  // 2. 向 L10nRegistry 注册 FTL 来源，让 Zotero 的 l10n 系统能找到我们的翻译文件
  try {
    const { L10nRegistry, FileSource } = ChromeUtils.importESModule(
      "resource://gre/modules/L10nRegistry.sys.mjs"
    );
    const src = new FileSource(ADDON_REF, ["en-US"], rootURI + "locale/{locale}/");
    L10nRegistry.getInstance().registerSources([src]);
  } catch (e) {
    Zotero.debug(`[InkBridge] L10nRegistry 注册失败: ${e}`);
  }

  // 3. 全局注册 CSS（AUTHOR_SHEET 在所有窗口中生效）
  try {
    styleSheetSvc = Components.classes["@mozilla.org/content/style-sheet-service;1"]
      .getService(Components.interfaces.nsIStyleSheetService);
    styleURI = Services.io.newURI(rootURI + "chrome/skin/panel.css");
    if (!styleSheetSvc.sheetRegistered(styleURI, styleSheetSvc.AUTHOR_SHEET)) {
      styleSheetSvc.loadAndRegisterSheet(styleURI, styleSheetSvc.AUTHOR_SHEET);
    }
  } catch (e) {
    Zotero.debug(`[InkBridge] CSS 注册失败: ${e}`);
  }

  // 4. 加载 KaTeX：截图翻译结果中的 LaTeX 公式渲染为 MathML（Zotero 原生支持，无需字体）
  try {
    const scope = {};
    scope.self = scope;   // KaTeX 的 UMD 包装会把 katex 挂到 self 上
    // Zotero 11 起加载 jar:/file: 脚本必须显式传 allowUnsafeURL
    Services.scriptloader.loadSubScriptWithOptions(
      rootURI + "chrome/content/lib/katex.min.js", { target: scope, allowUnsafeURL: true });
    katex = scope.katex || null;
  } catch (e) {
    Zotero.debug(`[InkBridge] KaTeX 加载失败: ${e}`);
  }

  // 5. 注册侧边栏 section（显示在 Zotero 条目面板右侧）
  Zotero.ItemPaneManager.registerSection({
    paneID:   "inkbridge",
    pluginID: ADDON_ID,
    header: {
      l10nID: "inkbridge-section-header",
      icon:   `chrome://${ADDON_REF}/content/icons/inkbridge-16.svg`,
    },
    sidenav: {
      l10nID: "inkbridge-section-sidenav",
      icon:   `chrome://${ADDON_REF}/content/icons/inkbridge-20.svg`,
    },
    onInit({ body, doc }) {
      body.style.cssText = "display:flex;flex-direction:column;overflow:hidden;padding:0;";
      buildUI(body, doc);
      // 让面板高度跟随条目面板的可用空间：撑满所在的滚动容器
      try {
        const win = doc.defaultView;
        const BOTTOM_GAP = 8;   // 底部留一点余量
        const MIN_HEIGHT = 300; // 兜底最小高度，避免被压到无法使用

        // 找到最近的可滚动祖先（Zotero 条目面板的滚动容器）
        const findScroller = () => {
          let el = body.parentElement;
          while (el && el !== doc.documentElement) {
            const oy = win.getComputedStyle(el).overflowY;
            if (oy === "auto" || oy === "scroll") return el;
            el = el.parentElement;
          }
          return doc.documentElement;
        };
        const scroller = findScroller();

        const fitHeight = () => {
          try {
            if (!win) return;
            // body 顶部相对滚动容器顶部的偏移（即上方控件占用的高度）
            const offset = body.getBoundingClientRect().top
                         - scroller.getBoundingClientRect().top;
            const avail = scroller.clientHeight - offset - BOTTOM_GAP;
            body.style.height = Math.max(MIN_HEIGHT, Math.round(avail)) + "px";
          } catch (_) {}
        };

        fitHeight();
        win?.requestAnimationFrame(fitHeight);  // 等布局稳定后再算一次
        win?.addEventListener("resize", fitHeight);
        body._aitResize = fitHeight;

        if (win?.ResizeObserver) {
          // 监听滚动容器本身：拖动分隔条 / 展开折叠其它 section 都会触发
          const ro = new win.ResizeObserver(fitHeight);
          ro.observe(scroller);
          if (scroller !== body.parentElement && body.parentElement) {
            ro.observe(body.parentElement);
          }
          body._aitRO = ro;
        }
      } catch (_) {}
    },
    onDestroy({ body }) {
      try { body._aitRO?.disconnect(); } catch (_) {}
      try {
        const win = body.ownerDocument?.defaultView;
        if (win && body._aitResize) win.removeEventListener("resize", body._aitResize);
      } catch (_) {}
      const uid = body.dataset.uid;
      disposePanel(panels.get(uid));
      if (uid) panels.delete(uid);
    },
    onRender() {},
  });

  // 6. 监听 PDF 选中文字事件
  Zotero.Reader.registerEventListener(
    "renderTextSelectionPopup",
    onReaderSelection,
    ADDON_ID
  );

  // 7. 已打开的主窗口挂上 F 快捷键（之后打开的窗口在 onMainWindowLoad 中挂）
  for (const win of Zotero.getMainWindows?.() || []) attachKeyHandler(win);

  // 8. 设置页：服务地址在 Zotero「设置 → 墨桥·InkBridge」中配置（插件卸载时 Zotero 自动注销）
  Zotero.InkBridge = { checkServices };
  watchSettings();
  Zotero.PreferencePanes.register({
    pluginID:    ADDON_ID,
    src:         rootURI + "preferences.xhtml",
    scripts:     [rootURI + "preferences.js"],
    stylesheets: [rootURI + "chrome/skin/prefs.css"],
    label:       "墨桥·InkBridge",
    image:       `chrome://${ADDON_REF}/content/icons/inkbridge-64.png`,
  });
}

async function onMainWindowLoad({ window }) {
  // 向每个窗口注入 FTL，section header 才能正确显示中文标题
  try {
    window.MozXULElement?.insertFTLIfNeeded(`${ADDON_REF}.ftl`);
  } catch (_) {}
  // 焦点在主窗口（如点过翻译面板）时也能按 F 翻译
  attachKeyHandler(window);
}

async function onMainWindowUnload({ window }) {}

function shutdown({ id, version, resourceURI, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) return;

  try { Zotero.Reader.unregisterEventListener("renderTextSelectionPopup", onReaderSelection); } catch (_) {}
  try { Zotero.ItemPaneManager.unregisterSection("inkbridge"); } catch (_) {}

  try {
    if (styleSheetSvc && styleURI &&
        styleSheetSvc.sheetRegistered(styleURI, styleSheetSvc.AUTHOR_SHEET)) {
      styleSheetSvc.unregisterSheet(styleURI, styleSheetSvc.AUTHOR_SHEET);
    }
  } catch (_) {}

  try {
    const { L10nRegistry } = ChromeUtils.importESModule(
      "resource://gre/modules/L10nRegistry.sys.mjs"
    );
    L10nRegistry.getInstance().removeSources([ADDON_REF]);
  } catch (_) {}

  detachKeyHandlers();
  unwatchSettings();
  delete Zotero.InkBridge;
  for (const panel of panels.values()) disposePanel(panel);
  panels.clear();
  katex = null;

  if (chromeHandle) { chromeHandle.destruct(); chromeHandle = null; }
}

// ── 选中事件 ─────────────────────────────────────────────────────────────────

function onReaderSelection(event) {
  const text = getSelectionText(event);
  if (!text) return;

  // 阅读器窗口及其中的 PDF 视图 iframe 挂上 F 快捷键（视图可能重建，每次选中时补挂）
  try {
    const readerWin = event.reader?._iframeWindow || event.doc?.defaultView;
    attachKeyHandler(readerWin);
    for (const frame of readerWin?.document?.querySelectorAll("iframe") || []) {
      attachKeyHandler(frame.contentWindow);
    }
  } catch (_) {}

  let merged = 0;   // 非自动模式下，本次选中是待翻译文本的第几段
  for (const panel of panels.values()) {
    if (panel.state.autoTranslate) {
      sendMessage(panel, text);
    } else {
      merged = Math.max(merged, appendSelection(panel, text));
    }
  }

  // 在选中弹窗中添加提示
  try {
    const note = event.doc.createElement("div");
    note.style.cssText =
      "margin-top:5px;padding:3px 8px;border-radius:4px;" +
      "background:#f0f7ff;color:#2b6fd6;font-size:11px;";
    note.textContent = getPref("autoTranslate", true) !== false
      ? "已发送至墨桥·InkBridge"
      : getPref("mergeSelections", false) === true
        ? `已加入待翻译（第 ${merged} 段）· 按 F 翻译`
        : "已放入输入框 · 按 F 翻译";
    event.append(note);
  } catch (_) {}
}

// 跨页合并：上一段以"字母-"结尾且下一段以小写字母开头时视为断词，去掉连字符直接拼接；否则用空格连接
function mergeSelection(prev, next) {
  prev = prev.replace(/\s+$/, "");
  next = next.replace(/^\s+/, "");
  if (!prev) return next;
  if (/[A-Za-z]-$/.test(prev) && /^[a-z]/.test(next)) return prev.slice(0, -1) + next;
  return prev + " " + next;
}

// 非自动模式：把选中文字放入输入框，返回当前段数。
// 开启「合并」时追加到已有内容后面，否则替换。不抢焦点，否则按 F 会输入到输入框里
function appendSelection(panel, text) {
  const ta = panel.els.textarea;
  if (!ta) return 0;
  const merge = panel.state.mergeSelections && !!ta.value.trim();
  // 同一选区的弹窗可能重复渲染，忽略与上一段相同的文本
  if (merge && text === panel.state.lastSegment) return panel.state.segments;
  ta.value = merge ? mergeSelection(ta.value, text) : text;
  panel.state.lastSegment = text;
  panel.state.segments = merge ? panel.state.segments + 1 : 1;
  ta.dispatchEvent(new ta.ownerDocument.defaultView.Event("input"));
  setStatus(panel, panel.state.segments > 1
    ? `已合并 ${panel.state.segments} 段 · 按 F 翻译`
    : "已放入输入框 · 按 F 翻译", false);
  return panel.state.segments;
}

// ── F 快捷键（非自动模式下翻译输入框中的待翻译文本）──────────────────────────

const keyWindows = new Set();

function attachKeyHandler(win) {
  if (!win || keyWindows.has(win)) return;
  // 清理已关闭的窗口（iframe 销毁后访问会抛 dead object）
  for (const w of keyWindows) {
    try { if (w.closed) keyWindows.delete(w); } catch (_) { keyWindows.delete(w); }
  }
  win.addEventListener("keydown", onTranslateKey, true);
  keyWindows.add(win);
}

function detachKeyHandlers() {
  for (const w of keyWindows) {
    try { w.removeEventListener("keydown", onTranslateKey, true); } catch (_) {}
  }
  keyWindows.clear();
}

function isEditable(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  return ["input", "textarea", "select"].includes(el.localName);
}

function onTranslateKey(e) {
  if (e.key !== "f" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.repeat || e.isComposing) return;
  // 正在输入框、批注编辑框等处打字时不拦截
  if (isEditable(e.target) || isEditable(e.target?.ownerDocument?.activeElement)) return;
  let handled = false;
  for (const panel of panels.values()) {
    if (panel.state.autoTranslate || panel.state.pending || !panel.els.textarea?.value.trim()) continue;
    submitFromInput(panel);
    handled = true;
  }
  // 没有待翻译文本时不拦截，F 保持原有行为
  if (handled) { e.preventDefault(); e.stopPropagation(); }
}

function getSelectionText(event) {
  const { params } = event;
  for (const v of [
    params?.annotation?.text,
    params?.annotation?.comment,
    params?.text,
    params?.selectionText,
  ]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  try {
    const s = event.reader?._iframeWindow?.getSelection?.().toString();
    if (s?.trim()) return s.trim();
  } catch (_) {}
  return "";
}

// ── Prefs ────────────────────────────────────────────────────────────────────

function getPref(key, fallback) {
  try {
    const v = Zotero.Prefs.get(PREF_KEY + key, true);
    return v === undefined ? fallback : v;
  } catch (_) { return fallback; }
}

function setPref(key, value) {
  try { Zotero.Prefs.set(PREF_KEY + key, value, true); } catch (_) {}
}

// ── UI 构建 ───────────────────────────────────────────────────────────────────

function h(doc, tag, attrs, children) {
  const el = doc.createElementNS(HTML_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "className")  el.className = v;
    else if (k === "text")  el.textContent = v;
    else if (k === "html")  el.innerHTML = v;
    else if (k.startsWith("on") && typeof v === "function")
      el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v);
  }
  for (const c of (children || [])) {
    if (typeof c === "string") el.appendChild(doc.createTextNode(c));
    else if (c) el.appendChild(c);
  }
  return el;
}

// 行内 $…$ / \(…\) 与独立 $$…$$ / \[…\] 公式
const MATH_RE = /(\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$[^$\n]+?\$)/g;

// 将 Markdown 文本直接渲染为 DOM 节点（除 KaTeX 生成的 MathML 外不经过 innerHTML）
// 支持：# 标题、**粗体**、`行内代码`、> 引用、--- 分割线、| 表格、- / 1. 列表（可嵌套）、段落
// opts.math：渲染 LaTeX 公式（仅用于截图翻译，避免普通文本里的 $ 被误判为公式）
function renderToDOM(raw, doc, opts = {}) {
  const frag = doc.createDocumentFragment();

  function el(tag) { return doc.createElementNS(HTML_NS, tag); }

  // 用 KaTeX 渲染为 MathML；公式有误或 KaTeX 不可用时显示 LaTeX 原文
  function appendMath(parent, part) {
    const display = part.startsWith("$$") || part.startsWith("\\[");
    // KaTeX 不支持 plain TeX 的 \eqno / \leqno 编号，改写为 \tag{…}
    const tex = (display || part.startsWith("\\(") ? part.slice(2, -2) : part.slice(1, -1)).trim()
      .replace(/\\l?eqno\s*\(?\s*([^()]*?)\s*\)?\s*$/, (_, n) => `\\tag{${n}}`);
    const span = el("span");
    span.className = display ? "ait-math ait-math-display" : "ait-math";
    span.title = tex;
    try {
      span.innerHTML = katex.renderToString(tex, { output: "mathml", displayMode: display, throwOnError: true });
    } catch (_) {
      span.textContent = part;
      span.classList.add("ait-math-raw");
    }
    parent.appendChild(span);
  }

  function appendInline(parent, text) {
    if (!opts.math || !katex) { appendRich(parent, text); return; }
    // split 带捕获组：奇数下标是公式，偶数下标是普通文本
    text.split(MATH_RE).forEach((part, i) => {
      if (!part) return;
      if (i % 2) appendMath(parent, part);
      else appendRich(parent, part);
    });
  }

  // 处理 ***粗斜体***、**粗体**、*斜体* 和 `code` 行内语法（斜体两侧星号须紧贴文字，避免误判乘号）
  function appendRich(parent, text) {
    const parts = text.split(/(\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|\*(?![\s*])[^*\n]*?[^\s*]\*|`[^`\n]+`)/g);
    for (const part of parts) {
      if (part.startsWith("***") && part.endsWith("***") && part.length > 6) {
        const strong = el("strong");
        const em = el("em");
        em.textContent = part.slice(3, -3);
        strong.appendChild(em);
        parent.appendChild(strong);
      } else if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        const strong = el("strong");
        strong.textContent = part.slice(2, -2);
        parent.appendChild(strong);
      } else if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
        const em = el("em");
        em.textContent = part.slice(1, -1);
        parent.appendChild(em);
      } else if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
        const code = el("code");
        code.textContent = part.slice(1, -1);
        parent.appendChild(code);
      } else if (part) {
        parent.appendChild(doc.createTextNode(part));
      }
    }
  }

  // 构建 Markdown 表格（| 开头 | 结尾的行集合）
  function buildTable(tableLines) {
    const table = el("table");
    table.className = "ait-table";
    let headerCells = null;
    let bodyRows = [];
    let pastSep = false;

    for (const line of tableLines) {
      // 分隔行：只包含 |、-、:、空格
      if (/^\|[\|\-\:\s]+\|$/.test(line) && line.includes("-")) {
        pastSep = true;
        continue;
      }
      const cells = line.slice(1, -1).split("|").map(c => c.trim());
      if (!pastSep) {
        headerCells = cells;
      } else {
        bodyRows.push(cells);
      }
    }

    if (headerCells) {
      const thead = el("thead");
      const tr = el("tr");
      for (const cell of headerCells) {
        const th = el("th");
        appendInline(th, cell);
        tr.appendChild(th);
      }
      thead.appendChild(tr);
      table.appendChild(thead);
    }

    if (bodyRows.length > 0) {
      const tbody = el("tbody");
      for (const row of bodyRows) {
        const tr = el("tr");
        for (const cell of row) {
          const td = el("td");
          appendInline(td, cell);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
    }
    return table;
  }

  const lines = raw.split("\n");
  let paraLines  = [];
  let tableLines = [];
  let inTable    = false;

  // 列表：栈中每层为 { indent, type, list, lastLi }；item 是当前列表项及其尚未渲染的文本行。
  // 文本等列表项结束时整体渲染，跨行的独立公式才能被 MATH_RE 匹配到
  let listStack = [];
  let item      = null;

  function flushItem() {
    if (!item) return;
    const text = item.lines.join("\n").trim();
    if (text) appendInline(item.li, text);
    item.lines = [];
  }

  function closeLists() {
    flushItem();
    item = null;
    listStack = [];
  }

  function addListItem(indent, marker, text) {
    flushItem();   // 先渲染上一项的文本，嵌套列表才会排在它后面
    const type = /\d/.test(marker) ? "ol" : "ul";
    while (listStack.length && listStack.at(-1).indent > indent) listStack.pop();
    let top = listStack.at(-1);
    if (top && top.indent === indent && top.type !== type) { listStack.pop(); top = listStack.at(-1); }
    if (!top || indent > top.indent) {
      const list = el(type);
      const start = parseInt(marker, 10);
      if (type === "ol" && start !== 1) list.setAttribute("start", String(start));
      (top ? top.lastLi : frag).appendChild(list);
      listStack.push(top = { indent, type, list, lastLi: null });
    }
    const li = el("li");
    top.list.appendChild(li);
    top.lastLi = li;
    item = { li, lines: [text] };
  }

  function flushPara() {
    if (!paraLines.length) return;
    const text = paraLines.join("\n").trim();
    if (text) {
      const p = el("p");
      appendInline(p, text);
      frag.appendChild(p);
    }
    paraLines = [];
  }

  function flushTable() {
    if (!tableLines.length) return;
    frag.appendChild(buildTable(tableLines));
    tableLines = [];
    inTable = false;
  }

  for (const line of lines) {
    const trimmed = line.trim();

    // 列表项：- / * / + 或 1. / 1) 后跟空白，按缩进嵌套
    const listMatch = line.match(/^([ \t]*)([-*+]|\d{1,3}[.)])[ \t]+(.*)$/);
    if (listMatch) {
      if (inTable) flushTable();
      flushPara();
      addListItem(listMatch[1].replace(/\t/g, "    ").length, listMatch[2], listMatch[3]);
      continue;
    }
    if (item) {
      // 空行不结束列表（项与项之间可能空行）；缩进的行是列表项的续行（如独立公式）；顶格的行结束列表
      if (trimmed === "") continue;
      if (/^[ \t]/.test(line)) { item.lines.push(trimmed); continue; }
      closeLists();
    }

    // 表格行：以 | 开头且以 | 结尾
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1) {
      if (!inTable) { flushPara(); inTable = true; }
      tableLines.push(trimmed);
      continue;
    }

    if (inTable) flushTable();

    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)/);
    if (hMatch) {
      flushPara();
      const h = el(`h${hMatch[1].length}`);
      appendInline(h, hMatch[2]);
      frag.appendChild(h);
    } else if (trimmed === "---" || trimmed === "***" || trimmed === "___") {
      flushPara();
      frag.appendChild(el("hr"));
    } else if (trimmed.startsWith("> ")) {
      flushPara();
      const bq = el("blockquote");
      appendInline(bq, trimmed.slice(2));
      frag.appendChild(bq);
    } else if (trimmed === "") {
      flushPara();
    } else {
      paraLines.push(line);
    }
  }

  if (inTable) flushTable();
  closeLists();
  flushPara();
  return frag;
}

function buildUI(body, doc) {
  const uid = Math.random().toString(36).slice(2, 10);
  body.dataset.uid = uid;

  const state = {
    uid,
    pending:       false,
    autoTranslate: getPref("autoTranslate", true) !== false,
    mergeSelections: getPref("mergeSelections", false) === true,   // 非自动模式下多次选中是否合并
    ...readSettings(),   // apiBase / ttsApiBase
    segments:      0,    // 非自动模式下输入框中已合并的选中段数
    lastSegment:   "",   // 上一次合并的选中文本，用于忽略重复事件
    cmdMatches:    [],   // 命令列表中当前显示的命令
    cmdIndex:      0,    // 命令列表中选中的一项
  };
  const els = {};
  panels.set(uid, { state, els });

  // ── 顶栏控件 ──
  els.statusDot  = h(doc, "span", { className: "ait-dot" });
  els.statusText = h(doc, "span", { className: "ait-status", text: "就绪" });

  // 开关：状态保存到 state[key] 和同名偏好
  const toggle = (key, label, onChange) => {
    const input = h(doc, "input", { type: "checkbox" });
    input.checked = state[key];
    input.addEventListener("change", () => {
      state[key] = input.checked;
      setPref(key, input.checked);
      onChange?.();
    });
    const el = h(doc, "label", { className: "ait-toggle" }, [input,
      h(doc, "span", { className: "ait-toggle-track" }),
      h(doc, "span", { className: "ait-toggle-label", text: label }),
    ]);
    return { el, input };
  };
  // 「合并」只在非自动模式下起作用，自动模式时置灰
  const syncMerge = () => {
    mergeToggle.input.disabled = state.autoTranslate;
    mergeToggle.el.classList.toggle("is-disabled", state.autoTranslate);
  };
  const autoToggle  = toggle("autoTranslate", "自动", syncMerge);
  const mergeToggle = toggle("mergeSelections", "合并");
  syncMerge();


  const clearBtn = h(doc, "button", {
    className: "ait-action-btn ait-action-ghost", type: "button", text: "清空",
    onclick: () => panelClear({ state, els }),
  });

  // ── 顶栏：标题 + 状态 + 开关（服务地址在 Zotero 设置中配置）──
  const topbar = h(doc, "div", { className: "ait-topbar" }, [
    h(doc, "div", { className: "ait-topbar-row" }, [
      h(doc, "div", { className: "ait-topbar-left" }, [
        els.statusDot,
        h(doc, "span", { className: "ait-title", text: "墨桥·InkBridge" }),
      ]),
      h(doc, "div", { className: "ait-topbar-right" }, [
        els.statusText,
        autoToggle.el,
        mergeToggle.el,
        clearBtn,
      ]),
    ]),
  ]);

  // ── 消息区（空状态 + 动态卡片）──
  els.empty = h(doc, "div", { className: "ait-empty" }, [
    h(doc, "div", { className: "ait-empty-icon", text: "✦" }),
    h(doc, "div", { text: "在 PDF 中选中英文，或在下方输入" }),
    h(doc, "div", { className: "ait-empty-sub", text: "截图后在输入框 Ctrl+V，可翻译含公式的内容" }),
    h(doc, "div", { className: "ait-empty-sub", text: "关闭「自动」后按 F 翻译，打开「合并」可把多次选中合在一起" }),
    h(doc, "div", { className: "ait-empty-sub", text: "输入 / 查看命令，如 /summary 总结当前论文" }),
  ]);
  els.messages = h(doc, "div", { className: "ait-messages" }, [els.empty]);

  // ── 输入区 ──
  els.textarea = h(doc, "textarea", {
    className:   "ait-input",
    placeholder: "输入英文，或 Ctrl+V 粘贴截图，/ 查看命令…  Enter 翻译",
    rows:        "1",
    spellcheck:  "false",
  });
  // 命令列表：输入框内容是 / 开头的单个词时显示在输入框上方
  els.cmdMenu = h(doc, "div", { className: "ait-cmd-menu", hidden: "" });
  els.textarea.addEventListener("keydown", e => {
    if (e.isComposing) return;
    if (!els.cmdMenu.hidden && cmdMenuKey({ state, els }, e)) { e.preventDefault(); return; }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitFromInput({ state, els });
    }
  });
  els.textarea.addEventListener("input", () => {
    els.textarea.style.height = "auto";
    els.textarea.style.height = Math.min(els.textarea.scrollHeight, 120) + "px";
    if (!els.textarea.value.trim()) { state.segments = 0; state.lastSegment = ""; }
    updateCmdMenu({ state, els });
  });
  els.textarea.addEventListener("blur",  () => hideCmdMenu({ state, els }));
  els.textarea.addEventListener("focus", () => updateCmdMenu({ state, els }));

  els.sendBtn = h(doc, "button", {
    className: "ait-send-btn", type: "button",
    onclick: () => submitFromInput({ state, els }),
  });
  const sendLabel = doc.createElementNS(HTML_NS, "span");
  sendLabel.textContent = "↑";
  els.sendBtn.appendChild(sendLabel);

  const inputArea = h(doc, "div", { className: "ait-input-area" }, [
    h(doc, "div", { className: "ait-input-wrap" }, [els.cmdMenu, els.textarea]),
    els.sendBtn,
  ]);

  // 粘贴截图：剪贴板里有图片时走截图翻译，否则按普通文本粘贴
  els.textarea.addEventListener("paste", e => {
    const file = imageFromTransfer(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    sendImage({ state, els }, file);
  });

  const root = h(doc, "div", { className: "ait-root" }, [topbar, els.messages, inputArea]);

  // 拖入图片文件到面板任意位置
  root.addEventListener("dragover", e => {
    const items = Array.from(e.dataTransfer?.items || []);
    if (items.some(i => i.kind === "file" && i.type.startsWith("image/"))) e.preventDefault();
  });
  root.addEventListener("drop", e => {
    const file = imageFromTransfer(e.dataTransfer);
    if (!file) return;
    e.preventDefault();
    sendImage({ state, els }, file);
  });

  body.appendChild(root);

  // 面板高度变化时（拖动分隔条、缩放窗口），让最新一轮继续占满可视区
  const win = doc.defaultView;
  if (win?.ResizeObserver) {
    els.messagesRO = new win.ResizeObserver(() => fitTurn({ els }));
    els.messagesRO.observe(els.messages);
  }

}

// ── 消息卡片 ──────────────────────────────────────────────────────────────────

// 每一轮翻译（原文卡 + 结果卡）放在一个 .ait-turn 里。
// 最新一轮至少占满消息区的可视高度，并滚动到顶部：历史对话被推到上方，滚轮向上即可查看。

// 让最新一轮的最小高度 = 可视高度 − 轮间距 − 底部内边距，
// 这样才能滚到"上方只留一个轮间距"的位置，上一轮恰好完全移出视口
function fitTurn(panel) {
  const box = panel.els.messages, turn = panel.els.turn;
  if (!box || !turn) return;
  const cs = box.ownerDocument.defaultView.getComputedStyle(box);
  const gap = parseFloat(cs.rowGap) || 0;
  turn.style.minHeight = Math.max(0, box.clientHeight - gap - parseFloat(cs.paddingBottom)) + "px";
}

function startTurn(panel) {
  const doc = panel.els.messages.ownerDocument;
  if (panel.els.empty.parentElement === panel.els.messages)
    panel.els.messages.removeChild(panel.els.empty);
  if (panel.els.turn) panel.els.turn.style.minHeight = "";   // 上一轮恢复自然高度
  panel.els.turn = h(doc, "div", { className: "ait-turn" });
  panel.els.messages.appendChild(panel.els.turn);
  fitTurn(panel);
  return panel.els.turn;
}

// 把最新一轮滚到顶部，上方只留一个轮间距（.ait-messages 设置了 scroll-behavior: smooth）
function scrollTurnToTop(panel) {
  const box = panel.els.messages, turn = panel.els.turn;
  if (!box || !turn) return;
  const gap = parseFloat(box.ownerDocument.defaultView.getComputedStyle(box).rowGap) || 0;
  box.scrollTop += turn.getBoundingClientRect().top - box.getBoundingClientRect().top - gap;
}

function appendUserMsg(panel, text, label = "原文") {
  const doc = panel.els.messages.ownerDocument;
  const content = h(doc, "div", { className: "ait-msg-content" });
  content.textContent = text;
  const card = h(doc, "div", { className: "ait-msg ait-msg-user" }, [
    h(doc, "div", { className: "ait-msg-label", text: label }),
    content,
  ]);
  startTurn(panel).appendChild(card);
}

// 结果卡底部的「复制原文 / 复制译文」，读取 view.source / view.translation；完成后再显示
// 传入 panel 时左侧加「朗读 英 🔊 美 🔊」，朗读卡片中的英文
function copyActions(doc, view, panel) {
  const copySrc = h(doc, "button", { className: "ait-mini-btn", type: "button", text: "复制原文",
    onclick: () => copyText(doc, view.source, copySrc) });
  const copyTrans = h(doc, "button", { className: "ait-mini-btn", type: "button", text: "复制译文",
    onclick: () => copyText(doc, view.translation, copyTrans) });
  if (panel) {
    view.readGroup = h(doc, "span", { className: "ait-read" }, [
      h(doc, "span", { className: "ait-read-label", text: "朗读" }),
      speakButtons(doc, () => englishText(view), (text, accent, btn) => playTTS(panel, text, accent, btn)),
    ]);
  }
  return h(doc, "div", { className: "ait-card-actions", hidden: "" }, [view.readGroup, copySrc, copyTrans]);
}

// 翻译完成后显示按钮行；卡片中没有英文时隐藏朗读
function showActions(view) {
  view.actions.hidden = false;
  if (view.readGroup) view.readGroup.hidden = !englishText(view);
}

// 卡片中可朗读的英文：后端判定译成英文（direction = "en"）时是译文，否则是原文
function englishText(view) {
  const text = view.direction === "en" ? view.translation : view.source;
  return text && /[A-Za-z]{2}/.test(text) ? text : "";
}

// 「英 🔊」「美 🔊」发音按钮
function speakButtons(doc, text, speak) {
  return h(doc, "span", { className: "ait-speak" }, TTS_ACCENTS.map(([accent, label]) => {
    const btn = h(doc, "button", { className: "ait-speak-btn", type: "button", text: label + " 🔊" });
    btn.addEventListener("click", () => speak(typeof text === "function" ? text() : text, accent, btn));
    return btn;
  }));
}

// 合成并播放 text（去公式、去 Markdown、长文本分段都由后端完成）。
// 同一面板只保留最后一次点击：再次点击正在播放的按钮 = 停止
function playTTS(panel, text, accent, btn) {
  if (panel.state.audioBtn === btn) { stopAudio(panel); return; }
  stopAudio(panel);
  if (!text) return;
  const win = panel.els.messages.ownerDocument.defaultView;
  const seq = panel.state.ttsSeq = (panel.state.ttsSeq || 0) + 1;
  panel.state.audioBtn = btn;
  btn.classList.add("is-playing");
  const alive = () => seq === panel.state.ttsSeq && panel.state.audioBtn === btn;

  const fetchAudio = () => new Promise((resolve, reject) => {
    const xhr = newXHR();
    openRequest(xhr, "GET", `${panel.state.ttsApiBase}/tts?text=${encodeURIComponent(text)}&accent=${accent}`);
    xhr.responseType = "blob";
    xhr.timeout = 60000;
    xhr.onload = () => (xhr.status === 200 ? resolve(xhr.response) : reject(new Error("tts")));
    xhr.onerror = xhr.ontimeout = () => reject(new Error("tts"));
    xhr.send();
  });

  (async () => {
    try {
      const blob = await fetchAudio();
      if (!alive()) return;
      await playBlob(panel, win, blob);
      if (alive()) stopAudio(panel);
    } catch (e) {
      if (!alive()) return;
      stopAudio(panel);
      setStatus(panel, e.message === "play" ? "无法播放音频" : "发音服务不可用", false);
    }
  })();
}

// 播放一段音频，播完或被 stopAudio 暂停时结束
function playBlob(panel, win, blob) {
  return new Promise((resolve, reject) => {
    const src = win.URL.createObjectURL(blob);
    const audio = new win.Audio(src);
    const finish = () => { win.URL.revokeObjectURL(src); resolve(); };
    audio.addEventListener("ended", finish);
    audio.addEventListener("pause", finish);
    panel.state.audio = audio;
    audio.play().catch(() => { win.URL.revokeObjectURL(src); reject(new Error("play")); });
  });
}

// 停止当前播放并取消按钮高亮
function stopAudio(panel) {
  const { audio, audioBtn } = panel.state;
  panel.state.audio = null;
  panel.state.audioBtn = null;
  audioBtn?.classList.remove("is-playing");
  try { audio?.pause(); } catch (_) {}
}

// 词典卡片的一个词条（后端已整理好）：单词 + 音标 + 标签，按词性分行的释义，词形变化
function dictEntryNodes(doc, entry, speak) {
  const nodes = [h(doc, "div", { className: "ait-dict-head" }, [
    entry.is_lemma ? h(doc, "span", { className: "ait-dict-lemma-tag", text: "原形" }) : null,
    h(doc, "span", { className: entry.is_lemma ? "ait-dict-word is-lemma" : "ait-dict-word", text: entry.word }),
    entry.phonetic ? h(doc, "span", { className: "ait-dict-phonetic", text: `/${entry.phonetic}/` }) : null,
    speakButtons(doc, entry.word, speak),
    ...entry.badges.map(b => h(doc, "span", { className: "ait-dict-badge", text: b })),
  ])];
  for (const sense of entry.senses) {
    nodes.push(h(doc, "div", { className: "ait-dict-sense" }, sense.pos
      ? [h(doc, "span", { className: "ait-dict-pos", text: sense.pos }), h(doc, "span", { text: sense.text })]
      : [h(doc, "span", { text: sense.text })]));
  }
  if (entry.forms.length) {
    nodes.push(h(doc, "div", { className: "ait-dict-forms" },
      entry.forms.flatMap((f, i) => [i ? " · " : null, f.name + " ", h(doc, "b", { text: f.value })])));
  }
  return nodes;
}

// 汉英查词的一个英文候选：单词、音标、标签，下方是包含查询词的那条释义，查询词高亮
function zhCandidateNode(doc, term, c, speak) {
  return h(doc, "div", { className: "ait-zh-cand" }, [
    h(doc, "div", { className: "ait-dict-head" }, [
      h(doc, "span", { className: "ait-zh-word", text: c.word }),
      c.phonetic ? h(doc, "span", { className: "ait-dict-phonetic", text: `/${c.phonetic}/` }) : null,
      speakButtons(doc, c.word, speak),
      ...c.badges.map(b => h(doc, "span", { className: "ait-dict-badge", text: b })),
    ]),
    h(doc, "div", { className: "ait-zh-sense" }, c.sense.split(term).flatMap((part, i) =>
      [i ? h(doc, "mark", { text: term }) : null, part])),
  ]);
}

// 查词结果卡（后端 /dict 的结果）：英文词 = 词条 + 原形词条；中文词 = 英文候选列表
function appendDictMsg(panel, hit) {
  const doc = panel.els.messages.ownerDocument;
  const speak = (text, accent, btn) => playTTS(panel, text, accent, btn);
  const zh = hit.kind === "zh";
  const view = { source: zh ? hit.term : hit.word, translation: hit.copy };
  const nodes = zh
    ? hit.candidates.map(c => zhCandidateNode(doc, hit.term, c, speak))
    : hit.entries.flatMap(e => e.is_lemma
      ? [h(doc, "div", { className: "ait-dict-lemma" }, dictEntryNodes(doc, e, speak))]
      : dictEntryNodes(doc, e, speak));
  const actions = copyActions(doc, view);
  actions.hidden = false;
  const card = h(doc, "div", { className: "ait-msg ait-msg-ai" }, [
    h(doc, "div", { className: "ait-msg-header" }, [
      h(doc, "span", { className: "ait-avatar", text: "词" }),
      h(doc, "span", { className: "ait-msg-label", text: zh ? "汉英词典" : "词典" }),
    ]),
    h(doc, "div", { className: "ait-msg-content ait-dict" }, nodes),
    actions,
  ]);
  (panel.els.turn || startTurn(panel)).appendChild(card);
  scrollTurnToTop(panel);
}

// 文本翻译结果卡：译文 + 复制按钮
function appendAiMsg(panel, source, label = "译文") {
  const doc = panel.els.messages.ownerDocument;
  const view = { source, translation: "", direction: "zh" };
  view.content = h(doc, "div", { className: "ait-msg-content ait-streaming" });
  view.content.appendChild(cursorNode(doc));
  view.actions = copyActions(doc, view, panel);
  const card = h(doc, "div", { className: "ait-msg ait-msg-ai" }, [
    h(doc, "div", { className: "ait-msg-header" }, [
      h(doc, "span", { className: "ait-avatar", text: "AI" }),
      view.label = h(doc, "span", { className: "ait-msg-label", text: label }),
    ]),
    view.content,
    view.actions,
  ]);
  (panel.els.turn || startTurn(panel)).appendChild(card);
  scrollTurnToTop(panel);
  return view;
}

// 流式输出末尾的闪烁光标
function cursorNode(doc) {
  const cur = doc.createElementNS(HTML_NS, "span");
  cur.className = "ait-cursor";
  return cur;
}

// Markdown 渲染结果；streaming 时末尾加光标
function renderText(text, doc, streaming, opts) {
  const frag = renderToDOM(text, doc, opts);
  if (streaming) frag.appendChild(cursorNode(doc));
  return frag;
}

// ── 面板状态 ──────────────────────────────────────────────────────────────────

function setStatus(panel, text, busy) {
  if (panel.els.statusText) panel.els.statusText.textContent = text;
  if (panel.els.statusDot)
    panel.els.statusDot.className = "ait-dot" + (busy ? " is-busy" : "");
}

// 面板销毁或插件卸载时：停止尺寸监听和服务检测定时器
function disposePanel(panel) {
  if (!panel) return;
  try { panel.els.messagesRO?.disconnect(); } catch (_) {}
  stopAudio(panel);
}

function panelClear(panel) {
  panel.state.pending      = false;
  panel.state.segments     = 0;
  panel.state.lastSegment  = "";
  if (panel.els.textarea) { panel.els.textarea.value = ""; panel.els.textarea.style.height = ""; }
  panel.els.messages?.replaceChildren(panel.els.empty);
  panel.els.turn = null;
  setStatus(panel, "就绪", false);
}

// ── 发送逻辑（每次独立翻译，不带历史）────────────────────────────────────────

function submitFromInput(panel) {
  const text = panel.els.textarea?.value?.trim();
  if (!text) return;
  // 「/ + 单个词」按命令处理；其他以 / 开头的文本（如路径）照常翻译
  const m = text.match(/^\/([A-Za-z]+)$/);
  if (m) {
    const cmd = COMMANDS.find(c => c.name === m[1].toLowerCase());
    if (cmd) runCommand(panel, cmd);
    else setStatus(panel, `未知命令 ${text}，输入 / 查看可用命令`, false);
    return;
  }
  clearInput(panel);
  sendMessage(panel, text);
}

function clearInput(panel) {
  const ta = panel.els.textarea;
  if (ta) { ta.value = ""; ta.style.height = ""; }
  panel.state.segments = 0;
  panel.state.lastSegment = "";
  hideCmdMenu(panel);
}

// ── 输入框命令（输入 / 弹出列表）────────────────────────────────────────────

function runCommand(panel, cmd) {
  // 需要模型的命令在有任务进行时不执行，保留输入，完成后再按 Enter 即可
  if (cmd.needsModel && panel.state.pending) {
    hideCmdMenu(panel);
    return;
  }
  clearInput(panel);
  cmd.run(panel);
}

// 输入框内容为「/ + 单个词」时返回匹配的命令（可能为空数组），否则返回 null（不显示列表）
function matchCommands(value) {
  const m = value.match(/^\/(\S*)$/);
  if (!m) return null;
  const q = m[1].toLowerCase();
  return COMMANDS.filter(c => c.name.startsWith(q));
}

function updateCmdMenu(panel) {
  const { state, els } = panel;
  const matches = matchCommands(els.textarea.value);
  if (!matches) { hideCmdMenu(panel); return; }
  const doc = els.textarea.ownerDocument;
  state.cmdMatches = matches;
  state.cmdIndex = 0;
  els.cmdMenu.replaceChildren(...(matches.length ? matches.map((cmd, i) => {
    const row = h(doc, "div", { className: "ait-cmd-item" + (i === 0 ? " is-active" : "") }, [
      h(doc, "span", { className: "ait-cmd-name", text: "/" + cmd.name }),
      h(doc, "span", { className: "ait-cmd-desc", text: cmd.desc }),
    ]);
    // 用 mousedown 并阻止默认行为：输入框不会先失焦把列表收起
    row.addEventListener("mousedown", e => { e.preventDefault(); runCommand(panel, cmd); });
    row.addEventListener("mouseenter", () => setCmdIndex(panel, i));
    return row;
  }) : [h(doc, "div", { className: "ait-cmd-empty", text: "没有匹配的命令" })]));
  els.cmdMenu.hidden = false;
}

function setCmdIndex(panel, index) {
  panel.state.cmdIndex = index;
  Array.from(panel.els.cmdMenu.children).forEach((row, i) => row.classList.toggle("is-active", i === index));
}

function hideCmdMenu(panel) {
  if (panel.els.cmdMenu) panel.els.cmdMenu.hidden = true;
  panel.state.cmdMatches = [];
  panel.state.cmdIndex = 0;
}

// 命令列表显示时的按键：↑↓ 选择，Tab 补全，Enter 执行，Esc 关闭；返回 true 表示已处理
function cmdMenuKey(panel, e) {
  const { state, els } = panel;
  const n = state.cmdMatches.length;
  if (e.key === "Escape") { hideCmdMenu(panel); return true; }
  if (!n) return false;   // 没有匹配的命令：Enter 照常提交，会提示未知命令
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    setCmdIndex(panel, (state.cmdIndex + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    return true;
  }
  const cmd = state.cmdMatches[state.cmdIndex];
  if (e.key === "Tab" && !e.shiftKey) {
    els.textarea.value = "/" + cmd.name;
    updateCmdMenu(panel);
    return true;
  }
  if (e.key === "Enter" && !e.shiftKey) { runCommand(panel, cmd); return true; }
  return false;
}

async function sendMessage(panel, userText) {
  const text = userText.trim();
  if (!text || panel.state.pending) return;
  panel.state.pending = true;

  const doc = panel.els.messages?.ownerDocument;
  if (!doc) { panel.state.pending = false; return; }

  appendUserMsg(panel, userText);

  // 先查词：是否属于单词 / 短语 / 中文词、查英文还是中文，都由后端判断；查不到或服务不可用时交给翻译
  try {
    const hit = await requestJSON("GET", `${panel.state.ttsApiBase}/dict?q=${encodeURIComponent(text)}`, null, 5000);
    if (hit?.kind === "en" || hit?.kind === "zh") {
      appendDictMsg(panel, hit);
      setStatus(panel, "查词完成", false);
      panel.state.pending = false;
      return;
    }
  } catch (e) {
    Zotero.debug(`[InkBridge] 查词失败: ${e}`);
  }

  const view = appendAiMsg(panel, text);
  setStatus(panel, "翻译中…", true);

  try {
    // 不跟随滚动：本轮已对齐到顶部，译文在下方增长
    const done = await streamTask(`${panel.state.apiBase}/translate`, { text }, (ev, fields) => {
      if (ev.type === "start") {
        view.direction = ev.direction;
        if (ev.direction === "en") view.label.textContent = "译文（英）";
      } else if (ev.type === "status") {
        setStatus(panel, ev.text, true);
      } else if (ev.field === "text") {
        view.content.replaceChildren(renderText(fields.text, doc, true));
      }
    });
    view.translation = done.fields.text || "";
    view.content.replaceChildren(renderText(view.translation, doc, false));
    view.content.className = "ait-msg-content";
    showActions(view);
    setStatus(panel, done.status || "完成", false);
  } catch (err) {
    Zotero.debug(`[InkBridge] sendMessage 失败: ${err?.stack || err?.message || err}`);
    view.content.className = "ait-msg-content ait-error";
    view.content.textContent = "失败：" + (err?.message || "未知错误");
    setStatus(panel, "失败", false);
  }

  panel.state.pending = false;
}

// ── 截图翻译 ──────────────────────────────────────────────────────────────────

// 从剪贴板 / 拖放数据中取第一张图片
function imageFromTransfer(dt) {
  if (!dt) return null;
  for (const item of Array.from(dt.items || [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) return item.getAsFile();
  }
  return Array.from(dt.files || []).find(f => f.type.startsWith("image/")) || null;
}

// 读入图片为 data URL（转 PNG、透明背景填白、按长边缩小都在后端完成）
function readImage(win, file) {
  return new Promise((resolve, reject) => {
    const reader = new win.FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function copyText(doc, text, btn) {
  if (!text) return;
  try { doc.defaultView?.navigator?.clipboard?.writeText(text); } catch (_) {}
  const old = btn.textContent;
  btn.textContent = "已复制";
  doc.defaultView?.setTimeout(() => { btn.textContent = old; }, 1500);
}

function appendUserImage(panel, dataURL) {
  const doc = panel.els.messages.ownerDocument;
  const card = h(doc, "div", { className: "ait-msg ait-msg-user" }, [
    h(doc, "div", { className: "ait-msg-label", text: "截图" }),
    h(doc, "div", { className: "ait-msg-content ait-msg-image-wrap" }, [
      h(doc, "img", { className: "ait-msg-image", src: dataURL, alt: "截图" }),
    ]),
  ]);
  startTurn(panel).appendChild(card);
}

// 截图翻译结果卡：可折叠的识别原文 + 译文 + 复制按钮
function appendOcrMsg(panel) {
  const doc = panel.els.messages.ownerDocument;
  const view = { source: "", translation: "", direction: "zh" };
  view.sourceBody = h(doc, "div", { className: "ait-ocr-source-body" });
  view.details = h(doc, "details", { className: "ait-ocr-source", open: "" }, [
    h(doc, "summary", { text: "识别原文" }),
    view.sourceBody,
  ]);
  view.trans = h(doc, "div", { className: "ait-ocr-trans" });
  view.content = h(doc, "div", { className: "ait-msg-content ait-streaming" }, [view.details, view.trans]);
  view.actions = copyActions(doc, view, panel);
  const card = h(doc, "div", { className: "ait-msg ait-msg-ai" }, [
    h(doc, "div", { className: "ait-msg-header" }, [
      h(doc, "span", { className: "ait-avatar", text: "AI" }),
      view.label = h(doc, "span", { className: "ait-msg-label", text: "截图翻译" }),
    ]),
    view.content,
    view.actions,
  ]);
  (panel.els.turn || startTurn(panel)).appendChild(card);
  scrollTurnToTop(panel);
  return view;
}

function renderOcr(view, doc, parts, streaming) {
  const withCursor = frag => {
    const cur = doc.createElementNS(HTML_NS, "span");
    cur.className = "ait-cursor";
    frag.appendChild(cur);
    return frag;
  };
  // 译文开始输出后自动收起原文，只在切换的那一刻收起一次，之后尊重用户的展开/收起
  if (parts.hasTranslation && !view.collapsed) { view.details.open = false; view.collapsed = true; }
  const src = renderToDOM(parts.source, doc, { math: true });
  view.sourceBody.replaceChildren(streaming && !parts.hasTranslation ? withCursor(src) : src);
  const trans = renderToDOM(parts.translation, doc, { math: true });
  view.trans.replaceChildren(streaming && parts.hasTranslation ? withCursor(trans) : trans);
  view.source = parts.source;
  view.translation = parts.translation;
}

async function sendImage(panel, file) {
  if (panel.state.pending) return;
  panel.state.pending = true;

  const doc = panel.els.messages?.ownerDocument;
  if (!doc) { panel.state.pending = false; return; }

  let view = null;
  try {
    const dataURL = await readImage(doc.defaultView, file);
    appendUserImage(panel, dataURL);
    view = appendOcrMsg(panel);
    setStatus(panel, "识别中…", true);

    // 后端先识别原文（公式为 LaTeX），再按文本翻译的规则翻译
    const parts = { source: "", translation: "", hasTranslation: false };
    const done = await streamTask(`${panel.state.apiBase}/ocr`, { image: dataURL }, (ev, fields) => {
      if (ev.type === "status") { setStatus(panel, ev.text, true); return; }
      if (ev.type === "phase") {
        parts.hasTranslation = true;
        view.direction = ev.direction;
        if (ev.direction === "en") view.label.textContent = "截图翻译（英）";
      }
      parts.source = fields.source || "";
      parts.translation = fields.translation || "";
      renderOcr(view, doc, parts, true);
    });
    parts.source = done.fields.source || "";
    parts.translation = done.fields.translation || "";

    renderOcr(view, doc, parts, false);
    view.content.className = "ait-msg-content";
    showActions(view);
    if (!parts.translation) view.details.open = true;   // 没有译文时展开原文
    setStatus(panel, done.status || "完成", false);
  } catch (err) {
    Zotero.debug(`[InkBridge] sendImage 失败: ${err?.stack || err?.message || err}`);
    if (!view) { startTurn(panel); view = appendOcrMsg(panel); }   // 读图失败时单独成一轮
    view.details.hidden = true;
    view.content.className = "ait-msg-content ait-error";
    view.trans.textContent = "失败：" + (err?.message || "未知错误");
    setStatus(panel, "失败", false);
  }

  panel.state.pending = false;
}

// ── 论文总结（/summary）──────────────────────────────────────────────────────

// 当前论文的 PDF 附件：优先取当前阅读器标签页打开的文件，在文库视图中取选中条目的 PDF
async function currentPdf(panel) {
  const win = panel.els.messages.ownerDocument.defaultView;
  let item = null;
  try {
    const reader = Zotero.Reader.getByTabID(win.Zotero_Tabs.selectedID);
    if (reader) item = Zotero.Items.get(reader.itemID) || null;   // 找不到时返回 false
  } catch (_) {}
  if (!item) {
    try { item = win.ZoteroPane?.getSelectedItems()?.[0] || null; } catch (_) {}
  }
  if (item?.isRegularItem()) item = await item.getBestAttachment();
  return item && item.isPDFAttachment() ? item : null;
}

function paperTitle(pdf) {
  return pdf.parentItem?.getField("title") || pdf.getField("title") || "当前论文";
}

// 用 Zotero 内置的 PDF 解析提取全文（整理换行、超长时截断由后端完成）
async function extractPaperText(pdf) {
  const res = await Zotero.PDFWorker.getFullText(pdf.id, null, true);
  return typeof res === "string" ? res : res?.text || "";
}

// 总结卡：Markdown + 公式渲染，完成后显示「复制」
function appendAnswerMsg(panel, label) {
  const doc = panel.els.messages.ownerDocument;
  const view = { text: "" };
  view.note = h(doc, "div", { className: "ait-msg-note", hidden: "" });
  view.body = h(doc, "div");
  view.content = h(doc, "div", { className: "ait-msg-content ait-streaming" }, [view.note, view.body]);
  const copyBtn = h(doc, "button", { className: "ait-mini-btn", type: "button", text: "复制",
    onclick: () => copyText(doc, view.text, copyBtn) });
  view.actions = h(doc, "div", { className: "ait-card-actions", hidden: "" }, [copyBtn]);
  const card = h(doc, "div", { className: "ait-msg ait-msg-ai" }, [
    h(doc, "div", { className: "ait-msg-header" }, [
      h(doc, "span", { className: "ait-avatar", text: "AI" }),
      h(doc, "span", { className: "ait-msg-label", text: label }),
    ]),
    view.content,
    view.actions,
  ]);
  renderAnswer(view, doc, "", true);
  (panel.els.turn || startTurn(panel)).appendChild(card);
  scrollTurnToTop(panel);
  return view;
}

function renderAnswer(view, doc, text, streaming) {
  view.text = text;
  const frag = renderToDOM(text, doc, { math: true });
  if (streaming) {
    const cur = doc.createElementNS(HTML_NS, "span");
    cur.className = "ait-cursor";
    frag.appendChild(cur);
  }
  view.body.replaceChildren(frag);
}

// 提取当前 PDF 全文（含参考文献），交给后端总结；不保留对话上下文
async function summarizePaper(panel) {
  if (panel.state.pending) return;
  const doc = panel.els.messages?.ownerDocument;
  if (!doc) return;
  panel.state.pending = true;

  let view = null;
  try {
    const pdf = await currentPdf(panel);
    if (!pdf) throw new Error("没有找到 PDF：请在阅读器中打开论文，或在文库中选中带 PDF 的条目");
    const title = paperTitle(pdf);
    appendUserMsg(panel, title, "总结论文");
    view = appendAnswerMsg(panel, "论文总结");

    setStatus(panel, "读取论文…", true);
    const text = await extractPaperText(pdf);
    if (!text.trim()) throw new Error("没有从 PDF 中提取到文字，可能是扫描版 PDF");

    setStatus(panel, "总结中…", true);
    const done = await streamTask(`${panel.state.apiBase}/summarize`, { text, title }, (ev, fields) => {
      if (ev.type === "status") setStatus(panel, ev.text, true);
      else if (ev.type === "notice") { view.note.textContent = ev.text; view.note.hidden = false; }
      else if (ev.field === "text") renderAnswer(view, doc, fields.text, true);
    });

    renderAnswer(view, doc, done.fields.text || "", false);
    view.content.className = "ait-msg-content";
    view.actions.hidden = false;
    setStatus(panel, done.status || "完成", false);
  } catch (err) {
    Zotero.debug(`[InkBridge] summarizePaper 失败: ${err?.stack || err?.message || err}`);
    if (!view) { appendUserMsg(panel, "/summary", "命令"); view = appendAnswerMsg(panel, "论文总结"); }
    view.content.className = "ait-msg-content ait-error";
    view.content.textContent = "失败：" + (err?.message || "未知错误");
    setStatus(panel, "失败", false);
  }

  panel.state.pending = false;
}

// ── XHR（mozBackgroundRequest 绕过 Firefox 私有网络访问限制）────────────────

function newXHR() {
  let xhr;
  try {
    xhr = new XMLHttpRequest();
  } catch (_) {
    xhr = Components.classes["@mozilla.org/xmlextras/xmlhttprequest;1"]
      .createInstance(Components.interfaces.nsIXMLHttpRequest);
  }
  try { xhr.mozBackgroundRequest = true; } catch (_) {}
  return xhr;
}

// 打开请求并禁止写入 Zotero 的 HTTP 缓存：发音音频、服务响应都不应落盘
function openRequest(xhr, method, url) {
  xhr.open(method, url, true);
  try {
    const { nsIRequest } = Components.interfaces;
    xhr.channel.loadFlags |= nsIRequest.INHIBIT_CACHING | nsIRequest.LOAD_BYPASS_CACHE;
  } catch (_) {}
}

// 服务地址部分（协议 + 主机 + 端口），用于错误提示
function originOf(url) {
  return url.replace(/^(https?:\/\/[^/]+).*$/, "$1");
}

// 传入 body 时以 JSON 发送；连接失败、超时或非 200 时 reject
function requestJSON(method, url, body, timeout) {
  return new Promise((resolve, reject) => {
    const xhr = newXHR();
    openRequest(xhr, method, url);
    if (body != null) xhr.setRequestHeader("Content-Type", "application/json");
    xhr.timeout = timeout;
    xhr.onload = () => {
      if (xhr.status !== 200) { reject(new Error(`HTTP ${xhr.status}`)); return; }
      try { resolve(JSON.parse(xhr.responseText || "null")); } catch (_) { resolve(null); }
    };
    xhr.onerror   = () => reject(new Error(`无法连接到 ${originOf(url)}，请确认服务已启动`));
    xhr.ontimeout = () => reject(new Error("连接超时"));
    try { xhr.send(body == null ? null : JSON.stringify(body)); } catch (e) { reject(e); }
  });
}

// ── 设置页接口（preferences.js 通过 Zotero.InkBridge 调用）───────────────

// 检测两个服务：{ api: { reachable, ok, model, ocr }, aux: { reachable, tts, dict, rows } }
async function checkServices() {
  const { apiBase, ttsApiBase } = readSettings();
  const [api, aux] = await Promise.all([
    requestJSON("GET", apiBase + "/health", null, 5000).catch(() => null),
    requestJSON("GET", ttsApiBase + "/health", null, 5000).catch(() => null),
  ]);
  return {
    api: { reachable: !!api, ok: api?.status === "ok", model: api?.model || "", ocr: !!api?.backends?.ocr },
    aux: { reachable: !!aux, tts: !!aux?.tts, dict: aux?.dict || "", rows: aux?.rows || 0 },
  };
}

// 调用后端的流式任务（SSE，事件格式见 tools/pipeline.py）。
// fields 累积各字段（text / source / translation）的当前文字；onEvent(ev, fields) 每个事件回调一次。
// 收到 done 时 resolve { status, fields }；error 事件、连接失败或长时间无数据时 reject
function streamTask(url, body, onEvent) {
  return new Promise((resolve, reject) => {
    const xhr = newXHR();
    openRequest(xhr, "POST", url);
    xhr.setRequestHeader("Content-Type", "application/json");
    // 不用 XHR 的"总时长"超时：流式回答越长总耗时越久，会被误判超时。
    // 改用"空闲超时"——只要后端还在持续输出就不算超时。
    xhr.timeout = 0;

    const win = (typeof Zotero !== "undefined" && Zotero.getMainWindow) ? Zotero.getMainWindow() : null;
    const IDLE_MS = 120000;   // 120 秒内没有任何新数据才判定超时
    const fields = {};
    let idleTimer = null;
    let offset = 0;
    let settled = false;

    function clearIdle() {
      if (idleTimer != null) { try { win?.clearTimeout(idleTimer); } catch (_) {} idleTimer = null; }
    }
    function armIdle() {
      clearIdle();
      idleTimer = win?.setTimeout(() => {
        settle(() => reject(new Error("请求超时（长时间无响应）")));
        try { xhr.abort(); } catch (_) {}
      }, IDLE_MS);
    }
    function settle(fn) { if (!settled) { settled = true; clearIdle(); fn(); } }

    function handle(ev) {
      if (ev.type === "delta") fields[ev.field] = (fields[ev.field] || "") + ev.text;
      else if (ev.type === "reset") fields[ev.field] = ev.text;
      else if (ev.type === "error") {
        settle(() => reject(new Error(ev.message || "后端出错")));
        try { xhr.abort(); } catch (_) {}
        return;
      }
      else if (ev.type === "done") { settle(() => resolve({ status: ev.status || "", fields })); return; }
      try { onEvent(ev, fields); } catch (e) { Zotero.debug(`[InkBridge] 渲染失败: ${e}`); }   // 隔离界面异常
    }

    // 只消费到最后一个换行，未收完整的行留到下次，避免 JSON 被截断丢字
    function parseNew() {
      if (xhr.status !== 200) return;   // 错误响应是普通 JSON，交给 onload 处理
      const end = xhr.responseText.lastIndexOf("\n") + 1;
      if (end <= offset) return;
      const chunk = xhr.responseText.slice(offset, end);
      offset = end;
      for (const line of chunk.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:") || settled) continue;
        let ev;
        try { ev = JSON.parse(trimmed.slice(5)); } catch (_) { continue; }
        handle(ev);
      }
    }

    function httpError() {
      let msg = `HTTP ${xhr.status}`;
      try { msg = JSON.parse(xhr.responseText).error || msg; } catch (_) {}
      return new Error(msg);
    }

    xhr.onprogress = () => {
      if (settled) return;   // 已收到 done / error：剩余数据不再处理，也不再计时
      armIdle();
      try { parseNew(); } catch (e) { settle(() => reject(e)); }
    };
    xhr.onload     = () => {
      try {
        if (xhr.status !== 200) { settle(() => reject(httpError())); return; }
        parseNew();
        settle(() => reject(new Error("连接意外中断")));   // 正常结束时已在 done 事件中 resolve
      } catch (e) { settle(() => reject(e)); }
    };
    xhr.onerror    = () => settle(() => reject(new Error(`无法连接到 ${originOf(url)}，请确认服务已启动`)));
    xhr.ontimeout  = () => settle(() => reject(new Error("请求超时")));
    xhr.onabort    = () => settle(() => reject(new Error("已取消")));
    xhr.send(JSON.stringify(body));
    armIdle();   // 启动空闲计时；之后每次收到数据都会重置
  });
}
