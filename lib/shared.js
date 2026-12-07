// 设置、语言表等公共逻辑（content / popup / options / background 共用）
globalThis.BT = (() => {
  const LANGS = [
    ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'], ['en', 'English'], ['ja', '日本語'],
    ['ko', '한국어'], ['fr', 'Français'], ['de', 'Deutsch'], ['es', 'Español'],
    ['ru', 'Русский'], ['pt', 'Português'], ['it', 'Italiano'], ['ar', 'العربية'],
    ['vi', 'Tiếng Việt'], ['th', 'ไทย'], ['id', 'Bahasa Indonesia'], ['tr', 'Türkçe']
  ];
  const ENGINES = [
    ['google', 'Google 翻译'],
    ['microsoft', 'Microsoft 翻译'],
    ['openai', 'OpenAI 兼容 API']
  ];
  const DEFAULTS = {
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    engine: 'google',
    displayMode: 'dual',          // dual=双语对照 | translation=仅译文 | original=仅原文（网页与字幕共用）
    autoSites: [],
    neverSites: [],
    yt: { enabled: true, order: 'original-first', fontScale: 100, width: 82, bottom: 28 },
    openai: { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' }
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
  const cleanDomain = d => String(d == null ? '' : d).trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^[^/@]*@/, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^\*?\./, '')
    .replace(/\.+$/, '');

  return {
    LANGS, ENGINES, DEFAULTS, cleanDomain,
    async get() {
      const { settings } = await browser.storage.local.get('settings');
      return merge(DEFAULTS, settings || {});
    },
    async save(patch) {
      const next = merge(await this.get(), patch);
      await browser.storage.local.set({ settings: next });
      return next;
    },
    base: l => (l || '').split(/[-_]/)[0].toLowerCase(),
    matchSite: (list, host) => {
      const h = String(host || '').trim().toLowerCase();
      if (!h) return false;
      return (list || []).some(d => {
        const n = cleanDomain(d);
        return !!n && (h === n || h.endsWith('.' + n));
      });
    }
  };
})();
