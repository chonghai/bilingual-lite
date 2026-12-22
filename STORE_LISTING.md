# AMO 上架资料（双语翻译 Lite v0.3.0）

> 直接复制粘贴用。方括号 `[...]` 是需要你确认或替换的地方。

## 1. 基本信息

| 字段 | 填写内容 |
|---|---|
| Name（中文） | 双语翻译 Lite |
| Name（en-US） | Bilingual Lite |
| Add-on URL | `bilingual-lite`（建议；被占用就换 `bilingual-lite-firefox`） |
| Summary（中文，≤250） | 一键把网页变成原文 + 译文对照，YouTube 视频也能显示双语字幕。支持 Google / Microsoft 免费翻译，也可填入自己的 AI 接口（API 地址 / Key / 模型名）。三种显示模式随时切换：双语对照、仅译文、仅原文。 |
| Summary（en-US，≤250） | Turn any page into a bilingual read, and get dual-language subtitles on YouTube. Uses Google / Microsoft free translation or your own AI endpoint (API URL, key, model). Three display modes: side by side, translation only, original only. |
| Experimental | **不勾选**（功能已稳定，勾选会降低商店曝光） |
| 付费 / 非免费服务 | **不需要**（免费使用；自定义 AI 接口是可选的自带 Key，不是购买本扩展） |
| 分类（Firefox） | Language Support（语言支持）+ Productivity（效率） |
| 分类（Android） | **留空**。YouTube 字幕依赖桌面播放器 DOM，未在 Firefox for Android 验证；乱选分类会带来差评 |
| 支持邮箱 | [chonghai@gmail.com]（与 manifest 里的 gecko id 一致，确认可收信） |
| 支持网站 | [你的 GitHub 仓库地址] 或留空 |
| License | MIT（需在仓库放 `LICENSE`，见第 5 节） |
| 隐私政策 | 必填（扩展会把页面文本发到翻译服务），见第 6 节 |

## 2. Description（中文，直接粘贴）

双语翻译 Lite —— 网页和 YouTube 的双语对照，不打断阅读。

【网页翻译】
• 段落级懒翻译：滚动到哪翻到哪，长文章不卡。
• 原文保留，译文紧跟在后，排版跟原页面走，不套一层阅读器。
• 三种显示模式：双语对照 / 仅译文 / 仅原文。切换即时生效，不用重新翻译。
• 域名规则：可设置"总是翻译"和"永不翻译"的网站。

【YouTube 双语字幕】
• 自动抓取视频字幕轨并翻译，原文在上、译文在下，共用一块底板。
• 字幕字号、底板宽度（占画面宽度百分比）、距底部距离都可调，拖动即时生效。
• 开启双语时盖住原生字幕；关掉后原生字幕仍归 YouTube 的 C 键管。
• 快捷键 D 开关双语字幕；网页翻译是 Alt+A（可在 Firefox 扩展快捷键里改）。

【翻译服务】
• Google / Microsoft 免密钥开箱可用。
• 也可接「自定义AI接口」：填完整接口地址（含 /chat/completions）、API Key、模型名（OpenAI 兼容协议，DeepSeek 等均可），字幕译文质量更好。
• 设置页有"检测各服务"，一眼看出当前网络下哪家能通。

【不做的事】
• 不注入悬浮球、不弹广告、不改页面布局（只多出译文）。
• 无账号、无统计上报、无用户画像。

使用方式：
1. 任意网页点工具栏图标 → 翻译网页（或按 Alt+A）。
2. YouTube 视频（需有字幕）按 D，或点播放器控制栏里的字幕按钮。

## 3. Description（English，直接粘贴）

Bilingual Lite — read pages and watch YouTube with the original text and its translation together.

WEB PAGES
• Lazy, paragraph-level translation: it translates what you scroll to, so long articles stay smooth.
• Keeps the original in place and puts the translation right after it — no reader mode, no layout rewrite.
• Three display modes: dual, translation only, original only. Switching is instant, no re-translation.
• Per-site rules: always translate / never translate.

