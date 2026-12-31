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

// 字幕轨翻译缓存（扩展源 IndexedDB，按视频 + 轨道 + 设置签名）：重看/刷新/重载扩展后秒出已译字幕
// 只存译文数组与校验信息（不存凭据）；LRU 上限 60 条 / 30MB；只接受来自当前 YouTube 标签且视频 ID 一致的请求
const SUBCACHE_DB = 'bt-subcache';
const SUBCACHE_LIMIT = 60;
const SUBCACHE_BYTES = 30 * 1024 * 1024;
let subDbPromise = null;
function subDb() {
  if (!subDbPromise) {
    subDbPromise = new Promise((resolve, reject) => {
      try {
        if (!globalThis.indexedDB) { reject(new Error('no-idb')); return; }
        const req = indexedDB.open(SUBCACHE_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('index')) db.createObjectStore('index', { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch (_) {} subDbPromise = null; };
          resolve(db);
        };
        req.onerror = () => { subDbPromise = null; reject(req.error || new Error('idb')); };
      } catch (e) { subDbPromise = null; reject(e); }
    });
  }
  return subDbPromise;
}
const idbReq = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = tx => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = tx.onabort = () => rej(tx.error || new Error('tx'));
});
async function subCacheGet(id) {
  const db = await subDb();
  const tx = db.transaction('entries', 'readonly');
  const e = await idbReq(tx.objectStore('entries').get(id));
  return e || null;
}
async function subCachePut(entry) {
  const raw = JSON.stringify(entry);
  if (raw.length > 4 * 1024 * 1024) return false;      // 单条上限 4MB，避免一条巨轨卡死存储
  const db = await subDb();
  const clean = JSON.parse(raw);
  const tx = db.transaction(['entries', 'index'], 'readwrite');
  tx.objectStore('entries').put(clean);
  tx.objectStore('index').put({ id: clean.id, bytes: raw.length, lastUsed: Date.now() });
  await txDone(tx);
  // LRU 清理：按最近使用保留 60 条且总量不超过 30MB（分事务做，避免等待期间事务失效）
  try {
    const txR = db.transaction('index', 'readonly');
    const all = await idbReq(txR.objectStore('index').getAll());
    all.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
    let bytes = 0;
    const drop = [];
    for (let i = 0; i < all.length; i++) {
      bytes += all[i].bytes || 0;
      if (i >= SUBCACHE_LIMIT || bytes > SUBCACHE_BYTES) drop.push(all[i].id);
    }
    if (drop.length) {
      const tx2 = db.transaction(['entries', 'index'], 'readwrite');
      const ent = tx2.objectStore('entries'), idx = tx2.objectStore('index');
      drop.forEach(id => { ent.delete(id); idx.delete(id); });
      await txDone(tx2).catch(() => {});
    }
  } catch (_) {}
  return true;
}
// 从发送方标签页地址推断当前视频 ID（与 page-hook/youtube.js 共用 BT.videoIdFromUrl 同一套规则）
function senderVideoId(url) {
  try {
    const u = new URL(url);
    if (!/^(www|m)\.youtube\.com$/i.test(u.hostname)) return '';
    return BT.videoIdFromUrl(url);
  } catch (_) { return ''; }
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg) return;
  // 内容脚本用来判断"自己这个实例还能不能和扩展通信"（重载扩展后旧实例的通道会断）
  if (msg.type === '__btPing') return Promise.resolve({ ok: true });
  // 快捷键在 youtube.js 没就绪时发来的求助：现场补齐 YouTube 脚本并转发一次开关
  if (msg.type === 'yt:ensure') {
    return (async () => {
      try {
        const tabId = sender && sender.tab && sender.tab.id;
        if (tabId == null) return { ok: false };
        await BTInject.injectYoutube(tabId);
        try { await browser.tabs.sendMessage(tabId, { type: 'yt:toggle' }); } catch (_) {}
        return { ok: true };
      } catch (_) { return { ok: false }; }
    })();
  }
  if (msg.type === 'subCacheGet' || msg.type === 'subCachePut') {
    return (async () => {
      try {
        const tabUrl = sender && ((sender.tab && sender.tab.url) || sender.url) || '';
        const vid = senderVideoId(tabUrl) || senderVideoId((sender && sender.url) || '');
        if (!vid) return { ok: false, entry: null };
        if (msg.type === 'subCacheGet') {
          const id = String(msg.id || '');
          if (!id || id.length > 300 || id.indexOf(vid + '|') !== 0) return { ok: true, entry: null };
          const entry = await subCacheGet(id);
          if (!entry || entry.videoId !== vid) return { ok: true, entry: null };
          return { ok: true, entry };
        }
        const e = msg.entry;
        if (!e || typeof e !== 'object' || e.videoId !== vid || typeof e.id !== 'string' ||
            e.id.length > 300 || e.id.indexOf(vid + '|') !== 0) return { ok: false };
        await subCachePut(e);
        return { ok: true };
      } catch (_) { return { ok: false, entry: null }; }
    })();
  }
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

// Alt+A：内容脚本没就绪（页面刚开、扩展刚更新后的旧标签页）时现场注入一次再发，
// 不然快捷键按下去毫无反应，用户只能去点工具栏图标
const MY_VER = BTInject.VER;

async function toggleTab(tabId) {
  let res = null;
  try { res = await browser.tabs.sendMessage(tabId, { type: 'toggle' }); } catch (_) {}
  // translate.js 正常时会返回 { active }；拿不到（没注入 / 扩展更新后的旧标签页 / 只剩 youtube.js 的监听）
  // 就现场注入一次再发，别让快捷键按下去毫无反应
  if (res && typeof res.active === 'boolean' && res.ver === MY_VER) return res;
  try {
    await BTInject.injectTranslate(tabId);
    return await browser.tabs.sendMessage(tabId, { type: 'toggle' });
  } catch (_) { return null; }
}

// 扩展更新/重载后，已打开标签页里的旧内容脚本会失效；YouTube 又是 SPA，站内跳转不会重新注入。
// 页面地址变化或加载完成时探一下内容脚本，缺哪个补哪个（translate 与 YouTube 三件套分别校验版本）
const healing = new Set();
async function healTab(tabId, url) {
  if (!tabId || !/^https?:\/\//i.test(url || '')) return;
  if (healing.has(tabId)) return;
  healing.add(tabId);
  try {
    await BTInject.ensure(tabId, url);
  } catch (_) { /* 单个标签页失败不影响其它标签页 */ }
  finally {
    setTimeout(() => healing.delete(tabId), 800);
  }
}

if (browser.tabs && browser.tabs.onUpdated) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== 'complete') return;
    healTab(tabId, changeInfo.url || (tab && tab.url));
  });
}
if (browser.tabs && browser.tabs.onActivated) {
  browser.tabs.onActivated.addListener(async info => {
    try {
      const tab = await browser.tabs.get(info.tabId);
      healTab(info.tabId, tab && tab.url);
    } catch (_) {}
  });
}
// 扩展重载/浏览器启动后，把已打开的标签页都检查一遍（内容脚本失效的补上，正常的直接返回）
(async () => {
  try {
    if (!browser.tabs || !browser.tabs.query) return;
    const tabs = await browser.tabs.query({});
    for (const t of tabs || []) if (t && t.id != null) healTab(t.id, t.url);
  } catch (_) {}
})();

browser.commands.onCommand.addListener(async cmd => {
  if (cmd !== 'toggle-translate') return;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id != null) await toggleTab(tab.id);
  } catch (_) { /* 忽略：受限页面无法查询或发送 */ }
});
