// 设置、语言表等公共逻辑（content / popup / options / background 共用）
// 同一页面可能被多次注入（manifest 两个条目、补注入）：已存在时直接复用，不重复求值
if (!globalThis.BT) globalThis.BT = (() => {
  const LANGS = [
    ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English'], ['ja', '日本語'],
    ['ko', '한국어'], ['fr', 'Français'], ['de', 'Deutsch'], ['es', 'Español'],
    ['ru', 'Русский'], ['pt', 'Português'], ['it', 'Italiano'], ['ar', 'العربية'],
    ['vi', 'Tiếng Việt'], ['th', 'ไทย'], ['id', 'Bahasa Indonesia'], ['tr', 'Türkçe']
  ];
  const ENGINES = [
    ['google', 'Google 翻译'],
    ['microsoft', 'Microsoft 翻译'],
    ['custom', '自定义AI接口']
  ];
  const DEFAULTS = {
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    engine: 'google',
    displayMode: 'dual',          // dual=双语对照 | translation=仅译文 | original=仅原文（网页与字幕共用）
    autoSites: [],
    neverSites: [],
    yt: { enabled: true, order: 'original-first', fontScale: 100, width: 82, bottom: 28 },
    custom: { baseUrl: '', apiKey: '', model: '' }
  };

  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
  const merge = (base, extra) => {
    const out = Array.isArray(base) ? [...base] : { ...base };
    for (const k of Object.keys(extra || {})) {
      out[k] = isObj(base[k]) && isObj(extra[k]) ? merge(base[k], extra[k]) : extra[k];
    }
    return out;
  };

  // "https://user@www.Example.com:8080/a/b"、"*.example.com" -> "example.com"
  // 顺手剥掉 www：用户多半是粘贴浏览器地址栏，裸域名和 www 应该算同一个站
  const cleanDomain = d => {
    let s = String(d == null ? '' : d).trim().toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^[^/@]*@/, '')
      .replace(/[/?#].*$/, '')
      .replace(/:\d+$/, '')
      .replace(/^\*?\./, '')
      .replace(/^www\./, '')
      .replace(/\.+$/, '');
    // 中文域名等 IDN 转成 punycode，否则和 location.hostname（xn--…）永远对不上
    if (s && /[^\x00-\x7f]/.test(s)) {
      try { s = new URL('http://' + s).hostname; } catch (_) {}
    }
    return s;
  };

  const matchSite = (list, host) => {
    const h = String(host || '').trim().toLowerCase();
    if (!h) return false;
    return (list || []).some(d => {
      const n = cleanDomain(d);
      return !!n && (h === n || h.endsWith('.' + n));
    });
  };

  return {
    LANGS, ENGINES, DEFAULTS, cleanDomain, matchSite,
    // 站点规则判定：'auto' 该自动翻译 / 'never' 该停止 / '' 没规则（保持现状）
    siteRule: (settings, host) => {
      const s = settings || {};
      if (matchSite(s.neverSites, host)) return 'never';     // 永不优先
      if (matchSite(s.autoSites, host)) return 'auto';
      return '';
    },
    async get() {
      const { settings } = await browser.storage.local.get('settings');
      const out = merge(DEFAULTS, settings || {});
      // 旧的 DeepSeek / OpenAI 选项已合并成"自定义AI接口"：老用户存下的引擎名回落到 Google，避免下拉框空白
      if (out.engine === 'deepseek' || out.engine === 'openai') out.engine = 'google';
      return out;
    },
    async save(patch) {
      const next = merge(await this.get(), patch);
      await browser.storage.local.set({ settings: next });
      return next;
    },
    base: l => (l || '').split(/[-_]/)[0].toLowerCase(),
    // 从页面地址解析视频 ID（watch / shorts / live / embed）：content / background / popup 共用一份规则
    videoIdFromUrl: u => {
      try {
        const x = new URL(String(u || ''));
        const q = x.searchParams.get('v');
        if (q) return q;
        const m = x.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/);
        return m ? m[1] : '';
      } catch (_) { return ''; }
    }
  };
})();
void 0;   // 让脚本求值结果为 undefined：executeScript 要克隆它，返回 BT 对象（含函数）会注入失败