YOUTUBE SUBTITLES
• Fetches the video's caption track and translates it, showing original and translation in one caption box.
• Font size, box width (percent of the video), and distance from the bottom are adjustable, live.
• While bilingual subtitles are on, they cover the native captions; turn them off and native captions are back under YouTube's own C key.
• Press D to toggle bilingual subtitles. Alt+A for page translation (remappable in Firefox's extension shortcuts).

TRANSLATION SERVICES
• Google and Microsoft work out of the box with no key.
• Or connect a custom AI endpoint: API URL, API key and model name (OpenAI-compatible, e.g. DeepSeek).
• A built-in "test services" button shows which provider is reachable on your network.

WHAT IT DOESN'T DO
• No floating ball, no ads, no layout changes beyond the added translations.
• No account, no telemetry, no profiling.

How to use:
1. Open any page, click the toolbar icon → Translate (or press Alt+A).
2. On a YouTube video with captions, press D or click the subtitle button in the player controls.

## 4. Notes for Reviewers（英文，直接粘贴）

What this add-on does
- Translates web page text and YouTube captions into the user's target language, showing original and translation together.

Permissions
- `storage`: save user settings (languages, engine, display mode, subtitle style, per-site rules) locally.
- `activeTab` + `scripting`: when the popup reports no content script (e.g. after an update), inject the same bundled content script into the current tab so the translate button still works.
- `<all_urls>` host permission + a content script on every page: this is a translation tool, so it must be able to run on whichever page the user chooses to translate. The content script only reads/rewrites text after the user activates translation (toolbar button, Alt+A, or a site in the user's "always translate" list). No network request is made on page load.
- YouTube-only scripts (`content/youtube.js`, `content/page-hook.js`): read the player's caption track list and download the caption file in order to translate it. `page-hook.js` runs in the MAIN world because it needs the page's `movie_player` object; it contains no remote code.

Network requests
- Page/subtitle text is sent only to the translation provider the user selected: Google (`translate-pa.googleapis.com`, `translate.googleapis.com`, `translate.google.com`), Microsoft (`edge.microsoft.com`), or the custom AI endpoint URL the user enters.
- These are the same public web endpoints used by browser built-in translation; no credentials or accounts are required and no Mozilla data is involved. There is no backend server operated by the developer.
- No analytics, no telemetry, no ads, no remotely hosted code. All JavaScript is bundled in the package.

How to test (no account or credentials needed)
1. Install, open any article page, click the toolbar icon → "翻译网页" (Translate), or press Alt+A. The page should show translated paragraphs under the originals.
2. In the popup, switch display modes between 双语对照 / 仅译文 / 仅原文 — the page updates instantly.
3. Open any YouTube video that has captions, press D (or click the subtitle button at the left of the player controls). Dual-language subtitles should appear.
4. Press C: YouTube's own captions toggle independently of this add-on's subtitles.
5. Options page → "检测各服务" (Test services) shows per-provider reachability, which helps confirm the network path in the review environment.

If a translation provider is unreachable from your network, the add-on reports the specific error per provider and falls back to the other one; page translation itself still works with whichever provider is reachable.

## 5. License（MIT，仓库放 LICENSE 文件）

提交时在 AMO 选择 "MIT License"。仓库根目录需有 `LICENSE`（已生成，版权人写的是 chonghai，自行改）。

## 6. 隐私政策

必填。`privacy.html` 已生成（中英双语、可离线打开），三种托管方式任选：

1. GitHub Pages：把 `privacy.html` 放到仓库 `docs/` 或 `gh-pages`，链接形如 `https://<用户名>.github.io/bilingual-lite/privacy.html`。
2. Gist：新建公开 Gist，粘贴内容，用 `https://gist.githubusercontent.com/.../raw/privacy.html`（渲染为纯文本，能用但不美观）。
3. AMO 内置托管：直接在隐私政策字段里粘贴正文。

拿到链接后填到 AMO 的 Privacy policy 字段，并勾选"会传输数据"。

## 7. 提交前必须确认的 5 件事

1. **gecko id 是 `chonghai@gmail.com`**。能用，但建议改成 `bilingual-lite@chonghai.dev` 这类稳定 ID——上架后改 ID 等于新扩展，必须趁现在改。
2. **Google 端点带的是 Chrome 内置公开 key**（`translate-pa.googleapis.com` + `X-Goog-API-Key`）。这是最大的审核风险点：可能被认定为"使用第三方未授权接口"。若被拒，退路是把默认引擎改成 Microsoft，Google 作为可选项。
3. **图标只有 SVG**（48/96）。商店卡片建议补一张 128×128 PNG，在 `manifest.json` 的 `icons` 里加 `"128"`。
4. **`<all_urls>` + 全站内容脚本**是审核必问项，第 4 节已写明理由，提交时不要删。
5. **Support email 必须能收信**，AMO 的审核结果和用户反馈都走这个地址。
