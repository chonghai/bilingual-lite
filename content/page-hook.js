// 运行在页面环境（world: MAIN）：读取播放器状态、抓取字幕轨、截获播放器自己的字幕请求
// 安全边界说明：MAIN 世界与页面共享执行环境，页面脚本能看到这里的任何消息/属性，不能当作可信来源。
// 所以每个接口都做输入校验：命令带会话标识、fetchTrack 只允许 YouTube 的 timedtext 地址且视频 ID 必须匹配、
// 消息与字幕正文都有大小上限，视频切换后按视频 ID 过滤。
(() => {
  const VER = (() => {
    try { return (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getManifest().version) || ''; }
    catch (_) { return ''; }
  })();
  // 版本化接管：旧 hook 先还原 fetch/XHR 包装并移除监听器，再注册新版（SPA 标签页跨版本升级也能生效）
  const prev = window.__btHook;
  if (prev && typeof prev.kill === 'function') { try { prev.kill(); } catch (_) {} }
  let disposed = false;

  const PROTOCOL = 'bt-yt-1';
  const MAX_BODY = 4 * 1024 * 1024;          // 字幕正文上限
  const MAX_CAPTURES = 8;
  const CAPTURE_TTL = 30 * 60 * 1000;
  const MAX_SEEN_URLS = 12;

  // 会话标识：写进 DOM 属性，隔离世界的 youtube.js 读出来附在命令里。
  // 只用于减少页面脚本随手 postMessage 误触（不是身份认证）。
  const SID = 'bt-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  try { document.documentElement.setAttribute('data-bt-sid', SID); } catch (_) {}

  const isTT = u => /\/api\/timedtext/.test(String(u || ''));
  const abs = u => { try { return new URL(String(u), location.href).href; } catch (_) { return ''; } };

  function urlVideoId() {
    try {
      const u = new URL(location.href);
      const q = u.searchParams.get('v');
      if (q) return q;
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/);
      return m ? m[1] : '';
    } catch (_) { return ''; }
  }

  // 只允许 YouTube 自己的 timedtext 字幕接口，且视频 ID 必须和当前页面一致
  function safeTimedTextUrl(u) {
    let href;
    try { href = new URL(String(u), location.href); } catch (_) { return ''; }
    if (href.protocol !== 'https:' && href.protocol !== 'http:') return '';
    if (!/(^|\.)youtube\.com$/i.test(href.hostname)) return '';
    if (href.pathname !== '/api/timedtext' && href.pathname !== '/timedtext') return '';
    const v = href.searchParams.get('v') || '';
    const cur = urlVideoId();
    if (cur && (!v || v !== cur)) return '';     // 当前视频的轨必须能对上视频 ID
    return href.href;
  }

  const trackParams = u => {
    try {
      const x = new URL(u);
      return {
        v: x.searchParams.get('v') || '',
        lang: x.searchParams.get('lang') || '',
        kind: x.searchParams.get('kind') || '',
        tlang: x.searchParams.get('tlang') || ''
      };
    } catch (_) { return { v: '', lang: '', kind: '', tlang: '' }; }
  };
  const capKey = p => [p.v, p.lang, p.kind, p.tlang].join('|');
  // 去掉 tlang 但保留 pot/signature 等参数：播放器为"自动翻译轨"发出的地址去掉 tlang 后，
  // 往往能直接用同一套 pot 凭证取到原语言字幕（省掉一次 InnerTube 往返）
  const stripTlangUrl = u => {
    try { const x = new URL(u); x.searchParams.delete('tlang'); return x.href; } catch (_) { return ''; }
  };
  // 带 pot 的地址即使 exp=xpe 也能直接取到正文；没 pot 且写了 xpe/xpv 的地址必空，不浪费请求
  const hasPotParam = u => {
    try { const x = new URL(u); return !!(x.searchParams.get('pot') || x.searchParams.get('potc')); } catch (_) { return false; }
  };
  const mayNeedPot = u => {
    try { const e = new URL(u).searchParams.get('exp') || ''; return e.indexOf('xpe') >= 0 || e.indexOf('xpv') >= 0; } catch (_) { return false; }
  };

  // ---------- 捕获缓存：播放器自己下过的字幕正文（参数肯定有效，优先复用） ----------
  const captures = new Map();                  // capKey -> { url, body, at }
  let last = null;

  function rememberCapture(url, body) {
    if (!body || typeof body !== 'string' || body.length > MAX_BODY) return;
    syncVideo();
    const href = safeTimedTextUrl(url);
    if (!href) return;
    const k = capKey(trackParams(href));
    if (!k) return;
    captures.set(k, { url: href, body, at: Date.now() });
    while (captures.size > MAX_CAPTURES) captures.delete(captures.keys().next().value);
  }

  // 最近见到的 timedtext 完整 URL（可能带 pot 等动态参数）：PerformanceObserver / hook 都往里记
  const seenUrls = [];
  let curVideo = '';
  // 站内切换视频（SPA/Shorts 滑动）后清掉上一个视频的捕获，避免跨视频回放/占用内存
  function syncVideo() {
    const v = urlVideoId();
    if (v !== curVideo) {
      curVideo = v;
      captures.clear();
      seenUrls.length = 0;
      last = null;
    }
  }
  function rememberUrl(u) {
    syncVideo();
    const href = safeTimedTextUrl(u);
    if (!href) return;
    const i = seenUrls.indexOf(href);
    if (i >= 0) seenUrls.splice(i, 1);
    seenUrls.push(href);
    if (seenUrls.length > MAX_SEEN_URLS) seenUrls.shift();
  }

  const emit = (url, body, extra) => {
    if (disposed) return;
    if (!body || typeof body !== 'string' || body.length > MAX_BODY) return;
    const href = safeTimedTextUrl(url);
    if (!href) return;
    rememberCapture(href, body);
    const msg = Object.assign({
      __bt: 'timedtext', protocol: PROTOCOL, videoId: urlVideoId(), url: href, body
    }, extra || {});
    last = msg;
    try { window.postMessage(msg, '*'); } catch (_) {}
  };

  // 1) 截获播放器自己发出的 timedtext（它带的参数是最新的、肯定有效）
  const origFetch = window.fetch;
  const fetchWrap = function (...args) {
    const p = origFetch.apply(this, args);
    if (!disposed) {
      try {
        const a0 = args[0];
        const u = typeof a0 === 'string' ? a0 : (a0 && a0.url);
        if (u && isTT(u)) {
          rememberUrl(u);
          p.then(r => r.clone().text()).then(b => { if (!disposed) emit(u, b); }).catch(() => {});
        }
      } catch (_) {}
    }
    return p;
  };
  window.fetch = fetchWrap;

  // 带超时的请求：播放器明明在放、字幕也显示了，但某个 timedtext/InnerTube 请求卡住不回时，
  // 不能让整个抓轨流程挂死（否则上层永远停在"尚未抓到字幕轨"）。ext 用于对冲请求里提前中止落败方。
  function fetchT(u, opts, ms, ext) {
    let ac = null;
    try { ac = new AbortController(); } catch (_) {}
    const onAbort = () => { try { ac && ac.abort(); } catch (_) {} };
    let timer = 0;
    if (ac) {
      timer = setTimeout(onAbort, ms || 6000);
      if (ext) { if (ext.aborted) onAbort(); else { try { ext.addEventListener('abort', onAbort, { once: true }); } catch (_) {} } }
    }
    const o = Object.assign({}, opts || {});
    if (ac) o.signal = ac.signal;
    let pr;
    try { pr = origFetch.call(window, u, o); } catch (_) { clearTimeout(timer); return Promise.reject(new Error('fetch-fail')); }
    return Promise.resolve(pr).finally(() => {
      clearTimeout(timer);
      if (ac && ext) { try { ext.removeEventListener('abort', onAbort); } catch (_) {} }
    });
  }
  const textOf = x => {
    try {
      const rt = x.responseType;
      if (!rt || rt === 'text') return x.responseText;
      if (rt === 'json') return x.response ? JSON.stringify(x.response) : '';
      if (rt === 'arraybuffer' && x.response) return new TextDecoder('utf-8').decode(new Uint8Array(x.response));
    } catch (_) {}
    return '';
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const xhrOpenWrap = function (method, url, ...rest) {
    if (!disposed && isTT(String(url))) {
      rememberUrl(url);
      this.addEventListener('load', () => {
        if (disposed) return;
        try {
          const t = textOf(this);
          if (t) emit(url, t);
          else if (this.responseType === 'blob' && this.response && typeof this.response.text === 'function') {
            this.response.text().then(b => { if (!disposed) emit(url, b); }).catch(() => {});
          }
        } catch (_) {}
      });
    }
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.open = xhrOpenWrap;

  // 1b) 资源计时补充：漏 hook 的请求（如请求由 worker/内部发起）也能拿到完整 URL
  let po = null;
  try {
    if (typeof PerformanceObserver === 'function') {
      po = new PerformanceObserver(list => {
        if (disposed) return;
        try {
          for (const en of list.getEntries()) if (en && isTT(en.name)) rememberUrl(en.name);
        } catch (_) {}
      });
      po.observe({ entryTypes: ['resource'] });
    }
  } catch (_) { po = null; }

  // 2) 从播放器响应里直接取字幕轨
  // 播放器元素：Shorts 要取当前激活的那条 reel，否则拿到的可能是上一个/下一个视频的播放器
  function playerEl() {
    try {
      if (location.pathname.startsWith('/shorts/')) {
        const a = document.querySelector('ytd-reel-video-renderer[is-active] .html5-video-player, ytd-reel-video-renderer[active] .html5-video-player');
        if (a) return a;
      }
    } catch (_) {}
    return document.getElementById('movie_player') || document.getElementById('shorts-player') ||
      document.querySelector('.html5-video-player');
  }

  function playerResponse() {
    const want = urlVideoId();
    const ok = r => {
      if (!r || !r.captions) return false;
      if (!want) return true;
      // 核对视频 ID：拿得到归属信息时必须是当前视频；没有 videoDetails（部分客户端响应不带）时放行，
      // 别因为响应里缺字段就把明明有字幕的视频判成"没有轨"
      const id = r.videoDetails && r.videoDetails.videoId;
      return !id || id === want;
    };
    const p = playerEl();
    try {
      if (p && typeof p.getPlayerResponse === 'function') {
        const r = p.getPlayerResponse();
        if (ok(r)) return r;
      }
    } catch (_) {}
    // SPA 切换后 ytInitialPlayerResponse 可能是上一个视频的：必须核对 videoId
    const g = window.ytInitialPlayerResponse;
    return ok(g) ? g : null;
  }

  const nameOf = t => {
    const n = t && t.name;
    if (!n) return '';
    if (n.simpleText) return n.simpleText;
    if (Array.isArray(n.runs)) return n.runs.map(x => x.text || '').join('');
    return '';
  };
  // 默认字幕轨下标：audioTracks[].defaultCaptionTrackIndex 可能指向 captionTrackIndices 里的位置，
  // 而不是 captionTracks 的下标；两者都兼容（同 kiss 的处理）
  function resolveDefIndex(rawPick, cur, tl) {
    if (typeof rawPick !== 'number' || rawPick < 0) return -1;
    const idxs = cur && Array.isArray(cur.captionTrackIndices) ? cur.captionTrackIndices
      : (tl && Array.isArray(tl.captionTrackIndices) ? tl.captionTrackIndices : null);
    if (idxs && idxs.length && idxs.indexOf(rawPick) < 0 && rawPick < idxs.length) return idxs[rawPick];
    return rawPick;
  }
  // 把 playerResponse / InnerTube 的 captionTracks 映射成统一结构
  function mapTracks(tl) {
    const list = (tl && tl.captionTracks) || [];
    const ats = (tl && tl.audioTracks) || [];
    const ai = tl && typeof tl.defaultAudioTrackIndex === 'number' ? tl.defaultAudioTrackIndex : 0;
    const cur = ats[ai] || ats[0] || null;
    const rawDef = cur && typeof cur.defaultCaptionTrackIndex === 'number' ? cur.defaultCaptionTrackIndex
      : (tl && typeof tl.defaultCaptionTrackIndex === 'number' ? tl.defaultCaptionTrackIndex : -1);
    const def = resolveDefIndex(rawDef, cur, tl);
    return list.map((t, i) => {
      const name = nameOf(t).trim();
      return {
        lang: t.languageCode || '',
        kind: t.kind || '',                 // '' 人工字幕 / 'asr' 自动字幕
        name,
        vssId: t.vssId || '',
        baseUrl: t.baseUrl || '',
        isDefault: i === def
      };
    }).filter(t => {
      if (!t.baseUrl) return false;
      if (/live chat/i.test(t.name || '')) return false;   // 直播聊天不是字幕轨
      return true;
    });
  }

  const normLang = v => {
    const t = String(v || '').trim();
    const m = t.match(/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?/i);
    const l = m ? m[0].toLowerCase() : '';
    return l === 'und' || l === 'zxx' || l === 'mul' ? '' : l;   // und=未确定，不能当成音轨语言
  };
  // 从 playerCaptionsTracklistRenderer 推音轨语言：audioTrackId 优先，
  // 其次是 audioTracks[].defaultCaptionTrackIndex 指向的那条字幕轨（YouTube 用它标音轨语言）
  function audioLangOf(tl) {
    if (!tl) return '';
    const list = tl.audioTracks || [];
    const idx = typeof tl.defaultAudioTrackIndex === 'number' ? tl.defaultAudioTrackIndex : 0;
    const cur = list[idx] || list[0] || null;
    if (cur) {
      const id = cur.audioTrackId || cur.languageCode;
      if (id && normLang(id)) return normLang(id);
      if (typeof cur.defaultCaptionTrackIndex === 'number') {
        const d = (tl.captionTracks || [])[resolveDefIndex(cur.defaultCaptionTrackIndex, cur, tl)];
        if (d && d.languageCode) return normLang(d.languageCode);
      }
    }
    if (tl && typeof tl.defaultCaptionTrackIndex === 'number') {
      const d = (tl.captionTracks || [])[resolveDefIndex(tl.defaultCaptionTrackIndex, cur, tl)];
      if (d && d.languageCode) return normLang(d.languageCode);
    }
    return '';
  }
  // 当前音轨语言（多音轨视频取正在播的那条）：先问播放器，再退回 playerResponse
  function audioLang() {
    try {
      const p = playerEl();
      const cur = p && typeof p.getAudioTrack === 'function' ? p.getAudioTrack() : null;
      const id = cur && (cur.audioTrackId || cur.id || cur.languageCode);
      if (id && normLang(id)) return normLang(id);
    } catch (_) {}
    try {
      const r = playerResponse();
      const tl = r && r.captions && r.captions.playerCaptionsTracklistRenderer;
      const al = audioLangOf(tl);
      if (al) return al;
    } catch (_) {}
    return '';
  }

  function videoId() {
    const r = playerResponse();
    return urlVideoId() || (r && r.videoDetails && r.videoDetails.videoId) || '';
  }

  // ---------- 统一的播放器快照（避免多处零散取值导致不一致） ----------
  function snapshot() {
    syncVideo();
    const r = playerResponse();
    const tl = r && r.captions && r.captions.playerCaptionsTracklistRenderer;
    const tracks = mapTracks(tl);
    const p = playerEl();
    let selectedTrack = null, ccEnabled = false, paused = false, isAd = false;
    try {
      const cur = p && p.getOption && p.getOption('captions', 'track');
      if (cur && cur.languageCode) selectedTrack = { lang: cur.languageCode, kind: cur.kind || '', vssId: cur.vssId || '' };
    } catch (_) {}
    try {
      const btn = p && p.querySelector && p.querySelector('.ytp-subtitles-button');
      ccEnabled = !!(btn && btn.getAttribute('aria-pressed') === 'true');
    } catch (_) {}
    try { const v = p && p.querySelector && p.querySelector('video'); paused = !!(v && v.paused); } catch (_) {}
    try { isAd = !!(p && p.classList && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'))); } catch (_) {}
    return {
      protocol: PROTOCOL, videoId: videoId(), ready: !!r, paused, isAd, ccEnabled,
      selectedTrack, captionTracks: tracks, audioLang: audioLang(), captures: [...captures.keys()]
    };
  }

  // ---------- 免 PO token 的字幕获取（InnerTube JS-less 客户端） ----------
  // 2025 起 YouTube 对 web 播放器下发的字幕地址带了 exp=xpe，必须附 PO token（pot）才给内容，
  // 直接抓 baseUrl 会拿到 200 空响应。用不需要 pot 的客户端（VISIONOS / ANDROID_VR）调一次
  // youtubei/v1/player 拿同一条轨的地址，它们的 baseUrl 不带 xpe，能直接下到 json3/srv3。
  const IT_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';   // YouTube web 内置的公开 key
  const IT_CLIENTS = [
    { num: 101, ver: '1.02', ctx: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en' } },
    { num: 28, ver: '1.65.10', ctx: { clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en' } },
    { num: 5, ver: '20.10.4', ctx: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en' } }
  ];
  const langBase = l => String(l || '').split(/[-_]/)[0].toLowerCase();

  function cfgGet(k) {
    try {
      if (window.ytcfg) {
        if (typeof window.ytcfg.get === 'function') { const v = window.ytcfg.get(k); if (v) return v; }
        if (window.ytcfg.data_ && window.ytcfg.data_[k]) return window.ytcfg.data_[k];
      }
    } catch (_) {}
    return '';
  }

  // ---------- InnerTube 免 PO token 字幕获取（对冲并发 + 负缓存 + 精确找轨） ----------
  let itCache = { vid: '', at: 0, tracks: [], audio: '', full: false };   // 成功缓存（按视频 5 分钟）
  let itFail = { vid: '', at: 0 };                                       // 失败负缓存（12 秒内不重复打）
  let itRun = null;                                                      // 同视频并发合并
  const IT_HEDGE_MS = 450, IT_REQ_MS = 3000, IT_FAIL_TTL = 12000;
  const asrLike = t => !!t && (t.kind === 'asr' || /^a\./i.test(t.vssId || ''));
  const sameItTrack = (a, b) => (a.vssId || '') === (b.vssId || '') &&
    langBase(a.lang) === langBase(b.lang) && (a.kind || '') === (b.kind || '') && a.baseUrl === b.baseUrl;

  // 在轨道列表里按 (语言, kind) 精确找轨：自动字幕请求绝不回落到人工轨（人工轨请求可降级用同语言 ASR）
  function findItTrack(tracks, need) {
    const list = tracks || [];
    const l = langBase((need && need.lang) || '');
    const k = (need && need.kind) || '';
    if (!l) return null;
    const exact = list.find(t => langBase(t.lang) === l && (t.kind || '') === k);
    if (exact) return exact;
    if (k === 'asr') return list.find(t => langBase(t.lang) === l && asrLike(t)) || null;
    if (k) return null;
    return list.find(t => langBase(t.lang) === l && !asrLike(t)) || list.find(t => langBase(t.lang) === l) || null;
  }

  // 对冲发起：先打 VISIONOS；慢/无回应时每隔 450ms 补打下一个客户端；命中目标轨或第一份轨就中止其余。
  // 某个客户端很快失败（非 200/无 JSON）会立刻补下一个，不等对冲定时器。
  function runInnerTube(vid, need, full) {
    return new Promise(resolve => {
      const key = cfgGet('INNERTUBE_API_KEY') || IT_KEY;
      const vd = cfgGet('VISITOR_DATA');
      const url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&key=' + encodeURIComponent(key);
      const controllers = [];
      const results = [];
      const prior = (itCache.vid === vid && Array.isArray(itCache.tracks)) ? itCache.tracks.slice() : [];
      const prevFull = itCache.vid === vid && !!itCache.full;
      let closed = false, settled = 0, started = 0, answered = 0, inflight = 0, nextIdx = 0, hedgeTimer = 0;

      const collect = () => {
        const merged = [];
        const push = t => { if (t && !merged.some(x => sameItTrack(x, t))) merged.push(t); };
        prior.forEach(push);
        let audio = (itCache.vid === vid && itCache.audio) || '';
        for (const r of results) { if (r.audio && !audio) audio = r.audio; (r.tracks || []).forEach(push); }
        return { merged, audio };
      };
      const finish = () => {
        if (closed) return;
        closed = true;
        clearTimeout(hedgeTimer);
        controllers.forEach(c => { try { c.abort(); } catch (_) {} });
        const { merged, audio } = collect();
        if (!answered) itFail = { vid, at: Date.now() };   // 所有客户端都没回有效响应：短时不再重复打
        if (merged.length) {
          itCache = { vid, at: Date.now(), tracks: merged, audio, full: prevFull || (answered > 0 && settled >= IT_CLIENTS.length) };
          resolve(itCache);
        } else {
          itFail = { vid, at: Date.now() };
          resolve(null);
        }
      };
      const scheduleNext = () => {
        clearTimeout(hedgeTimer);
        if (closed || nextIdx >= IT_CLIENTS.length) return;
        hedgeTimer = setTimeout(() => { hedgeTimer = 0; launch(); }, IT_HEDGE_MS);
      };
      const launch = () => {
        if (closed || nextIdx >= IT_CLIENTS.length) return;
        clearTimeout(hedgeTimer);
        hedgeTimer = 0;
        const c = IT_CLIENTS[nextIdx++];
        inflight++;
        started++;
        scheduleNext();
        const ctrl = new AbortController();
        controllers.push(ctrl);
        const headers = { 'Content-Type': 'application/json', 'X-YouTube-Client-Name': String(c.num), 'X-YouTube-Client-Version': c.ver };
        if (vd) headers['X-Goog-Visitor-Id'] = vd;
        fetchT(url, {
          method: 'POST', credentials: 'include', headers,
          body: JSON.stringify({ context: { client: c.ctx }, videoId: vid, contentCheckOk: true, racyCheckOk: true })
        }, IT_REQ_MS, ctrl.signal)
          .then(r => (r && r.ok ? r.json() : null))
          .then(j => {
            if (j && typeof j === 'object') answered++;
            const tl = j && j.captions && j.captions.playerCaptionsTracklistRenderer;
            const tracks = mapTracks(tl);
            if (tracks.length) results.push({ tracks, audio: audioLangOf(tl) });
            return tracks;
          })
          .catch(() => null)
          .then(tracks => {
            inflight--;
            settled++;
            if (closed) return;
            if (tracks && tracks.length) {
              const { merged } = collect();
              // 枚举轨：拿到第一份就够（最快）；找特定轨：命中目标就结束，否则让其它客户端补齐
              if (!need || findItTrack(merged, need) || !full) { finish(); return; }
            }
            if (inflight === 0 && nextIdx < IT_CLIENTS.length) { launch(); return; }   // 当前没有在飞的请求：立刻补下一个
            if (settled >= started && started >= IT_CLIENTS.length) finish();
          });
      };
      launch();
    });
  }

  async function innerTubeTracks(need) {
    syncVideo();
    const vid = urlVideoId();
    if (!vid) return null;
    const now = Date.now();
    if (itCache.vid === vid && now - itCache.at < 5 * 60 * 1000) {
      if (!need || findItTrack(itCache.tracks, need) || itCache.full) return itCache;
      // 缓存只来自部分客户端且不含目标轨：问齐其它客户端（一次）
    }
    if (itFail.vid === vid && now - itFail.at < IT_FAIL_TTL) return null;
    const full = !!need;
    if (itRun && itRun.vid === vid && (itRun.full || !full)) return itRun.promise;
    const run = { vid, full, promise: null };
    run.promise = runInnerTube(vid, need, full).finally(() => { if (itRun === run) itRun = null; });
    itRun = run;
    return run.promise;
  }

  async function fetchTrack(url, reqId) {
    const fail = (reason, retryAfter) => {
      try {
        window.postMessage({
          __bt: 'fetchFailed', protocol: PROTOCOL, videoId: urlVideoId(),
          url: String(url || ''), reqId: reqId || '', reason: reason || '',
          retryAfter: retryAfter == null ? '' : String(retryAfter),
          status: reason === 'rate-limited' ? 429 : 0
        }, '*');
      } catch (_) {}
    };
    syncVideo();
    const target = safeTimedTextUrl(url);
    if (!target) { fail('blocked-url'); return; }

    const want = trackParams(target);
    const wantLang = langBase(want.lang);
    const wantKind = want.kind || '';

    // 1) 完全相同的轨已经捕获过正文（播放器自己下过的，参数肯定有效）：直接用
    const hit = captures.get(capKey(want));
    if (hit && Date.now() - hit.at < CAPTURE_TTL) {
      emit(target, hit.body, { reqId: reqId || '' });
      return;
    }

    // 单个请求返回结构化结果：正文 / 429（带 Retry-After，交给上层冷却）/ 其它失败；超时 2.5 秒
    const get = async u => {
      const safe = safeTimedTextUrl(u);
      if (!safe) return { body: '', status: 0, retryAfter: '' };
      try {
        const r = await fetchT(safe, { credentials: 'include' }, 2500);
        if (!r) return { body: '', status: 0, retryAfter: '' };
        if (r.status === 429) {
          let ra = '';
          try { ra = (r.headers && r.headers.get && r.headers.get('Retry-After')) || ''; } catch (_) {}
          return { body: '', status: 429, retryAfter: ra };
        }
        if (!r.ok) return { body: '', status: r.status || 0, retryAfter: '' };
        const t = await r.text();
        return { body: t && t.trim() && t.trim() !== '{}' ? t : '', status: r.status || 200, retryAfter: '' };
      } catch (_) { return { body: '', status: 0, retryAfter: '' }; }
    };
    const getAny = async u => {
      let res = await get(u);
      if (!res.body && res.status !== 429) {
        try {
          const x = new URL(safeTimedTextUrl(u) || abs(u));
          if (x.searchParams.get('fmt') !== 'json3') {
            x.searchParams.set('fmt', 'json3');
            const r2 = await get(x.href);
            if (r2.body || r2.status === 429) res = r2;
          }
        } catch (_) {}
      }
      return res;
    };
    let rate = null;
    const tryGet = async u => {
      const r = await getAny(u);
      if (r.status === 429) rate = { retryAfter: r.retryAfter || '' };
      return r.body || '';
    };

    // 2) 本地候选：优先用播放器真实请求过的地址（带 pot）；带 tlang 的自动翻译地址剥掉 tlang 复用同一套 pot
    const cands = [];
    const pushCand = u => {
      const s = safeTimedTextUrl(u);
      if (!s) return;
      const q = trackParams(s);
      if (langBase(q.lang) !== wantLang || (q.kind || '') !== wantKind) return;
      if (q.tlang && q.tlang === want.tlang) return;      // 同 tlang 的地址取回的是译文，不能当原轨
      if (mayNeedPot(s) && !hasPotParam(s)) return;         // 没 pot 且 exp=xpe/xpv 的地址必空，不浪费请求
      if (cands.indexOf(s) < 0) cands.push(s);
    };
    // 2a) 捕获里同一轨（语言/kind 一致）的地址：哪怕捕获的是自动翻译版本，剥掉 tlang 仍是可用地址
    for (const v of captures.values()) {
      if (!v || Date.now() - v.at > CAPTURE_TTL) continue;
      const q = trackParams(v.url);
      if (langBase(q.lang) !== wantLang || (q.kind || '') !== wantKind) continue;
      if (q.tlang && q.tlang === want.tlang) continue;
      pushCand(q.tlang ? stripTlangUrl(v.url) : v.url);
    }
    // 2b) 最近见到的同轨 URL（可能带 pot；带 tlang 的剥掉 tlang）
    for (const su of seenUrls.slice().reverse()) {
      const q = trackParams(su);
      if (langBase(q.lang) !== wantLang || (q.kind || '') !== wantKind) continue;
      if (q.tlang && q.tlang === want.tlang) continue;
      pushCand(q.tlang ? stripTlangUrl(su) : su);
    }
    // 2c) 请求的原始 baseUrl
    pushCand(target);

    // 前两个候选并行竞争（最多同时 2 个请求，谁先拿到正文用谁），其余顺序补
    const race = async list => {
      if (!list.length) return '';
      if (list.length === 1) return tryGet(list[0]);
      return new Promise(resolve => {
        let left = 2, done = false;
        const on = b => { if (done) return; if (b) { done = true; resolve(b); } else if (--left === 0) resolve(''); };
        tryGet(list[0]).then(on, () => on(''));
        tryGet(list[1]).then(on, () => on(''));
      });
    };
    let body = await race(cands.slice(0, 2));
    for (let i = 2; i < cands.length && !body; i++) body = await tryGet(cands[i]);

    // 3) InnerTube 免 pot 客户端（对冲并发 + 精确匹配轨：自动字幕不再拿人工轨或别的轨顶替）
    if (!body) {
      const it = await innerTubeTracks({ lang: want.lang, kind: wantKind });
      const cand = it && it.tracks ? findItTrack(it.tracks, { lang: want.lang, kind: wantKind }) : null;
      if (cand) body = await tryGet(cand.baseUrl);
    }
    if (body) emit(target, body, { reqId: reqId || '' });
    else if (rate) fail('rate-limited', rate.retryAfter);
    else fail('empty');
  }

  // ---------- 兜底：让播放器自己重新请求一次字幕 ----------
  // 注意：原生字幕按钮"开着"不代表已经拿到正文（可能之前加载失败/被清空），不能因此提前退出。
  // 只有在主流程确实拿不到字幕时才调用，并用节流避免反复打断播放。
  let lastEnsureAt = 0;
  function ensureCaptions() {
    const p = playerEl();
    if (!p) return;
    const now = Date.now();
    if (now - lastEnsureAt < 2500) return;
    lastEnsureAt = now;
    const get = k => { try { return p.getOption && p.getOption('captions', k); } catch (_) { return null; } };
    try {
      const cur = get('track');
      if (cur && cur.languageCode) {
        // 已选中轨但没拿到正文：让播放器重载一次字幕（官方 reload 选项；不支持时退回重设当前轨）
        let done = false;
        try { if (p.setOption) { p.setOption('captions', 'reload', true); done = true; } } catch (_) {}
        if (!done && p.setOption) p.setOption('captions', 'track', cur);
        return;
      }
      const list = get('tracklist') || [];
      const pick = list.find(t => t && t.languageCode);
      if (pick) { if (p.setOption) p.setOption('captions', 'track', pick); return; }
      if (p.toggleSubtitlesOn) p.toggleSubtitlesOn();
      else {
        const btn = p.querySelector && p.querySelector('.ytp-subtitles-button');
        const on = !!(btn && btn.getAttribute('aria-pressed') === 'true');
        if (!on && p.toggleSubtitles) p.toggleSubtitles();
      }
    } catch (_) {}
  }

  // 把当前视频捕获到的字幕正文回给上层（轨道列表/InnerTube 都拿不到时，上层可直接用正文建轨）
  function captureList() {
    syncVideo();
    const vid = urlVideoId();
    const out = [];
    let bytes = 0;
    // 最新捕获的优先（最新参数/pot 最可能有效）
    for (const v of Array.from(captures.values()).reverse()) {
      if (!v || Date.now() - v.at > CAPTURE_TTL) continue;
      const p = trackParams(v.url);
      if (vid && p.v !== vid) continue;
      if (bytes + v.body.length > 8 * 1024 * 1024) break;   // 总正文上限 8MB
      bytes += v.body.length;
      out.push({ url: v.url, body: v.body });
      if (out.length >= 6) break;
    }
    return out;
  }

  function onCmd(e) {
    if (disposed) return;
    if (e.source !== window || !e.data || !e.data.__btCmd) return;
    if (e.origin && location.origin && e.origin !== location.origin) return;
    if (e.data.sid !== SID) return;                                   // 只认带会话标识的命令
    if (e.data.protocol && e.data.protocol !== PROTOCOL) return;
    const c = e.data.__btCmd;

    if (c === 'replay') { syncVideo(); if (last) window.postMessage(last, '*'); return; }

    if (c === 'captures') {
      window.postMessage({ __bt: 'captures', protocol: PROTOCOL, videoId: urlVideoId(), list: captureList() }, '*');
      return;
    }

    if (c === 'tracks') {
      const reqVid = urlVideoId();
      if (!reqVid) {
        window.postMessage({ __bt: 'tracks', protocol: PROTOCOL, videoId: '', tracks: [], audioLang: '', snap: null }, '*');
        return;
      }
      (async () => {
        let tracks = null, al = '';
        try {
          const it = await innerTubeTracks();
          if (it && it.tracks && it.tracks.length) { tracks = it.tracks; al = it.audio || ''; }
        } catch (_) {}
        // 响应固定贴请求发起时的视频 ID；等待期间切了视频就直接丢弃，绝不把上一个视频的轨列表标成新视频发给上层
        if (urlVideoId() !== reqVid) return;
        const snap = snapshot();
        if (!tracks || !tracks.length) { tracks = snap.captionTracks; al = al || snap.audioLang; }
        window.postMessage({
          __bt: 'tracks', protocol: PROTOCOL, videoId: reqVid,
          tracks, audioLang: al,
          snap: { ccEnabled: snap.ccEnabled, selectedTrack: snap.selectedTrack, isAd: snap.isAd, paused: snap.paused }
        }, '*');
      })();
      return;
    }

    if (c === 'snapshot') {
      window.postMessage({ __bt: 'snapshot', protocol: PROTOCOL, snap: snapshot() }, '*');
      return;
    }

    if (c === 'fetchTrack') { fetchTrack(e.data.url, e.data.reqId); return; }

    if (c === 'ensureCaptions') { ensureCaptions(); return; }
  }
  window.addEventListener('message', onCmd);

  function kill() {
    disposed = true;
    try { if (window.fetch === fetchWrap) window.fetch = origFetch; } catch (_) {}
    try { if (XMLHttpRequest.prototype.open === xhrOpenWrap) XMLHttpRequest.prototype.open = origOpen; } catch (_) {}
    try { if (po) po.disconnect(); } catch (_) {}
    try { window.removeEventListener('message', onCmd); } catch (_) {}
    try { if (window.__btHook === api) delete window.__btHook; } catch (_) {}
  }
  const api = { ver: VER, kill };
  window.__btHook = api;
})();
