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

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // 内容脚本要等 document_idle 才注入：页面还在加载时弹窗开太早会问不到状态，
  // 直接判"不支持翻译"就成了假报错。先等页面加载完，再按需注入一次。
  async function readyState(id) {
    let st = await send({ type: 'getState' });
    if (st) return st;
    for (let i = 0; i < 25; i++) {
      let tab = null;
      try { tab = await browser.tabs.get(id); } catch (_) { return null; }
      const status = tab && tab.status;
      if (!status) return null;                    // 拿不到状态：多半是受限页面
      if (status === 'loading') { await sleep(200); continue; }   // 还在加载：等它到 interactive/complete
      st = await send({ type: 'getState' });       // 内容脚本可能已经自然加载好了
      if (st) return st;
      st = await inject(id);
      if (st) return st;
      if (status === 'complete') return null;      // 加载完还注入不进去：受限页面（about:、扩展商店等）
      await sleep(200);
    }
    return null;
  }

  // 主按钮：翻译 / 显示原文
  const main = $('main');
  main.disabled = true;
  $('hint').textContent = '正在连接页面…';
  let state = tabId == null ? null : await readyState(tabId);

  // 弹窗可能在导航途中打开：等页面就绪后重新取一次地址，避免拿 about:newtab 的 host 去判断站点规则
  if (state && tabId != null) {
    try {
      const t = await browser.tabs.get(tabId);
      if (t && t.url) host = new URL(t.url).hostname;
    } catch (_) {}
  }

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
    main.disabled = false;
    $('hint').textContent = '快捷键 Alt + A';
    paintMain();
    // 规则按"后缀"匹配：example.com 也覆盖 www.example.com，所以这里用同一套判断
    const site = BT.cleanDomain(host);
    const mine = d => { const n = BT.cleanDomain(d); return !!n && (site === n || site.endsWith('.' + n)); };
    const rule = BT.siteRule(s, host);
    $('host').textContent = rule === 'never' ? host + '（永不自动翻译）' : host;
    $('auto').checked = rule === 'auto';
    main.onclick = async () => { state = await send({ type: 'toggle' }); paintMain(); window.close(); };
    $('auto').onchange = async e => {
      const on = e.target.checked;
      const auto = s.autoSites.filter(d => !mine(d));
      const never = s.neverSites.filter(d => !mine(d));      // 勾上"总是"就把同域名的"永不"清掉，避免两条规则互相压制
      if (on && site) auto.push(site);
      await save({ autoSites: auto, neverSites: never });
      // 勾选立刻开始翻译；取消则把当前页的译文停掉，别让开关和页面状态对不上
      if (on && !state.active) { state = await send({ type: 'setActive', value: true }); paintMain(); }
      if (!on && state.active) { state = await send({ type: 'setActive', value: false }); paintMain(); }
      $('host').textContent = host;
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
