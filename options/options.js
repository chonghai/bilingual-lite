(async () => {
  const $ = id => document.getElementById(id);
  const fill = (sel, list) => list.forEach(([v, n]) => { const o = document.createElement('option'); o.value = v; o.textContent = n; sel.appendChild(o); });
  // 支持 "example.com" / "*.example.com" / "https://example.com/path"，统一成裸域名
  const lines = t => t.split(/[\s,;]+/).map(BT.cleanDomain).filter(Boolean);

  let s = await BT.get();
  fill($('engine'), BT.ENGINES);
  fill($('sourceLang'), [['auto', '自动检测'], ...BT.LANGS]);
  fill($('targetLang'), BT.LANGS);

  // skipFocused: 其他地方改了设置时，不要把用户正在编辑/还没失焦的输入冲掉
  const load = (skipFocused) => {
    const set = (el, v) => {
      if (skipFocused && el === document.activeElement) return;
      if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
    };
    set($('engine'), s.engine);
    set($('oaBase'), s.openai.baseUrl); set($('oaKey'), s.openai.apiKey); set($('oaModel'), s.openai.model);
    set($('sourceLang'), s.sourceLang); set($('targetLang'), s.targetLang);
    set($('displayMode'), s.displayMode);
    set($('autoSites'), s.autoSites.join('\n')); set($('neverSites'), s.neverSites.join('\n'));
    set($('ytEnabled'), s.yt.enabled); set($('ytOrder'), s.yt.order);
    set($('ytScale'), s.yt.fontScale); $('ytScaleVal').textContent = s.yt.fontScale + '%';
    set($('ytWidth'), s.yt.width); $('ytWidthVal').textContent = s.yt.width + '%';
    set($('ytBottom'), s.yt.bottom); $('ytBottomVal').textContent = s.yt.bottom + ' px';
  };
  load();

  let timer;
  const flash = () => { $('saved').classList.add('show'); clearTimeout(timer); timer = setTimeout(() => $('saved').classList.remove('show'), 1200); };
  const save = async patch => { s = await BT.save(patch); flash(); };

  $('engine').onchange = e => save({ engine: e.target.value });
  $('oaBase').onchange = e => {
    let v = e.target.value.trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//i.test(v)) v = 'https://' + v;      // 只写域名时自动补协议
    e.target.value = v;
    save({ openai: { baseUrl: v } });
  };
  $('oaKey').onchange = e => save({ openai: { apiKey: e.target.value.trim() } });
  $('oaModel').onchange = e => save({ openai: { model: e.target.value.trim() } });
  $('sourceLang').onchange = e => save({ sourceLang: e.target.value });
  $('targetLang').onchange = e => save({ targetLang: e.target.value });
  $('displayMode').onchange = e => save({ displayMode: e.target.value });
  $('autoSites').onchange = e => save({ autoSites: lines(e.target.value) });
  $('neverSites').onchange = e => save({ neverSites: lines(e.target.value) });
  $('ytEnabled').onchange = e => save({ yt: { enabled: e.target.checked } });
  $('ytOrder').onchange = e => save({ yt: { order: e.target.value } });
  // 滑块：拖动时立即预览（防抖写入），松手再落一次盘
  let rangeTimer;
  const bindRange = (id, key, unit) => {
    $(id).oninput = e => {
      $(id + 'Val').textContent = e.target.value + unit;
      clearTimeout(rangeTimer);
      const v = Number(e.target.value);
      rangeTimer = setTimeout(() => save({ yt: { [key]: v } }), 120);
    };
    $(id).onchange = e => { clearTimeout(rangeTimer); save({ yt: { [key]: Number(e.target.value) } }); };
  };
  bindRange('ytScale', 'fontScale', '%');
  bindRange('ytWidth', 'width', '%');
  bindRange('ytBottom', 'bottom', ' px');

  // 其他页面（如弹窗）改了设置时同步刷新，但不覆盖正在编辑的控件
  browser.storage.onChanged.addListener(async (ch, area) => {
    if (area === 'local' && ch.settings) { s = await BT.get(); load(true); }
  });

  // 逐个真实请求一次，直接告诉用户哪家在本机网络下能用
  const NAME = { google: 'Google', microsoft: 'Microsoft', openai: 'OpenAI 兼容接口' };
  $('probe').onclick = async () => {
    const out = $('probeOut');
    $('probe').disabled = true;
    out.textContent = '正在检测…';
    try {
      const r = await browser.runtime.sendMessage({ type: 'probe' });
      if (!r || !r.ok) { out.textContent = '检测失败：' + ((r && r.error) || '后台无响应'); return; }
      out.innerHTML = '';
      const VIA = { html: '批量通道', gtx: '备用通道 gtx' };
      r.items.forEach(it => {
        const line = document.createElement('div');
        line.className = 'probe ' + (it.ok ? 'ok' : 'bad');
        const via = it.via ? `（${VIA[it.via] || it.via}）` : '';
        line.textContent = `${it.ok ? '✓' : '✗'} ${NAME[it.engine] || it.engine} · ${it.ms}ms · ` +
          (it.ok ? '正常' + via : it.error);
        out.appendChild(line);
      });
    } catch (e) {
      out.textContent = '检测失败：' + e.message;
    } finally {
      $('probe').disabled = false;
    }
  };
})();
