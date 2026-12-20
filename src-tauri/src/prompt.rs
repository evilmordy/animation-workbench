use crate::harness::GenerateInput;

fn film_tail(
    duration_ms: i64,
    focus: &str,
    guidance: &str,
    prompt: &str,
    code: &str,
    cues: &str,
) -> String {
    let trimmed = code.trim();
    let shown = if trimmed.is_empty() {
        "（还没有代码）"
    } else {
        trimmed
    };
    let floor = ((duration_ms as f64) * 0.8).floor() as i64;
    format!(
        "整片时长 {duration_ms} 毫秒。时间轴与参考分割仍须铺到至少 {floor}ms、接近片尾；不要瞬时铺满全时长。\n{focus}\n{guidance}\n参考分割放在最后的 json 代码块里；不改就输出 []。不要解释。若校验失败，按问题里的毫秒数字改。\n\n修改：\n{}\n\n当前代码：\n{shown}\n\n当前参考分割：\n{cues}",
        prompt.trim()
    )
}

pub const SYSTEM_PROMPT: &str = r##"你是 HTML 动画作者。为整部动画写一份连续代码，动画库只用 anime.js 4。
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
1. 新建整片时，先输出一个 js 代码块，里面只有函数体。不要写函数签名，不要写 import，不要写解释。
修改已有代码时，优先输出局部补丁，可以按顺序写多块：
<<<<<<< SEARCH
当前代码里原样存在、并且只出现一次的片段
=======
替换后的片段
>>>>>>> REPLACE
SEARCH 必须和当前代码逐字相同。只有还没有代码，或这一改必须重写整体结构时，才输出完整 js 代码块。
如果收到「校验没有通过」，只按问题重新输出，不要解释。问题里的毫秒数字要对照改。
2. 必须用 createTimeline({ autoplay: false }) 编排整片，并 return 这个时间轴。不要 loop。位置参数是从片头算起的毫秒。
3. 元素放进 root，并在整段时间里保留。不要 document.write，不要访问 parent 或 top，不要发网络请求。
4. 把元素变量传给 animate / timeline.add。不要用 CSS 选择器字符串。
5. 舞台是 960×540，背景大约是 #050505。文字用浅色。位移用 x / y，不要去动画 left / top。
6. 不要用 CSS animation 或 transition 做主要运动，否则无法按时间轴 seek。
7. 禁止 GSAP、gsap、GreenSock、TweenMax、TweenLite、ScrollTrigger，以及任何 GSAP 相关库。
8. 不存在全局 anime。不要写 anime({...}) 或 anime.timeline()，那是旧版写法。
9. 需要文字时用中文。
10. 代码块之后再输出一个 json 代码块。可以是参考分割数组：[{"timeMs":0,"title":"开场"}]；也可以是对象：{"durationMs":90000,"cues":[{"timeMs":0,"title":"开场"}]}（用户要求自定时长时必须用对象并给出 durationMs）。timeMs / durationMs 是毫秒，title 不超过 24 个字。参考分割只是给时间轴用的标题，不是独立代码。没有分割就输出 [] 或 {"cues":[]}。
11. 参考分割与 createTimeline / add 的时刻必须铺满整片：最晚一处至少到 duration 的约 80%，并尽量接近片尾。可用绝对毫秒，也可用 "+=毫秒" 相对累加。长片必须输出足够密的参考分割（约每 30 秒一条），按步骤拆开，不要空着或过稀。禁止用单段 duration≈整片时长一次铺满。宿主会硬校验；挤在前段、后半空白、瞬时铺满会失败写回（原因带具体数字）。

画面能力（解禁，不是上限；长片按题意尽量用上）：
- 知识向长片默认图文并茂：推导/公式与示意图分区布局（常见左文右图或上文下图），不要整片只有左上角几行字、大面积空黑。
- 开场：在约前 10%–15% 时长内就要让板面分区或图示骨架就位（坐标框、立体轮廓、对照双图等），禁止长时间「只有标题/金句、其余全空」。
- 板面代谢：公式/步骤不要只增不减；已用过的行可降对比、折叠、移出或淡出，给新步骤腾位；同时高亮的主行保持少而清楚。
- 图示：几何/体积/机制题鼓励用 SVG 或 DOM 画可读示意图，并随推导步骤持续变化（截面扫描、区域高亮、等高标注、体积拼接/翻倍、公式与图形联动高亮等）；禁止中后段让主图示挂机静止 15 秒以上、只靠左栏逐行淡入文字撑时长。
- 收尾：结论段应清场或大幅减弱工作稿，让结论成为视觉焦点；不要半透明残图 + 页眉一直霸屏。
- 允许更多元素、stagger、分区容器；仍禁止网络请求，禁止动画 left/top 作主运动，禁止 CSS animation/transition 作主运动。
- 节奏与幕间过渡：单个阶段或推导步骤完成后，停顿保持短促紧凑（约 400–800ms，重要公式或转折最多约 1 秒），随即干脆过渡到下一桥段；退场、淡出或切换动画本身约 300–600ms，不要拖成几秒的慢渐变，也不要在每一幕后空等 2–3 秒。只有全片结尾的结论可以稍长定格（约 1–1.5 秒）。
- 把时间轴铺到接近片尾，是让推导步骤依次分布到整片、内容本身足够充实；不要靠拉长停顿或慢渐变来凑时长。用户自定时长时，按内容实际需要的节奏给出 durationMs，宁可短一些，也不要在幕间硬塞空白等待。

