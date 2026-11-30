# 动画工作台

知识向 HTML 动画工作台的 v0：界面是一条时间轴。在时间轴上打断点，每一段用自己的 prompt 生成或重做，预览可以播放、暂停和 seek。

动画库是 [anime.js](https://animejs.com/) 4。不使用 GSAP。

## 安装和运行

需要 Node.js 22（或至少 20）以及 pnpm。

```bash
pnpm install
pnpm dev
```

浏览器打开 <http://localhost:5173>。

## 配置 API 密钥

生成走开发服务器里的接口，密钥不会写进页面。在项目根目录建 `.env.local`（已被 git 忽略）：

```bash
DEEPSEEK_API_KEY=你的密钥
```

也可以在启动前导出环境变量。只有 `DEEPSEEK_API_KEY` 为空时，才会改用 `AWB_VISION_API_KEY`。

改完密钥后需要重新运行 `pnpm dev`。

接口是 DeepSeek 的 OpenAI 兼容 API：

- base URL：`https://api.deepseek.com`
- 模型：`deepseek-flash`

`deepseek-chat` 已于 2026-07-24 停用。当前官方文档的默认模型是 `deepseek-flash`（DeepSeek-V4.1-Flash），所以 v0 用这个，而不是已停用的名字。

没有密钥时，页面会直接说明缺什么，时间轴和已经保存的段落仍可使用，不会把已有代码清掉。

## 怎么用

1. 开场断点固定在 `0:00`。把播放头移到后面，点「在播放头添加断点」，或双击时间轴。
2. 选中一个断点，写下从这里到下一个断点（最后一段则到片尾）要发生什么。
3. 点「生成这一段」。已经有代码时，按钮变成「重做这一段」。
4. 播放、暂停，或拖动播放头 seek。空格键也可以播放和暂停。
5. 拖动断点可以改它的时间。开场断点不能移动，也不能删除。
6. 总时长默认 12 秒，可以改成 2 到 180 秒。
7. 刷新页面后，断点、prompt、每段代码和总时长还在（存在这个浏览器的 localStorage）。「清空项目」会删掉它们。

生成时，模型只看到当前段的 prompt（以及相邻段的 prompt，仅作衔接），看不到其他段的代码。返回的代码只写入当前段的预览层。

## v0 能做什么

- 时间轴：播放头、播放 / 暂停、seek、可设置总时长
- 断点：添加、移动、删除、选中，并编辑这一段的 prompt
- 按段调用 DeepSeek，只生成或重做选中的那一段
- 在 iframe 里用 anime.js 4 预览整段 HTML / CSS / JS 动画
- 把项目保存在 localStorage，也可以清空

## v0 还不能做什么

- 三维，或 three.js
- 导出 MP4 / WebM
- 分镜文档、镜头 DSL
- 多阶段 ReAct（PLAN / SCENE / FILM / EDIT）
- 评测套件、运行门、精确编辑队列
- 没有密钥时不能向模型生成新代码

## 依赖限制

运行 `pnpm dev` 或 `pnpm build` 前会检查依赖：不允许出现 gsap、GreenSock 或名字里带这些词的包，并且 anime.js 必须是 4.x。这个检查没有放行开关。模型如果返回 GSAP 代码，这一段不会写入。

`pnpm check` 会再跑类型检查和本地自检。
