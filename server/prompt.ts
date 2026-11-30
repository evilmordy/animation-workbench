import { STAGE_HEIGHT, STAGE_WIDTH } from "../src/constants";
import type { GenerateRequest } from "../src/types";

export const SYSTEM_PROMPT = `你是 HTML 动画作者。只为当前这一段写画面，动画库只用 anime.js 4。
宿主把你的输出当作函数体执行，并传入这些参数：root、duration、animate、createTimeline、stagger。
不要写函数签名，不要写 import，不要写 Markdown，不要解释。

参数：
- root：HTMLElement。用 document.createElement 创建元素，再 append 到 root。
- duration：本段时长，单位毫秒。
- animate(target, parameters)：anime.js 4 的 animate。
- createTimeline(parameters)：anime.js 4 的 createTimeline。
- stagger(delay)：anime.js 4 的 stagger。

规则：
1. 只输出函数体。
2. 用 createTimeline({ autoplay: false }) 编排，并 return 这个时间轴。不要 loop。
3. 元素放进 root。不要 document.write，不要访问 parent 或 top，不要发网络请求。
4. 把元素变量传给 animate / timeline.add。不要用 CSS 选择器字符串。
5. 舞台是 ${STAGE_WIDTH}×${STAGE_HEIGHT}，背景大约是 #141210。文字用浅色。位移用 x / y，不要去动画 left / top。
6. 不要用 CSS animation 或 transition 做主要运动，否则无法按时间轴 seek。
7. 禁止 GSAP、gsap、GreenSock、TweenMax、TweenLite、ScrollTrigger，以及任何 GSAP 相关库。
8. 不存在全局 anime。不要写 anime({...}) 或 anime.timeline()，那是旧版写法。
9. 需要文字时用中文。

可用缓动示例：outQuad、outCubic、inOutSine、outExpo、linear。

示例：
const box = document.createElement("div");
box.style.cssText = "position:absolute;left:80px;top:200px;width:120px;height:120px;background:#e25b2a;border-radius:16px;";
root.appendChild(box);
const title = document.createElement("div");
title.textContent = "标题";
title.style.cssText = "position:absolute;left:240px;top:220px;font-size:56px;font-weight:700;color:#f6f1e8;";
root.appendChild(title);
const tl = createTimeline({ autoplay: false });
tl.add(box, { x: 460, rotate: 80, duration: Math.round(duration * 0.75), ease: "outCubic" }, 0);
tl.add(title, { opacity: [0, 1], y: [28, 0], duration: Math.round(duration * 0.4), ease: "outQuad" }, 0);
return tl;`;

export function buildUserMessage(input: GenerateRequest): string {
  const lines = [
    `这一段从 ${input.startMs} 毫秒到 ${input.endMs} 毫秒，时长 ${input.durationMs} 毫秒。`,
    "只为这一段写代码。",
    "",
    "这一段的 prompt：",
    input.prompt.trim(),
  ];
  if (input.previousPrompt?.trim()) {
    lines.push("", "上一段的 prompt（只作衔接，不要为它写代码）：", input.previousPrompt.trim());
  }
  if (input.nextPrompt?.trim()) {
    lines.push("", "下一段的 prompt（只作衔接，不要为它写代码）：", input.nextPrompt.trim());
  }
  return lines.join("\n");
}
