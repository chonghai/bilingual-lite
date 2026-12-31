// 统一的脚本注入 / 自愈模块（background 与 popup 共用）：
// 脚本清单、版本号、存活探测、补注入只在这里维护一份，避免 background.js 和 popup.js 各写一套后漂移。
globalThis.BTInject = (() => {
  const VER = (() => { try { return browser.runtime.getManifest().version; } catch (_) { return ''; } })();
  // scripting 的 files 统一用前导斜杠（相对扩展根目录）：在 popup/options 这类子目录页面里，
  // 写相对路径会被解析成 /popup/content/... 而加载失败
  const extFile = f => '/' + f;
  const withTimeout = (p, ms) => Promise.race([
    Promise.resolve(p).catch(() => null),
    new Promise(r => setTimeout(() => r(null), ms || 800))
  ]);
  const isYoutubeUrl = u => {
    try { return /^(www|m)\.youtube\.com$/i.test(new URL(String(u || '')).hostname); } catch (_) { return false; }
  };
  const log = (...a) => { try { console.warn('[bilingual-lite]', ...a); } catch (_) {} };

  async function insertCss(tabId, file) {
    try {
      await withTimeout(browser.scripting.insertCSS({ target: { tabId }, files: [extFile(file)] }), 1000);
      return true;
    } catch (e) { log('insertCSS failed:', file, e); return false; }
  }
  async function runFiles(tabId, files, world) {
    try {
      const opt = { target: { tabId }, files: files.map(extFile) };
      if (world) opt.world = world;
      await browser.scripting.executeScript(opt);
      return true;
    } catch (e) { log('executeScript failed:', files.join(','), e); return false; }
  }

  async function injectTranslate(tabId) {
    await insertCss(tabId, 'content/content.css');
    return runFiles(tabId, ['lib/shared.js', 'content/translate.js']);
  }
  async function injectYoutube(tabId) {
    await insertCss(tabId, 'content/youtube.css');
    let ok = true;
    // 顺序不能乱：page-hook 先写好会话标识，keys.js 再挂键盘，youtube.js 最后接管
    if (!(await runFiles(tabId, ['content/page-hook.js'], 'MAIN'))) ok = false;
    if (!(await runFiles(tabId, ['content/keys.js']))) ok = false;
    if (!(await runFiles(tabId, ['lib/shared.js', 'content/youtube.js']))) ok = false;
    return ok;
  }

  async function getTranslateState(tabId) {
    let st = null;
    try { st = await withTimeout(browser.tabs.sendMessage(tabId, { type: 'getState' }), 600); } catch (_) {}
    return { state: st || null, ok: !!(st && st.ver === VER) };
  }
  async function getYoutubeState(tabId) {
    let st = null;
    try { st = await withTimeout(browser.tabs.sendMessage(tabId, { type: 'yt:getState' }), 600); } catch (_) {}
    return { state: st || null, ok: !!(st && st.ver === VER) };
  }

  // 确保该标签页需要的脚本都是当前版本；返回探测结果，调用方可直接用于界面展示
  async function ensure(tabId, url, opts) {
    if (tabId == null) return { tr: null, yt: null };
    const o = opts || {};
    const ytPage = isYoutubeUrl(url);
    const tr = await getTranslateState(tabId);
    if (!tr.ok && o.translate !== false) {
      await injectTranslate(tabId);
      tr.state = (await getTranslateState(tabId)).state;
    }
    let yt = { state: null, ok: false };
    if (ytPage && o.youtube !== false) {
      yt = await getYoutubeState(tabId);
      if (!yt.ok) {
        await injectYoutube(tabId);
        yt.state = (await getYoutubeState(tabId)).state;
      }
    }
    return { tr: tr.state, yt: yt.state };
  }

  return { VER, extFile, withTimeout, isYoutubeUrl, injectTranslate, injectYoutube, getTranslateState, getYoutubeState, ensure };
})();
void 0;
