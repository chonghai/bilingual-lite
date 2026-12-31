// 网页双语翻译：段落识别 + 视口懒加载
(() => {
  if (window.top !== window) return;
  const alive = () => { try { return !!(browser.runtime && browser.runtime.id); } catch (_) { return false; } };

  // 同页面重复注入（补注入等）：同步销毁旧实例再立刻接管——不使用异步 ping，
  // 否则新实例要等 ping 回来才注册消息监听，弹窗/后台马上查状态会拿不到响应。
  const prev = window.__btTranslate;
  if (prev && typeof prev.kill === 'function') { try { prev.kill(); } catch (_) {} }

  function start() {
  let disposed = false;
  const VER = (() => { try { return browser.runtime.getManifest().version; } catch (_) { return ''; } })();
  const inheritedActive = !!window.__btActive;   // 接管前旧实例是否正在翻译

  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'input', 'select', 'option', 'svg', 'math',
    'iframe', 'canvas', 'video', 'audio', 'pre', 'button', 'head', 'template', 'object', 'embed', 'kbd', 'samp', 'rt', 'rp']);
  const INLINE_TAGS = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em',
    'font', 'i', 'img', 'ins', 'label', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr']);
  const BLOCK_SEL = 'div,p,ul,ol,li,table,section,article,h1,h2,h3,h4,h5,h6,blockquote,pre,header,footer,nav,aside,form,figure,dl,dd,dt,details,summary,main';
  const SKIP_SEL = '[translate="no"],.notranslate,[contenteditable=""],[contenteditable="true"],.bt-trans,.bt-orig,#bt-toast-host,#movie_player,ytd-player';
  const BATCH_N = 16, BATCH_CHARS = 2400;   // 批量接口一次多带几段：请求数砍半，限流风险跟着降

  let settings = null;
  let active = false;
  let generation = 0;
  let units = new WeakMap();    // 关键节点 -> 段落单元（用于发现"同一段落文本变了"）
  let live = new Set();         // 已经落地译文的单元（切换显示模式时要逐个处理）
  let targets = new Map();      // 观察目标 -> 段落单元[]
  let queue = [];
  let flushTimer = null;
  let io = null, mo = null, dirty = new Set(), dirtyTimer = null;
  let noteShown = false, failShown = false;

  const send = m => browser.runtime.sendMessage(m);
  const norm = s => s.replace(/\s+/g, ' ').trim();

  // ---------------- 文本与段落识别 ----------------
  function textOf(node, out = []) {
    if (node.nodeType === 3) out.push(node.nodeValue);
    else if (node.nodeType === 1) {
      if (node.localName === 'br') out.push(' ');
      else if (!SKIP_TAGS.has(node.localName) && !node.matches(SKIP_SEL)) for (const c of node.childNodes) textOf(c, out);
    }
    return out;
  }

  function looksTarget(text, target) {
    const t = BT.base(target);
    const letters = (text.match(/\p{L}/gu) || []).length;
    if (!letters) return true;
    const n = re => (text.match(re) || []).length;
    if (t === 'zh') return n(/\p{Script=Han}/gu) / letters > 0.4 && n(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) === 0;
    if (t === 'ja') return n(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) / letters > 0.1;
    if (t === 'ko') return n(/\p{Script=Hangul}/gu) / letters > 0.4;
    if (t === 'ru') return n(/\p{Script=Cyrillic}/gu) / letters > 0.6;
    if (t === 'ar') return n(/\p{Script=Arabic}/gu) / letters > 0.6;
    if (t === 'th') return n(/\p{Script=Thai}/gu) / letters > 0.6;
    return false;
  }

  function isWorth(text) {
    return text.length >= 2 && text.length <= 3000 && /\p{L}/u.test(text) &&
      !/^(https?:\/\/|www\.)\S+$/i.test(text) && !looksTarget(text, settings.targetLang);
  }

  function shouldSkip(el) {
    if (SKIP_TAGS.has(el.localName) || el.matches(SKIP_SEL)) return true;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }

  function isInlineEl(el) {
    if (!INLINE_TAGS.has(el.localName)) return false;
    const d = getComputedStyle(el).display;
    if (d !== 'inline' && d !== 'inline-block' && d !== 'contents') return false;
    return !el.querySelector(BLOCK_SEL);
  }

  function classify(n) {
    if (n.nodeType === 3) return 'text';
    if (n.nodeType !== 1) return 'comment';
    if (shouldSkip(n)) return 'skip';
    return isInlineEl(n) ? 'inline' : 'block';
  }

  function processEl(el) {
    if (shouldSkip(el)) return;
    const kids = Array.from(el.childNodes);
    const kinds = kids.map(classify);
    if (!kinds.includes('block')) {
      register({ el, text: norm(textOf(el).join('')) });
      return;
    }
    // 混合容器：把相邻的行内内容聚成"段落片段"，块级子元素递归处理
    let run = [];
    const flushRun = () => {
      if (run.length) register({ nodes: run, text: norm(run.flatMap(n => textOf(n)).join('')) });
      run = [];
    };
    kids.forEach((k, i) => {
      const kd = kinds[i];
      if (kd === 'text' || kd === 'inline') run.push(k);
      else if (kd === 'comment') return;
      else { flushRun(); if (kd === 'block') processEl(k); }
    });
    flushRun();
  }

  function register(unit) {
    const key = unit.nodes ? unit.nodes[0] : unit.el;
    if (!key) return;

    const prev = units.get(key);
    if (prev) {
      // 同一段落被重扫：文本没变就跳过；变了（SPA 局部刷新、计数器、加载更多）就重译
      if (prev.text === unit.text || !isWorth(unit.text)) return;
      prev.text = unit.text;
      prev.applied = false;
      clearUnit(prev);
      enqueue(prev);
      return;
    }

    if (!isWorth(unit.text)) return;
    const target = unit.el || unit.nodes.find(n => n.nodeType === 1) || unit.nodes[0].parentElement;
    if (!target) return;
    units.set(key, unit);
    if (!targets.has(target)) { targets.set(target, []); io.observe(target); }
    targets.get(target).push(unit);
  }

  function scanRoot(node) {
    let el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.isConnected || el.closest(SKIP_SEL)) return;
    while (el.parentElement && el !== document.body && isInlineEl(el)) el = el.parentElement;
    processEl(el);
  }

  // ---------------- 翻译调度 ----------------
  function enqueue(u) {
    if (u.queued) return;
    u.queued = true;
    queue.push(u);
    if (!flushTimer) flushTimer = setTimeout(flush, 60);
  }

  async function flush() {
    flushTimer = null;
    const batchUnits = queue.splice(0);
    if (!batchUnits.length) return;
    batchUnits.forEach(u => { u.queued = false; });
    const batches = [];
    let cur = [], chars = 0;
    for (const u of batchUnits) {
      if (cur.length && (cur.length >= BATCH_N || chars + u.text.length > BATCH_CHARS)) { batches.push(cur); cur = []; chars = 0; }
      cur.push(u); chars += u.text.length;
    }
    if (cur.length) batches.push(cur);
    const gen = generation;
    await Promise.all(batches.map(async b => {
      try {
        const req = b.map(u => u.text);            // 快照：回来时文本可能已经变了
        const r = await send({ type: 'translate', texts: req });
        if (gen !== generation) return;
        if (!r || !r.ok) {
          if (!failShown) { failShown = true; toast('翻译失败：' + ((r && r.error) || '未知错误'), true); }
          return;
        }
        if (r.note && !noteShown) { noteShown = true; toast(r.note); }
        b.forEach((u, i) => { if (u.text === req[i]) applyResult(u, r.results[i]); });   // 过期结果直接丢弃
      } catch (e) {
        if (gen === generation) toast('翻译失败：' + e.message, true);
      }
    }));
  }

  // ---------------- 仅译文：把原文藏起来 ----------------
  // 行内片段（一串 text / inline 节点，没有独立块级元素可标记）没法用 CSS 选中 text node，
  // 只能把这一串节点收进一个壳里再一起隐藏。壳用 display:contents 建，不产生多余盒子。
  function wrapRun(u) {
    if (u.el || u.holder || !u.nodes || !u.nodes.length) return;
    const first = u.nodes[0];
    const last = u.nodes[u.nodes.length - 1];
    const parent = first.parentNode;
    if (!parent || !parent.isConnected || last.parentNode !== parent) return;
    const holder = document.createElement('span');
    holder.className = 'bt-orig';
    holder.style.display = 'contents';
    parent.insertBefore(holder, first);
    for (const n of u.nodes) holder.appendChild(n);
    u.holder = holder;
  }
  function unwrapRun(u) {
    const h = u.holder;
    if (!h) return;
    u.holder = null;
    const parent = h.parentNode;
    if (!parent) return;
    while (h.firstChild) parent.insertBefore(h.firstChild, h);
    h.remove();
  }
  // 切换模式时按需包/拆壳：双语对照下完全不动 DOM，避免影响页面的结构选择器
  function syncHolders(on) {
    for (const u of live) {
      if (!u.wrap) continue;
      if (on) wrapRun(u); else unwrapRun(u);
    }
  }
  function clearUnit(u) {
    if (u.wrap) { u.wrap.remove(); u.wrap = null; }
    unwrapRun(u);
    // 二次翻译前把这些标记摘掉：否则 flex 段落会停在 display:none 上，新译文跟着一起隐形
    if (u.el) { u.el.removeAttribute('data-bt-unit'); u.el.removeAttribute('data-bt-after'); }
  }

  function applyResult(u, r) {
    if (u.applied || !r || !r.t) return;
    if (settings.sourceLang === 'auto' && r.l && BT.base(r.l) === BT.base(settings.targetLang)) return;
    const text = norm(r.t);
    if (!text || text === u.text) { u.applied = true; return; }

    const anchor = u.el || u.nodes[u.nodes.length - 1];
    if (!anchor || !anchor.parentNode) return;

    // 首次落地时记录原文字号/行高：之后即使被标记成"仅译文"（字号 0），重译也能复用
    if (!u.fs) {
      const host = u.el || anchor.parentElement;
      const cs = host ? getComputedStyle(host) : null;
      let fs = cs ? parseFloat(cs.fontSize) || 0 : 0;
      let lh = cs ? cs.lineHeight : '';
      // 已经处于"仅译文"的段落算出来是 0 号字，往上找真实字号，否则新译文也会一起消失
      let p = host;
      while (fs < 4 && p && p.parentElement) {
        p = p.parentElement;
        const c2 = getComputedStyle(p);
        const f2 = parseFloat(c2.fontSize) || 0;
        if (f2 >= 4) { fs = f2; lh = c2.lineHeight; }
      }
      u.fs = fs >= 4 ? fs + 'px' : 'inherit';
      u.lh = lh || 'inherit';
      u.disp = cs ? cs.display : '';
    }

    const wrap = document.createElement('span');
    wrap.className = 'bt-trans';
    wrap.textContent = r.t;
    // 字号直接写在译文节点上：页面框架重写元素的 style 时不会连译文一起消失
    wrap.style.fontSize = u.fs || 'inherit';
    wrap.style.lineHeight = u.lh || 'inherit';

    if (u.el) {
      if (/flex|grid/.test(u.disp || '')) {
        u.el.setAttribute('data-bt-after', '');
        u.el.after(wrap);
      } else {
        u.el.appendChild(wrap);
      }
      u.el.setAttribute('data-bt-unit', '');
    } else {
      anchor.parentNode.insertBefore(wrap, anchor.nextSibling);
    }
    u.wrap = wrap;
    u.applied = true;
    live.add(u);
    // 已经是"仅译文"模式：行内片段要立刻包壳，不然原文还留在页面上
    if (settings.displayMode === 'translation') wrapRun(u);
  }

  // ---------------- 开关 ----------------
  // 显示模式：dual=双语对照（原文 + 译文），translation=仅译文（只留译文），
  // original=仅原文（译文留在 DOM 里只是不显示，切回双语/仅译文立刻生效，不用重译）
  function applyClasses() {
    const root = document.documentElement;
    if (!root) return;                      // document_start 阶段可能还没 html
    const cl = root.classList;
    const mode = (active && settings && settings.displayMode) || 'dual';
    const only = mode === 'translation';
    const origOnly = mode === 'original';
    // 顺序有讲究：先加类再包壳（不会闪一下原文），先拆壳再撤类（不会闪一下空白）
    if (only) { cl.add('bt-only'); syncHolders(true); } else { cl.remove('bt-only'); }
    cl.toggle('bt-original', origOnly);
    if (!only) syncHolders(false);
  }

  let enableRetry = false;
  let ready = false, pendingCalls = [];
  const whenReady = fn => (ready ? fn() : pendingCalls.push(fn));

  function enable() {
    if (active) return true;
    if (!settings) { whenReady(enable); return false; }   // 设置还没读出来：等初始化完成再开
    if (!document.body) {
      // body 还没就绪（弹窗点得太早）：等 DOMContentLoaded 再试，避免"点了没反应"
      if (!enableRetry) {
        enableRetry = true;
        document.addEventListener('DOMContentLoaded', () => { enableRetry = false; if (!active) enable(); }, { once: true });
      }
      return false;
    }
    active = true;
    window.__btActive = true;
    generation++;
    noteShown = false; failShown = false;
    io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        (targets.get(e.target) || []).forEach(enqueue);
        targets.delete(e.target);
      }
    }, { rootMargin: '400px 0px' });
    mo = new MutationObserver(muts => {
      if (!alive()) { try { mo.disconnect(); io.disconnect(); } catch (_) {} return; }   // 扩展重载后旧实例自停
      for (const m of muts) {
        if (m.type === 'characterData') {
          // 原地改文字（计数器、直播比分等）也要重译
          const p = m.target.parentElement;
          if (p && !p.closest(SKIP_SEL)) dirty.add(p);
          continue;
        }
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && (n.classList.contains('bt-trans') || n.id === 'bt-toast-host')) continue;
          if (n.nodeType === 1 || n.nodeType === 3) dirty.add(n);
        }
      }
      if (dirty.size && !dirtyTimer) dirtyTimer = setTimeout(() => {
        dirtyTimer = null;
        const list = Array.from(dirty); dirty.clear();
        if (active) list.forEach(scanRoot);
      }, 400);
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    applyClasses();
    processEl(document.body);
    return true;
  }

  function disable() {
    if (!active) return;
    active = false;
    window.__btActive = false;
    generation++;
    if (io) io.disconnect();
    if (mo) mo.disconnect();
    clearTimeout(flushTimer); flushTimer = null;
    clearTimeout(dirtyTimer); dirtyTimer = null;
    dirty.clear(); queue = []; targets = new Map(); units = new WeakMap(); live.clear();
    document.querySelectorAll('.bt-trans').forEach(n => n.remove());
    // 拆掉"仅译文"的壳，把原文节点放回原位（不然后面再翻译就找不到它们了）
    document.querySelectorAll('.bt-orig').forEach(h => {
      const p = h.parentNode;
      if (p) { while (h.firstChild) p.insertBefore(h.firstChild, h); }
      h.remove();
    });
    document.querySelectorAll('[data-bt-unit]').forEach(e => {
      e.removeAttribute('data-bt-unit'); e.removeAttribute('data-bt-after');
    });
    applyClasses();
  }

  const toggle = () => (active ? disable() : enable());

  // ---------------- 提示条 ----------------
  // 页面内不注入任何可交互控件；只用一条不可点击的临时提示显示限流降级 / 失败原因
  let toastHost = null, toastEl = null, toastTimer = null;

  function ensureToast() {
    if (toastEl && toastEl.isConnected) return toastEl;
    toastHost = document.createElement('div');
    toastHost.id = 'bt-toast-host';
    toastHost.style.cssText = 'all:initial;position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
      'z-index:2147483647;pointer-events:none;';
    const root = toastHost.attachShadow({ mode: 'closed' });
    // 样式与提示节点都用 DOM API 创建（不用 innerHTML，避免扩展审查的 UNSAFE_VAR_ASSIGNMENT 警告）
    const style = document.createElement('style');
    style.textContent = '.toast{max-width:min(78vw,420px);padding:8px 14px;border-radius:8px;background:rgba(30,30,30,.92);color:#fff;' +
      'font:13px/1.45 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.2);opacity:0;transform:translateY(6px);' +
      'transition:opacity .2s,transform .2s;white-space:normal;word-break:break-word}' +
      '.toast.show{opacity:1;transform:none}' +
      '.toast.err{background:#c0392b}';
    const box = document.createElement('div');
    box.className = 'toast';
    root.appendChild(style);
    root.appendChild(box);
    toastEl = box;
    (document.body || document.documentElement).appendChild(toastHost);
    return toastEl;
  }

  function toast(msg, isErr) {
    if (!msg || !document.body) return;
    ensureToast();
    toastEl.textContent = msg;
    toastEl.classList.toggle('err', !!isErr);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!toastEl) return;
      toastEl.classList.remove('show');
      const h = toastHost;
      // 淡出结束再把宿主摘掉：没有消息时页面里不留任何扩展节点
      setTimeout(() => {
        if (h !== toastHost || !toastEl || toastEl.classList.contains('show')) return;
        h.remove(); toastHost = null; toastEl = null;
      }, 250);
    }, 3500);
  }

  // ---------------- 消息与设置同步 ----------------
  function onRuntimeMsg(msg) {
    if (disposed || !msg) return;
    if (msg.type === 'toggle') { toggle(); return Promise.resolve({ ver: VER, active }); }
    if (msg.type === 'setActive') { msg.value ? enable() : disable(); return Promise.resolve({ ver: VER, active }); }
    if (msg.type === 'getState') return Promise.resolve({ ver: VER, active, host: location.hostname });
  }
  browser.runtime.onMessage.addListener(onRuntimeMsg);

  async function onStorageChanged(ch, area) {
    if (disposed || area !== 'local' || !ch.settings) return;
    const old = settings || {};          // 初始化未完成时可能还是 null
    settings = await BT.get();
    applyClasses();
    const changed = old.targetLang !== settings.targetLang || old.sourceLang !== settings.sourceLang ||
      old.engine !== settings.engine ||
      JSON.stringify(old.custom) !== JSON.stringify(settings.custom);
    if (active && changed) { disable(); enable(); }

    // 站点规则改了要立刻生效，而不是等用户刷新：
    // 只在本站的有效规则真的变了时才动手——否则改别的站点或调字号，
    // 会把用户手动关掉的页面又打开
    const h = location.hostname;
    const before = BT.siteRule(old, h), after = BT.siteRule(settings, h);
    if (after === before) return;
    if (after === 'auto' && !active) enable();
    else if (after === 'never' && active) disable();
  }
  browser.storage.onChanged.addListener(onStorageChanged);

  (async () => {
    try {
      settings = await BT.get();
    } catch (_) {
      settings = JSON.parse(JSON.stringify(BT.DEFAULTS));   // 读设置失败时别让初始化中断
    }
    if (disposed) return;
    ready = true;
    // 被接管前正在翻译：继续翻译；否则按站点规则决定是否自动翻译
    if (inheritedActive || BT.siteRule(settings, location.hostname) === 'auto') enable();
    pendingCalls.splice(0).forEach(fn => fn());
  })();
  // 供下一次注入同步销毁本实例
  function kill() {
    disposed = true;
    try { if (io) io.disconnect(); } catch (_) {}
    try { if (mo) mo.disconnect(); } catch (_) {}
    clearTimeout(flushTimer); clearTimeout(dirtyTimer);
    try { browser.runtime.onMessage.removeListener(onRuntimeMsg); } catch (_) {}
    try { browser.storage.onChanged.removeListener(onStorageChanged); } catch (_) {}
    try { if (toastHost) toastHost.remove(); } catch (_) {}
  }
  window.__btTranslate = { kill, alive, ver: VER };
  }
  start();
})();
