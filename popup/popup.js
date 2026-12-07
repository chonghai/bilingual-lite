(async () => {
  const $ = id => document.getElementById(id);
  const fill = (sel, list) => list.forEach(([v, n]) => { const o = document.createElement('option'); o.value = v; o.textContent = n; sel.appendChild(o); });
  const bindSeg = (id, value, onPick) => {
    const box = $(id);
    const paint = v => box.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
    paint(value);
    box.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      paint(b.dataset.v); onPick(b.dataset.v);
    });
  };

  let s = await BT.get();
  const save = async patch => { s = await BT.save(patch); };

  const tabs = await browser.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const tab = tabs && tabs[0];
  const tabId = tab && tab.id != null ? tab.id : null;
  const send = m => tabId == null ? Promise.resolve(null) : browser.tabs.sendMessage(tabId, m).catch(() => null);

  let host = '';
  try { host = new URL(tab.url).hostname; } catch (_) {}

  // 控件
  fill($('targetLang'), BT.LANGS); $('targetLang').value = s.targetLang;
  fill($('engine'), BT.ENGINES); $('engine').value = s.engine;
  $('targetLang').onchange = e => save({ targetLang: e.target.value });
  $('engine').onchange = e => save({ engine: e.target.value });
  bindSeg('displayMode', s.displayMode, v => save({ displayMode: v }));
  bindSeg('ytOrder', s.yt.order, v => save({ yt: { order: v } }));

  $('ytEnabled').checked = s.yt.enabled;
  $('ytEnabled').onchange = e => save({ yt: { enabled: e.target.checked } });
  $('openOptions').onclick = () => { browser.runtime.openOptionsPage(); window.close(); };

  // 插件安装/更新后，已经打开的标签页里没有内容脚本：这里按需注入一次
  async function inject(tabId) {
    if (!browser.scripting || !browser.scripting.executeScript) return null;
    try { await browser.scripting.insertCSS({ target: { tabId }, files: ['content/content.css'] }); } catch (_) {}
    try {
      await browser.scripting.executeScript({ target: { tabId }, files: ['lib/shared.js', 'content/translate.js'] });
    } catch (_) { return null; }
    return send({ type: 'getState' });
  }

  // 主按钮：翻译 / 显示原文
  const main = $('main');
  let state = await send({ type: 'getState' });
  if (!state && tabId != null) state = await inject(tabId);

  const paintMain = () => {
    main.classList.toggle('on', !!(state && state.active));
    main.textContent = state && state.active ? '显示原文' : '翻译网页';
  };

  if (!state) {
    main.disabled = true;
    main.textContent = '当前页面不支持翻译';
    $('hint').textContent = '可在普通网页中刷新后重试';
    $('auto').disabled = true;
    $('host').textContent = '';
  } else {
    paintMain();
    $('host').textContent = host;
    $('auto').checked = BT.matchSite(s.autoSites, host);
    main.onclick = async () => { state = await send({ type: 'toggle' }); paintMain(); window.close(); };
    $('auto').onchange = async e => {
      const list = s.autoSites.filter(d => BT.cleanDomain(d) !== BT.cleanDomain(host));
      if (e.target.checked && BT.cleanDomain(host)) list.push(BT.cleanDomain(host));
      await save({ autoSites: list });
      if (e.target.checked && !state.active) { state = await send({ type: 'setActive', value: true }); paintMain(); }
    };
  }

  // YouTube 页面上顺带显示字幕抓取状态，便于判断卡在哪一步
  if (/^(www|m)\.youtube\.com$/.test(host)) {
    const y = await send({ type: 'yt:getState' });
    const lang = y && y.lang ? y.lang : '?';
    // dbg 是渲染侧给出的原因：只在真有异常时显示，字幕间隙（gap）属于正常现象
    const bad = !!(y && y.hasCues && !y.same && !y.shown && /^(no-|init|same-track)/.test(y.dbg || ''));
    $('ytStatus').textContent = !y ? '字幕脚本未就绪：刷新页面后重试'
      : !y.enabled ? '双语字幕已关闭'
      : y.same ? `字幕轨是 ${lang}（与目标语言相同），无法生成双语`
      : !y.hasCues ? '尚未抓到字幕轨（视频需有字幕）'
      : `字幕轨 ${lang} · 已译 ${y.done}/${y.cues}`
        + (bad ? ` · 未显示（${y.dbg}）` : y.shown ? ' · 显示中' : '')
        + (!y.done && y.why ? ` · 翻译失败：${y.why}` : '');
  }
})();
