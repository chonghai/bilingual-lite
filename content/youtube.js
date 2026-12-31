// YouTube 双语字幕：抓字幕轨 -> 分块翻译 -> 自绘双语字幕层
(() => {
  const alive = () => { try { return !!(browser.runtime && browser.runtime.id); } catch (_) { return false; } };

  // 同页面重复注入（弹窗/后台补注入、扩展重载后的旧标签页）：先同步销毁旧实例
  // （清定时器、移除消息/存储/页面监听器与 UI），再立刻接管。
  // 不用异步 ping 决定是否接管：那会让新脚本延迟注册消息监听，弹窗马上查状态会报"字幕脚本未就绪"。
  const prev = window.__btYT;
  if (prev && typeof prev.kill === 'function') { try { prev.kill(); } catch (_) {} }

  function start() {
  let disposed = false;
  let mainTimer = 0;
  const VER = (() => { try { return browser.runtime.getManifest().version; } catch (_) { return ''; } })();

  // 一块 50 条 / 3000 字符：批量接口一次能带走几十段，请求数少一个数量级，也就不容易被限流
  const CHUNK = 50;
  const CHUNK_CHARS = 3000;
  const FIRST_CHUNK = 8;            // 首块只翻当前句附近几段：首屏译文更快出来
  const FIRST_CHUNK_CHARS = 600;
  const PRE_SEC = 90;               // 预翻译窗口：只翻当前播放点往后 90 秒内的句子（长视频不整条翻）
  const PAST_SEC = 4;               // 当前句往前留一点，避免刚好在句界时漏翻
  const SEG_VER = 4;                // 断句算法版本号（进缓存签名，改算法后旧译文自动失效）
  let settings = null;
  let enabled = false;   // 初始化完成前保守关闭，读完设置再对齐
  let pendingToggle = false;   // 设置读完之前按了 D：初始化完成后补执行一次
  let pending = null;   // 最近捕获的字幕轨 { key, lang, kind, vssId, name, cues }
  let job = null;       // 正在使用的任务
  let tracks = [];      // 播放器给出的字幕轨列表
  let audioLang = '';   // 当前音轨语言（如 en）；按它强制选对应字幕
  let fetching = '';    // 正在下载的轨，避免重复请求
  let trackTries = 0;   // requestTracks 重试次数
  let trackTimer = 0;
  let retryTimer = 0;   // 下载失败后的延时重试
  let fetchAt = 0;      // 当前这次轨道下载的开始时间（判断是否卡死用）
  let lastTrackAsk = 0, ensureAt = 0, lastCapAsk = 0;   // 看门狗：最近一次问轨 / 催播放器 / 要捕获正文的时间
  let failStreak = 0, nextAskAt = 0;   // 取轨失败退避（1.2s 起指数增长封顶 9.6s）与下次允许问轨的时间
  let noJobSince = Date.now();   // 已开启但还没有字幕任务的起始时间（弹窗区分"正在获取"和"抓不到"）
  let harvestSince = 0, harvestText = '';   // 原生字幕逐句抄写兜底
  let harvestTimer = 0;
  let adActive = false;         // 当前是否在放广告（广告期间不取轨/不抄字幕）
  let rateUntil = 0, rateNotifiedAt = 0;   // 字幕接口 429 冷却截止时间
  let lastVid = '', lastPlayer = null;     // 看门狗：检测视频/播放器元素变化（Shorts 滑动等）
  let overlay = null, btn = null, toastEl = null, toastTimer = null, noSubTimer = null;
  let loadTimer = null, noteShown = false;
  let lastKey = '';            // 上次渲染的字幕指纹，避免每帧写 DOM
  let rafId = 0, boundVideo = null, playerW = 0, ytOn = false;
  let boxW = 0;                 // 视频画面实际宽（有黑边时比播放器窄，字幕按它算宽度）
  let sameNotified = false;    // "轨已是目标语言"只提示一次
  let lastToggleAt = 0;        // 最近一次用户手动切换开关的时间（防刚按下 D 就被旧的读盘结果盖掉）
  let whyFail = '';            // 最近一次翻译失败原因（弹窗/看门狗用）
  const origTried = new Set(); // 已尝试回抓过的"被播放器翻译过的轨"
  const altTried = new Set();  // 已尝试替换过的"同语言轨"
  const selTried = new Map();  // 跟随用户手动换轨时，最近尝试过的轨 url -> 时间（防抖）
  let jobSeq = 0;              // 异步启动任务时的令牌：过期启动直接丢弃

  const send = m => browser.runtime.sendMessage(m);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const getPlayer = () => {
    try {
      if (location.pathname.startsWith('/shorts/')) {
        const a = document.querySelector('ytd-reel-video-renderer[is-active] .html5-video-player, ytd-reel-video-renderer[active] .html5-video-player');
        if (a) return a;
      }
    } catch (_) {}
    return document.getElementById('movie_player') || document.getElementById('shorts-player') ||
      document.querySelector('.html5-video-player');
  };
  // 页面里可能同时存在多个 <video>（迷你播放器、预览…）：优先播放器容器里的那个，其次正在播放的
  function getVideo() {
    const p = getPlayer();
    const inPlayer = p && p.querySelector('video.video-stream, video.html5-main-video, video');
    if (inPlayer) return inPlayer;
    const all = Array.from(document.querySelectorAll('video'));
    return all.find(v => !v.paused && v.readyState > 0) || all[0] || null;
  }
  // 命令带上 page-hook 写在 DOM 上的会话标识和协议版本（只防页面脚本随手调用，不是身份认证）
  const sid = () => { try { return document.documentElement.getAttribute('data-bt-sid') || ''; } catch (_) { return ''; } };
  const cmd = (name, extra) => {
    try { window.postMessage({ __btCmd: name, sid: sid(), protocol: 'bt-yt-1', ...(extra || {}) }, '*'); } catch (_) {}
  };
  // 下载字幕轨：带请求号，过期的返回一律丢掉（切换轨/重试时不会拿旧结果）
  let reqSeq = 0, lastReqId = '';
  const askTrack = url => {
    lastReqId = 'r' + (++reqSeq);
    cmd('fetchTrack', { url, reqId: lastReqId });
  };
  // 已下载过的字幕正文缓存（获取任务和翻译任务分开：关掉双语再开不用重新下载）
  const cueCache = new Map();               // `${videoId}|${lang}|${kind}` -> { cues, at }
  const CUE_TTL = 10 * 60 * 1000;
  const cueKey = (lang, kind, vid) => [vid || videoId(), lang || '', kind || ''].join('|');
  function saveCues(lang, kind, cues, vid) {
    const v = vid || videoId();
    if (!v) return;                         // 没有视频 ID 不写缓存（否则键会退化成 |lang|kind，跨视频串字幕）
    cueCache.set(cueKey(lang, kind, v), { cues, at: Date.now() });
    while (cueCache.size > 6) cueCache.delete(cueCache.keys().next().value);
  }
  // 字幕地址里的视频 ID（timedtext 都带 v=；缺省返回空串表示无法判断）
  const trackVid = u => { try { return new URL(String(u || '')).searchParams.get('v') || ''; } catch (_) { return ''; } };
  // 任务归属校验：字幕任务必须属于当前视频，切视频后旧视频的任务一律作废（绝不渲染到新视频上）
  const jobOwner = j => !!(j && j.vid && j.vid === videoId());
  const htmlDecoder = new DOMParser();
  const decode = s => htmlDecoder.parseFromString(s, 'text/html').documentElement.textContent;

  function videoId() {
    return BT.videoIdFromUrl(location.href);
  }

  // ---------------- 小工具 ----------------
  // 带超时的消息：读缓存等非关键路径不能因为后台没响应而卡住启动字幕
  const sendT = (m, ms) => Promise.race([
    Promise.resolve(send(m)).catch(() => null),
    new Promise(r => setTimeout(() => r(null), ms || 500))
  ]);
  // 字幕轨道语言 -> 翻译源语言：字幕翻译直接用轨道语言（比 auto 检测快、也避免设置里"原文语言"设错导致非英语字幕被原样返回）
  function normSrcLang(l) {
    const s = String(l || '').trim();
    if (!s || s === 'live' || s === 'auto' || s === 'und') return '';
    const m = s.match(/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/i);
    return m ? s : '';
  }

  // 429 的 Retry-After：秒数或 HTTP 日期；缺省 15 秒，范围 5～600 秒
  function retryAfterDeadline(v) {
    const now = Date.now();
    if (!v) return now + 15000;
    const n = Number(v);
    if (Number.isFinite(n)) return now + Math.max(5, Math.min(600, n)) * 1000;
    const t = Date.parse(v);
    return Number.isFinite(t) ? Math.min(now + 600000, Math.max(now + 5000, t)) : now + 15000;
  }

  // ---------------- 字幕轨身份 / 断句 / 缓存签名 ----------------
  const NO_SPACE_LANGS = ['zh', 'ja', 'ko', 'th', 'lo', 'km', 'my'];
  const isNoSpaceLang = lang => {
    const lb = BT.base(lang || '');
    return NO_SPACE_LANGS.some(x => lb === x || lb.startsWith(x + '-'));
  };
  // 人工字幕 / 自动字幕：kind='asr' 或 vssId 以 a. 开头
  const isAsrTrack = t => !!t && (t.kind === 'asr' || /^a\./i.test(t.vssId || ''));
  const trKey = t => [t && t.vssId || '', t && t.lang || '', t && t.kind || '', t && t.name || ''].join('|');
  function joinCueText(a, b, lang) {
    if (!a) return b || '';
    if (!b) return a;
    if (isNoSpaceLang(lang)) {
      // 中日韩等不分词语言：两侧都是非 ASCII 时直接拼，避免把"你 好"拆开
      const tail = a.slice(-1), head = b.slice(0, 1);
      return /[^\x00-\x7f]/.test(tail) && /[^\x00-\x7f]/.test(head) ? a + b : a + ' ' + b;
    }
    return a + ' ' + b;
  }
  const SEG_MAX_CHARS = 180;
  const SEG_MAX_SEC = 14;
  const SEG_MAX_WORDS = 28;
  const SEG_GAP_BREAK = 1.2;
  const SEG_END_PUNCT = /[.?!…。！？]["'”’)\]]*$/;
  const SEG_PAUSE_PUNCT = /[,;，、；：]$/;
  // 把 timedtext 的零散 event（自动字幕常常一句拆成好几条、还有滚动重复）合并成"句段"：
  // 整句翻译质量更好、译文不再一句一换，请求数也少。句段起止沿用原 cue 的时间。
  function buildSegments(cues, lang) {
    const out = [];
    if (!cues || !cues.length) return out;
    const spaced = !isNoSpaceLang(lang);
    let cur = null;
    const flush = () => { if (cur) { out.push(cur); cur = null; } };
    for (const c of cues) {
      const text = c && c.t;
      if (!text) continue;
      // p 保留合并前的每条原始 cue（时间+文本）：显示层按 1 行宽度切片时优先对齐这些原始 cue 的起止时间
      const part = { s: c.s, e: c.e, t: text };
      if (!cur) { cur = { s: c.s, e: c.e, t: text, p: [part] }; continue; }
      const gap = c.s - cur.e;
      const prev = cur.t;
      const joinedLen = cur.t.length + text.length + (spaced ? 1 : 0);
      const words = spaced ? (cur.t + ' ' + text).split(/\s+/).filter(Boolean).length : 0;
      const tooLong = joinedLen > SEG_MAX_CHARS || (c.e - cur.s) > SEG_MAX_SEC || (spaced && words > SEG_MAX_WORDS);
      const breakHere = SEG_END_PUNCT.test(prev) ||
        (SEG_PAUSE_PUNCT.test(prev) && (gap > 0.45 || cur.t.length >= 70)) ||
        gap > SEG_GAP_BREAK || tooLong;
      if (breakHere) { out.push(cur); cur = { s: c.s, e: c.e, t: text, p: [part] }; }
      else {
        cur.e = Math.max(cur.e, c.e);
        cur.t = joinCueText(cur.t, text, lang);
        cur.p.push(part);
      }
    }
    flush();
    // 句段时间不重叠、不倒挂
    for (let i = 0; i < out.length; i++) {
      if (!(out[i].e > out[i].s + 0.15)) out[i].e = out[i].s + Math.max(0.6, Math.min(8, (out[i + 1] ? out[i + 1].s - out[i].s : 3)));
      const next = out[i + 1];
      if (next && out[i].e > next.s) out[i].e = Math.max(out[i].s + 0.1, next.s);
    }
    return out;
  }
  function hashSegs(cues) {
    let h = 2166136261;
    let len = 0;
    for (const c of cues || []) {
      const s = (c && c.t) || '';
      len += s.length + 1;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      h ^= 10; h = Math.imul(h, 16777619);
    }
    return len + ':' + (h >>> 0).toString(36);
  }
  function cacheSig(tgt) {
    const c = (settings && settings.custom) || {};
    return [SEG_VER, tgt || '', (settings && settings.engine) || '', c.baseUrl || '', c.model || ''].join('|');
  }
  const subCacheId = (vid, lang, kind, vssId) => [vid || '', lang || '', kind || '', vssId || ''].join('|');
  // 统一读取持久化字幕缓存：校验视频归属、等待期间未切视频、设置签名一致
  async function readSubCache(vid, lang, kind, vssId) {
    if (!vid) return null;
    const r = await sendT({ type: 'subCacheGet', id: subCacheId(vid, lang, kind, vssId) }, 600);
    if (videoId() !== vid) return null;                 // 等缓存期间切了视频：结果作废
    const e = r && r.ok ? r.entry : null;
    if (!e || e.videoId !== vid) return null;
    if (e.sig !== cacheSig(BT.base((settings && settings.targetLang) || ''))) return null;
    return e;
  }
  // 持久化字幕翻译缓存（后台 IndexedDB；按视频+轨道+目标语言/引擎签名，抓到的正文哈希防串轨）
  async function cacheLookup(p) {
    try {
      const vid = videoId();
      if (!vid || !p || !p.cues || !p.cues.length) return null;
      if (p.vid && p.vid !== vid) return null;                 // 任务和当前视频对不上：不查缓存
      const e = await readSubCache(vid, p.lang, p.kind, p.vssId);
      if (!e || !Array.isArray(e.tr)) return null;
      if (e.hash !== hashSegs(p.cues)) return null;      // 正文变了（重新上传/断句版本变了）：旧译文不用
      return e;
    } catch (_) { return null; }
  }
  function schedulePersist(j, delay) {
    if (!j || j.harvest || j.same || disposed) return;
    if (j.persistTimer) clearTimeout(j.persistTimer);
    j.persistTimer = setTimeout(() => {
      j.persistTimer = 0;
      if (disposed || j !== job || !jobOwner(j)) return;
      persistNow(j);
    }, delay == null ? 1500 : delay);
  }
  function persistNow(j) {
    if (disposed || !j || j.harvest || j.same || !j.cues || !j.cues.length) return;
    try {
      const n = j.cues.length;
      const tr = [], state = [];
      let done = 0;
      for (let i = 0; i < n; i++) {
        const ok = j.state[i] === 2;
        tr.push(ok ? (j.tr[i] || '') : '');
        state.push(ok ? 2 : 0);
        if (ok) done++;
      }
      if (!done) return;
      const vid = j.vid || videoId();
      if (!vid) return;
      const entry = {
        id: subCacheId(vid, j.lang, j.kind, j.vssId), videoId: vid,
        lang: j.lang, kind: j.kind || '', vssId: j.vssId || '',
        sig: cacheSig(j.tgt), hash: hashSegs(j.cues),
        cues: j.cues.map(c => ({
          s: c.s, e: c.e, t: c.t,
          p: Array.isArray(c.p) ? c.p.map(x => ({ s: x.s, e: x.e, t: x.t })) : undefined
        })),
        tr, state, done, at: Date.now()
      };
      send({ type: 'subCachePut', entry }).catch(() => {});
    } catch (_) {}
  }

  // ---------------- 字幕解析 ----------------
  // 字幕文本清洗：去 HTML/XML 标签、去零宽空格（U+200B，ASR 里常见）、合并白空格
  const cleanCaptionText = s => String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\u200b/g, '')
    .replace(/\u00ad/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 续行/追加片段拼接：拉丁字母词之间补空格，中日韩等直接拼
  const joinContinuation = (a, b) => {
    if (!a) return b || '';
    if (!b) return a;
    return /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? a + ' ' + b : a + b;
  };
  function parseTimedText(body) {
    body = (body || '').trim();
    if (!body) return [];
    const out = [];
    try {
      if (body[0] === '{') {                       // json3
        const j = JSON.parse(body);
        for (const ev of j.events || []) {
          if (!ev || !Array.isArray(ev.segs)) continue;
          const rawJoin = ev.segs.map(s => (s && s.utf8) || '').join('');
          // aAppend 的纯换行/空白事件是播放器的换行控制信号，不是字幕内容
          if (ev.aAppend === 1 && !cleanCaptionText(rawJoin)) continue;
          let raw = rawJoin;
          if (raw.indexOf('&') >= 0) raw = decode(raw);
          const t = cleanCaptionText(raw);
          if (!t) continue;
          const s = (ev.tStartMs || 0) / 1000;
          const e = s + (ev.dDurationMs || 0) / 1000;
          if (ev.aAppend === 1 && out.length) {
            // 追加事件：并回上一条字幕（滚动字幕常把同一行拆成多条追加事件）
            const prev = out[out.length - 1];
            if (s <= prev.e + 3) {
              if (prev.t.endsWith(t) || prev.t === t) { prev.e = Math.max(prev.e, e); continue; }
              prev.t = joinContinuation(prev.t, t);
              prev.e = Math.max(prev.e, e);
              continue;
            }
          }
          out.push({ s, e, t });
        }
      } else if (/^WEBVTT/.test(body)) {           // WebVTT
        const sec = s => {
          const p = String(s).replace(',', '.').split(':').map(Number);
          return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p.length === 2 ? p[0] * 60 + p[1] : p[0] || 0;
        };
        for (const block of body.split(/\r?\n\r?\n+/)) {
          const lines = block.split(/\r?\n/);
          const ti = lines.findIndex(l => l.indexOf('-->') >= 0);
          if (ti < 0) continue;
          const m = lines[ti].match(/(\S+)\s*-->\s*(\S+)/);
          if (!m) continue;
          const t = cleanCaptionText(lines.slice(ti + 1).filter(l => l.trim() && !/^(NOTE|STYLE|REGION)\b/.test(l)).join(' '));
          if (!t) continue;
          out.push({ s: sec(m[1]), e: sec(m[2]), t });
        }
      } else if (body[0] === '<') {                // srv3 (<p t d>) 或旧版 (<text start dur>)
        const doc = new DOMParser().parseFromString(body, 'text/xml');
        doc.querySelectorAll('p').forEach(p => {
          const t = cleanCaptionText(p.textContent || '');
          if (!t) return;
          const s = Number(p.getAttribute('t') || 0) / 1000;
          out.push({ s, e: s + Number(p.getAttribute('d') || 0) / 1000, t });
        });
        if (!out.length) doc.querySelectorAll('text').forEach(n => {
          const t = cleanCaptionText(decode(n.textContent || ''));
          if (!t) return;
          const s = Number(n.getAttribute('start') || 0);
          out.push({ s, e: s + Number(n.getAttribute('dur') || 0), t });
        });
      }
    } catch (_) { return []; }
    out.sort((a, b) => a.s - b.s);
    // 去掉完全重复的相邻事件（滚动字幕/重复抓取会产生时间、文本都一样的条目）
    const uniq = [];
    for (const c of out) {
      const prev = uniq[uniq.length - 1];
      if (prev && c.t === prev.t && Math.abs(c.s - prev.s) < 0.05 && Math.abs(c.e - prev.e) < 0.05) continue;
      uniq.push(c);
    }
    // 时间轴归一：缺 d/dur 时用下一条的起点补结束时间，否则字幕中间会有大段空白（表现就是"不显示"）
    for (let i = 0; i < uniq.length; i++) {
      const c = uniq[i], next = uniq[i + 1];
      const gap = next ? Math.max(0.6, Math.min(next.s - c.s, 8)) : 3;
      if (!(c.e > c.s + 0.15)) c.e = c.s + gap;
      else if (next && c.e > next.s + 6) c.e = Math.min(c.e, next.s + 6);   // 结束时间异常长则截断
    }
    return uniq;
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

  // 选轨：排除目标语言；
  //   ① 音轨语言优先——音轨是英文就必须拿英文字幕（人工字幕优先，没有就用自动生成 ASR），
  //      不再被"默认轨/人工字幕"这些打分项带到别的语言上；
  //   ② 音轨语言未知时才退回旧规则（显式 sourceLang 设置 > 默认轨 > 人工字幕）
  function pickTrack(list, al) {
    const tgt = BT.base((settings && settings.targetLang) || '');
    const audio = BT.base(al || audioLang || '');
    const explicit = settings && settings.sourceLang && settings.sourceLang !== 'auto' ? BT.base(settings.sourceLang) : '';
    const want = audio || explicit;
    const usable = (list || [])
      .filter(t => t && t.baseUrl && BT.base(t.lang) !== tgt && !/live chat/i.test(t.name || ''))
      .map(t => ({ ...t, baseUrl: stripTlang(t.baseUrl) }));
    if (!usable.length) return null;
    if (want) {
      const same = usable.filter(t => BT.base(t.lang) === want);
      if (same.length) {
        // 人工字幕优先；同为人工/同为自动时保持原顺序（默认轨通常在前）
        return same.slice().sort((x, y) => (isAsrTrack(x) ? 1 : 0) - (isAsrTrack(y) ? 1 : 0))[0];
      }
    }
    const score = t => (t.isDefault ? -2 : 0) + (isAsrTrack(t) ? 2 : 0) + (want && BT.base(t.lang) === want ? 0 : 1);
    return usable.map(t => [score(t), t]).sort((a, b) => a[0] - b[0])[0][1];
  }

  // 取轨：不再"试 8 次就放弃"。只要开着双语字幕、还没有任务，就按 1s→2.5s 的间隔一直问，
  // 慢加载、广告期、SPA 切换、播放器补发 playerResponse 都能自己恢复。
  // 取轨：有任务时按需刷新；没任务时 1s×4 → 2.5s×6 → 5s → 10s 封顶退避，并尊重限流冷却，
  // 避免接口异常时按固定频率狂打（force=true 用于切换视频/开关/广告结束等必须立刻问的场景）。
  function requestTracks(force) {
    if (!enabled || adActive) return;
    const now = Date.now();
    if (!force && now < nextAskAt) return;
    const wait = (!job && !pending) ? rateUntil - now : 0;
    if (wait > 0) {                 // 字幕接口 429 冷却中：到点再问，别硬刷
      const gap = Math.min(wait + 250, 60000);
      nextAskAt = now + gap;
      clearTimeout(trackTimer);
      trackTimer = setTimeout(() => { if (enabled && !job && !pending) requestTracks(true); }, gap);
      return;
    }
    lastTrackAsk = now;
    cmd('tracks');                 // 已有任务时也问：用来刷新音轨语言/校正轨选择
    if (job || pending) { nextAskAt = now + 2500; return; }
    trackTries++;
    const gap = trackTries <= 4 ? 1000
      : trackTries <= 10 ? 2500
      : Math.min(10000, 2500 * Math.pow(2, Math.min(trackTries - 10, 2)));
    nextAskAt = now + gap;
    clearTimeout(trackTimer);
    trackTimer = setTimeout(() => { if (enabled && !job && !pending) requestTracks(true); }, gap);
  }

  // 已有任务抓的不是音轨语言（比如之前选了别的轨）：换到音轨语言那条
  function switchToAudioTrack() {
    if (!audioLang || !job || job.same || job.harvest) return false;
    const want = BT.base(audioLang);
    if (!job.lang || BT.base(job.lang) === want) return false;
    const t = pickTrack(tracks, audioLang);
    if (!t || BT.base(t.lang) !== want || altTried.has(t.baseUrl) || fetching === t.baseUrl) return false;
    altTried.add(t.baseUrl);
    fetching = t.baseUrl;
    fetchAt = Date.now();
    askTrack(t.baseUrl);
    return true;
  }

  // 跟随用户在播放器里手动换的字幕轨：
  //   - 选的是目标语言轨 → 不跟（翻了也没用）
  //   - 音轨语言已知且列表里存在该语言的可翻轨 → 坚持音轨语言（英文音轨强制英文字幕的规则）
  //   - 其余情况（同语言换人工/自动轨、音轨语言未知时换语言）→ 换到用户选的那条
  function followSelectedTrack(list, snap) {
    const sel = snap && snap.selectedTrack;
    if (!sel || !sel.lang || !job || job.same || job.harvest) return false;
    const tgt = BT.base((settings && settings.targetLang) || '');
    const selBase = BT.base(sel.lang);
    if (!selBase || selBase === tgt) return false;
    const audio = BT.base(audioLang || '');
    if (audio && selBase !== audio) {
      const audioTrack = (list || []).find(x => x && x.baseUrl && BT.base(x.lang) === audio && BT.base(x.lang) !== tgt);
      if (audioTrack) return false;
    }
    // 当前任务已经是这条轨：不用重复下载
    if (BT.base(job.lang) === selBase && (job.kind || '') === (sel.kind || '') &&
      (!sel.vssId || !job.vssId || sel.vssId === job.vssId)) return false;
    const t = (list || []).find(x => x && x.baseUrl && BT.base(x.lang) === selBase &&
      (x.kind || '') === (sel.kind || '') && (!sel.vssId || !x.vssId || x.vssId === sel.vssId));
    if (!t) return false;
    const url = stripTlang(t.baseUrl);
    if (fetching === url && Date.now() - fetchAt < 8000) return false;
    const lastTry = selTried.get(url) || 0;
    if (Date.now() - lastTry < 10000) return false;
    selTried.set(url, Date.now());
    fetching = url;
    fetchAt = Date.now();
    askTrack(url);
    return true;
  }

  // 持久化缓存里若有整条字幕轨的句段与译文（签名一致）：命中则不必再下载 timedtext，直接建任务
  async function persistentTrack(t) {
    try {
      const vid = videoId();
      if (!vid || !t) return null;
      const tv = trackVid(t.baseUrl);
      if (tv && tv !== vid) return null;                 // 轨地址属于别的视频：不拿它的缓存
      const e = await readSubCache(vid, t.lang, t.kind, t.vssId || '');
      if (!e || !Array.isArray(e.cues) || !e.cues.length || e.cues.length > 5000) return null;
      if (e.lang !== t.lang || (e.kind || '') !== (t.kind || '')) return null;
      if (e.hash !== hashSegs(e.cues)) return null;
      const cues = [];
      for (const c of e.cues) {
        if (!c || typeof c.t !== 'string' || !Number.isFinite(c.s) || !Number.isFinite(c.e)) return null;
        let p;
        if (Array.isArray(c.p)) {
          p = [];
          for (const x of c.p) {
            if (!x || typeof x.t !== 'string' || !Number.isFinite(x.s) || !Number.isFinite(x.e)) { p = undefined; break; }
            p.push({ s: x.s, e: x.e, t: x.t });
          }
        }
        cues.push(p ? { s: c.s, e: c.e, t: c.t, p } : { s: c.s, e: c.e, t: c.t });
      }
      return { entry: e, cues };
    } catch (_) { return null; }
  }

  async function onTracks(vid, list, al, snap) {
    if (!settings || !enabled) return;
    const cur = videoId();
    if (vid && cur && vid !== cur) return;
    if (snap && snap.isAd) { adActive = true; return; }   // 广告期间拿到的轨/状态不可靠，等广告结束再取
    adActive = false;
    // 轨道必须属于当前视频（地址里的 v 对不上就丢掉），并清掉不属于当前视频的任务/待处理轨：
    // 新视频没有字幕时列表是空的，这里如果不清理，上一个视频的任务会一直留在屏幕上
    const usable = (Array.isArray(list) ? list : []).filter(t => {
      const v = trackVid(t && t.baseUrl);
      return !v || !cur || v === cur;
    });
    if (job && job.vid && job.vid !== cur) {
      resetJob();
      lastVid = cur;
    } else if (pending && pending.vid && pending.vid !== cur) {
      pending = null;
    }
    if (al) audioLang = al;
    tracks = usable;
    if (!usable.length) { render(); return; }
    list = usable;
    trackTries = 0; failStreak = 0; nextAskAt = 0;   // 拿到轨列表：重置退避
    if (job && !job.same && !job.harvest) {    // 已有任务：先校正音轨语言，再跟随手动换轨
      if (!switchToAudioTrack()) followSelectedTrack(list, snap);
      return;
    }
    if (!job && pending) return;               // 正在抓另一条轨
    const t = pickTrack(list, audioLang);
    if (!t) return;
    // 之前已经下载过同一条轨（关掉再开 / 切回这个视频）：直接用内存缓存，不再重复请求
    const hit = cueCache.get(cueKey(t.lang, t.kind, cur));
    if (hit && Date.now() - hit.at < CUE_TTL) {
      clearTimeout(noSubTimer);
      launchJob({ key: cueKey(t.lang, t.kind, cur), vid: cur, lang: t.lang, kind: t.kind || '', vssId: t.vssId || '', name: t.name || '', cues: hit.cues });
      return;
    }
    // 持久化缓存（跨刷新/重看）：整条轨的句段+译文都在的话直接启动，连 timedtext 都不用再下
    const saved = await persistentTrack(t);
    if (disposed || !enabled) return;
    if (videoId() !== cur) return;             // 等缓存期间切了视频：别用旧视频的轨
    if (saved && !job && !pending) {
      clearTimeout(noSubTimer);
      saveCues(t.lang, t.kind, saved.cues, cur);
      pending = { key: cueKey(t.lang, t.kind, cur), vid: cur, lang: t.lang, kind: t.kind || '', vssId: t.vssId || '', name: t.name || '', cues: saved.cues };
      startJob(pending, saved.entry);
      return;
    }
    if (job && !job.harvest) return;           // 等缓存期间已经启动了别的任务
    // 下载超过 8 秒还没回音（请求卡住/上层没收到回复）：允许重新发起，别永远停在 fetching 上
    if (fetching === t.baseUrl && Date.now() - fetchAt < 8000) return;
    fetching = t.baseUrl;
    fetchAt = Date.now();
    if (job && job.same) { job = null; pending = null; lastKey = ''; }   // 丢掉"同语言"任务，改用这条
    // 抄写兜底任务先留着：真轨下载成功会直接替换掉它；下载失败也不至于把正在显示的双语字幕清空
    askTrack(t.baseUrl);
    clearTimeout(noSubTimer);
    noSubTimer = setTimeout(() => {
      if (!job && !pending && enabled) { fetching = ''; toast('字幕下载失败：可在播放器里手动打开一次字幕'); }
    }, 12000);
  }

  function onWindowMessage(e) {
    if (disposed) return;
    if (e.source !== window || !e.data) return;
    if (e.data.protocol && e.data.protocol !== 'bt-yt-1') return;
    // 过期请求的结果（切轨/重试前发出去的）丢掉，避免旧数据覆盖当前任务
    if (e.data.reqId && lastReqId && e.data.reqId !== lastReqId) return;
    const d = e.data;
    if (d.__bt === 'timedtext') onTimedText(d.url, d.body);
    else if (d.__bt === 'tracks') onTracks(d.videoId || '', d.tracks || [], d.audioLang || '', d.snap || null);
    else if (d.__bt === 'captures') { if (!d.videoId || !videoId() || d.videoId === videoId()) onCaptures(d.list || []); }
    else if (d.__bt === 'fetchFailed') {
      if (d.videoId && videoId() && d.videoId !== videoId()) return;   // 旧视频的失败结果：别影响当前视频
      onFetchFailed(d);
    }
  }
  window.addEventListener('message', onWindowMessage);

  function onFetchFailed(d) {
    fetching = '';
    if (!enabled || adActive) return;
    const now = Date.now();
    if (d.reason === 'rate-limited' || d.status === 429) {
      // 字幕接口 429：按 Retry-After（缺省 15s）冷却，冷却期间不再狂刷
      const until = Math.max(now + 5000, retryAfterDeadline(d.retryAfter));
      rateUntil = Math.max(rateUntil, Math.min(now + 10 * 60 * 1000, until));
      if (now - rateNotifiedAt > 15000) {
        rateNotifiedAt = now;
        toast('字幕请求被限流，' + Math.max(1, Math.ceil((rateUntil - now) / 1000)) + ' 秒后重试');
      }
      const wait = Math.max(1000, Math.min(rateUntil - now + 250, 60000));
      nextAskAt = now + wait;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (disposed || job || pending || !enabled || adActive) return;
        requestTracks(true);
        cmd('captures');
        cmd('ensureCaptions');
      }, wait);
      return;
    }
    // 其它失败：指数退避（1.2s → 2.4s → 4.8s → 9.6s 封顶），别按固定频率持续打接口
    if (!job) {
      failStreak = Math.min(4, failStreak + 1);
      const delay = Math.min(9600, 1200 * Math.pow(2, failStreak - 1));
      nextAskAt = now + delay;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (disposed || job || pending || !enabled || adActive) return;
        requestTracks(true);
        cmd('captures');
        cmd('ensureCaptions');
      }, delay);
    }
  }

  // 捕获到的播放器字幕正文兜底：轨列表/InnerTube 都拿不到时，直接用捕获正文建轨
  function onCaptures(list) {
    if (!settings || !enabled || adActive) return;
    if (job && !job.harvest) return;
    if (!Array.isArray(list) || !list.length) return;
    const cur = videoId();
    if (!cur) return;                            // 不在视频页：不接受捕获字幕
    const tgt = BT.base((settings && settings.targetLang) || '');
    const audio = BT.base(audioLang || '');
    const originals = [], translated = [];
    for (const it of list) {
      if (!it || typeof it.body !== 'string' || !it.body || it.body.length > 4 * 1024 * 1024) continue;
      let u;
      try { u = new URL(it.url); } catch (_) { continue; }
      const v = u.searchParams.get('v') || '';
      if (v !== cur) continue;                   // 必须明确属于当前视频才采用
      const lang = u.searchParams.get('lang') || '';
      if (!lang || BT.base(lang) === tgt) continue;
      const kind = u.searchParams.get('kind') || '';
      const tlang = u.searchParams.get('tlang') || '';
      if (!tlang) originals.push({ url: it.url, body: it.body, lang, kind });
      else {
        // 播放器请求的是自动翻译轨：正文是译文，不能当原轨；但地址剥掉 tlang 后仍带有效 pot，
        // 拿它直接取原语言正文（一个请求，比 InnerTube 快也更准）
        const origUrl = stripTlang(it.url);
        if (origUrl && origUrl !== it.url) translated.push({ url: origUrl, lang, kind });
      }
    }
    const rank = a => (audio && BT.base(a.lang) === audio ? 0 : audio ? 2 : 0) + (isAsrTrack(a) ? 1 : 0);
    if (originals.length) {
      originals.sort((a, b) => rank(a) - rank(b));
      onTimedText(originals[0].url, originals[0].body);
      return;
    }
    if (!translated.length) return;
    translated.sort((a, b) => rank(a) - rank(b));
    const pick = translated[0];
    if (fetching === pick.url && Date.now() - fetchAt < 8000) return;
    fetching = pick.url; fetchAt = Date.now();
    askTrack(pick.url);
  }

  function matchTrackMeta(lang, kind) {
    const l = BT.base(lang || '');
    const hit = (tracks || []).find(t => BT.base(t.lang) === l && (t.kind || '') === (kind || ''));
    return { vssId: hit ? (hit.vssId || '') : '', name: hit ? (hit.name || '') : '' };
  }

  function onTimedText(url, body) {
    if (adActive && !job) return;
    let u;
    try { u = new URL(url); } catch (_) { return; }
    const vParam = u.searchParams.get('v') || '';
    const vid = videoId();
    if (!vid) return;                              // 不在视频页：不接受字幕
    if (vParam && vParam !== vid) return;          // 旧视频/预加载轨：别污染当前任务
    const tlang = u.searchParams.get('tlang');
    const lang = tlang || u.searchParams.get('lang') || '';
    const kind = u.searchParams.get('kind') || '';
    const key = [vid, lang, kind].join('|');
    if (job && !job.harvest && job.key === key) return;
    if (pending && pending.key === key && !enabled) return;

    const same = !!(settings && BT.base(lang) === BT.base(settings.targetLang));
    // 播放器自带的"自动翻译"轨：手上已经有可用的原始轨时直接忽略，别把双语顶掉
    if (same && job && !job.same && !job.harvest) return;

    // 播放器给的是自动翻译轨（tlang=目标语言）：不能当原轨。去掉 tlang 保留 pot 参数后交给 page-hook 去取原语言正文
    if (tlang && same) {
      const mark = [vid, lang, kind].join('|');
      if (!origTried.has(mark)) {
        origTried.add(mark);
        const origUrl = stripTlang(url);
        if (origUrl && origUrl !== url && !(fetching === origUrl && Date.now() - fetchAt < 8000)) {
          fetching = origUrl; fetchAt = Date.now();
          askTrack(origUrl);
        }
      }
      // 这份正文是机器译文，别拿它建"同语言"任务；等原轨到达（fetchTrack/InnerTube/后续捕获都会补）
      return;
    }

    if (typeof body !== 'string' || body.length > 4 * 1024 * 1024) { fetching = ''; return; }
    if (videoId() !== vid) return;                 // 解析前切了视频：这份正文作废
    const rawCues = parseTimedText(body);
    if (!rawCues.length) { fetching = ''; return; }   // 空响应/解析失败：允许换轨或重试
    if (rawCues.length > 5000) rawCues.length = 5000; // 异常超长字幕：截断，别拿去批量翻译
    const cues = buildSegments(rawCues, lang);         // 零散 event 合并成句段再翻译
    if (!cues.length) { fetching = ''; return; }
    saveCues(lang, kind, cues, vid);
    fetching = '';
    trackTries = 0; failStreak = 0; nextAskAt = 0;   // 成功拿到轨：重置取轨退避
    const meta = matchTrackMeta(lang, kind);
    const p = { key, vid, lang, kind, vssId: meta.vssId, name: meta.name, cues };
    pending = p;
    clearTimeout(noSubTimer);
    if (enabled) launchJob(p);
  }

  // 异步启动轨道任务：先查持久化缓存（命中则直接显示已译内容），再建任务
  async function launchJob(p) {
    if (!p) return;
    const vid = videoId();
    if (!vid || (p.vid && p.vid !== vid)) return;   // 任务不属于当前视频：不启动
    const token = ++jobSeq;
    let cached = null;
    if (!p.harvest) { try { cached = await cacheLookup(p); } catch (_) { cached = null; } }
    if (disposed || token !== jobSeq) return;
    if (videoId() !== vid) return;                  // 等缓存期间切了视频：丢弃
    startJob(p, cached);
  }

  function startJob(p, cached) {
    const vid = videoId();
    if (!vid || !p || (p.vid && p.vid !== vid)) { lastKey = ''; render(); return; }   // 任务不属于当前视频：拒绝启动
    jobSeq++;                       // 直接建任务也让更早的异步启动失效
    const tgt = BT.base((settings && settings.targetLang) || '');
    const same = !!(settings && BT.base(p.lang) === tgt);
    // 手上这条轨已经是目标语言：优先换成另一条能翻的轨，别挂一条永远翻不出来的任务
    if (same) {
      const alt = pickTrack(tracks, audioLang);
      if (alt && !altTried.has(alt.baseUrl)) {
        altTried.add(alt.baseUrl);
        fetching = alt.baseUrl;
        fetchAt = Date.now();
        pending = null;
        job = null;
        lastKey = '';
        askTrack(alt.baseUrl);
        return;
      }
    }
    const cues = p.cues || [];
    const n = cues.length;
    const tr = [], state = [], fails = [], retryAt = [];
    // 缓存命中条件：签名一致（目标语言/引擎/模型/断句版本）且正文哈希一致
    const valid = !!(cached && !same && cached.sig === cacheSig(tgt) && cached.hash === hashSegs(cues) && Array.isArray(cached.tr));
    for (let i = 0; i < n; i++) {
      const ok = valid && (cached.state ? cached.state[i] === 2 : !!cached.tr[i]);
      tr.push(ok ? (cached.tr[i] || '') : '');
      state.push(ok ? 2 : 0);
      fails.push(0);
      retryAt.push(0);
    }
    job = {
      key: p.key, lang: p.lang, kind: p.kind || '', vssId: p.vssId || '', name: p.name || '',
      vid, cues, tr, state, fails, retryAt, workers: 0, same,
      tgt, src: normSrcLang(p.lang), started: false, notified: false, failRound: 0, harvest: false,
      sliceCache: new Map(), sliceKey: ''
    };
    whyFail = '';            // 新任务开始：清掉上一轮（可能是别的引擎）的失败原因
    pending = null;
    harvestSince = 0; harvestText = '';   // 拿到真轨了：不再抄原生字幕
    noteShown = false;
    trackTries = 0; failStreak = 0; nextAskAt = 0;
    clearTimeout(trackTimer);
    clearTimeout(noSubTimer);
    lastKey = '';
    const j = job;
    if (!same) startWorkers(j);
    injectButton();          // 播放器可能已经就绪，顺手把按钮挂上（状态要立刻反映出来）
    render();
    syncHarvestTimer();      // 有真轨了：停掉抄写定时器（省主线程唤醒）
    if (same && !sameNotified) {
      sameNotified = true;
      toast('这条字幕已经是目标语言，无法生成双语（可在播放器里换一种字幕）');
    }
    // 看门狗：8 秒后一条译文都没有，说明翻译侧没跑起来（不能让它静默失败）
    setTimeout(() => {
      if (j !== job || !enabled || j.same || !jobOwner(j)) return;
      let done = 0;
      for (let i = 0; i < j.state.length; i++) if (j.state[i] === 2) done++;
      if (!done) {
        dbg = 'no-translation:' + whyFail;
        toast('字幕没有译文：' + (whyFail || '翻译接口无响应，可在设置页换一个翻译服务'));
      }
    }, 8000);
  }

  // 领块：从当前播放位置往后找第一段"在预翻译窗口内、未翻译、不在退避期"的连续句子。
  // 失败过的块按失败次数逐步缩小（50 → 20 → 8 → 1 句），避免某一句翻译不了拖住整段；
  // 首块更小（FIRST_CHUNK），当前句的译文能更快出来。
  function claim(j) {
    const n = j.cues.length;
    if (!n) return null;
    const video = getVideo();
    const now = video ? (video.currentTime || 0) : 0;
    const cur = Math.max(0, lastStarted(j.cues, now));
    const tms = Date.now();
    const inWin = i => {
      const c = j.cues[i];
      return !!c && c.e >= now - PAST_SEC && c.s <= now + PRE_SEC;
    };
    for (let k = 0; k < n; k++) {
      const i = (cur + k) % n;
      if (j.state[i] !== 0) continue;
      if ((j.retryAt[i] || 0) > tms) continue;
      if (!inWin(i)) continue;
      const baseFails = j.fails[i] || 0;
      const first = !j.started;
      const maxItems = baseFails >= 4 ? 1
        : baseFails >= 2 ? Math.min(CHUNK, 8)
        : baseFails >= 1 ? Math.min(CHUNK, 20)
        : (first ? FIRST_CHUNK : CHUNK);
      const maxChars = baseFails >= 2 ? 1200 : (first ? FIRST_CHUNK_CHARS : CHUNK_CHARS);
      const ids = [];
      let chars = 0;
      for (let x = i; x < n && ids.length < maxItems && j.state[x] === 0; x++) {
        if ((j.fails[x] || 0) !== baseFails) break;          // 不把失败过的句和没失败过的混在一块
        if ((j.retryAt[x] || 0) > tms) break;
        if (!inWin(x)) break;
        const len = (j.cues[x].t || '').length;
        if (ids.length && chars + len > maxChars) break;   // 别把一整块堆成超长请求
        j.state[x] = 1; ids.push(x); chars += len;
      }
      if (!ids.length) continue;
      j.started = true;
      return ids;
    }
    return null;
  }

  // 标记一块失败：状态退回待翻、累计失败次数并按指数退避设定下次可重试时间。
  // 同一块里隔一个多延后一点重试：下次领块时自然把它拆成两半，单句内容问题不会拖住整块。
  function markFailed(j, ids) {
    const t = Date.now();
    ids.forEach((i, k) => {
      if (j.state[i] === 1) j.state[i] = 0;
      const f = (j.fails[i] || 0) + 1;
      j.fails[i] = f;
      const wait = Math.min(60000, 800 * Math.pow(2, Math.min(f - 1, 6)));
      const stagger = ids.length > 1 && (k % 2 === 1) ? Math.min(4000, wait * 2) : wait;
      j.retryAt[i] = t + stagger;
    });
  }

  async function worker(j) {
    while (j === job && enabled && !j.same && jobOwner(j)) {
      const ids = claim(j);
      if (!ids) {
        // 没有可领的块：还有没翻完的（在预翻译窗口之外 / 失败退避中）就歇一会再看，否则退出
        let more = false;
        for (let i = 0; i < j.cues.length; i++) if (j.state[i] === 0) { more = true; break; }
        if (!more) return;
        await sleep(700);
        continue;
      }
      try {
        let r;
        try {
          const msg = { type: 'translate', texts: ids.map(i => j.cues[i].t) };
          if (j.src) msg.from = j.src;          // 按字幕轨语言指定源语言（不依赖自动检测/设置里的原文语言）
          r = await send(msg);
        }
        catch (e) { r = { ok: false, error: (e && e.message) || String(e) }; }
        if (j !== job || !jobOwner(j)) { ids.forEach(i => { if (j.state[i] === 1) j.state[i] = 0; }); return; }
        if (!r || !r.ok) {
          const msg = (r && r.error) || '未知错误';
          whyFail = msg;
          markFailed(j, ids);
          // 错误信息里带了等待秒数（如"15 秒后重试"）：照着等，避免冷却期内反复撞墙
          const m = String(msg).match(/(\d+)\s*秒/);
          if (m) {
            const until = Date.now() + Math.min(120000, Math.max(5, Number(m[1])) * 1000);
            ids.forEach(i => { j.retryAt[i] = Math.max(j.retryAt[i] || 0, until); });
          }
          if (!j.notified) {
            j.notified = true;
            toast('字幕翻译失败：' + msg + '（稍后自动重试，也可在设置页换服务）');
          }
          j.failRound = Math.min(6, (j.failRound || 0) + 1);
          await sleep(Math.min(4000, 400 * Math.pow(2, j.failRound - 1)));
          continue;
        }
        j.failRound = 0;
        j.notified = false;
        whyFail = '';
        if (r.note && !noteShown) { noteShown = true; toast(r.note); }
        ids.forEach((i, k) => {
          const res = r.results && r.results[k];
          const sameLang = !!(res && res.l && j.tgt && BT.base(res.l) === j.tgt);
          j.tr[i] = !res || sameLang ? '' : String(res.t || '').replace(/\s+/g, ' ').trim();
          j.state[i] = 2;
          j.fails[i] = 0;
          j.retryAt[i] = 0;
        });
        let allDone = true;
        for (let i = 0; i < j.cues.length; i++) if (j.state[i] !== 2) { allDone = false; break; }
        schedulePersist(j, allDone ? 0 : 2000);
        kick();
      } catch (e) {
        ids.forEach(i => { if (j.state[i] === 1) j.state[i] = 0; });
        markFailed(j, ids);
        whyFail = (e && e.message) || String(e);
        await sleep(800);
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
    persistNow(job);              // 切视频/离开前把已翻好的部分存进持久化缓存
    jobSeq++;                     // 让还在异步查缓存的旧启动失效
    job = null;
    pending = null;
    tracks = [];
    audioLang = '';
    fetching = '';
    fetchAt = 0;
    trackTries = 0;
    failStreak = 0;
    nextAskAt = 0;
    harvestSince = 0;
    harvestText = '';
    rateUntil = 0;
    noJobSince = Date.now();
    clearTimeout(trackTimer);
    clearTimeout(retryTimer);
    altTried.clear();
    selTried.clear();
    sameNotified = false;
    lastKey = '';
    dbg = 'init';
    setLive(false);
    if (overlay) overlay.classList.remove('show');
    syncHarvestTimer();
  }

  // ---------------- 显示 ----------------
  let dbg = 'init';        // 最近一次渲染的结果/未显示原因，弹窗里直接看得到

  function ensureOverlay() {
    const p = getPlayer();
    if (!p) return null;
    if (!overlay || !overlay.isConnected) {
      // 复用页面上已有的字幕层（扩展重载后旧实例可能还留着）：避免出现两层重叠的字幕
      overlay = document.getElementById('bt-sub') || document.createElement('div');
      overlay.id = 'bt-sub';
      lastKey = '';
    }
    // 子节点被清掉时重建（否则后面 render 会一直抛错，rAF 循环直接死掉）；用 DOM API 拼，不用 innerHTML
    if (overlay.children.length < 2) {
      overlay.textContent = '';
      const a = document.createElement('div');
      a.className = 'bt-line bt-a';
      const b = document.createElement('div');
      b.className = 'bt-line bt-b';
      overlay.appendChild(a);
      overlay.appendChild(b);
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

  // ---------------- 显示切片（整句翻译 -> 1 行片段显示） ----------------
  // 翻译单位仍是整句（buildSegments），显示时按底板宽度把整句切成短片段：
  // 自动字幕优先沿用原始 cue 的起止时间，人工字幕单个长 cue 按标点/字符占比分配时间。
  let measureCtx = null, measureBroken = false;
  function estimateTextWidth(text, px) {
    let w = 0;
    for (const ch of String(text || '')) {
      const c = ch.codePointAt(0);
      if (/\s/.test(ch)) w += 0.28;
      else if (c >= 0x2E80) w += 1.0;
      else if (/[A-Z]/.test(ch)) w += 0.68;
      else if (/[a-z0-9]/.test(ch)) w += 0.55;
      else w += 0.45;
    }
    return w * px;
  }
  function textWidthPx(text, px) {
    const s = String(text || '');
    if (!s) return 0;
    if (!measureBroken) try {
      if (!measureCtx && typeof document !== 'undefined' && document.createElement) {
        const cv = document.createElement('canvas');
        measureCtx = cv && cv.getContext ? cv.getContext('2d') : null;
      }
      if (measureCtx && typeof measureCtx.measureText === 'function') {
        measureCtx.font = '500 ' + px + 'px system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
        const w = measureCtx.measureText(s).width;
        if (w > 0) return w;
      }
    } catch (_) { measureCtx = null; measureBroken = true; }   // canvas 不可用（测试环境等）：之后直接用估算
    return estimateTextWidth(s, px);
  }
  // 当前一行可用宽度（px）：底板 maxWidth 去掉左右内边距
  function lineCapacity() {
    const px = fontPx();
    const y = (settings && settings.yt) || {};
    const w = num(y.width, 20, 100, 82);
    const refW = boxW || playerW || 640;       // 量不到尺寸时用 640 兜底（测试/初始化首帧）
    const box = Math.round(refW * w / 100);
    // 左右内边距 20px + 3% 安全余量（字体实测与估算有误差时也不折行）
    return { px, maxW: Math.max(80, Math.floor((box - 20) * 0.97)) };
  }
  // 把文本切成不可再拆的 token：空白、英文/数字词、CJK 单字、单个标点
  function tokenizeCaption(s) {
    const out = [];
    const str = String(s || '');
    let i = 0;
    const CJK = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
    while (i < str.length) {
      const ch = str[i];
      if (/\s/.test(ch)) {
        let j = i + 1;
        while (j < str.length && /\s/.test(str[j])) j++;
        out.push({ sp: true, t: str.slice(i, j) });
        i = j;
      } else if (CJK.test(ch)) {
        out.push({ sp: false, t: ch });
        i++;
      } else if (/[A-Za-z0-9]/.test(ch)) {
        let j = i + 1;
        while (j < str.length && /[A-Za-z0-9'’_\-]/.test(str[j])) j++;
        out.push({ sp: false, t: str.slice(i, j) });
        i = j;
      } else {
        out.push({ sp: false, t: ch });
        i++;
      }
    }
    return out;
  }
  const isClosingPunctTok = t => /^[，。、；：！？,.;:!?%\)\]\}」』”’】》]+$/.test(t || '');
  // 按宽度切成每段都能放进一行（尽量不拆英文单词、不让标点落到行首、避免孤字孤词）
  function splitToFitLine(text, maxW, px) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return [];
    if (px && maxW > 0 && textWidthPx(s, px) <= maxW) return [s];
    const toks = tokenizeCaption(s);
    const chunks = [];
    let cur = '';
    const flush = () => { const v = cur.trim(); if (v) chunks.push(v); cur = ''; };
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i];
      if (tok.sp) { if (cur) cur += ' '; continue; }
      const cand = cur + tok.t;
      if (textWidthPx(cand, px) <= maxW) { cur = cand; continue; }
      if (isClosingPunctTok(tok.t) && cur) {
        // 行尾标点不要掉到下一行开头：把当前块最后一个 token 拉过来陪它
        const ct = tokenizeCaption(cur.trim());
        if (ct.length > 1) {
          const lastTok = ct.pop().t;
          cur = ct.map(x => x.t).join('').trim();
          flush();
          cur = lastTok + tok.t;
          continue;
        }
      }
      if (cur) flush();
      if (textWidthPx(tok.t, px) <= maxW) { cur = tok.t; continue; }
      // 超宽单 token（URL/超长单词）：按字符硬拆（兜底）
      let part = '';
      for (const ch of tok.t) {
        if (part && textWidthPx(part + ch, px) > maxW) { chunks.push(part); part = ch; }
        else part += ch;
      }
      if (part) cur = part;
    }
    flush();
    // 最后一个片段太短（孤字/孤词）：和上一段重新找切点，在都放得下的前提下让尾部更饱满
    if (chunks.length >= 2) {
      const last = chunks[chunks.length - 1];
      if (textWidthPx(last, px) < maxW * 0.22) {
        const prev = chunks[chunks.length - 2];
        let toks2 = tokenizeCaption(prev).concat(tokenizeCaption(last));
        let best = null;
        for (let j = 1; j < toks2.length; j++) {
          const left = toks2.slice(0, j).map(x => x.t).join('').trim();
          const right = toks2.slice(j).map(x => x.t).join('').trim();
          if (!left || !right) continue;
          const lw = textWidthPx(left, px), rw = textWidthPx(right, px);
          if (lw > maxW || rw > maxW) continue;
          const score = Math.min(lw, rw) * 1000 - Math.abs(lw - rw);
          if (!best || score > best.score) best = { score, left, right };
        }
        if (best && textWidthPx(best.right, px) > textWidthPx(last, px)) {
          chunks[chunks.length - 2] = best.left;
          chunks[chunks.length - 1] = best.right;
        }
      }
    }
    return chunks;
  }
  // 把已有的片段进一步切到正好 k 段（原文/译文数量对齐用；尽量按 token，实在不够再按字符）
  function fitChunksToCount(chunks, k, maxW, px) {
    let list = (chunks || []).slice();
    if (!list.length) list = [''];
    if (k <= 0) return [''];
    let guard = 0;
    while (list.length < k && guard++ < 128) {
      let idx = -1, bestW = -1;
      for (let i = 0; i < list.length; i++) {
        const txt = list[i];
        if (!txt || txt.length < 2) continue;
        const w = textWidthPx(txt, px);
        if (w > bestW) { bestW = w; idx = i; }
      }
      if (idx < 0) break;
      const txt = list[idx];
      let a = '', b = '';
      const toks = tokenizeCaption(txt);
      if (toks.length > 1) {
        let best = null;
        for (let j = 1; j < toks.length; j++) {
          const left = toks.slice(0, j).map(x => x.t).join('').trim();
          const right = toks.slice(j).map(x => x.t).join('').trim();
          if (!left || !right) continue;
          const lw = textWidthPx(left, px), rw = textWidthPx(right, px);
          const over = (lw > maxW ? 1e6 : 0) + (rw > maxW ? 1e6 : 0);
          const score = over + Math.max(lw, rw) - Math.min(lw, rw) * 0.02;
          if (!best || score < best.score) best = { score, left, right };
        }
        if (best) { a = best.left; b = best.right; }
      }
      if (!a && txt.length >= 2) {
        const mid = Math.ceil(txt.length / 2);
        a = txt.slice(0, mid).trim(); b = txt.slice(mid).trim();
      }
      if (!a || !b) break;
      list.splice(idx, 1, a, b);
    }
    while (list.length < k) list.push('');
    if (list.length > k) {
      const tail = list.slice(k - 1).join(' ');
      list = list.slice(0, k - 1).concat(tail);
    }
    return list;
  }
  // 把整句译文按各原始 cue 的原文长度占比分配（在词/字边界切，不切断英文单词）
  function splitTranslationByWeights(text, weights) {
    const s = String(text || '');
    const n = weights.length;
    if (n <= 1) return [s];
    if (!s) return new Array(n).fill('');
    const totalW = weights.reduce((a, b) => a + Math.max(0, b), 0);
    if (!totalW) return new Array(n).fill('');
    const toks = tokenizeCaption(s);
    const totalLen = s.length || 1;
    const out = [];
    let ti = 0, accW = 0, consumed = 0;
    for (let k = 0; k < n - 1; k++) {
      accW += Math.max(0, weights[k]);
      const target = Math.round(totalLen * accW / totalW);
      let piece = '';
      while (ti < toks.length && consumed < target) {
        const tok = toks[ti];
        if (piece.trim() && !tok.sp && consumed + tok.t.length > target) break;  // 不拆单词
        piece += tok.t;
        consumed += tok.t.length;
        ti++;
      }
      if (!piece.trim() && ti < toks.length) {
        while (ti < toks.length && toks[ti].sp) { piece += toks[ti].t; consumed += toks[ti].t.length; ti++; }
        if (ti < toks.length) { piece += toks[ti].t; consumed += toks[ti].t.length; ti++; }
      }
      out.push(piece.trim());
    }
    let rest = '';
    while (ti < toks.length) { rest += toks[ti].t; ti++; }
    out.push(rest.trim());
    return out;
  }
  // 合并过短片段（<0.8s 且原文/译文合并后都放得下一行）
  function mergeShortSlices(slices, maxW, px, langO, langT) {
    if (slices.length < 2) return slices;
    let changed = true;
    while (changed && slices.length > 1) {
      changed = false;
      for (let i = 0; i < slices.length; i++) {
        const cur = slices[i];
        if (cur.e - cur.s >= 0.8) continue;
        const order = [i + 1, i - 1];
        for (const j of order) {
          if (j < 0 || j >= slices.length) continue;
          const a = slices[Math.min(i, j)], b = slices[Math.max(i, j)];
          const o = joinCueText(a.o, b.o, langO);
          const t = a.t || b.t ? joinCueText(a.t, b.t, langT) : '';
          if (textWidthPx(o, px) <= maxW && (!t || textWidthPx(t, px) <= maxW)) {
            slices.splice(Math.min(i, j), 2, { s: a.s, e: b.e, o, t });
            changed = true;
            break;
          }
        }
        if (changed) break;
      }
    }
    return slices;
  }
  // 生成一个句段的显示切片：[{ s, e, o, t }]，覆盖整个句段时间、连续不重叠
  function buildDisplaySlices(cue, trText, p, srcLang, tgtLang) {
    const S = cue.s, E = cue.e;
    if (!(E > S)) return [{ s: S, e: S + 0.5, o: cue.t || '', t: trText || '' }];
    // 1) 时间单元：优先沿用原始 cue 边界，并把连续能放进一行的相邻 cue 合到同一个显示单元
    //    （自动字幕的一条 cue 往往只有两三个词：不合并会一屏一闪；超过一行才在 cue 边界处换屏）
    let units = [];
    if (Array.isArray(cue.p) && cue.p.length) {
      const parts = [];
      for (const x of cue.p) {
        if (!x || typeof x.t !== 'string' || !x.t) continue;
        const st = Math.max(S, Math.min(E, Number(x.s) || S));
        let en = Number(x.e) > st ? Number(x.e) : st + 0.3;
        parts.push({ s: st, e: Math.min(E, en), t: x.t });
      }
      let cur = null;
      const flushUnit = () => { if (cur) { units.push(cur); cur = null; } };
      for (const x of parts) {
        if (!cur) { cur = { s: x.s, e: x.e, t: x.t }; continue; }
        const joined = joinCueText(cur.t, x.t, srcLang);
        if (textWidthPx(joined, p.px) <= p.maxW) {
          cur.e = Math.max(cur.e, x.e);
          cur.t = joined;
        } else {
          flushUnit();
          cur = { s: x.s, e: x.e, t: x.t };
        }
      }
      flushUnit();
      // 连续：中间空隙归给前一个单元；首尾对齐句段起止
      if (units.length) {
        units[0].s = S;
        for (let i = 0; i < units.length; i++) {
          const next = units[i + 1];
          if (next) {
            next.s = Math.max(next.s, units[i].s + 0.01);
            units[i].e = Math.max(units[i].s + 0.01, next.s);
          } else {
            units[i].e = E;
          }
        }
      }
    }
    if (!units.length) units = [{ s: S, e: E, t: cue.t || '' }];
    // 2) 整句译文按各单元原文长度占比分配
    const weights = units.map(u => Math.max(1, u.t.replace(/\s/g, '').length || u.t.length));
    const pieces = splitTranslationByWeights(trText || '', weights);
    // 3) 每个单元内部按一行宽度切片；原文/译文切到相同数量，时间按原文字符占比分
    const slices = [];
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      const oBase = splitToFitLine(u.t, p.maxW, p.px);
      const tBase = splitToFitLine(pieces[i] || '', p.maxW, p.px);
      const k = Math.max(1, oBase.length, tBase.length);
      const o = fitChunksToCount(oBase, k, p.maxW, p.px);
      const tt = fitChunksToCount(tBase, k, p.maxW, p.px);
      const kk = Math.max(o.length, tt.length, 1);
      const lens = [];
      for (let x = 0; x < kk; x++) {
        const txt = o[x] || tt[x] || '';
        lens.push(Math.max(1, txt.replace(/\s/g, '').length || 1));
      }
      const sum = lens.reduce((a, b) => a + b, 0);
      const dur = Math.max(0.02, u.e - u.s);
      let t0 = u.s;
      for (let x = 0; x < kk; x++) {
        const t1 = x === kk - 1 ? u.e : Math.min(u.e, t0 + dur * lens[x] / sum);
        slices.push({ s: t0, e: Math.max(t0 + 0.01, t1), o: o[x] || '', t: tt[x] || '' });
        t0 = t1;
      }
    }
    // 相邻时间修正：连续、不重叠、最后收在 E
    let prevEnd = S;
    for (let i = 0; i < slices.length; i++) {
      slices[i].s = Math.max(S, Math.min(E, i === 0 ? S : Math.max(slices[i].s, prevEnd)));
      if (i === slices.length - 1) slices[i].e = E;
      else slices[i].e = Math.max(slices[i].s + 0.01, Math.min(E, slices[i].e));
      prevEnd = slices[i].e;
    }
    return mergeShortSlices(slices, p.maxW, p.px, srcLang, tgtLang);
  }
  // 取当前句段的显示切片（按字号/宽度/译文内容做缓存；只在该句播放或译文到达时计算）
  function getSlices(j, i) {
    const cue = j && j.cues && j.cues[i];
    if (!cue) return [];
    const cap = lineCapacity();
    const key = cap.px + '|' + cap.maxW;
    if (!j.sliceCache || j.sliceKey !== key) { j.sliceCache = new Map(); j.sliceKey = key; }
    const trText = (j.tr && j.tr[i]) || '';
    // 译文、原文时间/文本变化（如抄写兜底任务的最后一句会延长时间）都要重建
    const sig = trText.length + '|' + trText + '|' + cue.s + '|' + cue.e + '|' + (cue.t || '').length + '|' + (Array.isArray(cue.p) ? cue.p.length : 0) + '|' + (cue.p && cue.p[cue.p.length - 1] ? cue.p[cue.p.length - 1].e : '');
    const hit = j.sliceCache.get(i);
    if (hit && hit.sig === sig) return hit.slices;
    const slices = buildDisplaySlices(cue, trText, cap, j.lang || '', BT.base((settings && settings.targetLang) || '') || '');
    j.sliceCache.set(i, { sig, slices });
    while (j.sliceCache.size > 60) j.sliceCache.delete(j.sliceCache.keys().next().value);
    return slices;
  }

  function render() {
    if (!settings) { dbg = 'no-settings'; return; }
    const o = ensureOverlay();
    if (!o) { dbg = 'no-player'; return; }
    applyBox(o);                       // 宽度/位置在字幕变化的判断之前：控制栏显隐、改设置都能即时生效
    const video = syncVideo();
    if (!enabled) { dbg = 'disabled'; hideOverlay(o); return; }
    if (!job) { dbg = 'no-job'; hideOverlay(o); return; }
    if (!jobOwner(job)) { dbg = 'stale-job'; lastKey = ''; hideOverlay(o); return; }   // 旧视频的任务：绝不显示在新视频上
    if (job.same) { dbg = 'same-track:' + job.lang; hideOverlay(o); return; }
    if (!video) { dbg = 'no-video'; hideOverlay(o); return; }
    const nowT = video.currentTime || 0;
    const i = activeIndex(job.cues, nowT);
    if (i < 0) { dbg = 'gap@' + nowT.toFixed(1); hideOverlay(o); return; }
    dbg = 'show';

    const y = settings.yt;
    // 显示模式与网页翻译共用同一个开关（displayMode）：
    //   dual 双语对照 / translation 仅译文 / original 仅原文（只显示原句，译文照旧在后台备好）
    const mode = settings.displayMode === 'translation' ? 'translation'
      : settings.displayMode === 'original' ? 'original' : 'dual';
    // 整句按底板宽度切成 1 行片段显示（双语各 1 行，不折行）
    const slices = getSlices(job, i);
    let sIdx = -1;
    for (let k = 0; k < slices.length; k++) {
      if (nowT >= slices[k].s && nowT < slices[k].e) { sIdx = k; break; }
    }
    if (sIdx < 0) sIdx = (slices.length && nowT >= slices[slices.length - 1].e) ? slices.length - 1 : 0;
    const sl = slices[sIdx] || null;
    const orig = sl && sl.o ? sl.o : job.cues[i].t;
    const tr = sl ? (sl.t || '') : '';
    const px = fontPx();
    const key = i + ':' + sIdx + '|' + orig + '|' + tr + '|' + mode + '|' + y.order + '|' + px;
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
    if (!alive()) return;               // 扩展重载后旧实例退出，避免和新实例抢同一个字幕层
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
  // 图标沿用扩展工具栏图标（icons/icon.svg）：粉色圆角底 + 白色双卡片，和工具栏/弹窗图标同款同色。
  // 用 createElementNS 逐个节点拼出来（不用 innerHTML，避免扩展商店审查的 UNSAFE_VAR_ASSIGNMENT 警告）
  function btnIconSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs) => {
      const n = document.createElementNS(NS, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      return n;
    };
    const svg = el('svg', { viewBox: '0 0 96 96', 'aria-hidden': 'true' });
    svg.appendChild(el('rect', { x: '0', y: '0', width: '96', height: '96', rx: '22', fill: '#ea4c89' }));
    svg.appendChild(el('rect', { x: '14', y: '16', width: '44', height: '34', rx: '8', fill: '#ffffff' }));
    svg.appendChild(el('path', { d: 'M24 28h24M24 38h14', fill: 'none', stroke: '#ea4c89', 'stroke-width': '5', 'stroke-linecap': 'round' }));
    svg.appendChild(el('rect', { x: '38', y: '46', width: '44', height: '34', rx: '8', fill: 'none', stroke: '#ffffff', 'stroke-width': '5' }));
    svg.appendChild(el('path', { d: 'M48 58h24M48 68h14', fill: 'none', stroke: '#ffffff', 'stroke-width': '5', 'stroke-linecap': 'round' }));
    return svg;
  }

  // 当前播放器里的控制栏：页面里可能有多个 .html5-video-player（内联预览、迷你播放器…），
  // 必须插到正在用的那个播放器的控制栏里，否则按钮插进了隐藏播放器里就会"看不见"
  function controlsBar() {
    const p = getPlayer();
    try {
      const bar = p && p.querySelector ? p.querySelector('.ytp-right-controls') : null;
      if (bar) return bar;
    } catch (_) {}
    return document.querySelector('.ytp-right-controls');
  }

  function injectButton() {
    const bar = controlsBar();
    if (!bar) return;
    // 已经在控制栏里（含新版 .ytp-right-controls-left 嵌套结构）：只刷新状态，别每秒重插一次
    if (btn && btn.isConnected && bar.contains(btn)) { refreshButton(); return; }

    if (!btn) {
      // 接管旧实例残留时先清掉已有的按钮，避免控制栏里出现两个"双语字幕"
      document.querySelectorAll('.ytp-right-controls .bt-yt-btn').forEach(n => n.remove());
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ytp-button bt-yt-btn';
      btn.title = '双语字幕';
      btn.tabIndex = -1;                  // 不参与 Tab 焦点
      btn.setAttribute('aria-label', '双语字幕');
      btn.appendChild(btnIconSvg());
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
    // 新版控制栏把 CC 按钮放进 .ytp-right-controls-left 里，不再直接挂在 .ytp-right-controls 下；
    // 直接 bar.insertBefore(btn, sub) 会抛 NotFoundError，按钮永远插不进去——插到 CC 的同一个父节点里
    if (sub && sub.parentNode) sub.parentNode.insertBefore(btn, sub);
    else bar.insertBefore(btn, bar.firstChild);
    alignButton();
    setTimeout(alignButton, 400);
    refreshButton();
  }

  // 页面载入后播放器控制栏一出现就立刻挂上按钮（不等播放、也不等 1 秒轮询）：
  // 监听 DOM 变化，只在"控制栏在但按钮不在（或不在当前播放器控制栏里）"时才调度注入，节流 50ms
  let btnObs = null, btnObsTimer = 0;
  function watchControlsBar() {
    if (btnObs || typeof MutationObserver !== 'function') return;
    try {
      btnObs = new MutationObserver(() => {
        if (disposed || btnObsTimer) return;
        const bar = controlsBar();
        if (btn && btn.isConnected && bar && bar.contains(btn)) return;
        btnObsTimer = setTimeout(() => {
          btnObsTimer = 0;
          try { injectButton(); } catch (_) {}
        }, 50);
      });
      btnObs.observe(document.documentElement, { childList: true, subtree: true });
    } catch (_) { btnObs = null; }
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
      // 图标取原生按钮图标的一半大小（用户要求更小、更精致），按钮盒子仍与原生按钮同大，命中区域不变
      if (s.w > 0) svg.style.width = Math.max(12, Math.round(s.w * 0.5)) + 'px';
      if (s.h > 0) svg.style.height = Math.max(12, Math.round(s.h * 0.5)) + 'px';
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
      nextAskAt = 0;
      requestTracks(true);
      setTimeout(() => { if (enabled && !job) cmd('ensureCaptions'); }, 1300);
      clearTimeout(noSubTimer);
      noSubTimer = setTimeout(() => {
        if (!job && !pending && enabled) toast('没抓到字幕：请确认视频有字幕，或在播放器里打开一次字幕');
      }, 12000);
    }, 800);
  }

  // ---------------- 兜底：逐句抄写原生字幕 ----------------
  // 视频在放、原生字幕也在显示，但轨道列表拿不到 / 字幕正文下载不下来（接口变动、网络代理、广告期…）时，
  // 直接读取播放器画出来的字幕文本，按当前播放时间拼成一条临时字幕轨继续翻译显示。
  // 真正的轨道一旦下载成功就会替换掉这个临时任务。原生字幕容器被我们隐藏时是 visibility:hidden，
  // 文本仍在 DOM 里持续更新，所以照样读得到。
  function nativeCaptionText() {
    const p = getPlayer();
    if (!p) return '';
    const win = p.querySelector('.ytp-caption-window-container');
    if (!win) return '';
    const segs = win.querySelectorAll('.ytp-caption-segment');
    let t = '';
    if (segs.length) {
      const arr = [];
      segs.forEach(n => { const s = (n.textContent || '').replace(/\s+/g, ' ').trim(); if (s) arr.push(s); });
      t = arr.join(' ');
    } else {
      t = (win.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return t;
  }

  // 抄写兜底定时器按需启停：只有"开着双语、不在广告、且没有真轨任务（或正在抄写）"时才跑，
  // 其余时间（有真轨 / 已关闭）完全停掉，省掉常驻定时器唤醒
  function syncHarvestTimer() {
    const need = enabled && !disposed && !adActive && (!job || !!job.harvest);
    if (need && !harvestTimer) {
      harvestTimer = setInterval(() => {
        if (disposed || !alive()) { clearInterval(harvestTimer); harvestTimer = 0; return; }
        if (enabled && !adActive && (!job || job.harvest)) { try { harvestStep(); } catch (_) {} }
      }, 220);
    } else if (!need && harvestTimer) {
      clearInterval(harvestTimer);
      harvestTimer = 0;
    }
  }

  function harvestStep() {
    if (!enabled || !settings || disposed) return;
    const vid0 = videoId();
    if (!vid0) return;                        // 不在视频页：不抄
    if (job && !job.harvest) return;          // 真轨任务在跑：不用抄
    if (job && job.vid && job.vid !== vid0) { resetJob(); return; }   // 旧视频的抄写任务：清掉
    const v = getVideo();
    const text = nativeCaptionText();
    const now = v ? (v.currentTime || 0) : 0;
    const active = !!(v && !v.paused && text);
    if (!job) {
      // 必须连续看到原生字幕显示一会儿才启动（避免播放器一瞬间的占位文本）
      if (!active) { harvestSince = 0; harvestText = ''; return; }
      if (!harvestSince) { harvestSince = Date.now(); harvestText = ''; return; }
      if (Date.now() - harvestSince < 1200) return;
      job = {
        key: 'harvest|' + vid0, lang: 'live', kind: '', vssId: '', name: '', vid: vid0,
        cues: [], tr: [], state: [], fails: [], retryAt: [], workers: 0,
        same: false, harvest: true, tgt: BT.base((settings && settings.targetLang) || ''), src: '',
        sliceCache: new Map(), sliceKey: '',
        started: false, notified: false, failRound: 0
      };
      whyFail = ''; noteShown = false; lastKey = ''; harvestText = '';
      clearTimeout(noSubTimer);
      injectButton();
    }
    const j = job;
    if (!j || !j.harvest) return;
    const last = j.cues[j.cues.length - 1];
    if (!active) {
      // 原生字幕当前空白（或暂停）：把最后一句的结束时间收在当前位置，避免一直挂在屏幕上
      if (last && now > last.s && last.e > now + 0.8) last.e = Math.max(last.s + 0.4, now + 0.1);
      return;
    }
    if (text !== harvestText) {
      if (last && harvestText) last.e = Math.max(last.s + 0.4, now);
      if (!last || last.t !== text) {
        const s = Math.max(0, now - 0.05);
        j.cues.push({ s, e: now + 3, t: text });
        j.tr.push('');
        j.state.push(0);
        j.fails.push(0);
        j.retryAt.push(0);
        startWorkers(j);
        render();
      }
      harvestText = text;
    } else if (last) {
      last.e = Math.max(last.e, now + 1.5);   // 同一句仍挂在屏幕上：持续延长结束时间
    }
  }

  // 只切"我们这一层"：原生字幕的开关完全交给 YouTube 的 C 键，我们不读也不改它的状态
  function setEnabled(v, persist) {
    enabled = v;
    if (persist) lastToggleAt = Date.now();
    refreshButton();
    if (persist) { try { BT.save({ yt: { enabled: v } }).catch(() => {}); } catch (_) {} }
    if (v) {
      if (!job) { noJobSince = Date.now(); harvestSince = 0; harvestText = ''; }
      if (job && job.same) {
        // 之前抓到的是"与目标语言相同"的轨（永远翻不出来）：丢掉重新选一条能翻的，
        // 否则开关来回切也只会卡在 same 上
        job = null; pending = null; lastKey = ''; trackTries = 0; noJobSince = Date.now();
        maybeLoadCaptions();
      }
      else if (job) {
        // 之前抓的不是音轨语言（或音轨刚切过）：强制换成音轨语言那条；
        // 旧任务的 worker 照常留着兜底，新轨到了会替换掉 job
        switchToAudioTrack();
        startWorkers(job);
      }
      else if (pending) launchJob(pending);
      else { trackTries = 0; if (persist) toast('正在加载字幕…'); maybeLoadCaptions(); }
      nextAskAt = 0; failStreak = 0;
      requestTracks(true);                 // 立刻问一次轨道（不等 800ms 兜底），拿不到音轨语言/轨列表时靠它补齐
    } else {
      persistNow(job);                 // 关掉双语前把已翻好的部分存进缓存
      clearTimeout(loadTimer);
      clearTimeout(noSubTimer);
      clearTimeout(trackTimer);
      clearTimeout(retryTimer);
      fetching = '';
      trackTries = 0;               // 下次打开重新开始重试
      harvestSince = 0; harvestText = '';
    }
    lastKey = '';
    render();
    syncHarvestTimer();
  }

  // ---------------- 消息与设置 ----------------
  function getState() {
    let done = 0;
    if (job) for (let i = 0; i < job.state.length; i++) if (job.state[i] === 2) done++;
    return {
      ver: VER,
      enabled,
      hasCues: !!job,
      cues: job ? job.cues.length : 0,
      done,
      same: !!(job && job.same),
      harvest: !!(job && job.harvest),
      idleMs: job ? 0 : Date.now() - noJobSince,
      rateWait: Math.max(0, Math.ceil((rateUntil - Date.now()) / 1000)),
      lang: job ? job.lang : '',
      tracks: tracks.length,
      shown: !!(overlay && overlay.classList.contains('show')),
      dbg,
      why: whyFail
    };
  }
  function onRuntimeMsg(msg) {
    if (disposed || !msg) return;
    if (msg.type === 'yt:getState') return Promise.resolve(getState());
    if (msg.type === 'yt:toggle') {
      requestToggle();
      return Promise.resolve({ ok: true, ver: VER, enabled });
    }
  }
  browser.runtime.onMessage.addListener(onRuntimeMsg);

  // ---------------- 快捷键（D / 空格） ----------------
  // 键盘监听都在 content/keys.js（document_start 单独注入，永远早于 YouTube 页面脚本注册）：
  // 不管双语开关开没开、这个脚本什么时候就绪、是不是补注入的，快捷键都立即有效且不会被重复处理。
  // 这里通过 window.__btYT.toggle 暴露开关逻辑；设置还没读完时先记下，初始化后补执行。
  function toggleByKey() {
    if (disposed) return;
    const want = !enabled;
    setEnabled(want, true);
    if (!want) toast('双语字幕已关闭（C 键仍可开关原生字幕）');
    else if (job && !job.same) toast('双语字幕已开启（D 关闭）');
    else toast('正在加载字幕…');
  }
  function requestToggle() {
    if (disposed) return;
    if (!settings) { pendingToggle = true; return; }   // 设置还没读完：等初始化后补执行
    toggleByKey();
  }

  // 从 storage 拉一次最新设置（切视频 / 回到标签页时兜底，避免长开着的页面设置不生效）
  async function syncFromSettings() {
    try {
      const next = await BT.get();
      if (!next) return;
      const old = settings || {};
      const oldEngine = old.engine, oldTgt = old.targetLang, oldOa = JSON.stringify(old.custom);
      settings = next;
      const justToggled = Date.now() - lastToggleAt < 1500;
      if (settings.yt.enabled !== enabled && !justToggled) setEnabled(settings.yt.enabled, false);
      const changed = oldEngine !== settings.engine || oldTgt !== settings.targetLang ||
        oldOa !== JSON.stringify(settings.custom);
      if (changed && job) {
        if (job.harvest) {            // 抄写任务：换引擎/目标语言后把已抄的句子重新翻一遍
          job.tr = job.cues.map(() => '');
          job.state = job.cues.map(() => 0);
          job.fails = job.cues.map(() => 0);
          job.retryAt = job.cues.map(() => 0);
          job.tgt = BT.base(settings.targetLang || '');
          job.started = false; job.notified = false; job.failRound = 0;
          startWorkers(job);
        } else {
          startJob({ key: job.key, vid: job.vid, lang: job.lang, kind: job.kind, vssId: job.vssId, name: job.name, cues: job.cues });
        }
      }
      lastKey = '';
      render();
    } catch (_) { /* 读不到就用现有设置 */ }
  }

  function onStorageChanged(ch, area) {
    if (disposed || area !== 'local' || !ch.settings) return;
    syncFromSettings();
  }
  browser.storage.onChanged.addListener(onStorageChanged);

  function onNavStart() {
    if (disposed) return;
    resetJob();
    lastVid = videoId();
    boundVideo = null;
    origTried.clear();
    noteShown = false;
    clearTimeout(loadTimer); clearTimeout(noSubTimer);
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }
  function onNavFinish() {
    if (disposed) return;
    const vid = videoId();
    // 视频变了但之前没收到 navigate-start（后退/前进 popstate、只触发 finish、自动连播等）：
    // 必须先清掉旧视频的字幕任务与字幕层，否则新视频没字幕时旧字幕会一直留在屏幕上
    if (vid !== lastVid || (job && job.vid && job.vid !== vid) || (pending && pending.vid && pending.vid !== vid)) {
      onNavStart();          // 里面会把 lastVid 更新成当前视频并 resetJob
    }
    lastVid = vid;
    lastPlayer = getPlayer();
    measure(); bindVideo(); injectButton(); render();
    nextAskAt = 0;
    requestTracks(true);
    maybeLoadCaptions();
    syncFromSettings();
  }
  function onPlayerUpdated() { if (!disposed) { nextAskAt = 0; requestTracks(true); } }
  function onResize() { if (!disposed) { measure(); alignButton(); render(); } }
  function onVis() {
    if (disposed) return;
    if (document.hidden) persistNow(job);      // 切走/最小化时把进度存盘
    else syncFromSettings();
  }
  function onPageHide(e) { if (!disposed && (!e || !e.persisted)) persistNow(job); }
  function onResume() { if (!disposed) onNavFinish(); }
  // pageshow 在首次加载也会触发：只在 bfcache 恢复时重跑，避免和初始化/刚按下的 D 抢设置
  function onPageShow(e) { if (!disposed && e && e.persisted) onNavFinish(); }

  // 广告开始/结束的状态切换：广告期间不取轨/不抄字幕；广告结束立刻给正片新一轮获取预算
  function checkAdState() {
    const p = getPlayer();
    if (!p) return;
    const ad = !!(p.classList && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')));
    if (ad === adActive) return;
    adActive = ad;
    if (ad) {
      clearTimeout(retryTimer);
      fetching = ''; fetchAt = 0;
      if (job && job.harvest) {
        job = null; pending = null; lastKey = ''; harvestSince = 0; harvestText = '';
        render();
      }
    } else {
      trackTries = 0; ensureAt = 0; lastTrackAsk = 0; noJobSince = Date.now();
      altTried.clear(); selTried.clear(); harvestSince = 0; harvestText = '';
      if (enabled) {
        nextAskAt = 0; failStreak = 0;
        requestTracks(true);
        if (!job || job.harvest) cmd('captures');
        maybeLoadCaptions();
      }
    }
    syncHarvestTimer();
  }

  // 看门狗兜底：Shorts 快速滑动/站内切换没触发 yt-navigate 事件、或播放器元素被替换时也能重置/重绑
  function checkVideoChange() {
    const vid = videoId();
    if (vid !== lastVid) {
      onNavStart();          // 里面会把 lastVid 更新成新视频
      onNavFinish();
      return true;
    }
    // 兜底：任务/待处理轨不属于当前视频（异步启动在切视频后才完成等）：立刻丢弃并按当前视频重取
    if ((job && job.vid && job.vid !== vid) || (pending && pending.vid && pending.vid !== vid)) {
      resetJob();
      lastVid = vid;
      render();
      if (enabled) { nextAskAt = 0; requestTracks(true); maybeLoadCaptions(); }
      return true;
    }
    const p = getPlayer();
    if (p && p !== lastPlayer) {
      lastPlayer = p;
      boundVideo = null;
      bindVideo();
      injectButton();
      measure();
      render();
    }
    return false;
  }

  document.addEventListener('yt-navigate-start', onNavStart);
  document.addEventListener('yt-navigate-finish', onNavFinish);
  document.addEventListener('yt-player-updated', onPlayerUpdated);
  window.addEventListener('resize', onResize);
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('popstate', onResume);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('pagehide', onPageHide);

  (async () => {
    try {
      settings = await BT.get();
    } catch (_) {
      // 读设置失败（扩展刚重载、上下文瞬断等）：用默认设置兜底，别让整个初始化直接死掉——
      // 否则 settings 一直是 null，按 D 没反应、弹窗开关也不会生效
      settings = JSON.parse(JSON.stringify(BT.DEFAULTS));
    }
    if (disposed) return;
    enabled = settings.yt.enabled;
    noJobSince = Date.now();
    lastVid = videoId();
    lastPlayer = getPlayer();
    // 脚本就绪前按过 D（keys.js 挂起的 pending / 后台转发来的 yt:toggle）：补执行一次
    if (window.__btPendingD || pendingToggle) { window.__btPendingD = false; pendingToggle = false; toggleByKey(); }
    bindVideo();
    measure();                           // 先量一次画面尺寸，字幕宽度/居中才不会先错一帧
    watchControlsBar();
    injectButton();
    cmd('replay');                       // 取回 document_start 之后、本脚本加载之前已捕获的字幕
    cmd('captures');                     // 捕获正文兜底：轨列表拿不到时可直接用
    nextAskAt = 0;
    requestTracks(true);                 // 主动取轨：不依赖播放器是否请求字幕
    maybeLoadCaptions();
    // 逐句抄原生字幕的兜底：按需启停（有真轨后自动停掉，不常驻占主线程）
    syncHarvestTimer();
    // 播放器是渐进渲染的：低频补挂按钮/视频元素；同时作为 rAF 被挂起（后台标签、被遮挡）时的渲染兜底
    mainTimer = setInterval(() => {
      if (disposed || !alive()) { clearInterval(mainTimer); return; }   // 被接管 / 扩展重载后旧实例自停
      try {
        checkAdState();
        if (checkVideoChange()) return;
        injectButton(); bindVideo();
        if (enabled && !adActive) {
          const tms = Date.now();
          if (!pending && (!job || job.harvest)) {
            // 还没拿到字幕任务（或只有抄写兜底任务）：持续取轨/取捕获正文，争取换成真轨；并定期催播放器、释放卡住的下载
            if (tms >= rateUntil) {
              if (tms - lastTrackAsk > 2500) requestTracks();
              if (!job && tms - lastCapAsk > 4000) { lastCapAsk = tms; cmd('captures'); }
              if (!job && tms - ensureAt > 6000) { ensureAt = tms; cmd('ensureCaptions'); }
              if (!job && fetching && tms - fetchAt > 9000) fetching = '';
            }
          }
          if (job && !job.same) {
            if (!job.harvest && job.workers === 0) {
              for (let i = 0; i < job.cues.length; i++) if (job.state[i] === 0) { startWorkers(job); break; }
            }
            measure(); render();   // 顺带刷新画面尺寸（改窗口/开聊天栏都能跟上）
          }
        }
      } catch (_) {}
    }, 1000);
  })();

  // 供下一次注入同步销毁本实例（清定时器、监听器、UI）
  function kill() {
    try { persistNow(job); } catch (_) {}
    disposed = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    clearInterval(mainTimer);
    clearInterval(harvestTimer);
    try { if (btnObs) btnObs.disconnect(); } catch (_) {}
    try { clearTimeout(btnObsTimer); } catch (_) {}
    for (const t of [trackTimer, retryTimer, loadTimer, noSubTimer, toastTimer]) clearTimeout(t);
    try { if (job && job.persistTimer) clearTimeout(job.persistTimer); } catch (_) {}
    try { document.removeEventListener('yt-navigate-start', onNavStart); } catch (_) {}
    try { document.removeEventListener('yt-navigate-finish', onNavFinish); } catch (_) {}
    try { document.removeEventListener('yt-player-updated', onPlayerUpdated); } catch (_) {}
    try { window.removeEventListener('resize', onResize); } catch (_) {}
    try { document.removeEventListener('visibilitychange', onVis); } catch (_) {}
    try { window.removeEventListener('popstate', onResume); } catch (_) {}
    try { window.removeEventListener('pageshow', onPageShow); } catch (_) {}
    try { window.removeEventListener('pagehide', onPageHide); } catch (_) {}
    try { window.removeEventListener('message', onWindowMessage); } catch (_) {}
    try { browser.runtime.onMessage.removeListener(onRuntimeMsg); } catch (_) {}
    try { browser.storage.onChanged.removeListener(onStorageChanged); } catch (_) {}
    try { if (boundVideo) MEDIA_EVENTS.forEach(t => boundVideo.removeEventListener(t, onMedia)); } catch (_) {}
    try { if (btn) btn.remove(); } catch (_) {}
    try { if (overlay) overlay.remove(); } catch (_) {}
    try { if (toastEl) toastEl.remove(); } catch (_) {}
    try { document.documentElement.classList.remove('bt-yt-live'); } catch (_) {}
    try { if (window.__btToggleD === requestToggle) delete window.__btToggleD; } catch (_) {}
    try { if (window.__btYT === api) delete window.__btYT; } catch (_) {}
  }
  // 统一对外接口（同步可用，不等设置读取）：keys.js / 弹窗 / 后台都只依赖这个对象
  const api = { ver: VER, toggle: requestToggle, getState, kill, alive };
  window.__btYT = api;
  window.__btToggleD = requestToggle;   // 兼容旧版 keys.js
  }
  start();
})();
