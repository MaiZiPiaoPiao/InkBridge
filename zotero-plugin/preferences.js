/* global Zotero, window, document */
// 「墨桥·InkBridge」设置页脚本：在设置窗口的沙箱中运行，通过 Zotero.InkBridge 调用插件

window.AITPrefs = {
  keys: ["apiBase", "ttsApiBase"],

  init() {
    document.getElementById("ait-pref-test").addEventListener("command", () => this.test());
    this.test();
  },

  // 检测两个服务，结果显示在各行右侧
  async test() {
    const api = Zotero.InkBridge;
    if (!api) return;
    const show = (key, text, cls) => {
      const el = document.getElementById("ait-status-" + key);
      el.textContent = text;
      el.className = "ait-pref-status " + cls;
    };
    for (const key of this.keys) show(key, "检测中…", "");
    const { api: mt, aux } = await api.checkServices();

    if (!mt.reachable) show("apiBase", "● 无法连接", "is-down");
    else if (!mt.ok) show("apiBase", "● 翻译模型未就绪", "is-down");
    else show("apiBase", `● 可用（${mt.model}${mt.ocr ? "" : "，截图识别未启动"}）`, mt.ocr ? "is-up" : "is-down");

    const dict = { ok: "", outdated: "，词典需重新生成", missing: "，没有词典" }[aux.dict] ?? "";
    if (!aux.reachable) show("ttsApiBase", "● 无法连接", "is-down");
    else if (!aux.tts) show("ttsApiBase", `● 发音服务未启动${dict}`, "is-down");
    else show("ttsApiBase", `● 可用${dict}`, dict ? "is-down" : "is-up");
  },
};