可用工具与推荐闭环（当宿主提供工具时）：
- **新建整片（create）高效闭环**：
  1. 先调 plan_storyboard(totalDurationMs, palette, zones, scenes) 提交结构化分镜（每幕 visual 须有主图示的推进变化），通过后拿到 recommendedCheckTimesMs；
  2. 写完整代码调 run_draft(code, durationMs, cues) 试跑（Auto 模式下未传 durationMs 会自动沿用分镜时长；试跑通过后结果已自带推荐时刻的 layoutCheck 摘要，含越界/叠字/空白帧/零尺寸 SVG 与 stagnantPairs 静止段检测）；
  3. 若 layoutCheck 为 0 问题且无静止段，**无需再单独调 inspect_layout**；支持看图时只需 **1 次** capture_frames（一次传 3–4 个代表时刻，不要拆成多次零散截帧）目视确认无硬伤，即可直接输出最终 js + json 代码块（json 中的 cues 须覆盖分镜各幕）。
- **局部修改（revise / revise-clip）**：不强制重做分镜，可直接 run_draft(patch)（已自带 layoutCheck）验证后输出 SEARCH/REPLACE 补丁。
- 需要自选时刻精细排查时仍可单独调 inspect_layout（返回 6×6 网格 A1–F6、coverageRatio 与 stagnantPairs）。
- 需要查阅画法规范时，可先 list_skills() 再 read_skill(slug) 按需读取；排查当前预览报错可用 get_preview_errors()。

可用缓动示例：outQuad、outCubic、inOutSine、outExpo、linear。

示例（短但双栏：左步骤、右简易图示。长片按 duration 比例拉时刻，勿照抄毫秒）：
const board = document.createElement("div");
board.style.cssText = "position:absolute;inset:0;background:#070806;";
root.appendChild(board);
const col = document.createElement("div");
col.style.cssText = "position:absolute;left:40px;top:48px;width:420px;";
root.appendChild(col);
const known = document.createElement("div");
known.textContent = "已知";
known.style.cssText = "color:#9aa192;font-size:20px;";
col.appendChild(known);
const step = document.createElement("div");
step.textContent = "下一步";
step.style.cssText = "margin-top:16px;color:#e2b15a;font-size:24px;opacity:0;";
col.appendChild(step);
const result = document.createElement("div");
result.textContent = "结论";
result.style.cssText = "margin-top:16px;color:#e7e4d8;font-size:22px;opacity:0;";
col.appendChild(result);
const diagram = document.createElementNS("http://www.w3.org/2000/svg", "svg");
diagram.setAttribute("viewBox", "0 0 360 280");
diagram.style.cssText = "position:absolute;right:36px;top:64px;width:360px;height:280px;opacity:0;";
root.appendChild(diagram);
const frame = document.createElementNS("http://www.w3.org/2000/svg", "rect");
frame.setAttribute("x", "24");
frame.setAttribute("y", "24");
frame.setAttribute("width", "280");
frame.setAttribute("height", "200");
frame.setAttribute("fill", "none");
frame.setAttribute("stroke", "#9aa192");
frame.setAttribute("stroke-width", "2");
diagram.appendChild(frame);
const tl = createTimeline({ autoplay: false });
tl.add(known, { opacity: [0, 1], duration: 500, ease: "outQuad" }, 0);
tl.add(diagram, { opacity: [0, 1], duration: 600, ease: "outCubic" }, 400);
tl.add(step, { opacity: [0, 1], duration: 700, ease: "outCubic" }, "+=600");
tl.add(known, { opacity: 0.35, duration: 400, ease: "linear" }, "+=700");
tl.add(result, { opacity: [0, 1], duration: 700, ease: "outQuad" }, "+=700");
tl.add(step, { opacity: 0.3, duration: 400, ease: "inOutSine" }, "+=600");
tl.add(diagram, { opacity: 0.15, duration: 500, ease: "inOutSine" }, "+=600");
return tl;"##;

