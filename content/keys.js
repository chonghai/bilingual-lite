// YouTube 快捷键（独立小脚本，document_start 最早注入）：
//   空格 = 播放/暂停（接管掉 YouTube 的"按住空格 2x 快进"）
//   D    = 双语字幕开关（通过 window.__btYT.toggle() 调用 youtube.js；拿不到时先挂起并让后台补注入）
// 版本化接管：旧实例通过 window.__btKeys.kill() 移除监听器，新版才注册，避免旧逻辑残留。
(() => {
  const VER = (() => { try { return browser.runtime.getManifest().version; } catch (_) { return ''; } })();
  const prev = window.__btKeys;
  if (prev && typeof prev.kill === 'function') { try { prev.kill(); } catch (_) {} }

  const isTypingEl = el => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (el.isContentEditable) return true;
    return !!(el.closest && el.closest('[contenteditable=""],[contenteditable="true"],[role="textbox"]'));
  };
  // 穿透 shadow DOM：YouTube 部分输入框/控件把焦点放在 shadow root 里
  const deepActive = () => {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };
  const evTarget = e => (e.composedPath && e.composedPath()[0]) || e.target;
  const inTyping = e => isTypingEl(evTarget(e)) || isTypingEl(deepActive());
  const isSpace = e => e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar';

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
  const getVideo = () => {
    const p = getPlayer();
    const inPlayer = p && p.querySelector('video.video-stream, video.html5-main-video, video');
    if (inPlayer) return inPlayer;
    const all = Array.from(document.querySelectorAll('video'));
    return all.find(v => !v.paused && v.readyState > 0) || all[0] || null;
  };
  // 是否视频播放页（只看 URL：D 键在 video 元素尚未渲染时也能生效，由 youtube.js 就绪后补执行）
  const isVideoPage = () => {
    try {
      const u = new URL(location.href);
      return !!u.searchParams.get('v') || /\/(?:shorts|live|embed)\//.test(u.pathname);
    } catch (_) { return false; }
  };

  // ---------------- 空格：播放 / 暂停 ----------------
  function togglePlay() {
    const p = getPlayer(), v = getVideo();
    if (!v) return;
    try {
      if (v.paused) { if (p && p.playVideo) p.playVideo(); else v.play(); }
      else { if (p && p.pauseVideo) p.pauseVideo(); else v.pause(); }
    } catch (_) {}
  }
  const rateOf = v => {
    const p = getPlayer();
    try { return (p && typeof p.getPlaybackRate === 'function') ? p.getPlaybackRate() : v.playbackRate; }
    catch (_) { return v.playbackRate; }
  };
  const setRate = (v, r) => {
    const p = getPlayer();
    try {
      if (p && typeof p.setPlaybackRate === 'function') p.setPlaybackRate(r);
      else v.playbackRate = r;
    } catch (_) { try { v.playbackRate = r; } catch (_) {} }
  };
  let spaceOwned = false;     // 本次空格是否由我们接管（keydown 决定，keyup 只认这个标记）
  let spaceRate = 1;          // 按下前的用户基准倍速（keyup / 失焦时还原用）
  let userRate = 1;           // 用户基准倍速：长按期间的临时 2x 不覆盖它
  let fixTimer = 0;
  let watchedVideo = null;
  const onRateChange = () => {
    if (spaceOwned) return;
    const v = getVideo();
    if (!v) return;
    let r = 1;
    try { r = rateOf(v); } catch (_) { return; }
    // 2x 多半是 YouTube 长按空格临时值，不记为基准（用户手动选 2x 时按空格会回到之前的倍速，可接受）
    if (Math.abs(r - 2) < 0.01 && Math.abs(userRate - 2) > 0.01) return;
    userRate = r;
  };
  const bindVideo = () => {
    const v = getVideo();
    if (v === watchedVideo) return;
    if (watchedVideo) { try { watchedVideo.removeEventListener('ratechange', onRateChange); } catch (_) {} }
    watchedVideo = v;
    if (v) { try { v.addEventListener('ratechange', onRateChange); } catch (_) {} }
  };
  // 还原倍速：只有确实偏离基准才写，避免无谓触发 ratechange
  const restoreRate = () => {
    const v = getVideo();
    if (!v) return;
    try { if (Math.abs(rateOf(v) - spaceRate) > 0.01) setRate(v, spaceRate); } catch (_) {}
  };
  // 无论 keydown 是否被我们先拿到，只要 YouTube 把倍速改成了 2x 就纠正回基准
  const scheduleFix = () => {
    clearTimeout(fixTimer);
    fixTimer = setTimeout(() => { if (spaceOwned) restoreRate(); }, 0);
  };
  const releaseSpace = () => {
    if (!spaceOwned) return;
    spaceOwned = false;
    clearTimeout(fixTimer);
    restoreRate();
  };

  const onKeyDown = e => {
    if (isSpace(e)) {
      if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) { spaceOwned = false; return; }
      if (inTyping(e) || !isVideoPage()) return;
      const v = getVideo();
      if (!v) return;
      // 播放页且不在输入框：空格一律由我们接管（不再因为焦点在播放器按钮上而放行给 YouTube）
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) {
        if (!spaceOwned) {           // 初次 keydown 没赶上（晚注入等）：连发也吞掉，并把被置成 2x 的倍速纠正回来
          try { if (Math.abs(rateOf(v) - 2) < 0.01) { spaceRate = userRate; restoreRate(); } } catch (_) {}
        }
        return;
      }
      spaceOwned = true;
      bindVideo();
      let cur = 1;
      try { cur = rateOf(v); } catch (_) {}
      if (Math.abs(cur - 2) < 0.01 && Math.abs(userRate - 2) > 0.01) {
        // 监听顺序落后于 YouTube：按下时已经被改成 2x，基准倍速用 userRate，不要把它记成 2
        spaceRate = userRate;
      } else {
        spaceRate = cur;
        userRate = cur;
      }
      togglePlay();
      scheduleFix();
      return;
    }
    if (e.key !== 'd' && e.key !== 'D') return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    if (inTyping(e)) return;
    if (!isVideoPage()) return;                        // 非播放页不接管
    if (e.repeat) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    const yt = window.__btYT;
    if (yt && typeof yt.toggle === 'function') { try { yt.toggle(); return; } catch (_) {} }
    // youtube.js 没注入：让后台补注入，并由后台转发一次 yt:toggle（注入完成后执行）
    try {
      const p = browser.runtime.sendMessage({ type: 'yt:ensure' });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  };

  const onKeyUp = e => {
    if (!isSpace(e)) return;
    if (!spaceOwned) return;                          // 按下没接管，抬起也不碰
    spaceOwned = false;
    e.preventDefault();
    e.stopImmediatePropagation();
    clearTimeout(fixTimer);
    restoreRate();
  };

  const onVis = () => { if (document.hidden) releaseSpace(); };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', releaseSpace);
  document.addEventListener('visibilitychange', onVis);

  function kill() {
    try { window.removeEventListener('keydown', onKeyDown, true); } catch (_) {}
    try { window.removeEventListener('keyup', onKeyUp, true); } catch (_) {}
    try { window.removeEventListener('blur', releaseSpace); } catch (_) {}
    try { document.removeEventListener('visibilitychange', onVis); } catch (_) {}
    try { if (watchedVideo) watchedVideo.removeEventListener('ratechange', onRateChange); } catch (_) {}
    clearTimeout(fixTimer);
    spaceOwned = false;
  }
  const api = { ver: VER, kill };
  window.__btKeys = api;
})();
