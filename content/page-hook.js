// 运行在页面环境（world: MAIN）：主动抓取字幕轨，并截获播放器自己的字幕请求
(() => {
  if (window.__btHook) return;
  window.__btHook = true;
  let last = null;

  const isTT = u => /\/api\/timedtext/.test(u);
  const abs = u => { try { return new URL(String(u), location.href).href; } catch (_) { return ''; } };
  const emit = (url, body) => {
    if (!body) return;
    try {
      last = { __bt: 'timedtext', url: abs(url), body };
      window.postMessage(last, '*');
    } catch (_) {}
  };

  // 1) 截获播放器自己发出的 timedtext（能拿到它当前正在用的那条轨）
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    try {
      const a0 = args[0];
      const u = typeof a0 === 'string' ? a0 : (a0 && a0.url);
      if (u && isTT(u)) p.then(r => r.clone().text()).then(b => emit(u, b)).catch(() => {});
    } catch (_) {}
    return p;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    if (isTT(String(url))) {
      this.addEventListener('load', () => {
        try { emit(url, this.responseText); } catch (_) {}
      });
    }
    return origOpen.call(this, method, url, ...rest);
  };

  // 2) 从播放器响应里直接取字幕轨。播放器不一定愿意主动请求字幕（用户关了字幕、
  //    或请求被缓存），所以这里拿到 baseUrl 后自己去下载，成功率比"催播放器"高得多。
  function urlVideoId() {
    try {
      const u = new URL(location.href);
      const q = u.searchParams.get('v');
      if (q) return q;
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/);
      return m ? m[1] : '';
    } catch (_) { return ''; }
  }

  function playerResponse() {
    const want = urlVideoId();
    const ok = (r) => !!(r && r.captions) &&
      (!want || !r.videoDetails || !r.videoDetails.videoId || r.videoDetails.videoId === want);

    const p = document.getElementById('movie_player') || document.getElementById('shorts-player');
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

  function trackList() {
    const r = playerResponse();
    const tl = r && r.captions && r.captions.playerCaptionsTracklistRenderer;
    const list = (tl && tl.captionTracks) || [];
    // 播放器标记的默认轨（通常就是视频本身的语言）——多语字幕时按它选最准
    const def = (tl && tl.audioTracks && tl.audioTracks[0] && tl.audioTracks[0].defaultCaptionTrackIndex) || 0;
    const nameOf = t => {
      const n = t && t.name;
      if (!n) return '';
      if (n.simpleText) return n.simpleText;
      if (Array.isArray(n.runs)) return n.runs.map(x => x.text || '').join('');
      return '';
    };
    return list.map((t, i) => ({
      lang: t.languageCode || '',
      kind: t.kind || '',                 // '' 人工字幕 / 'asr' 自动字幕
      name: nameOf(t).trim(),
      baseUrl: t.baseUrl || '',
      isDefault: i === def
    })).filter(t => t.baseUrl);
  }

  function videoId() {
    const r = playerResponse();
    return urlVideoId() || (r && r.videoDetails && r.videoDetails.videoId) || '';
  }

  async function fetchTrack(url) {
    const target = abs(url);
    if (!target) return;
    const get = async u => {
      try {
        const r = await origFetch.call(window, u, { credentials: 'include' });
        if (!r || !r.ok) return '';
        const t = await r.text();
        return t && t.trim() && t.trim() !== '{}' ? t : '';
      } catch (_) { return ''; }
    };

    let body = await get(target);
    if (!body) {                       // srv3 有时返回空，换 json3 再试一次
      try {
        const u = new URL(target);
        u.searchParams.set('fmt', 'json3');
        body = await get(u.href);
      } catch (_) {}
    }
    if (body) emit(target, body);
    else { try { window.postMessage({ __bt: 'fetchFailed', url: target }, '*'); } catch (_) {} }
  }

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || !e.data.__btCmd) return;
    const c = e.data.__btCmd;

    if (c === 'replay') { if (last) window.postMessage(last, '*'); return; }

    if (c === 'tracks') {
      window.postMessage({ __bt: 'tracks', videoId: videoId(), tracks: trackList() }, '*');
      return;
    }

    if (c === 'fetchTrack') { if (e.data.url) fetchTrack(e.data.url); return; }

    const p = document.getElementById('movie_player') || document.getElementById('shorts-player');
    if (!p) return;

    const get = k => { try { return p.getOption && p.getOption('captions', k); } catch (_) { return null; } };
    const btn = p.querySelector ? p.querySelector('.ytp-subtitles-button') : null;
    const trackOn = () => { const cur = get('track'); return !!(cur && cur.languageCode); };
    const buttonOn = () => !!(btn && btn.getAttribute('aria-pressed') === 'true');

    // 3) 兜底：自己下载不到字幕时，让播放器去请求一次。
    //    原生字幕的开/关完全由 YouTube 的 C 键掌握，这里只在"抓不到轨"时催一次，不主动改它的开关状态。
    if (c !== 'ensureCaptions') return;
    try {
      // 已经在放了就别再 setOption 一次：强制重载当前轨会打断播放，也会干扰播放器的按键状态
      if (trackOn() || buttonOn()) return;
      const list = get('tracklist') || [];
      const pick = list.find(t => t && t.languageCode);
      if (pick) p.setOption('captions', 'track', pick);        // 有字幕但没选中：挑一条
      else if (p.toggleSubtitlesOn) p.toggleSubtitlesOn();     // 兜底：打开字幕
    } catch (_) {}
  });
})();