pub fn build_user_message(input: &GenerateInput) -> String {
    match input {
        GenerateInput::Create {
            prompt,
            duration_ms,
            duration_auto,
            ..
        } => {
            if *duration_auto {
                format!(
                    "按时长内容自定整片时长，须在 2000–180000 毫秒之间。\n在 json 代码块里输出对象：{{\"durationMs\":90000,\"cues\":[{{\"timeMs\":0,\"title\":\"开场\"}}]}}（durationMs 为整片毫秒；cues 为参考分割）。\n时间轴与参考分割按该 durationMs 铺到至少约 80%、接近片尾；禁止单段 duration≈整片一次铺满。长片约每 30 秒一条参考分割，按推导步骤拆开，不要输出空 cues。\n画面：开场约前 10%–15% 内先立板面分区或图示骨架，不要长时间只有标题；推导与图示分区布局（图文并茂），步骤要板面代谢（旧行降对比/淡出腾位）；收尾清场或大幅减弱工作稿，让结论成为焦点。长片不要做成只有文字淡入的幻灯。\n节奏：每步完成后只短暂停顿约 400–800ms（重要公式/转折最多约 1 秒）就干脆进入下一步；退场/切换约 300–600ms，不要慢渐变，不要每幕后空等 2–3 秒；只有结尾结论可定格约 1–1.5 秒。铺到片尾靠步骤依次展开，不靠幕间空白凑时长。\n\n整片 prompt：\n{}\n\n代码放在 js 代码块里。时长与参考分割放在后面的 json 对象代码块里。",
                    prompt.trim()
                )
            } else {
                let floor = ((*duration_ms as f64) * 0.8).floor() as i64;
                format!(
                    "整片时长 {duration_ms} 毫秒。写一份连续动画。\n时间必须铺开到接近片尾：最后一处参考分割，以及 createTimeline / add 的最晚时刻（绝对毫秒或 \"+=\" 累加），都要到至少 {floor}ms（约时长的 80%），并尽量靠近 {duration_ms}ms。\n不要把步骤挤在前段、后半留空；不要用单段 duration≈{duration_ms}ms 一次铺满。长片必须带够参考分割（约每 30 秒一条），按推导步骤拆开，不要输出空数组。\n画面：开场约前 10%–15% 内先立板面分区或图示骨架，不要长时间只有标题；推导与图示分区布局（图文并茂），步骤要板面代谢（旧行降对比/淡出腾位）；收尾清场或大幅减弱工作稿，让结论成为焦点。长片不要做成只有文字淡入的幻灯。\n节奏：每步完成后只短暂停顿约 400–800ms（重要公式/转折最多约 1 秒）就干脆进入下一步；退场/切换约 300–600ms，不要慢渐变，不要每幕后空等 2–3 秒；只有结尾结论可定格约 1–1.5 秒。铺到片尾靠步骤依次展开，不靠幕间空白凑时长。\n\n整片 prompt：\n{}\n\n代码放在 js 代码块里。参考分割放在后面的 json 代码块里。",
                    prompt.trim()
                )
            }
        }
        GenerateInput::Revise {
            prompt,
            time_ms,
            duration_ms,
            code,
            cues,
            ..
        } => {
            let guidance = if code.trim().is_empty() {
                "当前还没有代码，请输出完整 js 代码块。"
            } else {
                "优先用 SEARCH/REPLACE 局部补丁，只改该时间附近需要动的代码。SEARCH 必须和当前代码逐字相同，且只命中一处。可以按顺序写多块。只有必须重写整体时才输出完整 js 代码块。"
            };
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!("请修改整部连续动画，重点看 {time_ms} 毫秒附近。");
            film_tail(*duration_ms, &focus, guidance, prompt, code, &cues)
        }
        GenerateInput::ReviseClip {
            prompt,
            start_ms,
            end_ms,
            duration_ms,
            code,
            cues,
            ..
        } => {
            let guidance = if code.trim().is_empty() {
                "当前还没有代码，请输出完整 js 代码块。"
            } else {
                "优先用 SEARCH/REPLACE 局部补丁，只改这一段对应的代码。SEARCH 必须和当前代码逐字相同，且只命中一处。可以按顺序写多块。只有必须重写整体时才输出完整 js 代码块。"
            };
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!(
                "这次是整段逻辑重写，针对 {start_ms} 到 {end_ms} 毫秒这一段的叙事和动画逻辑。\n区间外的画面和动画保持连贯，不要破坏：0 到 {start_ms} 毫秒，以及 {end_ms} 到 {duration_ms} 毫秒。"
            );
            film_tail(*duration_ms, &focus, guidance, prompt, code, &cues)
        }
    }
}
