// YouTube 双语字幕：抓字幕轨 -> 分块翻译 -> 自绘双语字幕层
(() => {
  if (window.__btYT) return;
  window.__btYT = true;

  // 一块 50 条 / 3000 字符：批量接口一次能带走几十段，请求数少一个数量级，也就不容易被限流
  const CHUNK = 50;
  const CHUNK_CHARS = 3000;
  let settings = null;
  let enabled = true;
  let pending = null;   // 最近捕获的字幕轨 { key, lang, cues }
  let job = null;       // 正在使用的任务
  let tracks = [];      // 播放器给出的字幕轨列表
  let fetching = '';    // 正在下载的轨，避免重复请求
  let trackTries = 0;   // requestTracks 重试次数
  let trackTimer = 0;
  let overlay = null, btn = null, toastEl = null, toastTimer = null, noSubTimer = null;
  let loadTimer = null, noteShown = false;
  let lastKey = '';            // 上次渲染的字幕指纹，避免每帧写 DOM
  let rafId = 0, boundVideo = null, playerW = 0, ytOn = false;
  let boxW = 0;                 // 视频画面实际宽（有黑边时比播放器窄，字幕按它算宽度）
  let sameNotified = false;    // "轨已是目标语言"只提示一次
  let whyFail = '';            // 最近一次翻译失败原因（弹窗/看门狗用）
  const origTried = new Set(); // 已尝试回抓过的"被播放器翻译过的轨"
  const altTried = new Set();  // 已尝试替换过的"同语言轨"

  const send = m => browser.runtime.sendMessage(m);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const getPlayer = () => document.getElementById('movie_player') || document.getElementById('shorts-player') ||
    document.querySelector('.html5-video-player');
  // 页面里可能同时存在多个 <video>（迷你播放器、预览…）：优先播放器容器里的那个，其次正在播放的
  function getVideo() {
    const p = getPlayer();
    const inPlayer = p && p.querySelector('video.video-stream, video.html5-main-video, video');
    if (inPlayer) return inPlayer;
    const all = Array.from(document.querySelectorAll('video'));
    return all.find(v => !v.paused && v.readyState > 0) || all[0] || null;
  }
  const cmd = (name, extra) => { try { window.postMessage({ __btCmd: name, ...(extra || {}) }, '*'); } catch (_) {} };
  const htmlDecoder = new DOMParser();
  const decode = s => htmlDecoder.parseFromString(s, 'text/html').documentElement.textContent;

  function videoId() {
    try {
      const u = new URL(location.href);
      const q = u.searchParams.get('v');
      if (q) return q;
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/);
      return m ? m[1] : '';
    } catch (_) { return ''; }
  }

  // ---------------- 字幕解析 ----------------
  function parseTimedText(body) {
    body = (body || '').trim();
    if (!body) return [];
    const out = [];
    try {
      if (body[0] === '{') {                       // json3
        const j = JSON.parse(body);
        for (const ev of j.events || []) {
          if (!ev.segs) continue;
          const t = ev.segs.map(s => s.utf8 || '').join('').replace(/\s*\n\s*/g, ' ').trim();
          if (!t) continue;
          const s = (ev.tStartMs || 0) / 1000;
          out.push({ s, e: s + (ev.dDurationMs || 0) / 1000, t });
        }
      } else if (body[0] === '<') {                // srv3 (<p t d>) 或旧版 (<text start dur>)
        const doc = new DOMParser().parseFromString(body, 'text/xml');
        doc.querySelectorAll('p').forEach(p => {
          const t = (p.textContent || '').replace(/\s*\n\s*/g, ' ').trim();
          if (!t) return;
          const s = Number(p.getAttribute('t') || 0) / 1000;
          out.push({ s, e: s + Number(p.getAttribute('d') || 0) / 1000, t });
        });
        if (!out.length) doc.querySelectorAll('text').forEach(n => {
          const t = decode(n.textContent || '').replace(/\s*\n\s*/g, ' ').trim();
          if (!t) return;
          const s = Number(n.getAttribute('start') || 0);
          out.push({ s, e: s + Number(n.getAttribute('dur') || 0), t });
        });
      }
    } catch (_) { return []; }
    out.sort((a, b) => a.s - b.s);
    // 时间轴归一：缺 d/dur 时用下一条的起点补结束时间，否则字幕中间会有大段空白（表现就是"不显示"）
    for (let i = 0; i < out.length; i++) {
      const c = out[i], next = out[i + 1];
      const gap = next ? Math.max(0.6, Math.min(next.s - c.s, 8)) : 3;
      if (!(c.e > c.s + 0.15)) c.e = c.s + gap;
      else if (next && c.e > next.s + 6) c.e = Math.min(c.e, next.s + 6);   // 结束时间异常长则截断
    }
    return out;
  }

  function lastStarted(cues, t) {
    let lo = 0, hi = cues.length - 1, ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (cues[m].s <= t) { ans = m; lo = m + 1; } else hi = m - 1;
    }
    return ans;
  }
  function activeIndex(cues, t) {
    const a = lastStarted(cues, t);
    for (let k = a; k >= 0 && k > a - 4; k--) if (cues[k].e > t) return k;
    return -1;
  }

  // ---------------- 抓轨 ----------------
  // baseUrl 里可能带 tlang（播放器把它翻译成目标语言了），一定要去掉，否则抓回来的是"已翻译轨"
  const stripTlang = u => {
    try {
      const x = new URL(u, location.href);
      x.searchParams.delete('tlang');
      return x.href;
    } catch (_) { return u; }
  };

  // 选轨：排除目标语言；优先播放器标记的默认轨（视频本身的语言），其次尽量用人工字幕
  function pickTrack(list) {
    const tgt = BT.base((settings && settings.targetLang) || '');
    const want = settings && settings.sourceLang && settings.sourceLang !== 'auto' ? BT.base(settings.sourceLang) : '';
    const usable = (list || []).filter(t => t && t.baseUrl && BT.base(t.lang) !== tgt)
      .map(t => ({ ...t, baseUrl: stripTlang(t.baseUrl) }));
    if (!usable.length) return null;
    const score = t => (t.isDefault ? -2 : 0) + (t.kind === 'asr' ? 2 : 0) + (want && BT.base(t.lang) === want ? 0 : 1);
    return usable.map(t => [score(t), t]).sort((a, b) => a[0] - b[0])[0][1];
  }

  function requestTracks() {
    if (!enabled) return;
    cmd('tracks');
    if (trackTries >= 8) return;          // 约 8 秒内每秒问一次，够播放器把 playerResponse 准备好
    trackTries++;
    clearTimeout(trackTimer);
    trackTimer = setTimeout(() => { if (enabled && !job) requestTracks(); }, 1000);
  }

  function onTracks(vid, list) {
    if (!settings || !enabled) return;
    if (job && !job.same) return;              // 已经有可翻译的轨
    if (!job && pending) return;               // 正在抓另一条轨
    if (vid && videoId() && vid !== videoId()) return;
    if (!list || !list.length) return;
    tracks = list;
    const t = pickTrack(list);
    if (!t || fetching === t.baseUrl) return;
    fetching = t.baseUrl;
    if (job && job.same) { job = null; pending = null; lastKey = ''; }   // 丢掉"同语言"轨，改用这条
    cmd('fetchTrack', { url: t.baseUrl });
    clearTimeout(noSubTimer);
    noSubTimer = setTimeout(() => {
      if (!job && enabled) { fetching = ''; toast('字幕下载失败：可在播放器里手动打开一次字幕'); }
    }, 6000);
  }

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data) return;
    if (e.data.__bt === 'timedtext') onTimedText(e.data.url, e.data.body);
    else if (e.data.__bt === 'tracks') onTracks(e.data.videoId || '', e.data.tracks || []);
    else if (e.data.__bt === 'fetchFailed') {
      // 自己下载不到：放开去重，让兜底逻辑去催播放器
      fetching = '';
      if (!job && enabled) cmd('ensureCaptions');
    }
  });

  function onTimedText(url, body) {
    let u;
    try { u = new URL(url); } catch (_) { return; }
    const tlang = u.searchParams.get('tlang');
    const lang = tlang || u.searchParams.get('lang') || '';
    const kind = u.searchParams.get('kind') || '';
    const key = [u.searchParams.get('v') || '', lang, kind].join('|');
    if (job && job.key === key) return;
    if (pending && pending.key === key && !enabled) return;

    const same = !!(settings && BT.base(lang) === BT.base(settings.targetLang));
    // 播放器自带的"自动翻译"轨：手上已经有可用的原始轨时直接忽略，别把双语顶掉
    if (same && job && !job.same) return;

    // 只有 tlang 轨、还没有原始轨：用同一地址去掉 tlang 再抓一次
    if (tlang && same) {
      const mark = [u.searchParams.get('v') || '', tlang, kind].join('|');
      if (!origTried.has(mark)) {
        origTried.add(mark);
        const origUrl = new URL(url);
        origUrl.searchParams.delete('tlang');
        fetch(origUrl.href, { credentials: 'include' })
          .then(r => (r.ok ? r.text() : ''))
          .then(t => { if (t) onTimedText(origUrl.href, t); })
          .catch(() => {});
      }
    }

    const cues = parseTimedText(body);
    if (!cues.length) { fetching = ''; return; }   // 空响应/解析失败：允许换轨或重试
    fetching = '';
    pending = { key, lang, cues };
    clearTimeout(noSubTimer);
    if (enabled) startJob(pending);
  }

  function startJob(p) {
    const same = !!(settings && BT.base(p.lang) === BT.base(settings.targetLang));
    // 手上这条轨已经是目标语言：优先换成另一条能翻的轨，别挂一条永远翻不出来的任务
    if (same) {
      const alt = pickTrack(tracks);
      if (alt && !altTried.has(alt.baseUrl)) {
        altTried.add(alt.baseUrl);
        fetching = alt.baseUrl;
        pending = null;
        job = null;
        lastKey = '';
        cmd('fetchTrack', { url: alt.baseUrl });
        return;
      }
    }
    job = {
      key: p.key, lang: p.lang, cues: p.cues, tr: [], state: new Uint8Array(p.cues.length), workers: 0,
      same,
      tgt: BT.base((settings && settings.targetLang) || '')     // 快照：worker 里不再依赖 settings
    };
    whyFail = '';            // 新任务开始：清掉上一轮（可能是别的引擎）的失败原因
    noteShown = false;
    trackTries = 0;
    clearTimeout(trackTimer);
    clearTimeout(noSubTimer);
    lastKey = '';
    const j = job;
    startWorkers(j);
    injectButton();          // 播放器可能已经就绪，顺手把按钮挂上（状态要立刻反映出来）
    render();
    if (same && !sameNotified) {
      sameNotified = true;
      toast('这条字幕已经是目标语言，无法生成双语（可在播放器里换一种字幕）');
    }
    // 看门狗：8 秒后一条译文都没有，说明翻译侧没跑起来（不能让它静默失败）
    setTimeout(() => {
      if (j !== job || !enabled || j.same) return;
      let done = 0;
      for (let i = 0; i < j.state.length; i++) if (j.state[i] === 2) done++;
      if (!done) {
        dbg = 'no-translation:' + whyFail;
        toast('字幕没有译文：' + (whyFail || '翻译接口无响应，可在设置页换一个翻译服务'));
      }
    }, 8000);
  }

  function claim(j) {
    const n = j.cues.length;
    const video = getVideo();
    const cur = Math.max(0, lastStarted(j.cues, video ? video.currentTime : 0));
    for (let k = 0; k < n; k++) {
      const i = (cur + k) % n;
      if (j.state[i] !== 0) continue;
      const ids = [];
      let chars = 0;
      for (let x = i; x < n && ids.length < CHUNK && j.state[x] === 0; x++) {
        const len = (j.cues[x].t || '').length;
        if (ids.length && chars + len > CHUNK_CHARS) break;   // 别把一整块堆成超长请求
        j.state[x] = 1; ids.push(x); chars += len;
      }
      return ids;
    }
    return null;
  }

  async function worker(j) {
    let fails = 0;
    let notified = false;
    const unclaim = ids => ids.forEach(i => { if (j.state[i] === 1) j.state[i] = 0; });
    while (j === job && enabled && !j.same) {
      const ids = claim(j);
      if (!ids) return;
      try {
        let r;
        try { r = await send({ type: 'translate', texts: ids.map(i => j.cues[i].t) }); }
        catch (e) { r = { ok: false, error: e.message }; }
        if (j !== job) { unclaim(ids); return; }
        if (!r || !r.ok) {
          unclaim(ids);
          whyFail = (r && r.error) || '未知错误';
          // 不永久放弃：等 15s 再试，用户中途改好设置也能自己恢复
          if (++fails >= 3) {
            if (!notified) {
              notified = true;
              toast('字幕翻译失败：' + whyFail + '（15 秒后自动重试，也可在设置页换服务）');
            }
            await sleep(15000);
            fails = 0;
          } else {
            await sleep(1500 * fails);
          }
          continue;
        }
        fails = 0;
        notified = false;
        whyFail = '';
        if (r.note && !noteShown) { noteShown = true; toast(r.note); }
        ids.forEach((i, k) => {
          const res = r.results && r.results[k];
          const same = !!(res && res.l && j.tgt && BT.base(res.l) === j.tgt);
          j.tr[i] = !res || same ? '' : String(res.t || '').replace(/\s+/g, ' ').trim();
          j.state[i] = 2;
        });
        kick();
      } catch (e) {
        unclaim(ids);          // 兜底：异常退出时别把这一批 id 永远留在"翻译中"
        whyFail = (e && e.message) || String(e);
        return;
      }
    }
  }

  function startWorkers(j) {
    while (j.workers < 2 && !j.same) {
      j.workers++;
      worker(j).finally(() => { j.workers--; });
    }
  }

  function resetJob() {
    job = null;
    pending = null;
    tracks = [];
    fetching = '';
    trackTries = 0;
    clearTimeout(trackTimer);
    altTried.clear();
    sameNotified = false;
    lastKey = '';
    dbg = 'init';
    setLive(false);
    if (overlay) overlay.classList.remove('show');
  }

  // ---------------- 显示 ----------------
  let dbg = 'init';        // 最近一次渲染的结果/未显示原因，弹窗里直接看得到

  function ensureOverlay() {
    const p = getPlayer();
    if (!p) return null;
    if (!overlay || !overlay.isConnected) {
      overlay = document.createElement('div');
      overlay.id = 'bt-sub';
      lastKey = '';
    }
    // 子节点被清掉时重建（否则后面 render 会一直抛错，rAF 循环直接死掉）
    if (overlay.children.length < 2) {
      overlay.innerHTML = '<div class="bt-line bt-a"></div><div class="bt-line bt-b"></div>';
      lastKey = '';
    }
    // 定位/显隐/底板都用行内样式兜底：注入的 CSS 万一没生效，字幕层也不会整块不可见或丢了背景
    if (!overlay.style.position) {
      overlay.style.cssText = 'position:absolute;left:0;right:0;margin:0 auto;bottom:72px;' +
        'max-width:82%;box-sizing:border-box;width:max-content;display:none;flex-direction:column;align-items:center;gap:2px;' +
        'text-align:center;pointer-events:none;z-index:100;' +
        'background:rgba(8,8,8,.78);color:#fff;padding:3px 10px;border-radius:4px;';
    }
    if (overlay.parentElement !== p) {
      // 绝对定位需要定位祖先；YouTube 各版本不保证 #movie_player 是 relative
      try { if (getComputedStyle(p).position === 'static') p.style.position = 'relative'; } catch (_) {}
      p.appendChild(overlay);
      lastKey = '';
    }
    if (!playerW) playerW = p.clientWidth;
    return overlay;
  }

  // 只有双语层真正显示时才隐藏原生字幕：万一我们没渲染出来，用户至少还能看到原生字幕
  function setLive(on) {
    if (on === ytOn) return;
    ytOn = on;
    document.documentElement.classList.toggle('bt-yt-live', on);
  }

  // 尺寸基准：字幕宽度按"视频画面宽"算（有黑边时画面比播放器窄）。居中交给 CSS（margin:auto），不在这里算。
  // 只在真的变了才清渲染指纹，避免每秒一次的无谓重绘。
  function measure() {
    const p = getPlayer();
    let w = p ? p.clientWidth : 0;
    if (!w && p) w = Math.round(p.getBoundingClientRect().width) || 0;   // clientWidth 取不到时用矩形
    let changed = w !== playerW;
    playerW = w;

    let bw = 0;
    const v = getVideo();
    if (p && v && typeof v.getBoundingClientRect === 'function') {
      try {
        const pr = p.getBoundingClientRect(), vr = v.getBoundingClientRect();
        if (vr.width > 1 && pr.width > 1) bw = Math.round(vr.width);
      } catch (_) {}
    }
    if (bw && Math.abs(bw - boxW) > 1) { boxW = bw; changed = true; }
    if (!bw) boxW = 0;
    if (changed) lastKey = '';
  }

  // YouTube 原生字幕约按播放器宽度的 1/45 定基准，字号设置在这里做百分比缩放
  function fontPx() {
    const scale = Number((settings && settings.yt && settings.yt.fontScale) || 100) || 100;
    return Math.min(72, Math.max(10, Math.round((playerW || 800) / 45 * (scale / 100))));
  }

  // 底板宽度（占视频画面宽度的百分比）与距底边距离（px）。
  // bottom 是“控制栏隐藏时”的距离；控制栏出现时整体上移 44px，避免被按钮挡住。
  const num = (v, lo, hi, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  function boxStyle() {
    const y = (settings && settings.yt) || {};
    const w = num(y.width, 20, 100, 82);          // 太窄会一行只剩两三个字，20% 兜底
    const base = Math.round(num(y.bottom, 0, 400, 28));
    const p = getPlayer();
    const barShown = !!(p && !p.classList.contains('ytp-autohide'));
    const refW = boxW || playerW;                 // 拿不到画面尺寸就退回播放器宽
    return {
      maxWidth: refW ? Math.round(refW * w / 100) + 'px' : w + '%',
      bottom: (barShown ? base + 44 : base) + 'px'
    };
  }
  // 每帧都调，但只在真变了才写 style（改设置、控制栏显隐都能立刻反映，且不制造无谓的 DOM 写入）
  function applyBox(o) {
    const b = boxStyle();
    if (o.style.maxWidth !== b.maxWidth) o.style.maxWidth = b.maxWidth;
    if (o.style.bottom !== b.bottom) o.style.bottom = b.bottom;
  }

  // 页面上可能有多个 video：绑定的元素失效或换成了另一个时，重新绑定
  function syncVideo() {
    const v = getVideo();
    if (v && v !== boundVideo) bindVideo(v);
    return v || boundVideo;
  }

  function render() {
    if (!settings) { dbg = 'no-settings'; return; }
    const o = ensureOverlay();
    if (!o) { dbg = 'no-player'; return; }
    applyBox(o);                       // 宽度/位置在字幕变化的判断之前：控制栏显隐、改设置都能即时生效
    const video = syncVideo();
    if (!enabled) { dbg = 'disabled'; hideOverlay(o); return; }
    if (!job) { dbg = 'no-job'; hideOverlay(o); return; }
    if (job.same) { dbg = 'same-track:' + job.lang; hideOverlay(o); return; }
    if (!video) { dbg = 'no-video'; hideOverlay(o); return; }
    const i = activeIndex(job.cues, video.currentTime);
    if (i < 0) { dbg = 'gap@' + (video.currentTime || 0).toFixed(1); hideOverlay(o); return; }
    dbg = 'show';

    const y = settings.yt;
    // 显示模式与网页翻译共用同一个开关（displayMode）：
    //   dual 双语对照 / translation 仅译文 / original 仅原文（只显示原句，译文照旧在后台备好）
    const mode = settings.displayMode === 'translation' ? 'translation'
      : settings.displayMode === 'original' ? 'original' : 'dual';
    const orig = job.cues[i].t;
    const tr = job.tr[i] || '';
    const px = fontPx();
    const key = i + '|' + tr + '|' + mode + '|' + y.order + '|' + px;
    if (key === lastKey && o.classList.contains('show')) return;   // 字幕没变就完全不碰 DOM
    lastKey = key;

    let first, second;
    if (mode === 'original') { first = orig; second = ''; }
    else if (mode === 'translation') { first = tr || orig; second = ''; }   // 还没译到的那句先显示原文，避免空屏
    else if (y.order === 'translation-first') { first = tr; second = orig; }
    else { first = orig; second = tr; }
    const [a, b] = o.children;
    a.textContent = first; b.textContent = second;
    a.style.display = first ? '' : 'none';
    b.style.display = second ? '' : 'none';
    const origFirst = mode === 'original' || (mode === 'dual' && y.order !== 'translation-first');
    a.className = 'bt-line ' + (origFirst ? 'bt-o' : 'bt-t');
    b.className = 'bt-line ' + (origFirst ? 'bt-t' : 'bt-o');
    // 字号写到每一行自身（带 !important）：既不吃继承，也不怕页面样式表覆盖，改设置立刻生效
    // 单行模式（仅译文/仅原文）那一行用正常字号，只有双语对照里的原文行才缩小一档
    const pxSmall = Math.max(10, Math.round(px * 0.9));
    const single = mode !== 'dual';
    const setSize = (el, size) => {
      if (el.style.getPropertyValue('font-size') !== size + 'px') el.style.setProperty('font-size', size + 'px', 'important');
      if (el.style.getPropertyValue('line-height') !== '1.36') el.style.setProperty('line-height', '1.36', 'important');
    };
    setSize(a, single ? px : (origFirst ? pxSmall : px));
    setSize(b, origFirst ? px : pxSmall);
    o.style.fontSize = px + 'px';
    o.classList.add('show');
    o.style.display = 'flex';
    // 能看到真实布局时校验一次：宿主把子节点裁没了就别把原生字幕藏起来
    if (document.documentElement.clientWidth > 0 && !o.offsetHeight) {
      dbg = 'zero-size';
      o.classList.remove('show');
      setLive(false);
      return;
    }
    setLive(true);
  }

  function hideOverlay(o) {
    setLive(false);
    if (o.classList.contains('show')) { o.classList.remove('show'); lastKey = ''; }
    if (o.style.display !== 'none') { o.style.display = 'none'; lastKey = ''; }
  }

  // 只在播放时逐帧渲染，暂停/结束就停掉 rAF
  function loop() {
    rafId = 0;
    try { render(); } catch (_) { /* 单帧异常不能让循环停掉 */ }
    const v = boundVideo;
    if (v && !v.paused && !v.ended) rafId = requestAnimationFrame(loop);
  }
  function kick() { if (!rafId) rafId = requestAnimationFrame(loop); }

  const MEDIA_EVENTS = ['play', 'playing', 'seeking', 'seeked', 'loadedmetadata', 'ratechange', 'timeupdate', 'pause', 'ended'];
  const onMedia = () => { if (boundVideo && boundVideo.paused) render(); else kick(); };

  function bindVideo(v) {
    v = v || getVideo();
    if (!v || v === boundVideo) return;
    if (boundVideo) MEDIA_EVENTS.forEach(t => boundVideo.removeEventListener(t, onMedia));
    boundVideo = v;
    MEDIA_EVENTS.forEach(t => v.addEventListener(t, onMedia));
    kick();
  }

  function toast(msg) {
    const p = getPlayer();
    if (!p) return;
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement('div');
      toastEl.id = 'bt-yt-toast';
      p.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3000);
  }

  // ---------------- 播放器按钮 ----------------
  function injectButton() {
    const bar = document.querySelector('.ytp-right-controls');
    if (!bar) return;
    if (btn && btn.isConnected && btn.parentElement === bar) return;

    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytp-button bt-yt-btn';
      btn.title = '双语字幕';
      btn.tabIndex = -1;                  // 不参与 Tab 焦点
      btn.setAttribute('aria-label', '双语字幕');
      btn.innerHTML = '<svg viewBox="0 0 36 36" aria-hidden="true">' +
        '<rect class="bt-frame" x="6" y="7" width="24" height="22" rx="3"/>' +
        '<path class="bt-lines" d="M11 15h14M11 21h9"/>' +
        '</svg>';
      // 关键：mousedown 阻止默认，按钮永远拿不到焦点。
      // 否则点过一次之后焦点停在我们按钮上，空格键会被当成"激活按钮"，YouTube 的
      // 播放/暂停（以及长按 2x 那套 keydown/keyup 配对）就乱了。
      btn.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
      btn.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        btn.blur();
        setEnabled(!enabled, true);              // 只切双语层，原生字幕归 YouTube 的 C 键
      });
    }
    const sub = bar.querySelector('.ytp-subtitles-button');
    if (sub) bar.insertBefore(btn, sub); else bar.insertBefore(btn, bar.firstChild);
    alignButton();
    setTimeout(alignButton, 400);
    refreshButton();
  }

  // 尺寸/基线跟着 YouTube 自带按钮实测走，不猜像素
  function alignButton() {
    if (!btn || !btn.isConnected) return;
    const bar = btn.parentElement;
    if (!bar) return;
    let ref = bar.querySelector('.ytp-subtitles-button');
    if (!ref || ref === btn) ref = [...bar.querySelectorAll('.ytp-button')].find(n => n !== btn);
    if (!ref) return;
    const box = el => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { w: Math.round(r.width) || parseFloat(cs.width) || 0, h: Math.round(r.height) || parseFloat(cs.height) || 0 };
    };
    const b = box(ref);
    if (b.w > 0) btn.style.width = b.w + 'px';
    if (b.h > 0) btn.style.height = b.h + 'px';
    const va = getComputedStyle(ref).verticalAlign;
    if (va && va !== 'baseline') btn.style.verticalAlign = va;
    const rSvg = ref.querySelector('svg'), svg = btn.querySelector('svg');
    if (rSvg && svg) {
      const s = box(rSvg);
      if (s.w > 0) svg.style.width = s.w + 'px';
      if (s.h > 0) svg.style.height = s.h + 'px';
    }
  }

  function refreshButton() {
    if (!btn) return;
    btn.classList.toggle('on', enabled);
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.title = enabled ? '关闭双语字幕' : '打开双语字幕';
  }

  // 播放器不一定会主动请求字幕轨；先自己拿，拿不到再催播放器
  function maybeLoadCaptions() {
    if (!enabled) return;
    clearTimeout(loadTimer);
    loadTimer = setTimeout(() => {
      if (!enabled || job) return;
      requestTracks();
      setTimeout(() => { if (enabled && !job) cmd('ensureCaptions'); }, 1300);
      clearTimeout(noSubTimer);
      noSubTimer = setTimeout(() => {
        if (!job && enabled) toast('没抓到字幕：请确认视频有字幕，或在播放器里打开一次字幕');
      }, 5200);
    }, 800);
  }

  // 只切"我们这一层"：原生字幕的开关完全交给 YouTube 的 C 键，我们不读也不改它的状态
  function setEnabled(v, persist) {
    enabled = v;
    refreshButton();
    if (persist) BT.save({ yt: { enabled: v } });
    if (v) {
      if (job) startWorkers(job);
      else if (pending) startJob(pending);
      else { trackTries = 0; if (persist) toast('正在加载字幕…'); maybeLoadCaptions(); }
    } else {
      clearTimeout(loadTimer);
      clearTimeout(noSubTimer);
      clearTimeout(trackTimer);
      fetching = '';
    }
    lastKey = '';
    render();
  }

  // ---------------- 消息与设置 ----------------
  browser.runtime.onMessage.addListener(msg => {
    if (!msg) return;
    if (msg.type === 'yt:getState') {
      let done = 0;
      if (job) for (let i = 0; i < job.state.length; i++) if (job.state[i] === 2) done++;
      return Promise.resolve({
        enabled,
        hasCues: !!job,
        cues: job ? job.cues.length : 0,
        done,
        same: !!(job && job.same),
        lang: job ? job.lang : '',
        tracks: tracks.length,
        shown: !!(overlay && overlay.classList.contains('show')),
        dbg,
        why: whyFail
      });
    }
  });

  // ---------------- 快捷键 ----------------
  const isTypingEl = el => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  };
  const isSpace = e => e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';
  const inTyping = e => isTypingEl(e.target) || isTypingEl(document.activeElement);

  // D 键 = 双语字幕开关。只切我们这一层：启用则自绘字幕盖住原生（原生开没开都无所谓），
  // 禁用则我们的字幕消失、原生字幕回到 YouTube 的 C 键控制。
  // 不抢 C：C 是 YouTube 自己的字幕快捷键，抢过来会和它互相抵消，也会把"关双语=关原生"绑死。
  window.addEventListener('keydown', e => {
    if (e.key !== 'd' && e.key !== 'D') return;                 // 只认 D，其它键（含 C、空格）一律不碰
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    if (e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (inTyping(e)) return;                                    // 搜索框/评论框里打字不算
    if (!settings || !getPlayer()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const want = !enabled;
    setEnabled(want, true);
    if (!want) toast('双语字幕已关闭（C 键仍可开关原生字幕）');
    else if (job) toast('双语字幕已开启（D 关闭）');
  }, true);

  // 空格 = 播放/暂停，由我们接管，绕开 YouTube 的"按住空格 2x 快进"。
  // 为什么不在旁边兜底：那套是 keydown/keyup 配对实现的，配对只要被打断一次（焦点在按钮上、
  // keyup 落到别处、两边各还原一次…）倍速就会永久留在 2x 且不再暂停，事后也分不清
  // "这次 2x 是用户按的还是残留的"。所以干脆在捕获阶段掐掉它的 keydown，只翻一次播放状态。
  function togglePlay() {
    const p = getPlayer(), v = getVideo();
    if (!v) return;
    try {
      if (v.paused) { if (p && p.playVideo) p.playVideo(); else v.play(); }
      else { if (p && p.pauseVideo) p.pauseVideo(); else v.pause(); }
    } catch (_) {}
  }
  // 焦点在播放器按钮/链接上时，空格是"激活它"，别抢
  const onControl = el => !!(el && el.closest &&
    el.closest('button, a[href], [role="button"], .ytp-chrome-bottom, .ytp-chrome-top'));
  const spaceFree = e => isSpace(e) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing &&
    !inTyping(e) && !onControl(document.activeElement) && !!getVideo();

  window.addEventListener('keydown', e => {
    if (!spaceFree(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();          // YouTube 收不到这个 keydown，就不会进"按住 2x"分支
    if (e.repeat) return;                  // 长按连发：只认第一次，别反复切
    togglePlay();
  }, true);
  window.addEventListener('keyup', e => {
    if (!spaceFree(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();          // 配对的那一半也吞掉，免得它自作主张再翻一次
  }, true);

  // 从 storage 拉一次最新设置（切视频 / 回到标签页时兜底，避免长开着的页面设置不生效）
  async function syncFromSettings() {
    if (!settings) return;
    try {
      const next = await BT.get();
      if (!next) return;
      const oldEngine = settings.engine, oldTgt = settings.targetLang, oldOa = JSON.stringify(settings.openai);
      settings = next;
      if (settings.yt.enabled !== enabled) setEnabled(settings.yt.enabled, false);
      const changed = oldEngine !== settings.engine || oldTgt !== settings.targetLang ||
        oldOa !== JSON.stringify(settings.openai);
      if (changed && job) startJob({ key: job.key, lang: job.lang, cues: job.cues });
      lastKey = '';
      render();
    } catch (_) { /* 读不到就用现有设置 */ }
  }

  browser.storage.onChanged.addListener(async (ch, area) => {
    if (area !== 'local' || !ch.settings) return;
    await syncFromSettings();
  });

  document.addEventListener('yt-navigate-start', () => {
    resetJob();
    boundVideo = null;
    origTried.clear();
    noteShown = false;
    clearTimeout(loadTimer); clearTimeout(noSubTimer);
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  });
  document.addEventListener('yt-navigate-finish', () => {
    measure(); bindVideo(); injectButton(); render();
    requestTracks();
    maybeLoadCaptions();
    syncFromSettings();
  });
  document.addEventListener('yt-player-updated', () => { requestTracks(); });
  window.addEventListener('resize', () => { measure(); alignButton(); render(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFromSettings(); });

  (async () => {
    settings = await BT.get();
    enabled = settings.yt.enabled;
    bindVideo();
    measure();                           // 先量一次画面尺寸，字幕宽度/居中才不会先错一帧
    injectButton();
    cmd('replay');                       // 取回 document_start 之后、本脚本加载之前已捕获的字幕
    requestTracks();                     // 主动取轨：不依赖播放器是否请求字幕
    maybeLoadCaptions();
    // 播放器是渐进渲染的：低频补挂按钮/视频元素；同时作为 rAF 被挂起（后台标签、被遮挡）时的渲染兜底
    setInterval(() => {
      try {
        injectButton(); bindVideo();
        if (enabled && job && !job.same) { measure(); render(); }   // 顺带刷新画面尺寸（改窗口/开聊天栏都能跟上）
      } catch (_) {}
    }, 1000);
  })();
})();
