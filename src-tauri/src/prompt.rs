use std::sync::OnceLock;

use serde::Deserialize;

use crate::harness::GenerateInput;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedPrompts {
    system_prompt: String,
    create_visual_guide: String,
    create_pacing_guide: String,
}

fn shared() -> &'static SharedPrompts {
    static PROMPTS: OnceLock<SharedPrompts> = OnceLock::new();
    PROMPTS.get_or_init(|| {
        serde_json::from_str(include_str!("../../shared/prompts.json"))
            .expect("valid shared/prompts.json")
    })
}

pub fn system_prompt() -> &'static str {
    &shared().system_prompt
}

fn film_tail(
    duration_ms: i64,
    focus: &str,
    scope_hint: &str,
    prompt: &str,
    code: &str,
    cues: &str,
) -> String {
    let trimmed = code.trim();
    let shown = if trimmed.is_empty() { "（还没有代码）" } else { trimmed };
    let guidance = if trimmed.is_empty() {
        "当前还没有代码，请输出完整 js 代码块。".to_string()
    } else {
        format!("优先用 SEARCH/REPLACE 局部补丁，{scope_hint}。SEARCH 必须和当前代码逐字相同，且只命中一处。可以按顺序写多块。只有必须重写整体时才输出完整 js 代码块。")
    };
    let floor = ((duration_ms as f64) * 0.8).floor() as i64;
    format!(
        "整片时长 {duration_ms} 毫秒。时间轴与参考分割仍须铺到至少 {floor}ms、接近片尾；不要瞬时铺满全时长。\n{focus}\n{guidance}\n参考分割放在最后的 json 代码块里；不改就输出 []。不要解释。若校验失败，按问题里的毫秒数字改。\n\n修改：\n{}\n\n当前代码：\n{shown}\n\n当前参考分割：\n{cues}",
        prompt.trim()
    )
}

pub fn build_user_message(input: &GenerateInput) -> String {
    let p = shared();
    match input {
        GenerateInput::Create { prompt, duration_ms, duration_auto, .. } => {
            let trimmed = prompt.trim();
            if *duration_auto {
                format!(
                    "按时长内容自定整片时长，须在 2000–180000 毫秒之间。\n在 json 代码块里输出对象：{{\"durationMs\":90000,\"cues\":[{{\"timeMs\":0,\"title\":\"开场\"}}]}}（durationMs 为整片毫秒；cues 为参考分割）。\n时间轴与参考分割按该 durationMs 铺到至少约 80%、接近片尾；禁止单段 duration≈整片一次铺满。长片约每 30 秒一条参考分割，按推导步骤拆开，不要输出空 cues。\n{}\n{}\n\n整片 prompt：\n{trimmed}\n\n若宿主提供工具，先调 plan_storyboard 规划分镜并通过 run_draft 试跑校验；最终代码放在 js 代码块里，时长与参考分割放在后面的 json 对象代码块里。",
                    p.create_visual_guide, p.create_pacing_guide
                )
            } else {
                let floor = ((*duration_ms as f64) * 0.8).floor() as i64;
                format!(
                    "整片时长 {duration_ms} 毫秒。写一份连续动画。\n时间必须铺开到接近片尾：最后一处参考分割，以及 createTimeline / add 的最晚时刻（绝对毫秒或 \"+=\" 累加），都要到至少 {floor}ms（约时长的 80%），并尽量靠近 {duration_ms}ms。\n不要把步骤挤在前段、后半留空；不要用单段 duration≈{duration_ms}ms 一次铺满。长片必须带够参考分割（约每 30 秒一条），按推导步骤拆开，不要输出空数组。\n{}\n{}\n\n整片 prompt：\n{trimmed}\n\n若宿主提供工具，先调 plan_storyboard 规划分镜并通过 run_draft 试跑校验；最终代码放在 js 代码块里，参考分割放在后面的 json 代码块里。",
                    p.create_visual_guide, p.create_pacing_guide
                )
            }
        }
        GenerateInput::Revise { prompt, time_ms, duration_ms, code, cues, .. } => {
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!("请修改整部连续动画，重点看 {time_ms} 毫秒附近。");
            film_tail(*duration_ms, &focus, "只改该时间附近需要动的代码", prompt, code, &cues)
        }
        GenerateInput::ReviseClip { prompt, start_ms, end_ms, duration_ms, code, cues, .. } => {
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!(
                "这次是整段逻辑重写，针对 {start_ms} 到 {end_ms} 毫秒这一段的叙事和动画逻辑。\n区间外的画面和动画保持连贯，不要破坏：0 到 {start_ms} 毫秒，以及 {end_ms} 到 {duration_ms} 毫秒。"
            );
            film_tail(*duration_ms, &focus, "只改这一段对应的代码", prompt, code, &cues)
        }
    }
}
