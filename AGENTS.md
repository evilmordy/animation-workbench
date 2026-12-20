# AGENTS.md — animation-workbench

给改这个仓库的代理看。人看 README；这里只写硬约束。

## 禁止

- **禁止 GSAP**（含 gsap / GreenSock / TweenMax / TweenLite / ScrollTrigger 及同类）。`scripts/check-no-gsap.mjs` 无放行开关，不要削弱、绕过或删掉。
- 模型返回的 GSAP 代码不得写入成片。
- 不要新增大文件空话框架、无调用方的脚手架、为「以后可能用」而加的抽象。
- 不要人为卡住模型输出或上下文：正式生成**不要**传 `max_tokens` / 人为输出上限；不要把可用上下文砍成虚假的小窗口。

## 模型请求

- **正式生成**（整片 / 断点 / 片段）：`thinking` enabled，`reasoning_effort` 跟随顶栏「思考强度」档位（`off` / `low` / `medium` / `high` / `max`，默认 `high`；`off` 时发 `thinking: disabled`），**不传** `max_tokens`（输出上限走接口默认）。
- **连通性探测**：可关思考，并可带很小的 `max_tokens`，避免一次 ping 跑很久。
- 改动最小优雅：能修一行不改十行；不重写 harness 来「顺便」加限制。

## 项目形态

- 工作区是**本地文件夹**，不是单文件：读写其中的 `project.json`。
- 可导出可离线打开的 `film.html`（内嵌 anime.js，可拖进度）。
- 动画库是 **anime.js 4**。

## 改代码时

- TypeScript 检查与现有 `pnpm check` / harness / provider 检查要绿。
- 桌面端 Rust 与前端定稿校验应对齐，不要只改一边放宽。
- 不要为了跑通测试去改产品行为；系统依赖缺失时记下缺什么，优先保证逻辑单测可编可跑。

## 定稿语法校验

- **前端 / Vite 插件路径**：`finalizeModelCode` 在静态结构检查之外还会用 `new Function` 做引擎解析；失败以「无法解析：…」走 harness 观察回灌，不会静默写入。
- **桌面 Rust 路径**：`finalize_code` 与前端静态检查对齐（禁库、旧 anime、括号结构、`root`），**不**引入 `oxc_parser` 等完整 JS 解析器（依赖过重）。引擎级语法靠前端二次 `finalizeModelCode`：写回前再验一次，失败只报错、保留原代码，不落盘。
- 不要为了桌面端语法检查拉进巨大 JS 运行时；结构检查继续双端对齐即可。

