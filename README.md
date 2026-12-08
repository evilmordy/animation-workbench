# 动画工作台

知识向 HTML 动画工作台：整片是一份连续代码。时间轴上可以打参考分割和断点，预览可以播放、暂停和 seek。

动画库是 [anime.js](https://animejs.com/) 4。不使用 GSAP。

## 浏览器

需要 Node.js 22（或至少 20）以及 pnpm。

```bash
pnpm install
pnpm dev
```

浏览器打开 <http://localhost:5173>。

生成走开发服务器。浏览器里的密钥只留在这个开发进程中，不写进页面，也不进 localStorage。在项目根目录建 `.env.local`（已被 git 忽略）可以给默认的 DeepSeek 配置兜底：

```bash
DEEPSEEK_API_KEY=你的密钥
```

也可以在启动前导出环境变量。只有 `DEEPSEEK_API_KEY` 为空时，才会改用 `AWB_VISION_API_KEY`。改完环境变量后需要重新运行 `pnpm dev`。顶栏显示当前模型；还不能调用时显示「未配置模型」。

## 桌面（Ubuntu）

桌面壳是 Tauri 2，Linux 上用 GTK 3 和 WebKitGTK 4.1。除了上面的 Node.js 和 pnpm，还需要 Rust 1.94 或更新（`src-tauri/rust-toolchain.toml` 会让 rustup 使用 1.100.1）以及：

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential file libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
```

```bash
pnpm install
pnpm tauri:dev
```

`pnpm tauri:build` 打的是 `.deb`。浏览器模式 `pnpm dev` 仍然可用。

每个模型配置的地址和名称写在应用数据目录的 `providers.json`，API Key 按配置分开写入系统钥匙串（Secret Service，Ubuntu 上通常是 gnome-keyring）。页面只能看到有没有密钥。删除配置时会一并删掉对应钥匙串条目。旧的 `deepseek-api-key` 或环境变量 `DEEPSEEK_API_KEY` 仍可作为默认 DeepSeek 配置的兜底。本地地址（`localhost`、`127.0.0.1`）可以不填密钥。

项目落在本地文件夹工作区：顶栏「打开工作区」选择目录，读写其中的 `project.json`；「保存 / 另存为」仍用 GTK 对话框选目录，页面不能任意指定路径。对话框不依赖 xdg-desktop-portal。自动备份仍写到本机应用数据目录。

「导出成片」会在工作区写入可离线打开的 `film.html`（内嵌 anime.js，可拖进度）。设置窗口的工作区列表显示类型与大小，可刷新，并可打开已导出的成片。

## 模型

默认是 DeepSeek 的 OpenAI 兼容接口。顶栏点当前模型打开「设置」子窗口，可以新增、切换或删除配置，填写 Base URL 和 API Key，获取模型列表或自己填模型名，并测试连接。

- 预设：`https://api.deepseek.com` / `deepseek-flash`
- 也适用于 OpenRouter、硅基流动、中转站，以及本机的 Ollama 等 OpenAI 兼容服务

Base URL 只接受 `http://` 和 `https://`。末尾的 `/`、重复的 `/v1` 会在保存和请求前整理掉，避免拼出 `//` 或 `/v1/v1`。

浏览器和桌面用同一套整片 `create`、断点 `revise`、片段 `revise-clip` 循环：写完就校验，不过就把具体问题交回模型再改，最多 4 步。请求发往当前选中的配置。失败不覆盖已有代码。

`deepseek-chat` 已于 2026-07-24 停用。当前官方文档的默认模型是 `deepseek-flash`（DeepSeek-V4.1-Flash）。

没有可用模型时，时间轴和已经保存的成片仍可使用，不会把已有代码清掉。

## 怎么用

1. 在右侧写下整片 prompt，设置总时长，点「生成」。模型返回一份连续代码，并可以附带参考分割。
2. 参考分割是时间轴上的浅色标记，用来跳转和审查。可以改名、拖动或删除。没有参考分割也可以正常播放。
3. 断点是你自己打的时间点，不拆代码。双击时间轴，或把播放头移过去再点添加。选中断点后写下修改 prompt，点「修改」。模型会看到整片代码和这个时间点，优先改局部；校验不过会再试，最多 4 步。失败时保留原代码。
4. 片段是时间轴上的一段时间。点「添加片段」会在播放头附近圈一段，也可以在画面轨道上拖拽框选。拖左右边缘可以改起点和终点。选中片段后，播放只走这一段；循环按钮会在这段里反复播放。右侧写下修改 prompt，点「修改片段」。模型改的是这一段的叙事和动画，片段以外保持连贯。校验不过会再试，最多 4 步。失败时保留原代码。
5. 播放、暂停，或拖动播放头。看的是同一部动画。空格键也可以播放和暂停。
6. 总时长默认 12 秒，可以改成 2 到 180 秒。缩短时，超出的片段会被裁进新的时长；短于 0.5 秒的会被去掉。
7. 浏览器刷新后，代码、参考分割、断点、片段、prompt、总时长和选中的风格还在（localStorage）。桌面端会自动写到本机，也可打开工作区文件夹或另存为新文件夹（目录内 `project.json`）。「清空」会删掉当前这份自动保存。旧项目没有片段或风格字段时，打开后按空列表处理。
8. 在断点或片段面板可勾选有 Prompt 的项，点「一并发」按时间顺序排队修改；状态会显示「队列 2/5：断点 …」。整片生成显示「整片生成中」。长思考时会提示已等待秒数；「取消」会作废当前请求并停下队列。
9. 换风格靠加载 Skill，不靠界面里的样式开关。右侧「整片」可以选择已加载的风格，生成、修改断点和修改片段都会带上当前选中的正文。浏览器开发模式读取仓库里的 `skills/`。桌面端同时读取内置 `skills/` 和本机应用数据目录下的 `skills/`，同名目录用本地那份；面板会写出这个路径。每个风格是一个 `skills/<slug>/SKILL.md`。

## 能做什么

- 一份连续动画：一个预览舞台、一条时间轴、一份代码
- 参考分割：展示、跳转、改名、移动、删除
- 断点：添加、移动、删除，并按该时间点修改整片
- 片段：框选一段时间，循环预览，并按这一段重写叙事和动画
- 在 iframe 里用 anime.js 4 预览，播放头 seek 的是同一条时间轴
- 浏览器把项目保存在 localStorage；桌面端以本地文件夹为工作区（`project.json`），可导出离线 `film.html`
- 设置子窗口管理模型与工作区文件；断点/片段 Prompt 可勾选后一并发；生成与队列可取消
- 定稿时检查时间轴覆盖：参考分割与时间字面量需覆盖片长的大部分，否则拒绝写入

## v0 还不能做什么

- 三维，或 three.js
- 导出 MP4 / WebM
- 分镜文档、镜头 DSL
- 多阶段规划（PLAN / SCENE / FILM / EDIT）
- 评测套件、运行门
- 没有密钥时不能向模型生成新代码

## 依赖限制

运行 `pnpm dev` 或 `pnpm build` 前会检查依赖：不允许出现 gsap、GreenSock 或名字里带这些词的包，并且 anime.js 必须是 4.x。这个检查没有放行开关。模型如果返回 GSAP 代码，整片不会写入。

`pnpm check` 会再跑类型检查和本地自检。
