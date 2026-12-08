# 动画工作台

知识向 HTML 动画工作台：整片一份连续代码，时间轴上打参考分割、断点和片段。预览可播放、暂停、seek。动画库是 [anime.js](https://animejs.com/) 4，**禁止 GSAP**。代理约束见根目录 [`AGENTS.md`](./AGENTS.md)。

## 运行

需要 Node.js 22（或 ≥20）和 pnpm。

```bash
pnpm install
pnpm dev          # 浏览器 http://localhost:5173
pnpm check        # 禁 GSAP、harness/provider 自检、tsc
```

浏览器开发服可用 `.env.local` 里的 `DEEPSEEK_API_KEY`（或空时回退 `AWB_VISION_API_KEY`）兜底默认 DeepSeek；密钥不进页面、不进 localStorage。

桌面壳是 Tauri 2（Ubuntu：GTK 3 + WebKitGTK 4.1）。另需 Rust 1.94+（`src-tauri/rust-toolchain.toml` 钉 1.100.1）以及：

```bash
sudo apt install libwebkit2gtk-4.1-dev build-essential file libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
pnpm tauri:dev
pnpm tauri:build   # .deb
cd src-tauri && cargo test
```

## 工作区与设置

- **本地文件夹工作区**（不是单文件）：「打开工作区」选目录，读写其中的 `project.json`；保存 / 另存为选目录。自动保存同时写应用数据备份与当前工作区。记住上次工作区，启动可恢复；顶栏显示工作区名。
- **导出成片**：写入工作区可离线打开的 `film.html`（内嵌 anime.js，可拖进度）。
- **设置子窗口**（顶栏当前模型）：服务商、Base URL、API Key（系统钥匙串）、模型列表与测连接；工作区文件列表可刷新、导入（≤4MB，不覆盖 `project.json` / `film.html`）、打开成片或文件夹。
- 浏览器仍用 localStorage；桌面端对话框不依赖 xdg-desktop-portal。

## 模型与生成

默认 DeepSeek OpenAI 兼容接口（`deepseek-flash`）。浏览器与桌面共用整片 `create`、断点 `revise`、片段 `revise-clip`：写完校验，不过交回模型再改，最多 4 步；失败不覆盖已有代码。正式生成开思考、`reasoning_effort=max`，不传 `max_tokens`。连通探测可关思考。无模型时仍可播已有成片。

## 怎么用（短）

1. 右侧整片 prompt →「生成」；可选参考分割。
2. 双击时间轴打断点，或添加 / 框选片段；写 prompt 后「修改」或「修改片段」。
3. 断点/片段面板勾选有 Prompt 的项 →「一并发」按时间顺序排队；可「取消」。状态显示队列进度与等待秒数。
4. 播放、暂停、拖播放头（空格亦可；按住 Alt 拖时间轴可吸附到断点/参考分割）；时长 2–180 秒。暂停时逐帧步进：播放键两侧的 ◀| / |▶ 按钮，或 ← / →、, / .（默认 0.1 秒，按住 Shift 为 1 秒）；播放中步进会先暂停；在刻度/参考行点击或拖动定位播放头、在画面轨单击定位播放头，也会先暂停。[ / ] 跳到上一个 / 下一个时间标记（断点与参考分割合在一起按时间排）：落到断点会选中断点模式和该项，落到参考分割只定位并轻选中；没有标记或已到头则不动，播放中跳转会先暂停。预览倍速：|▶ 右侧的小按钮（显示当前倍速，如 `1×`）或 `\` 键循环切换 0.5× → 1× → 2×，默认 1×，只影响工作台预览播放，不影响步进、跳标记和导出的 film.html。文本框或设置窗聚焦时快捷键不生效。点过预览画面后快捷键也照常可用：预览 iframe 不接收点击（`pointer-events: none`）也不进 Tab 序列（`tabindex="-1"`），焦点留在工作台。按 `?`（Shift+/）或点顶栏「?」打开快捷键帮助浮层，列出上述快捷键以及撤销 / 重做、保存 / 打开、Delete、Esc 等；再按 `?`、`Esc` 或点面板外关闭，输入框里打 `?` 或设置窗开着时不会弹出。
5. 风格靠 `skills/<slug>/SKILL.md`；桌面可读内置与本机应用数据目录下的 skills。

## 已有能力

- 连续成片 + 参考分割 / 断点 / 片段
- 时间轴硬校验与差片夹具（`pnpm check` 覆盖）；缺 timeline、单段铺满、长片参考过稀等会拒写入
- 片段改写的窗外时间点守恒；离线 `film.html`；取消生成；记住工作区
- 设置子窗口；Prompt 一并发

## 本周已落地（12/7–12/13）

- 打开 / 保存 / 另存为 / 导出的对话框改异步，不再在 GTK 主线程卡死崩溃
- 本地文件夹作为工作区（读写其中 `project.json`）；记住上次工作区，启动可恢复
- 设置子窗口：服务商、Base URL、API Key、模型列表、测试连接
- 断点 / 片段 Prompt 可勾选一并发，按时间顺序排队；可取消
- 成片硬校验与差片夹具；片段改写的窗外时间点守恒
- 离线 `film.html`（内嵌 anime.js）
- `pnpm check` 与 `cargo test` 均通过
- 顶栏「未保存 / 已保存」提示；生成 / 修改 / 一并发可撤销最多 10 步（按钮或 Ctrl+Z）；撤销后可重做（旁边「重做」按钮或 Ctrl+Shift+Z / Ctrl+Y），撤销后又有新的生成 / 修改会清空重做；有「未保存」改动时关闭 / 刷新页面前提示；标签页标题显示「工作区名 · 动画工作台」，没有工作区时为「动画工作台」
- 预览逐帧步进：播放键两侧 ◀| / |▶，或 ← / →、, / .（0.1 秒，Shift 1 秒）；播放中步进先暂停
- [ / ] 跳到上一个 / 下一个时间标记（断点 + 参考分割，按时间排序）；落断点选中断点模式，落参考分割仅定位
- 预览倍速 0.5× / 1× / 2×（播放键旁小按钮或 `\` 循环切换，默认 1×）；Home / End 跳到开头 / 结尾，播放中会先暂停
- 按住 Alt 在时间轴刻度/参考行点击或拖动播放头，吸附到最近的断点或参考分割（阈值取 400ms 与整片时长 1% 中的较大者，超出不吸附）
- 快捷键帮助浮层：`?` 或顶栏「?」打开，再按 `?` / `Esc` / 点遮罩关闭
- 复制成片代码：操作区「重做」旁的「复制代码」按钮把 `project.code` 写入剪贴板（`navigator.clipboard.writeText`，失败降级为临时 textarea 选中 copy）；没有成片代码时提示「还没有成片代码」，成功提示「已复制成片代码」
- Backspace 与 Delete 一样删除选中的片段 / 断点 / 参考；输入框、按钮等 `blocksShortcut` 目标里不抢

## 还没有

三维 / three.js、导出 MP4/WebM、分镜 DSL、多阶段规划、评测套件。无密钥时不能向模型生成新代码。

## 依赖限制

`pnpm dev` / `pnpm build` / `pnpm check` 前会检查：不允许 gsap / GreenSock 等，anime.js 须为 4.x。模型返回 GSAP 不会写入成片。该检查无放行开关。
