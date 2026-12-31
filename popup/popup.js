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

  // 注入/版本/脚本清单统一由 BTInject 维护（与 background 共用，避免两处清单漂移）
  const MY_VER = BTInject.VER;
  if ($('ver')) $('ver').textContent = MY_VER;
  const stampStale = st => (st && st.ver !== MY_VER ? Object.assign({}, st, { stale: true }) : st);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const liveUrl = async id => {
    try { const t = await browser.tabs.get(id); return (t && t.url) || ''; } catch (_) { return ''; }
  };

  // 插件安装/更新后，已经打开的标签页里没有内容脚本：这里按需补齐当前版本（缺哪个补哪个）
  async function inject(tabId) {
    if (!browser.scripting || !browser.scripting.executeScript) return null;
    const url = await liveUrl(tabId);
    await BTInject.ensure(tabId, url);
    return send({ type: 'getState' });
  }

  // 内容脚本虽然已在 document_start 注入，但扩展刚更新后的旧标签页里可能没有：
  // 直接判"不支持翻译"就成了假报错。先等页面加载完，再按需注入一次。
  async function readyState(id) {
    let st = await send({ type: 'getState' });
    if (st && st.ver === MY_VER) {
      // translate 正常时也顺手确认 YouTube 三件套版本（缺了/旧了现场补，不等刷新）
      const url = await liveUrl(id);
      if (BTInject.isYoutubeUrl(url)) {
        try { await BTInject.ensure(id, url, { translate: false }); } catch (_) {}
      }
      return st;
    }
    // 页面里跑的是旧版脚本（扩展重载/更新后旧标签页很常见）：注入当前版本替换它。
    // 当前版本的脚本会同步销毁旧实例；极老版本（没有销毁接口）才会残留，标记 stale 提示刷新
    if (st) return stampStale(await inject(id) || st);
    for (let i = 0; i < 30; i++) {
      let tab = null;
      try { tab = await browser.tabs.get(id); } catch (_) { return null; }
      const status = tab && tab.status;
      if (!status) return null;                    // 拿不到状态：多半是受限页面
      // 内容脚本在 document_start 注入：loading 阶段其实就可能已经能响应了，先多问几次，
      // 别只盯着 status 等——页面加载慢（YouTube 常见）时干等会超时误判"不支持"
      st = await send({ type: 'getState' });
      if (st && st.ver === MY_VER) return st;
      if (status !== 'loading') {
        const got = await inject(id);              // 已可注入（interactive/complete）：补注入一次
        if (got && got.ver === MY_VER) return got;
        if (got) return stampStale(got);
        if (st) return stampStale(st);
        if (status === 'complete') return null;    // 加载完还注入不进去：受限页面（about:、扩展商店等）
      }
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
    $('hint').textContent = state.stale ? '检测到旧版页面脚本，请刷新页面（Ctrl+R）' : '快捷键 Alt + A';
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
    const paintYt = y => {
      const lang = y && y.lang && y.lang !== 'live' ? y.lang : '?';
      // dbg 是渲染侧给出的原因：只在真有异常时显示，字幕间隙（gap）属于正常现象
      const bad = !!(y && y.hasCues && !y.same && !y.shown && /^(no-|init|same-track)/.test(y.dbg || ''));
      $('ytStatus').textContent = !y ? '字幕脚本未就绪：刷新页面后重试'
        : y.ver !== MY_VER ? '字幕脚本版本过旧：刷新页面（Ctrl+R）后重试'
        : !y.enabled ? '双语字幕已关闭'
        : y.same ? `字幕轨是 ${lang}（与目标语言相同），无法生成双语`
        : !y.hasCues ? (y.rateWait > 0 ? `字幕请求被限流，${y.rateWait} 秒后自动重试`
          : y.idleMs != null && y.idleMs < 8000 ? '正在获取字幕轨…' : '尚未抓到字幕轨（视频需有字幕，或刷新页面重试）')
        : y.harvest ? `正在逐句识别原生字幕 · 已译 ${y.done}/${y.cues}`
          + (y.why ? ` · 翻译失败：${y.why}` : y.shown ? ' · 显示中' : '')
        : `字幕轨 ${lang} · 已译 ${y.done}/${y.cues}`
          + (bad ? ` · 未显示（${y.dbg}）` : y.shown ? ' · 显示中' : '')
          + (!y.done && y.why ? ` · 翻译失败：${y.why}` : '');
    };
    // 状态会一直变（获取字幕轨 → 翻译进度 → 显示中），弹窗开着期间定时刷新，
    // 别让"正在获取"那一瞬间的静态快照一直挂着误导成"尚未抓到"
    let ytTick = 0;
    const poll = async () => {
      const y = await send({ type: 'yt:getState' });
      paintYt(y);
    };
    await poll();
    const timer = setInterval(() => {
      if (++ytTick > 900) { clearInterval(timer); return; }   // 弹窗通常很快就关了，兜底防止长期定时
      poll();
    }, 1000);
    window.addEventListener('pagehide', () => clearInterval(timer));
  }
})();
