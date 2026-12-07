// 短句译文缓存落盘：同一句（字幕、标题、按钮）不必重复请求，请求少 = 更不容易被限流
const CACHE_KEY = 'trCache';
let saveTimer = 0;

(async () => {
  try {
    const o = await browser.storage.local.get(CACHE_KEY);
    if (o && Array.isArray(o[CACHE_KEY])) Engines.restore(o[CACHE_KEY]);
  } catch (_) { /* 存储不可用也不影响翻译，只是少一层加速 */ }
})();

function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = 0;
    try { await browser.storage.local.set({ [CACHE_KEY]: Engines.snapshot() }); } catch (_) {}
  }, 1500);
}

browser.runtime.onMessage.addListener(msg => {
  if (!msg) return;
  if (msg.type === 'translate') {
    return (async () => {
      try {
        const texts = Array.isArray(msg.texts) ? msg.texts.map(t => String(t == null ? '' : t)) : null;
        if (!texts || !texts.length) return { ok: true, results: [] };
        const s = await BT.get();
        const out = await Engines.translate(texts, {
          engine: msg.engine || s.engine,
          from: msg.from || s.sourceLang,
          to: msg.to || s.targetLang,
          settings: s
        });
        saveSoon();
        return { ok: true, results: out.results, note: out.note };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    })();
  }
  if (msg.type === 'probe') {
    return (async () => {
      try {
        const s = await BT.get();
        return { ok: true, items: await Engines.probe(s) };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    })();
  }
});

browser.commands.onCommand.addListener(async cmd => {
  if (cmd !== 'toggle-translate') return;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id != null) browser.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {});
  } catch (_) { /* 忽略：受限页面无法查询或发送 */ }
});
