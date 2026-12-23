# Htmlcise

桌面端 **HTML5 科普与教学动画工作台**（仓库 `animation-workbench`）。用 HTML / SVG 与 [anime.js](https://animejs.com/) 4 编写矢量动画，结合工作区本地资料（`@` 引用）、AI 辅助编写多幕代码、TTS 旁白与字幕对齐、交互式预览与编辑，在本机渲染导出 1080p MP4。支持单文件短片和多幕长片（最长 60 分钟），可导出 MP4、离线 `film.html` 和 `.srt` 字幕。动画库**禁止 GSAP**。代理约束见根目录 [`AGENTS.md`](./AGENTS.md)。

当前版本 `1.2.4`。

- 官网：<https://evilmordy.github.io/animation-workbench/>
- 文档（快速上手 / 下载与环境准备 / 模型、TTS 与联网搜索配置）：<https://evilmordy.github.io/animation-workbench/docs.html>
- 下载最新安装包：<https://github.com/evilmordy/animation-workbench/releases/latest>

## v1.2.4 更新

v1.2.4 修复 Linux NVIDIA 显卡上播放约 31 秒后窗口卡死的问题，恢复 `anime.js` 的 `onUpdate` 动态更新，并补上 Windows / macOS 的使用兜底。

- **Linux NVIDIA 卡死修复**：NVIDIA 驱动 + WebKitGTK 的 DMA-BUF 渲染路径会每帧泄漏一个 `anon_inode:sync_file` 文件句柄，桌面默认上限 1024 个时约 31 秒耗尽，WebKit 报「打开的文件过多」，窗口卡死、鼠标无响应，导出 MP4 也会中途卡住。现在 Linux 下默认设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 改走共享内存渲染（用户显式设置该变量时不覆盖，可用 `=0` 恢复），已在 NVIDIA RTX 4060 上实测连播和导出通过。
- **恢复 `onUpdate` 回调**：预览、导出 MP4 和导出的离线 `film.html` 调用 `seek` 时误传了 `muteCallbacks=true`，靠 `onUpdate` 驱动的动态图形和数值一直不动；现已改为不静音回调。
- **跨平台兜底**：Windows 用 winget 安装 `ffmpeg` 后，未重启的程序仍读到旧 `PATH`，现在 `PATH` 里找不到时会依次查找 winget Links、winget 的 `Gyan.FFmpeg*` 包目录、scoop、chocolatey 和 `C:\ffmpeg\bin`；macOS 与 Linux 启动时把可打开文件数软上限提高到 `min(硬上限, 65536)`（macOS 失败时退到 10240）。

## v1.2.3 更新

v1.2.3 紧急修复长动画导出的两个问题：MP4 画面挤在左上角，以及超过 2 分钟的长片运行 / 导出时软件卡死。已在 Linux 桌面版用 135 秒（6 幕、4050 帧）长片实测导出通过。

- **MP4 全幅画面**：修复 WebKit 内核（Linux WebKitGTK / macOS WKWebView）下导出的 MP4 画面挤在左上角、其余区域全黑的问题。光栅化改为 1:1 的 `foreignObject`（1920×1080），再用 CSS `transform:scale(2)` 放大 960×540 舞台，画面铺满整幅 1920×1080。
- **长片导出不再卡死**：限制 MP4 导出并发（最多 2 路渲染、每批 8 帧、每路 1 个 Web Worker、最多 2 帧在途 `ImageBitmap`），每 4 帧让出主线程，并及时释放解码后的图像缓存，超过 2 分钟的长片导出时内存可控、界面可响应。
- **后端不阻塞**：`export_mp4_*` 命令改走 `spawn_blocking`，并由后台线程持续排空 `ffmpeg` 的 stderr（最多保留 64KB），避免长时间编码时异步线程被占满或管道写满导致死锁。
- **动画实例回收**：切换幕和关闭渲染会话时暂停并取消旧的 `anime.js` 实例，避免长时间使用后累积。
- **多幕时长校验**：多幕项目 `project.json` 的总时长上限与前端对齐为 3600 秒（单幕仍为 180 秒），超过 3 分钟的多幕长片可以正常保存和打开。

## v1.2.2 更新

v1.2.2 修复了 v1.2.1 之后在桌面端发现的多幕编辑、稳定性和跨平台问题，并已在 Linux、macOS、Windows 三端的桌面版上完成全链路实测。

- **多幕编辑与配音缓存**：多幕长片的撤销 / 重做按整片生效；按断点 / 片段的局部修改只改目标幕，不再影响其他幕；多幕「复制代码」复制全部幕。配音写入工作区 `.tts-cache/`，重启后自动恢复，不必重新合成。
- **桌面端稳定性**：修复模型管理保存配置时报「无法保存」（`providers.json` 写入被误拒）；修复桌面预览开启「字幕」后底部字幕不显示；原生打开 / 另存为 / 导出对话框改为异步非阻塞并防止重复弹出，避免界面卡死。
- **跨平台修复（Linux / macOS / Windows 实测通过）**：
  - 导出带配音 MP4 的混音改用各版本通用的 `-filter_complex`，片段多时分批混成中间音轨，兼容 `ffmpeg 4.x–9.x`（`ffmpeg 9.x` 已移除旧的 `-filter_complex_script`）。
  - CSP 显式放行 `media-src 'self' data: blob:;`，macOS WKWebView 与 Windows WebView2 上 TTS「试听测试」和预览旁白可正常播放。
  - 桌面端「复制代码」改走系统原生剪贴板，Windows 不再弹出 WebView2 剪贴板授权框。
  - 启动时恢复上次工作区后，左侧文件栏同步刷新，不再显示「未打开工作区」。
  - 桌面端「导出 SRT」直接写入当前工作区的 `subtitles.srt`（未打开工作区时弹出原生保存框），不再落到系统下载目录。
  - 多幕生成兜底收尾时拦截代码为空的未完成幕，不再让半成品进入预览和配音。
  - 1280×800 窗口下「断点 / 片段」页的按钮与状态文字不再重叠。

## 功能

### 成片与时间轴

- **单文件短片**：整片一份连续代码，时长 2–180 秒（手填或 Auto 由模型自定）；时间轴上可打参考分割、断点和片段，按断点 / 片段写 prompt 局部修改，「一并发」按时间顺序排队执行，可取消。
- **预览播放**：播放 / 暂停、拖播放头、逐帧步进、跳片头 / 片尾 / 上一个 / 下一个断点、倍速 0.5× / 1× / 2×、点击时间输入精确位置、时间轴横向缩放等，快捷键见下文。
- **撤销 / 重做**：生成 / 修改可撤销最多 10 步，可重做；顶栏显示「未保存 / 已保存」。
- **复制代码**：把成片代码复制到剪贴板。

### 多幕长片

- 单幕最长 3 分钟（180 秒），多幕最多 **60 幕**、整片最长 **60 分钟**。
- **AI 按幕规划**：模型先调用 `set_script_plan` 提交分幕讲稿 / 字幕，宿主按语速（或每句自带时长）算出唯一的时间表（每幕起止、每句字幕起止）；然后按 `sceneId` 逐幕执行 `run_draft` → `inspect_layout` / `capture_frames` → `commit_draft`，全部幕定稿后写入整片。
- **手动分幕**：左侧「分幕·字幕」面板可「+ 添加幕」、删除幕、点某一幕跳到该幕开头；也可粘贴带 `<!-- step:1 标题 -->` 标记的讲稿自动生成分幕和时间表。

### 独立字幕

- 字幕是独立的时间表（不写进动画代码），最多 **2000** 句；可在「分幕·字幕」面板查看、改文字、删除、点时间跳转，也可导入标准 `.srt`。
- 预览栏的「字幕」按钮可随时显示 / 隐藏底部字幕。

### TTS 配音与字幕对齐

- 模型管理面板的「TTS 模型」页接入任意 OpenAI 兼容语音接口（`POST /v1/audio/speech`），预设 OpenAI TTS、硅基流动 CosyVoice、本地 Kokoro 等，可试听测试，也可停用 TTS 回到无声导出。
- 按字幕逐句合成旁白，量出每句真实语音时长，据此调整字幕和每一幕的起止时间；预览时同步播放配音，改过字幕可「重新配音」。
- 导出 MP4 时把旁白以 AAC 音轨混入视频。

### 联网搜索与网页抓取

- 双层 `web_search`：默认免 Key，先用 DuckDuckGo，失败或无结果时退回 Wikipedia；可选接入 Tavily、博查（Bocha，国内直连）、Brave Search 或自建 SearXNG，配置的源失败时自动退回免 Key 搜索并说明原因。
- `fetch_url` 读取网页正文：只允许 `http` / `https`，连接前和每次重定向都校验解析出的 IP，拦截本机与内网地址；去掉脚本和样式后截断在 12,000 字内。
- 「模型管理 → 联网搜索」页有「允许 AI 主动联网搜索」总开关和「测试搜索」。开启时单次生成最多联网 6 次，返回内容只作为参考资料。

### 三种导出

| 按钮 | 产物 | 说明 |
|---|---|---|
| 导出 MP4 | `film.mp4` | 1920×1080、30fps、H.264（`yuv420p`、`+faststart`）。按幕 / 分块逐帧渲染后由本机 `ffmpeg` 分段编码，再用 `ffmpeg concat` 无损拼接；字幕开关开着时把字幕烧进画面，关掉则导出无字幕版。有进度显示，可中途取消。桌面端写入工作区的 `film.mp4`（未打开工作区时弹保存对话框）；浏览器开发模式下载 `animation.mp4`。 |
| 导出 HTML | `film.html` | 单文件离线播放器，内嵌 anime.js、全部分幕代码和字幕时间表，双击即可带字幕播放，控制条有「字幕」开关。 |
| 导出 SRT | `subtitles.srt` | 标准外挂字幕，方便上传平台挂 CC 字幕或进剪辑软件对轴。有字幕时才显示该按钮。桌面端写入当前工作区的 `subtitles.srt`（未打开工作区时弹保存对话框）。 |

导出 MP4 需要本机安装 `ffmpeg` 并能在 `PATH` 中找到（macOS 从 Finder 启动时还会查找 `/opt/homebrew/bin`、`/usr/local/bin`、`/opt/local/bin`）；缺失时会提示「未找到 ffmpeg，请先安装后重试」并给出当前系统的安装命令。

### 左侧栏（`Ctrl/Cmd+B`）

可折叠，两个标签页：

- **文件**：当前工作区的可读文件列表，可刷新、切换工作区。
- **分幕·字幕**：分幕列表与字幕时间表（见上文）。

### 模型与 Agent

- **多模型接入**：任意 OpenAI 兼容接口。出厂预设 DeepSeek、OpenAI、OpenRouter、硅基流动，也可添加自定义厂商；API Key 存在系统钥匙串。**首次启动不预设激活的模型**，顶栏显示「未配置模型」，需在「模型与厂商」里选好厂商、填 Key 和模型。`Ctrl/Cmd+K` 打开模型快切面板。
- **思考强度**：顶栏「思考: 高」可选 关闭 / 低 / 中 / 高 / 最高 五档（`reasoning_effort`：`off` / `low` / `medium` / `high` / `max`，默认「高」），`Ctrl/Cmd+Shift+T` 循环切换，选择会记住。DeepSeek 主机额外带 `thinking` 开关；其它服务商只带 `reasoning_effort`，被拒绝时自动去掉重试。正式生成不传 `max_tokens`。
- **Agent 工具闭环**：`plan_storyboard`（分镜计划）、`set_script_plan`（多幕讲稿与字幕时间表）、`run_draft`（隔离试跑草稿，不覆盖当前成片）、`inspect_layout`（布局检查）、`capture_frames`（截帧目视检查）、`commit_draft`（把通过校验的草稿定稿），另有 `get_preview_errors`、Skill 读取和 `list_workspace_files` / `read_workspace_file` 读取工作区文件。
- **@ 重要文件**：在 Prompt 里输入 `@` 或点「@ 重要文件」，从工作区文件中挑选并标记为 `@路径`；Agent 会优先读取这些文件，@ 的图片会直接随附给模型。
- **Skills**：风格由 `skills/<slug>/SKILL.md` 提供，在独立的 Skill 管理窗口勾选、新建、导入。

### 工作区

- 工作区是**本地文件夹**：「打开工作区」选目录，读写其中的 `project.json`；保存 / 另存为选目录。自动保存同时写应用数据备份与当前工作区；记住上次工作区，启动可恢复。
- 浏览器开发模式用 localStorage 保存。

## 运行

需要 Node.js 22（或 ≥20）和 pnpm。

```bash
pnpm install
pnpm dev          # 浏览器开发模式 http://localhost:5173
pnpm build        # tsc --noEmit + vite build
pnpm check        # 禁 GSAP、自检、harness/provider 检查、tsc
```

浏览器开发服可用 `.env.local` 里的 `DEEPSEEK_API_KEY`（或空时回退 `AWB_VISION_API_KEY`）兜底 DeepSeek 预设；这两个环境变量只给 DeepSeek 预设用，其它服务商要在设置里填自己的 Key。密钥不进页面、不进 localStorage。

桌面壳是 Tauri 2（Ubuntu：GTK 3 + WebKitGTK 4.1）。另需 Rust 1.94+（`src-tauri/rust-toolchain.toml` 钉 1.100.1）以及：

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential file libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf ffmpeg
pnpm tauri:dev
pnpm tauri:build              # Linux 打 .deb/.rpm/.AppImage；Windows 打 .msi/.exe；macOS 打 .app/.dmg
pnpm tauri:build:deb          # 只打 Linux .deb
cd src-tauri && cargo test --lib
```

## 快捷键

| 快捷键 | 作用 |
|---|---|
| 空格 | 播放 / 暂停 |
| ← / →、, / . | 后退 / 前进 0.1 秒；按住 Shift 为 1 秒 |
| [ / ] | 跳到上一个 / 下一个时间标记（断点 + 参考分割） |
| Home / End | 跳到片头 / 片尾 |
| \ | 预览倍速循环 0.5× / 1× / 2× |
| Alt + ← / → | 选中的断点 / 参考分割微调 0.1 秒；按住 Shift 为 1 秒 |
| Alt + 拖时间轴 | 播放头吸附到最近的断点或参考分割 |
| Ctrl/Cmd + 滚轮 | 时间轴横向缩放 1×～8×；双击标尺复位 |
| Delete / Backspace | 删除选中的断点 / 片段 / 参考 |
| Ctrl/Cmd+D | 复制选中的片段 / 断点，右移 1 秒 |
| Ctrl/Cmd+Z | 撤销 |
| Ctrl/Cmd+Shift+Z、Ctrl/Cmd+Y | 重做 |
| Ctrl/Cmd+S、Ctrl/Cmd+O | 保存 / 打开工作区（桌面） |
| Ctrl/Cmd+B | 展开 / 收起左侧栏 |
| Ctrl/Cmd+K | 打开模型快切面板 |
| Ctrl/Cmd+Shift+T | 循环切换思考强度 |
| Esc | 关闭帮助 / 设置、取消生成、回到整片 |
| ? | 打开 / 关闭快捷键帮助 |

输入框聚焦时快捷键不生效。导出的 `film.html` 支持空格播放 / 暂停、← / → 步进、Home / End 跳片头 / 片尾、`\` 切倍速。

## 目录结构

```
index.html / preview.html / capture.html   工作台、预览、逐帧抓帧页面
src/            前端：界面、时间轴、分幕与字幕、Agent 循环、导出
server/         浏览器开发模式的 Vite 插件：模型请求、工作区、MP4 导出
shared/         前端与桌面端共用的提示词和 Agent 工具定义（JSON）
skills/         内置风格 Skill
scripts/        禁 GSAP 检查与自检脚本
src-tauri/      Tauri 2 桌面端（Rust）：命令、钥匙串、工作区、生成 harness、ffmpeg 导出
```

## 依赖限制

`pnpm dev` / `pnpm build` / `pnpm check` 前会检查：不允许 gsap / GreenSock 等，anime.js 须为 4.x。模型返回 GSAP 不会写入成片。该检查无放行开关。

## 已知限制

- 安装包未做代码签名：首次打开时系统可能拦截，放行方法见下文「安装包校验与未签名提示」。
- 导出 MP4 依赖本机 `ffmpeg`，不随软件打包。
- 导出 MP4 用 Web Worker + OffscreenCanvas 并行渲染，按幕 / 分块最多 4 路并发，并复用静止帧，比此前快约 2.2 倍；本机实测 1 分钟 1080p 成片约 46 秒。
- 无密钥时不能向模型生成新代码，但可以播放、编辑和导出已有成片。

## 安装包校验与未签名提示

每个 Release 附带 `SHA256SUMS.txt`，记录各安装包的 SHA256。下载后在安装包所在目录校验：

```bash
# Linux
sha256sum -c SHA256SUMS.txt --ignore-missing
# macOS
shasum -a 256 -c SHA256SUMS.txt
```

```powershell
# Windows PowerShell：输出的 Hash 应与 SHA256SUMS.txt 中对应文件那一行一致
Get-FileHash .\Htmlcise_*.exe -Algorithm SHA256
```

开源版安装包没有购买代码签名证书，系统会提示来源未知，这不代表文件损坏；先按上面的方法核对 SHA256，再放行：

- **Windows SmartScreen**：弹出「Windows 已保护你的电脑」时，点「更多信息」，再点「仍要运行」。
- **Ubuntu / Debian**：推荐优先安装 `.deb`。`.AppImage` 需要 `libfuse2`（24.04 为 `libfuse2t64`），系统默认没装时双击可能没有反应，可先执行 `sudo apt install libfuse2`。
- **macOS Gatekeeper**：先把 `Htmlcise.app` 拖进「应用程序」，在「应用程序」里右键点击 Htmlcise →「打开」；或在终端执行 `xattr -cr /Applications/Htmlcise.app`；或首次打开被拦后，到「系统设置 → 隐私与安全性」点「仍要打开」。

## 消耗统计与新版本提醒

- 每次生成、修改或队列执行结束后，状态栏下方显示本次的耗时、模型调用次数和 tokens（输入 / 输出，服务商返回缓存命中时一并显示）；鼠标悬停可看本次会话累计。生成失败或取消时也会统计已经发生的调用。
- 顶栏品牌旁显示当前版本号，点击可手动检查更新。启动时会查询一次 GitHub 最新 Release（结果缓存 12 小时），发现更高版本时显示「新版本 vX.Y.Z」，点击用系统浏览器打开发布页；离线或请求失败时不提示。

