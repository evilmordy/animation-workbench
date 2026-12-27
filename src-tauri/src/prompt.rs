use std::sync::OnceLock;

use serde::Deserialize;

use crate::harness::{GenerateInput, ReferenceAttachment};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedPrompts {
    system_prompt: String,
    create_visual_guide: String,
    create_pacing_guide: String,
    reference_files_guide: String,
    workspace_files_guide: String,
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

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "pdf" => "PDF",
        "docx" => "Word",
        "image" => "图片",
        _ => "文本",
    }
}

fn format_workspace_section(files: &[String]) -> String {
    if files.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        String::new(),
        shared().workspace_files_guide.clone(),
        String::new(),
        "当前工作区可读文件列表（直接调用 read_workspace_file 读取）：".to_string(),
    ];
    for path in files.iter().take(40) {
        lines.push(format!("- {path}"));
    }
    lines.join("\n")
}

fn format_references_section(references: &[ReferenceAttachment]) -> String {
    if references.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        String::new(),
        shared().reference_files_guide.clone(),
        String::new(),
        "附带的本地参考文件：".to_string(),
    ];
    for item in references {
        if item.kind == "image" {
            lines.push(format!("- [{}] {}（见随附图片）", kind_label(&item.kind), item.name));
        } else if let Some(text) = item.text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(format!("--- 参考文件：{}（{}）---", item.name, kind_label(&item.kind)));
            lines.push(text.to_string());
            lines.push(format!("--- 参考文件结束：{} ---", item.name));
        }
    }
    lines.join("\n")
}

fn film_tail(
    duration_ms: i64,
    focus: &str,
    scope_hint: &str,
    prompt: &str,
    ref_block: &str,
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
    let prompt_with_refs = if ref_block.is_empty() {
        prompt.trim().to_string()
    } else {
        format!("{}\n{ref_block}", prompt.trim())
    };
    format!(
        "整片时长 {duration_ms} 毫秒。时间轴与参考分割仍须铺到至少 {floor}ms、接近片尾；不要瞬时铺满全时长。\n{focus}\n{guidance}\n参考分割放在最后的 json 代码块里；不改就输出 []。不要解释。若校验失败，按问题里的毫秒数字改。\n\n修改：\n{prompt_with_refs}\n\n当前代码：\n{shown}\n\n当前参考分割：\n{cues}"
    )
}

pub fn build_user_message(input: &GenerateInput) -> String {
    let p = shared();
    let ws_block = format_workspace_section(input.workspace_files());
    let raw_ref_block = format_references_section(input.references());
    let ref_block = match (ws_block.is_empty(), raw_ref_block.is_empty()) {
        (true, true) => String::new(),
        (false, true) => ws_block,
        (true, false) => raw_ref_block,
        (false, false) => format!("{ws_block}\n{raw_ref_block}"),
    };
    match input {
        GenerateInput::Create { prompt, duration_ms, duration_auto, .. } => {
            let trimmed = prompt.trim();
            let prompt_with_refs = if ref_block.is_empty() {
                trimmed.to_string()
            } else {
                format!("{trimmed}\n{ref_block}")
            };
            if *duration_auto {
                format!(
                    "按时长内容自定整片时长，须在 2000–180000 毫秒之间。\n在 json 代码块里输出对象：{{\"durationMs\":90000,\"cues\":[{{\"timeMs\":0,\"title\":\"开场\"}}]}}（durationMs 为整片毫秒；cues 为参考分割）。\n时间轴与参考分割按该 durationMs 铺到至少约 80%、接近片尾；禁止单段 duration≈整片一次铺满。长片约每 30 秒一条参考分割，按推导步骤拆开，不要输出空 cues。\n{}\n{}\n\n整片 prompt：\n{prompt_with_refs}\n\n若宿主提供工具，30 秒以内短片可直接调 run_draft 试跑（长片可先 plan_storyboard），通过且布局 0 问题后直接 commit_draft 定稿；最终代码放在 js 代码块里，时长与参考分割放在后面的 json 对象代码块里。",
                    p.create_visual_guide, p.create_pacing_guide
                )
            } else {
                let floor = ((*duration_ms as f64) * 0.8).floor() as i64;
                format!(
                    "整片时长 {duration_ms} 毫秒。写一份连续动画。\n时间必须铺开到接近片尾：最后一处参考分割，以及 createTimeline / add 的最晚时刻（绝对毫秒或 \"+=\" 累加），都要到至少 {floor}ms（约时长的 80%），并尽量靠近 {duration_ms}ms。\n不要把步骤挤在前段、后半留空；不要用单段 duration≈{duration_ms}ms 一次铺满。长片必须带够参考分割（约每 30 秒一条），按推导步骤拆开，不要输出空数组。\n{}\n{}\n\n整片 prompt：\n{prompt_with_refs}\n\n若宿主提供工具，30 秒以内短片可直接调 run_draft 试跑（长片可先 plan_storyboard），通过且布局 0 问题后直接 commit_draft 定稿；最终代码放在 js 代码块里，参考分割放在后面的 json 代码块里。",
                    p.create_visual_guide, p.create_pacing_guide
                )
            }
        }
        GenerateInput::Revise { prompt, time_ms, duration_ms, code, cues, .. } => {
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!("请修改整部连续动画，重点看 {time_ms} 毫秒附近。");
            film_tail(*duration_ms, &focus, "只改该时间附近需要动的代码", prompt, &ref_block, code, &cues)
        }
        GenerateInput::ReviseClip { prompt, start_ms, end_ms, duration_ms, code, cues, .. } => {
            let cues = serde_json::to_string(cues).unwrap_or_else(|_| "[]".to_string());
            let focus = format!(
                "这次是整段逻辑重写，针对 {start_ms} 到 {end_ms} 毫秒这一段的叙事和动画逻辑。\n区间外的画面和动画保持连贯，不要破坏：0 到 {start_ms} 毫秒，以及 {end_ms} 到 {duration_ms} 毫秒。"
            );
            film_tail(*duration_ms, &focus, "只改这一段对应的代码", prompt, &ref_block, code, &cues)
        }
    }
}

pub fn build_user_content(input: &GenerateInput) -> serde_json::Value {
    let text = build_user_message(input);
    let images: Vec<&str> = input
        .references()
        .iter()
        .filter(|r| r.kind == "image")
        .filter_map(|r| r.image_url.as_deref())
        .filter(|u| u.starts_with("data:image/"))
        .collect();
    if images.is_empty() {
        return serde_json::Value::String(text);
    }
    let mut parts = vec![serde_json::json!({ "type": "text", "text": text })];
    for url in images {
        parts.push(serde_json::json!({ "type": "image_url", "image_url": { "url": url } }));
    }
    serde_json::Value::Array(parts)
}
