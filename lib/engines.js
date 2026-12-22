// 翻译引擎（仅在 background 中运行，借助 host_permissions 绕过 CORS）
globalThis.Engines = (() => {
  const REQ_TIMEOUT = 20000;      // 单次请求超时：避免卡死的请求长期占用并发槽位
  const MAX_CONCURRENT = 3;
  const MAX_ATTEMPTS = 2;

  const MS_CODES = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };
  const EN_NAMES = {
    'zh-CN': 'Simplified Chinese', 'zh-TW': 'Traditional Chinese', en: 'English', ja: 'Japanese',
    ko: 'Korean', fr: 'French', de: 'German', es: 'Spanish', ru: 'Russian', pt: 'Portuguese',
    it: 'Italian', ar: 'Arabic', vi: 'Vietnamese', th: 'Thai', id: 'Indonesian', tr: 'Turkish'
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const timeoutSignal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(REQ_TIMEOUT) : undefined);

  // retryable: 网络抖动 / 超时 / 429 / 5xx；4xx（密钥错、模型名错）不重试
  const isRetryableStatus = s => s === 408 || s === 425 || s === 429 || s >= 500;
  const STATUS_TEXT = {
    400: '请求不合法',
    401: '认证失败',
    403: '被拒绝（可能需要换网络或代理）',
    404: '接口不存在',
    429: '请求过于频繁，被限流'
  };
  function httpError(label, res) {
    const why = STATUS_TEXT[res.status] || '请求失败';
    const e = new Error(`${label}${why} (${res.status})`);
    e.status = res.status;
    e.retryable = isRetryableStatus(res.status);
    // 服务端如果给了 Retry-After，就按它来等，比自己猜的冷却时间准得多
    try { e.retryAfter = (Number(res.headers.get('retry-after')) || 0) * 1000; } catch (_) {}
    return e;
  }
  function fatal(msg) {
    const e = new Error(msg);
    e.retryable = false;
    return e;
  }
  async function request(url, init, label) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: timeoutSignal() });
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) {
        const t = new Error(`${label}请求超时`);
        t.retryable = true;
        throw t;
      }
      if (e && e.name === 'TypeError') e.retryable = true;   // 断网 / DNS 失败
      throw e;
    }
    if (!res.ok) {
      const err = httpError(label, res);
      // 把服务端返回的错误摘要带上：OpenAI 的 "model not found"、网关的拦截页都在这儿，
      // 否则用户只能看到 "API 请求不合法 (400)"，排障基本靠猜
      try {
        const txt = (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (txt) { err.detail = txt; err.message += '：' + txt; }
      } catch (_) {}
      throw err;
    }
    return res;
  }

  // ---------- Google ----------
  // 免费通道有两条，主次分明：
  //  ① translateHtml（主）：Chrome 自带网页翻译用的生产端点，公开的浏览器内置 key，
  //     body 里直接塞一个字符串数组，一次能翻几十条、返回数组与输入天然一一对应。
  //     配额比 gtx 宽松得多——这就是"沉浸式翻译几乎不 429"的原因（chrome 翻译也走这里）。
  //  ② gtx（备）：老的 translate_a/single。2026-08 起对大量 IP **恒回 429**，
  //     我们之前"冷却 20 秒后依然不能用"就是因为这条通道本身被封了，不是我们请求太快。
  const GOOGLE_HTML_URL = 'https://translate-pa.googleapis.com/v1/translateHtml';
  // Chrome 内置的公开 key（在浏览器组件里明文可见），不是谁的私有凭证；一个失效会自动换下一个
  const gkey = s => 'AIza' + s;
  const GOOGLE_HTML_KEYS = [gkey('SyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520'), gkey('OpRIQUckwcISFLVMJfmch4Gbj5uMAAdA403')];
  const GOOGLE_HTML_MAX_ITEMS = 60;      // 一次请求最多带多少条（再多返回可能被截断）
  const GOOGLE_HTML_MAX_CHARS = 4000;    // 单次请求的原文总量上限
  const GOOGLE_GTX_HOSTS = [
    'https://translate.googleapis.com/translate_a/single',
    'https://translate.google.com/translate_a/single'
  ];
  const GOOGLE_GTX_MAX_Q = 3800;         // GET 的 q 太长会被截断或 400

  const keyCool = new Map();             // 失效的 key -> 解禁时间（403/401 才冷却，429 交给引擎级冷却）

  // translateHtml 的返回可能带 <b> 之类的标签；<br> 先换成空格，否则 "a<br>b" 会被拼成 "ab"
  const stripTags = s => String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '');

  // translateHtml：批量、按数组一一对应
  async function googleHTML(texts, from, to) {
    const body = JSON.stringify([[
      texts.map(t => htmlEscape(String(t).replace(/\s+/g, ' ').trim())),   // 端点按 HTML 解析，纯文本先转义
      from || 'auto', to
    ], 'wt_lib']);
    let lastErr;
    for (const key of GOOGLE_HTML_KEYS) {
      if ((keyCool.get(key) || 0) > Date.now()) {                       // 这个 key 被判失效了，直接换下一个
        lastErr = new Error('Google 翻译接口不可用（内置凭证失效）');
        lastErr.retryable = false;
        continue;
      }
      await gate('google');                                             // 换 key 也是一次真实请求，照样排队
      try {
        const res = await request(GOOGLE_HTML_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json+protobuf', 'X-Goog-API-Key': key },
          body
        }, 'Google 翻译');
        const raw = await res.text();
        let data;
        try { data = JSON.parse(raw); }
        catch (_) { throw fatal('Google 翻译没有返回 JSON（多半被网络或网关拦截了）'); }
        const list = Array.isArray(data) && Array.isArray(data[0]) ? data[0] : null;
        if (!list) throw fatal('Google 翻译返回格式不正确');
        if (list.length !== texts.length) {                             // 条数对不上：交给上层二分
          const e = new Error('Google 翻译返回条数对不上');
          e.retryable = false;
          e.mismatch = true;
          throw e;
        }
        const langs = Array.isArray(data[1]) ? data[1] : [];
        return list.map((t, i) => ({
          t: htmlUnescape(stripTags(t == null ? '' : t)).trim(),
          l: (langs[i] || '').trim()
        }));
      } catch (e) {
        lastErr = e;
        if (e && (e.status === 403 || e.status === 401)) { keyCool.set(key, Date.now() + 10 * 60 * 1000); continue; }
        throw e;                                                        // 429 / 网络 / 格式：换通道比换 key 有用
      }
    }
    throw lastErr || new Error('Google 翻译接口不可用');
  }

  // gtx：老的 GET 端点，保留作兜底（部分网络下它仍然是通的）
  function gtxURL(host, text, from, to) {
    const q = new URLSearchParams({
      client: 'gtx', dt: 't', dj: '1', ie: 'UTF-8', oe: 'UTF-8',
      sl: from || 'auto', tl: to, q: text
    });
    return host + '?' + q.toString();
  }

  function parseGTX(body) {
    let data;
    try { data = JSON.parse(body); }
    catch (_) { throw fatal('Google 翻译没有返回 JSON（多半被网络或网关拦截了）'); }
    if (data && Array.isArray(data.sentences)) {                 // dj=1 的标准形态
      return { t: data.sentences.map(s => (s && s.trans) || '').join(''), l: (data.src || '').trim() };
    }
    if (Array.isArray(data) && Array.isArray(data[0])) {          // 少数节点会忽略 dj，回落数组格式
      return { t: data[0].map(s => (s && s[0]) || '').join(''), l: data[2] || '' };
    }
    throw fatal('Google 翻译返回格式不正确');
  }

  async function gtxOnce(text, from, to) {
    await gate('google');
    let lastErr;
    for (const host of GOOGLE_GTX_HOSTS) {
      try {
        const res = await request(gtxURL(host, text, from, to), { method: 'GET' }, 'Google 翻译');
        return parseGTX(await res.text());
      } catch (e) {
        lastErr = e;
        // 429 是 IP 级限流、4xx 是参数/凭证问题：换主机没有意义
        if (e && (e.status === 429 || e.retryable === false)) throw e;
      }
    }
    throw lastErr;
  }

  // 把一组文本切成不超过上限的若干批（html 通道按条数 + 字数，gtx 只能按字数）
  function sliceBy(texts, maxItems, maxChars) {
    const out = [];
    let cur = [], chars = 0;
    for (const t of texts) {
      if (cur.length && (cur.length >= maxItems || chars + t.length > maxChars)) { out.push(cur); cur = []; chars = 0; }
      cur.push(t); chars += t.length + 1;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  const isRateErr = e => !!(e && e.status === 429);

  // 通用批量：先按上限切片；条数对不上就二分；限流不二分（越分请求越多）
  async function batchRun(once, texts, limits) {
    if (texts.length === 1) return once(texts);
    const chunks = sliceBy(texts, limits.items, limits.chars);
    if (chunks.length > 1) {
      const out = [];
      for (const c of chunks) out.push(...await batchRun(once, c, limits));
      return out;
    }
    try {
      return await once(texts);
    } catch (e) {
      if (e && e.status === 429) throw e;
      if (e && e.mismatch) {
        const mid = Math.ceil(texts.length / 2);
        const [a, b] = await Promise.all([
          batchRun(once, texts.slice(0, mid), limits),
          batchRun(once, texts.slice(mid), limits)
        ]);
        return [...a, ...b];
      }
      throw e;
    }
  }

  // translateHtml 批量：条数一一对应，不用靠换行猜位置
  const googleHTMLBatch = (texts, from, to) =>
    batchRun(t => googleHTML(t, from, to), texts, { items: GOOGLE_HTML_MAX_ITEMS, chars: GOOGLE_HTML_MAX_CHARS });

  // gtx 批量：换行拼一次请求，按行拆回来；行数对不上就二分
  async function gtxBatch(texts, from, to) {
    if (texts.length === 1) return [await gtxOnce(texts[0], from, to)];
    const bisect = () => {
      const mid = Math.ceil(texts.length / 2);
      return Promise.all([
        gtxBatch(texts.slice(0, mid), from, to),
        gtxBatch(texts.slice(mid), from, to)
      ]).then(([a, b]) => [...a, ...b]);
    };
    const chunks = sliceBy(texts, 1e6, GOOGLE_GTX_MAX_Q);
    if (chunks.length > 1) {
      const out = [];
      for (const c of chunks) out.push(...await gtxBatch(c, from, to));
      return out;
    }
    const all = await gtxOnce(texts.join('\n'), from, to);
    const parts = all.t.split('\n');
    if (parts.length === texts.length) return parts.map(t => ({ t: t.trim(), l: all.l }));
    return bisect();
  }

  async function google(texts, from, to, meta) {
    const out = texts.map(() => ({ t: '', l: '' }));
    const idx = [], vals = [];
    texts.forEach((t, i) => { if (t && t.trim()) { idx.push(i); vals.push(t); } });   // 空白项不发请求
    if (!vals.length) return out;
    let got;
    try {
      got = await googleHTMLBatch(vals, from, to);
      if (meta) meta.via = 'html';
    } catch (e) {
      try {
        got = await gtxBatch(vals, from, to);      // 另一条通道、另一套配额，值得再试一次
        if (meta) meta.via = 'gtx';
      } catch (e2) {
        // 两条都不通：把两边的原因一起报出来，用户才分得清是网络被拦还是真被限流
        const err = new Error(`${e.message}；备用通道：${e2.message}`);
        err.status = (e2 && e2.status) || (e && e.status) || 0;
        err.retryAfter = Math.max((e2 && e2.retryAfter) || 0, (e && e.retryAfter) || 0);
        err.retryable = false;
        throw err;
      }
    }
    got.forEach((r, k) => { out[idx[k]] = r; });
    return out;
  }

  // ---------- Microsoft (Edge 网页内置翻译接口) ----------
  // 旧写法先取 edge.microsoft.com/translate/auth 的 JWT 再打 api-edge.cognitive…，
  // 该鉴权端点已下线（固定返回 404），整条链路都不可用。
  // 现改用 Edge 网页自己用的免鉴权端点 translatetext（参考 FluentRead 的 microsoftTransport.ts）：
  //   POST https://edge.microsoft.com/translate/translatetext?from=&to=&isEnterpriseClient=false
  //   正文为纯文本数组，返回 [{ translations:[{text,to}], detectedLanguage? }, …]
  // 端点内部带 HTML 对齐器，所以纯文本要先做实体转义，取回后再解回来。
  const MS_URL = 'https://edge.microsoft.com/translate/translatetext';
  const htmlEscape = s => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // 单趟解码：既处理命名实体也处理数字实体（&#39; / &#x27;），
  // 且不会把 &amp;lt; 二次解成 <（顺序式 replace 的老毛病）
  const HTML_NAMED = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };
  const htmlUnescape = s => String(s).replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const v = HTML_NAMED[body.toLowerCase()];
    return v == null ? m : v;
  });
  const MS_MAX_ITEMS = 50;
  const MS_MAX_CHARS = 4000;

  async function msOnce(texts, from, to) {
    await gate('microsoft');          // 同一时刻只放一个请求，间隔 100ms
    const q = new URLSearchParams({ to: MS_CODES[to] || to, isEnterpriseClient: 'false' });
    if (from && from !== 'auto') q.set('from', MS_CODES[from] || from);   // 自动检测时留空，由服务端判断
    const r = await request(MS_URL + '?' + q, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(texts.map(htmlEscape))
    }, 'Microsoft 翻译');
    const data = await r.json();
    if (!Array.isArray(data)) throw fatal('Microsoft 翻译返回格式不正确');
    // 条数对不上时不能静默补空：少一条就是一句原文没有译文，还会被写进缓存
    if (data.length !== texts.length) {
      const e = new Error('Microsoft 翻译返回条数对不上');
      e.retryable = false;
      e.mismatch = true;
      throw e;
    }
    return texts.map((_, i) => {
      const d = data[i] || {};
      const tr = (d.translations && d.translations[0]) || {};
      return { t: htmlUnescape(tr.text || ''), l: (d.detectedLanguage && d.detectedLanguage.language) || '' };
    });
  }

  const microsoft = (texts, from, to) =>
    batchRun(t => msOnce(t, from, to), texts, { items: MS_MAX_ITEMS, chars: MS_MAX_CHARS });

  // ---------- 自定义 AI 接口（OpenAI 兼容 /chat/completions） ----------
  const CHAT_MAX_ITEMS = 20;      // 一次 20 条：再多模型容易截断，返回条数对不上就整批失败
  const CHAT_MAX_CHARS = 2000;

  async function chatOnce(label, cfg, texts, from, to) {
    if (!cfg.baseUrl) throw fatal('请先在设置页填写 API 地址');
    if (!cfg.apiKey) throw fatal('请先在设置页填写 API Key');
    if (!cfg.model) throw fatal('请先在设置页填写模型名');
    // 地址按用户填的原样使用：各家路径都不一样（/v1/chat/completions、/v1beta/openai/chat/completions、
    // Azure 的 /openai/deployments/…?api-version=…），自动拼路径只对一部分服务成立，拼错反而难查
    try { new URL(cfg.baseUrl); } catch (_) { throw fatal('API 地址格式不正确（需要完整 URL，例如 https://api.example.com/v1/chat/completions）'); }
    const sys = `You are a professional translation engine. Translate every string in the user's JSON array into ${EN_NAMES[to] || to}. ` +
      'Keep meaning, tone and proper nouns. Do not explain. Reply with ONLY a JSON array of strings, same length and order as the input.';
    let r;
    try {
      r = await request(cfg.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(texts) }]
        })
      }, label);
    } catch (e) {
      if (e && e.status === 404) e.message += '（请确认 API 地址是完整接口地址，例如 https://api.example.com/v1/chat/completions）';
      throw e;
    }
    const data = await r.json();
    if (data && data.error) {                       // 200 里塞 error 的情况也有（部分网关）
      const msg = (data.error && data.error.message) || JSON.stringify(data.error).slice(0, 120);
      throw fatal(`${label}返回错误：${msg}`);
    }
    let content = (data.choices && data.choices[0] && data.choices[0].message.content || '').trim();
    content = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      const arr = JSON.parse(content);
      if (Array.isArray(arr) && arr.length === texts.length) return arr.map(t => ({ t: String(t), l: '' }));
    } catch (_) { /* 落到下面 */ }
    if (texts.length === 1 && content) return [{ t: content, l: '' }];
    // 条数对不上 = 模型截断/少输出：标记出来交给上层二分，别整批作废
    const e = new Error(`${label}返回条数对不上`);
    e.retryable = false;
    e.mismatch = true;
    throw e;
  }

  const chatBatch = (label, cfg, texts, from, to) =>
    batchRun(t => chatOnce(label, cfg, t, from, to), texts, { items: CHAT_MAX_ITEMS, chars: CHAT_MAX_CHARS });

  const custom = (texts, from, to, cfg) => chatBatch('AI 接口', cfg, texts, from, to);

  // ---------- 调度：缓存 + 并发限制 + 节流 + 限流降级 ----------
  const LABEL = { custom: '自定义AI接口', google: 'Google 翻译', microsoft: 'Microsoft 翻译' };
  // Google 两条通道都是批量接口，单次就能带走几十段，所以间隔可以放宽到 500ms；
  // Microsoft 的网页端点是同机多路复用，按 FluentRead 的观测留 100ms 即可。
  const MIN_GAP = { google: 500, microsoft: 100, custom: 0 };
  // 429 之后逐级冷却：15 / 30 / 60 / 90 秒封顶。
  // 关键是"冷却结束后能真的恢复"——旧实现每次重试都往上加一级，越试越久，
  // 于是用户看到的就是"等了 20 秒还是不能用"。
  const COOLDOWN_BASE = 15000;
  const COOLDOWN_MAX = 90000;
  const COOLDOWN_FORGET = 5 * 60 * 1000;   // 5 分钟没再限流，就把级数忘掉
  const cooldown = new Map();              // name -> { until, level, at }
  const nextAt = new Map();

  const cache = new Map();
  const CACHE_MAX = 5000;
  let running = 0;
  const waiters = [];

  // 标准信号量：释放时把槽位直接移交给等待者，running 不会因为竞态超出上限
  function acquire() {
    if (running < MAX_CONCURRENT) { running++; return Promise.resolve(); }
    return new Promise(resolve => waiters.push(resolve));
  }
  function release() {
    const next = waiters.shift();
    if (next) next();          // 槽位移交，running 保持不变
    else running--;
  }

  const cooling = name => ((cooldown.get(name) || {}).until || 0) > Date.now();
  function setCool(name, retryAfter) {
    const now = Date.now();
    const prev = cooldown.get(name) || null;
    const remain = prev ? Math.max(0, prev.until - now) : 0;
    // 已经在冷却里：多半是另一个并发请求撞上的同一个 429，别因此把冷却再翻一倍
    if (remain > 0) return remain;
    const fresh = !prev || now - (prev.at || 0) > COOLDOWN_FORGET;
    const level = fresh ? 1 : Math.min(4, (prev.level || 0) + 1);
    const ladder = Math.min(COOLDOWN_MAX, COOLDOWN_BASE * level);
    // 服务端给了 Retry-After 就听它的（限定在 5~120 秒，避免被一个离谱的数字锁死）
    const ms = retryAfter > 0 ? Math.min(120000, Math.max(5000, retryAfter)) : ladder;
    cooldown.set(name, { until: now + ms, level, at: now });
    return ms;
  }
  const clearCool = name => cooldown.delete(name);   // 成功一次就把级数清零

  // 同一引擎的请求按最小间隔排队（跨标签页共享，background 是唯一的）
  async function gate(name) {
    const gap = MIN_GAP[name] || 0;
    if (!gap) return;
    const now = Date.now();
    const at = Math.max(now, nextAt.get(name) || 0);
    nextAt.set(name, at + gap + Math.round(Math.random() * gap * 0.4));   // 加抖动：别形成固定节奏
    if (at > now) await sleep(at - now);
  }

  function invoke(name, texts, from, to, s, meta) {
    if (name === 'microsoft') return microsoft(texts, from, to);
    if (name === 'custom') return custom(texts, from, to, s.custom || {});
    return google(texts, from, to, meta);
  }

  // 免费引擎互相兜底；自定义 AI 接口是用户自己配的，不自动降级到免费接口（避免用户以为在用自己配的模型）
  // 自定义 AI 接口是用户自己配的，失败就报错、不偷偷换成免费引擎（免得用户以为在用自己配的模型）
  const orderFor = engine => engine === 'custom' ? ['custom']
    : engine === 'microsoft' ? ['microsoft', 'google'] : ['google', 'microsoft'];

  // 返回 { items, engine }
  async function run(engine, texts, from, to, s) {
    const order = orderFor(engine);

    await acquire();
    try {
      const fails = [];      // 每个引擎各自的失败原因：全部失败时一起报，不能只留下最后一个
      for (const name of order) {
        if (cooling(name)) {
          const left = Math.max(1, Math.ceil((((cooldown.get(name) || {}).until || 0) - Date.now()) / 1000));
          fails.push(`${LABEL[name]}冷却中（还剩 ${left} 秒）`);
          continue;
        }
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          try {
            const items = await invoke(name, texts, from, to, s);
            clearCool(name);
            return { items, engine: name, reason: fails[0] || '' };   // reason：降级时把首选引擎的原因带出去
          } catch (e) {
            if (e && e.status === 429) {          // 立刻换下一个引擎，别硬怼
              const ms = setCool(name, e.retryAfter);
              fails.push(`${LABEL[name]}被限流，已暂停 ${Math.round(ms / 1000)} 秒`);
              break;
            }
            if (!e || e.retryable === false || attempt === MAX_ATTEMPTS) {
              fails.push((e && e.message) || `${LABEL[name]}翻译失败`);
              break;
            }
            await sleep(400 * attempt + Math.random() * 300);   // 退避 + 抖动
          }
        }
      }
      throw new Error(fails.length ? fails.join('；') : '翻译失败');
    } finally {
      release();
    }
  }

  function cacheKey(engine, from, to, text, s) {
    const cu = (s && s.custom) || {};
    const head = engine === 'custom' ? `${engine}|${cu.baseUrl}|${cu.model}`
      : engine;
    // 用 JSON 做 key：原文里可能带 |，用分隔符拼会在持久化时切错位置
    return JSON.stringify([head, from || 'auto', to, text]);
  }

  // 返回 { results, note }：note 非空表示首选引擎不可用、换了引擎，调用方可以提示用户
  async function translate(texts, { engine, from, to, settings, noCache }) {
    if (!Array.isArray(texts) || !texts.length) return { results: [], note: '' };
    const res = new Array(texts.length);
    const todo = [];
    texts.forEach((t, i) => {
      const c = noCache ? null : cache.get(cacheKey(engine, from, to, t, settings));
      if (c) res[i] = c; else todo.push(i);
    });
    let note = '';
    if (todo.length) {
      const out = await run(engine, todo.map(i => texts[i]), from, to, settings);
      if (out.engine !== engine) {
        // 带上首选引擎挂掉的原因（被限流 / 超时 / 网关拦截），弹窗里能直接看出为什么换了服务
        note = out.reason ? `${out.reason}，本次改用 ${LABEL[out.engine]}`
          : `${LABEL[engine]}不可用，本次改用 ${LABEL[out.engine]}`;
      }
      todo.forEach((i, j) => {
        const item = out.items[j] || { t: '', l: '' };
        res[i] = item;
        // 空译文不写缓存（否则这条会一直空到缓存被挤掉）；key 用**实际**引擎，
        // 否则降级翻译的结果会被记在首选引擎名下，之后切引擎对比译文其实是同一份
        if (noCache || !item.t) return;
        cache.set(cacheKey(out.engine, from, to, texts[i], settings), item);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      });
    }
    return { results: res, note };
  }

  // 逐个探测真实可用性（绕过缓存与冷却，直接发一次请求），设置页的"检测服务"用
  async function probe(settings) {
    const to = settings.targetLang || 'zh-CN';
    const list = ['google', 'microsoft'];
    if (settings.custom && settings.custom.apiKey && settings.custom.baseUrl && settings.custom.model) list.push('custom');
    const out = [];
    for (const name of list) {
      const t0 = Date.now();
      const meta = {};
      try {
        const items = await invoke(name, ['Hello, this is a connection test.'], 'en', to, settings, meta);
        const t = (items[0] && items[0].t) || '';
        out.push({
          engine: name, ok: !!t, ms: Date.now() - t0, text: t,
          via: name === 'google' ? (meta.via || '') : '',     // 设置页能看出走的是主通道还是备用通道
          error: t ? '' : '返回空译文'
        });
      } catch (e) {
        out.push({
          engine: name, ok: false, ms: Date.now() - t0, text: '',
          via: name === 'google' ? (meta.via || '') : '',
          error: (e && e.message) || String(e)
        });
      }
    }
    return out;
  }

  // 持久化缓存：把短句（字幕、标题、按钮这类）存到 storage.local，
  // 下次同一句就不用再发请求——请求越少越不容易被限流，关掉字幕再打开也不必重翻一遍。
  // 只存 <=200 字符的短文本：既不把整篇文章留在磁盘上，体积也可控。
  const PERSIST_MAX = 1500;
  const PERSIST_TEXT_MAX = 200;
  function snapshot() {
    const out = [];
    for (const [k, v] of cache) {
      if (!v || typeof v.t !== 'string' || !v.t) continue;
      let parts;
      try { parts = JSON.parse(k); } catch (_) { continue; }
      const text = Array.isArray(parts) ? String(parts[3] || '') : '';
      if (text.length > PERSIST_TEXT_MAX) continue;
      out.push([k, v]);
    }
    return out.slice(-PERSIST_MAX);
  }
  function restore(pairs) {
    if (!Array.isArray(pairs)) return;
    for (const p of pairs) {
      if (!Array.isArray(p) || p.length !== 2) continue;
      const [k, v] = p;
      if (typeof k !== 'string' || !v || typeof v.t !== 'string') continue;
      if (cache.size >= CACHE_MAX) break;
      if (!cache.has(k)) cache.set(k, { t: v.t, l: v.l || '' });
    }
  }

  return { translate, probe, snapshot, restore };
})();
