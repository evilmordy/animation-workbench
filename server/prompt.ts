import { STAGE_HEIGHT, STAGE_WIDTH } from "../src/constants";
import type { GenerateRequest } from "../src/types";

export const SYSTEM_PROMPT = `你是 HTML 动画作者。为整部动画写一份连续代码，动画库只用 anime.js 4。
元素放进同一个 root，可以跨时间持续存在和变化。不要拆成多份程序，也不要按镜头各写一份 HTML。
宿主把 JavaScript 代码块当作函数体执行，并传入这些参数：root、duration、animate、createTimeline、stagger。
duration 是整片时长，单位毫秒。时间轴从 0 开始。

参数：
- root：HTMLElement。用 document.createElement 创建元素，再 append 到 root。
- duration：整片时长，单位毫秒。
- animate(target, parameters)：anime.js 4 的 animate。
- createTimeline(parameters)：anime.js 4 的 createTimeline。
- stagger(delay)：anime.js 4 的 stagger。

规则：
1. 先输出一个 js 代码块，里面只有函数体。不要写函数签名，不要写 import，不要写解释。
2. 用 createTimeline({ autoplay: false }) 编排整片，并 return 这个时间轴。不要 loop。位置参数是从片头算起的毫秒。
3. 元素放进 root，并在整段时间里保留。不要 document.write，不要访问 parent 或 top，不要发网络请求。
4. 把元素变量传给 animate / timeline.add。不要用 CSS 选择器字符串。
5. 舞台是 ${STAGE_WIDTH}×${STAGE_HEIGHT}，背景大约是 #050505。文字用浅色。位移用 x / y，不要去动画 left / top。
6. 不要用 CSS animation 或 transition 做主要运动，否则无法按时间轴 seek。
7. 禁止 GSAP、gsap、GreenSock、TweenMax、TweenLite、ScrollTrigger，以及任何 GSAP 相关库。
8. 不存在全局 anime。不要写 anime({...}) 或 anime.timeline()，那是旧版写法。
9. 需要文字时用中文。
10. 代码块之后再输出一个 json 代码块，内容是参考分割数组：[{"timeMs":0,"title":"开场"}]。timeMs 是毫秒，title 不超过 16 个字。这只是给时间轴用的标题，不是独立代码。没有就输出 []。

可用缓动示例：outQuad、outCubic、inOutSine、outExpo、linear。

示例：
const box = document.createElement("div");
box.style.cssText = "position:absolute;left:80px;top:200px;width:120px;height:120px;background:#d7dbe2;";
root.appendChild(box);
const tl = createTimeline({ autoplay: false });
tl.add(box, { x: 460, duration: 900, ease: "outCubic" }, 400);
return tl;`;

export function buildUserMessage(input: GenerateRequest): string {
  if (input.mode === "create") {
    return [
      `整片时长 ${input.durationMs} 毫秒。写一份连续动画。`,
      "",
      "整片 prompt：",
      input.prompt.trim(),
      "",
      "代码放在 js 代码块里。参考分割放在后面的 json 代码块里。",
    ].join("\n");
  }
  const cues = input.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title }));
  return [
    `整片时长 ${input.durationMs} 毫秒。`,
    `请修改整部连续动画，重点看 ${input.timeMs} 毫秒附近。`,
    "返回完整的新代码，不要只返回差异。参考分割可以一起更新。",
    "",
    "修改：",
    input.prompt.trim(),
    "",
    "当前代码：",
    input.code.trim() || "（还没有代码）",
    "",
    "当前参考分割：",
    JSON.stringify(cues),
  ].join("\n");
}
