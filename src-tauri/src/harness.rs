use std::future::Future;

use serde::{Deserialize, Serialize};

use crate::deepseek::ChatMessage;
use crate::error::CommandError;
use crate::film::{self, CueDraft};
use crate::patch::{self, Patch};
use crate::prompt;
use crate::skills::{self, SkillText};
use crate::timeline;

pub const MAX_STEPS: u32 = 4;
pub const MIN_CLIP_MS: i64 = 500;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceAttachment {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub image_url: Option<String>,
}

#[derive(Clone, Debug)]
pub enum GenerateInput {
    Create {
        prompt: String,
        duration_ms: i64,
        duration_auto: bool,
        skills: Vec<String>,
        references: Vec<ReferenceAttachment>,
        workspace_files: Vec<String>,
    },
    Revise {
        prompt: String,
        time_ms: i64,
        duration_ms: i64,
        code: String,
        cues: Vec<CueDraft>,
        skills: Vec<String>,
        references: Vec<ReferenceAttachment>,
        workspace_files: Vec<String>,
    },
    ReviseClip {
        prompt: String,
        start_ms: i64,
        end_ms: i64,
        duration_ms: i64,
        code: String,
        cues: Vec<CueDraft>,
        skills: Vec<String>,
        references: Vec<ReferenceAttachment>,
        workspace_files: Vec<String>,
    },
}

impl GenerateInput {
    fn mode(&self) -> &'static str {
        match self {
            Self::Create { .. } => "create",
            Self::Revise { .. } => "revise",
            Self::ReviseClip { .. } => "revise-clip",
        }
    }

    pub fn skills(&self) -> &[String] {
        match self {
            Self::Create { skills, .. } | Self::Revise { skills, .. } | Self::ReviseClip { skills, .. } => skills,
        }
    }

    pub fn references(&self) -> &[ReferenceAttachment] {
        match self {
            Self::Create { references, .. }
            | Self::Revise { references, .. }
            | Self::ReviseClip { references, .. } => references,
        }
    }

    pub fn workspace_files(&self) -> &[String] {
        match self {
            Self::Create { workspace_files, .. }
            | Self::Revise { workspace_files, .. }
            | Self::ReviseClip { workspace_files, .. } => workspace_files,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateBody {
    pub mode: String,
    pub prompt: String,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub duration_auto: bool,
    #[serde(default)]
    pub time_ms: i64,
    #[serde(default)]
    pub start_ms: i64,
    #[serde(default)]
    pub end_ms: i64,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub cues: Vec<CueDraft>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub references: Vec<ReferenceAttachment>,
    #[serde(default)]
    pub workspace_files: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cues: Option<Vec<CueDraft>>,
    pub steps: u32,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
}

enum Interpreted {
    Ready {
        code: String,
        cues: Option<Vec<CueDraft>>,
        duration_ms: Option<i64>,
    },
    Rejected {
        problem: String,
    },
}

fn sanitize_cues(cues: Vec<CueDraft>) -> Vec<CueDraft> {
    let mut kept = Vec::new();
    for cue in cues {
        if kept.len() >= 16 {
            break;
        }
        let title = cue.title.trim();
        if title.is_empty() {
            continue;
        }
        kept.push(CueDraft {
            time_ms: cue.time_ms,
            title: title.chars().take(24).collect(),
        });
    }
    kept
}


#[derive(Clone, Copy, Debug)]
struct ReviseWindow {
    start_ms: i64,
    end_ms: i64,
}

fn revise_window_of(input: &GenerateInput) -> Option<ReviseWindow> {
    match input {
        GenerateInput::ReviseClip {
            start_ms,
            end_ms,
            ..
        } => Some(ReviseWindow {
            start_ms: *start_ms,
            end_ms: *end_ms,
        }),
        GenerateInput::Revise {
            time_ms,
            duration_ms,
            ..
        } => Some(ReviseWindow {
            start_ms: (*time_ms - timeline::REVISE_NEAR_MS).max(0),
            end_ms: (*time_ms + timeline::REVISE_NEAR_MS).min(*duration_ms),
        }),
        GenerateInput::Create { .. } => None,
    }
}

fn resolve_request_duration(body: &GenerateBody) -> Result<i64, CommandError> {
    match (body.duration_auto, body.duration_ms) {
        (true, None) => Ok(12_000),
        (true, Some(ms)) | (false, Some(ms)) if (2_000..=180_000).contains(&ms) => Ok(ms),
        (true, Some(_)) => Err(CommandError::new("时长不对", "bad_request")),
        (false, None) => Err(CommandError::new("时长不对", "bad_request")),
        (false, Some(_)) => Err(CommandError::new("时长不对", "bad_request")),
    }
}

fn sanitize_references(items: Vec<ReferenceAttachment>) -> Vec<ReferenceAttachment> {
    const MAX_REFS: usize = 6;
    const MAX_TEXT_TOTAL: usize = 60_000;
    const MAX_IMAGE_URL: usize = 4_500_000;
    let mut out = Vec::new();
    let mut total_text = 0usize;
    for item in items {
        if out.len() >= MAX_REFS {
            break;
        }
        let name: String = item.name.trim().chars().take(160).collect();
        if name.is_empty() {
            continue;
        }
        match item.kind.as_str() {
            "image" => {
                let url = item.image_url.unwrap_or_default().trim().to_string();
                if !url.starts_with("data:image/") || url.len() > MAX_IMAGE_URL {
                    continue;
                }
                out.push(ReferenceAttachment { name, kind: "image".to_string(), text: None, image_url: Some(url) });
            }
            "pdf" | "docx" | "text" => {
                let raw = item.text.unwrap_or_default().trim().to_string();
                if raw.is_empty() || total_text >= MAX_TEXT_TOTAL {
                    continue;
                }
                let budget = MAX_TEXT_TOTAL - total_text;
                let text: String = raw.chars().take(budget).collect();
                total_text += text.chars().count();
                out.push(ReferenceAttachment { name, kind: item.kind, text: Some(text), image_url: None });
            }
            _ => {}
        }
    }
    out
}

pub fn parse_body(body: GenerateBody) -> Result<GenerateInput, CommandError> {
    let prompt = body.prompt.trim();
    if prompt.is_empty() {
        return Err(CommandError::new("需要 Prompt", "bad_request"));
    }
    if prompt.chars().count() > 4_000 {
        return Err(CommandError::new("Prompt 太长", "bad_request"));
    }
    let duration_ms = resolve_request_duration(&body)?;
    if body.code.len() > film::MAX_CODE_CHARS {
        return Err(CommandError::new("代码太长", "bad_request"));
    }
    let cues = sanitize_cues(body.cues);
    let skills = skills::parse_skill_selection(body.skills)
        .map_err(|message| CommandError::new(message, "bad_request"))?;
    let references = sanitize_references(body.references);
    let workspace_files: Vec<String> = body
        .workspace_files
        .into_iter()
        .map(|s| s.trim().replace('\\', "/"))
        .filter(|s| !s.is_empty() && s.len() <= 260)
        .take(40)
        .collect();
    if body.mode == "create" {
        return Ok(GenerateInput::Create {
            prompt: prompt.to_string(),
            duration_ms,
            duration_auto: body.duration_auto,
            skills,
            references,
            workspace_files,
        });
    }
    if body.mode == "revise-clip" {
        if body.start_ms < 0
            || body.end_ms > duration_ms
            || body.end_ms - body.start_ms < MIN_CLIP_MS
        {
            return Err(CommandError::new("时间区间不对", "bad_request"));
        }
        return Ok(GenerateInput::ReviseClip {
            prompt: prompt.to_string(),
            start_ms: body.start_ms,
            end_ms: body.end_ms,
            duration_ms,
            code: body.code,
            cues,
            skills,
            references,
            workspace_files,
        });
    }
    if body.mode != "revise" {
        return Err(CommandError::new("请求格式不对", "bad_request"));
    }
    if body.time_ms < 0 || body.time_ms > duration_ms {
        return Err(CommandError::new("时间点不对", "bad_request"));
    }
    Ok(GenerateInput::Revise {
        prompt: prompt.to_string(),
        time_ms: body.time_ms,
        duration_ms,
        code: body.code,
        cues,
        skills,
        references,
        workspace_files,
    })
}

fn resolve_coverage_duration(
    duration_auto: bool,
    pinned_ms: i64,
    model_ms: Option<i64>,
) -> Result<(i64, Option<i64>), String> {
    if duration_auto {
        match model_ms {
            Some(ms) => Ok((ms, Some(ms))),
            None => Err("请在 json 中给出 2000–180000 的 durationMs".to_string()),
        }
    } else {
        Ok((pinned_ms, None))
    }
}

fn interpret_full(
    raw: &str,
    original: Option<&str>,
    pinned_ms: i64,
    duration_auto: bool,
    window: Option<ReviseWindow>,
) -> Interpreted {
    match film::finalize_code(raw) {
        Ok(code) => {
            if let Some(source) = original {
                if let Some(problem) = patch::shell_problem(source, &code) {
                    return Interpreted::Rejected { problem };
                }
                if let Some(window) = window {
                    if let Some(problem) = timeline::outside_window_timeline_problem(
                        source,
                        &code,
                        window.start_ms,
                        window.end_ms,
                    ) {
                        return Interpreted::Rejected { problem };
                    }
                }
            }
            let meta = film::extract_film_json(raw);
            let cues = meta.cues;
            let (duration_ms, report_ms) =
                match resolve_coverage_duration(duration_auto, pinned_ms, meta.duration_ms) {
                    Ok(pair) => pair,
                    Err(problem) => return Interpreted::Rejected { problem },
                };
            if let Some(problem) =
                timeline::coverage_problem(duration_ms, &code, cues.as_deref())
            {
                return Interpreted::Rejected { problem };
            }
            Interpreted::Ready {
                code,
                cues,
                duration_ms: report_ms,
            }
        }
        Err(problem) => Interpreted::Rejected { problem },
    }
}


fn interpret_patch(
    original: &str,
    raw: &str,
    pinned_ms: i64,
    window: Option<ReviseWindow>,
) -> Interpreted {
    let patches: Vec<Patch> = match patch::parse_patches(raw) {
        Ok(patches) => patches,
        Err(problem) => return Interpreted::Rejected { problem },
    };
    let applied = match patch::apply_patches(original, &patches) {
        Ok(code) => code,
        Err(problem) => return Interpreted::Rejected { problem },
    };
    if let Some(problem) = patch::scope_problem(original, &patches) {
        return Interpreted::Rejected { problem };
    }
    match film::finalize_code(&applied) {
        Ok(code) => {
            if let Some(problem) = patch::shell_problem(original, &code) {
                return Interpreted::Rejected { problem };
            }
            if let Some(window) = window {
                if let Some(problem) = timeline::outside_window_timeline_problem(
                    original,
                    &code,
                    window.start_ms,
                    window.end_ms,
                ) {
                    return Interpreted::Rejected { problem };
                }
            }
            let meta = film::extract_film_json(raw);
            let cues = meta.cues;
            let (duration_ms, report_ms) =
                match resolve_coverage_duration(false, pinned_ms, meta.duration_ms) {
                    Ok(pair) => pair,
                    Err(problem) => return Interpreted::Rejected { problem },
                };
            if let Some(problem) =
                timeline::coverage_problem(duration_ms, &code, cues.as_deref())
            {
                return Interpreted::Rejected { problem };
            }
            Interpreted::Ready {
                code,
                cues,
                duration_ms: report_ms,
            }
        }
        Err(problem) => Interpreted::Rejected { problem },
    }
}


fn interpret(input: &GenerateInput, raw: &str) -> Interpreted {
    let text = raw.trim_start_matches('\u{feff}');
    let (duration_ms, duration_auto) = match input {
        GenerateInput::Create {
            duration_ms,
            duration_auto,
            ..
        } => (*duration_ms, *duration_auto),
        GenerateInput::Revise { duration_ms, .. }
        | GenerateInput::ReviseClip { duration_ms, .. } => (*duration_ms, false),
    };
    let window = revise_window_of(input);
    match input {
        GenerateInput::Create { .. } => {
            if patch::has_patch_marker(text) {
                return Interpreted::Rejected {
                    problem: "请输出完整的 js 代码块，不要使用 SEARCH/REPLACE。".to_string(),
                };
            }
            interpret_full(text, None, duration_ms, duration_auto, None)
        }
        GenerateInput::Revise { code, .. } | GenerateInput::ReviseClip { code, .. } => {
            if code.trim().is_empty() {
                if patch::has_patch_marker(text) {
                    return Interpreted::Rejected {
                        problem: "当前还没有代码，请输出完整的 js 代码块。".to_string(),
                    };
                }
                return interpret_full(text, Some(code), duration_ms, false, window);
            }
            if patch::has_patch_marker(text) {
                return interpret_patch(code, text, duration_ms, window);
            }
            interpret_full(text, Some(code), duration_ms, false, window)
        }
    }
}


fn observation(problem: &str) -> String {
    format!("校验没有通过，代码没有写入。请对照最初给出的当前代码重新输出，不要解释。按问题里的具体数字改（可用 SEARCH/REPLACE）。\n\n问题：{problem}")
}

fn failure_kind(problem: &str) -> &'static str {
    if problem.contains("没有命中")
        || problem.contains("命中了")
        || problem.contains("SEARCH 是空的")
        || problem.contains("补丁不完整")
    {
        return "补丁仍未命中";
    }
    if problem.contains("收窄")
        || problem.contains("几乎是整片")
        || problem.contains("覆盖了整片")
        || problem.contains("删掉了")
        || problem.contains("补丁太多")
        || problem.contains("圈定范围外")
        || problem.contains("范围外仍应存在")
    {
        return "改动仍超出局部";
    }
    if problem.contains("禁止的库") || problem.contains("旧版 anime") {
        return "仍含禁止的写法";
    }
    if problem.contains("请在 json 中给出") && problem.contains("durationMs") {
        return "仍未给出时长";
    }
    if problem.contains("参考分割")
        || problem.contains("时间轴")
        || problem.contains("后半段留空")
        || problem.contains("铺开到至少")
        || problem.contains("createTimeline")
        || problem.contains("单段 duration")
        || problem.contains("瞬时铺满")
        || problem.contains("过稀")
    {
        return "时间轴仍未铺满";
    }
    if problem.contains("无法解析")
        || problem.contains("不完整")
        || problem.contains("空函数")
        || problem.contains("空壳")
        || problem.contains("截断")
    {
        return "语法仍有错";
    }
    "仍未通过校验"
}

pub fn summarize_failure(problem: &str, steps: u32) -> String {
    let retries = steps.saturating_sub(1);
    let kind = failure_kind(problem);
    let detail = problem.trim();
    if detail.is_empty() {
        format!("已重试 {retries} 次，{kind}，已保留原代码")
    } else {
        format!("已重试 {retries} 次，{kind}，已保留原代码。{detail}")
    }
}

pub async fn run_harness<F, Fut>(
    input: &GenerateInput,
    skills: &[SkillText],
    mut complete: F,
) -> Result<HarnessOutcome, CommandError>
where
    F: FnMut(&[ChatMessage]) -> Fut,
    Fut: Future<Output = Result<String, CommandError>>,
{
    let system = skills::compose_system_prompt(prompt::system_prompt(), skills)
        .map_err(|message| CommandError::new(message, "bad_request"))?;
    let mut messages = vec![
        ChatMessage {
            role: "system".to_string(),
            content: system,
        },
        ChatMessage {
            role: "user".to_string(),
            content: prompt::build_user_message(input),
        },
    ];
    let mut last_problem = "仍未通过校验".to_string();
    for step in 1..=MAX_STEPS {
        let raw = match complete(&messages).await {
            Ok(text) => text,
            Err(error) if error.to_string() == "没有返回代码" => String::new(),
            Err(error) => return Err(error),
        };
        match interpret(input, &raw) {
            Interpreted::Ready {
                code,
                cues,
                duration_ms,
            } => {
                return Ok(HarnessOutcome {
                    ok: true,
                    code: Some(code),
                    cues,
                    steps: step,
                    mode: input.mode().to_string(),
                    message: None,
                    duration_ms,
                });
            }
            Interpreted::Rejected { problem } => {
                last_problem = problem.clone();
                messages.push(ChatMessage {
                    role: "assistant".to_string(),
                    content: raw,
                });
                messages.push(ChatMessage {
                    role: "user".to_string(),
                    content: observation(&problem),
                });
            }
        }
    }
    Ok(HarnessOutcome {
        ok: false,
        code: None,
        cues: None,
        steps: MAX_STEPS,
        mode: input.mode().to_string(),
        message: Some(summarize_failure(&last_problem, MAX_STEPS)),
        duration_ms: None,
    })
}

#[cfg(test)]
mod tests {
    use super::{parse_body, run_harness, GenerateBody, GenerateInput, MAX_STEPS};
    use crate::check::check_structure;
    use crate::deepseek::ChatMessage;
    use crate::error::CommandError;
    use crate::film::{finalize_code, CueDraft};
    use crate::patch::apply_patches;
    use std::future::Future;
    use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

    const FILM: &str = "const box = document.createElement(\"div\");\nbox.style.cssText = \"position:absolute;left:80px;top:180px;width:120px;height:120px;background:#d7dbe2;\";\nroot.appendChild(box);\nconst label = document.createElement(\"div\");\nlabel.textContent = \"开场\";\nlabel.style.cssText = \"position:absolute;left:80px;top:80px;color:#f3f4f6;font-size:28px;\";\nroot.appendChild(label);\nconst tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 460, duration: 900, ease: \"outCubic\" }, 400);\ntl.add(label, { opacity: [0, 1], duration: 400 }, 200);\ntl.add(label, { opacity: 0, duration: 400 }, 10000);\nreturn tl;";
    const LINE: &str = "tl.add(box, { x: 460, duration: 900, ease: \"outCubic\" }, 400);";
    const FASTER: &str = "tl.add(box, { x: 460, duration: 500, ease: \"outCubic\" }, 400);";
    const CSS: &str = "box.style.cssText = \"position:absolute;left:80px;top:180px;width:120px;height:120px;background:#d7dbe2;\";";

    fn ready<T>(future: impl Future<Output = T>) -> T {
        fn noop(_: *const ()) {}
        fn clone(ptr: *const ()) -> RawWaker {
            RawWaker::new(ptr, &VTABLE)
        }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut context = Context::from_waker(&waker);
        let mut future = std::pin::pin!(future);
        for _ in 0..32 {
            if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
                return value;
            }
        }
        panic!("harness future did not finish");
    }

    struct Script {
        responses: Vec<String>,
        seen: Vec<Vec<ChatMessage>>,
        cursor: usize,
    }

    impl Script {
        fn new(responses: Vec<String>) -> Self {
            Self {
                responses,
                seen: Vec::new(),
                cursor: 0,
            }
        }

        fn reply(&mut self, messages: &[ChatMessage]) -> Result<String, CommandError> {
            self.seen.push(messages.to_vec());
            let text = self
                .responses
                .get(self.cursor)
                .cloned()
                .expect("unexpected model call");
            self.cursor += 1;
            Ok(text)
        }
    }

    fn drive(
        input: &GenerateInput,
        script: &mut Script,
    ) -> Result<super::HarnessOutcome, CommandError> {
        ready(run_harness(input, &[], |messages| {
            std::future::ready(script.reply(messages))
        }))
    }

    fn create_input() -> GenerateInput {
        GenerateInput::Create {
            prompt: "方块向右移动".to_string(),
            duration_ms: 12_000,
            duration_auto: false,
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() }
    }

    fn revise_input(code: &str) -> GenerateInput {
        GenerateInput::Revise {
            prompt: "再快一点".to_string(),
            time_ms: 400,
            duration_ms: 12_000,
            code: code.to_string(),
            cues: vec![CueDraft {
                time_ms: 0,
                title: "开场".to_string(),
            }],
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() }
    }

    fn fenced(code: &str, cues: &str) -> String {
        format!("```js\n{code}\n```\n```json\n{cues}\n```")
    }

    fn patch(search: &str, replace: &str) -> String {
        format!("<<<<<<< SEARCH\n{search}\n=======\n{replace}\n>>>>>>> REPLACE")
    }

    fn joined(messages: &[ChatMessage]) -> String {
        messages
            .iter()
            .map(|message| message.content.clone())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn structure_accepts_the_film_and_rejects_shells() {
        assert_eq!(check_structure(FILM), None);
        assert_eq!(finalize_code(FILM).as_deref(), Ok(FILM));
        assert!(check_structure("function setup() {}\nreturn root;")
            .unwrap()
            .contains("空函数体"));
        assert_eq!(
            check_structure(&FILM.replace("}, 400);", "}, 400;")),
            Some("代码不完整：括号没有成对。")
        );
        let commented = format!("// anime.timeline() 不要这样写\n{FILM}");
        assert!(finalize_code(&commented).is_ok());
    }

    #[test]
    fn patches_apply_in_order_and_reject_bad_search() {
        let sequential = apply_patches(
            "one two",
            &[
                crate::patch::Patch {
                    search: "one".to_string(),
                    replace: "ONE".to_string(),
                },
                crate::patch::Patch {
                    search: "ONE".to_string(),
                    replace: "TWO".to_string(),
                },
            ],
        )
        .expect("apply");
        assert_eq!(sequential, "TWO two");
        let missed = apply_patches(
            FILM,
            &[crate::patch::Patch {
                search: "tl.add(box, { x: 1 }, 0);".to_string(),
                replace: FASTER.to_string(),
            }],
        )
        .expect_err("miss");
        assert!(missed.contains("没有命中原代码"));
        let duplicated = FILM.replace(
            "root.appendChild(box);",
            "root.appendChild(box);\nroot.appendChild(box);",
        );
        let many = apply_patches(
            &duplicated,
            &[crate::patch::Patch {
                search: "root.appendChild(box);".to_string(),
                replace: "root.appendChild(label);".to_string(),
            }],
        )
        .expect_err("multi");
        assert!(many.contains("命中了 2 处"));
    }

    #[test]
    fn create_passes_on_the_first_step() {
        let mut script = Script::new(vec![fenced(FILM, r#"[{"timeMs":0,"title":"开场"},{"timeMs":10000,"title":"收尾"}]"#)]);
        let result = drive(&create_input(), &mut script).expect("run");
        assert!(result.ok);
        assert_eq!(result.steps, 1);
        assert_eq!(result.mode, "create");
        assert_eq!(result.code.as_deref(), Some(FILM));
        assert_eq!(result.cues.as_ref().map(|cues| cues.len()), Some(2));
        assert_eq!(script.cursor, 1);
        assert!(script.seen[0][0].content.contains("<<<<<<< SEARCH"));
    }

    #[test]
    fn revise_patch_passes_on_the_first_step() {
        let input = revise_input(FILM);
        let response = format!(
            "{}\n```json\n[{{\"timeMs\":0,\"title\":\"开场\"}},{{\"timeMs\":400,\"title\":\"滑过\"}},{{\"timeMs\":10000,\"title\":\"收尾\"}}]\n```\n{}",
            patch(LINE, FASTER),
            patch("label.textContent = \"开场\";", "label.textContent = \"滑过\";")
        );
        let mut script = Script::new(vec![response]);
        let result = drive(&input, &mut script).expect("run");
        let code = result.code.expect("code");
        assert!(result.ok && result.steps == 1 && result.mode == "revise");
        assert!(code.contains("duration: 500"));
        assert!(code.contains("label.textContent = \"滑过\";"));
        assert!(code.contains("createTimeline"));
        assert!(!code.contains("duration: 900"));
        assert!(result.cues.unwrap().iter().any(|cue| cue.title == "滑过"));
        match &input {
            GenerateInput::Revise { code, .. } => assert_eq!(code, FILM),
            _ => panic!("revise"),
        }
    }

    #[test]
    fn search_miss_is_fed_back_and_then_repaired() {
        let mut script = Script::new(vec![
            patch("tl.add(box, { x: 1 }, 0);", FASTER),
            patch(LINE, FASTER),
        ]);
        let result = drive(&revise_input(FILM), &mut script).expect("run");
        assert!(result.ok && result.steps == 2);
        assert!(result.code.unwrap().contains("duration: 500"));
        let feedback = joined(&script.seen[1]);
        assert!(feedback.contains("校验没有通过"));
        assert!(feedback.contains("没有命中原代码"));
        assert!(script.seen[1]
            .iter()
            .any(|message| message.role == "assistant" && message.content.contains("x: 1")));
    }

    #[test]
    fn repeated_search_is_fed_back_and_then_repaired() {
        let duplicated = FILM.replace(
            "root.appendChild(box);",
            "root.appendChild(box);\nroot.appendChild(box);",
        );
        let mut script = Script::new(vec![
            patch("root.appendChild(box);", "root.appendChild(label);"),
            patch(
                "root.appendChild(box);\nroot.appendChild(box);",
                "root.appendChild(box);",
            ),
        ]);
        let result = drive(&revise_input(&duplicated), &mut script).expect("run");
        let code = result.code.expect("code");
        assert!(result.ok && result.steps == 2);
        assert_eq!(code.matches("root.appendChild(box);").count(), 1);
        assert!(joined(&script.seen[1]).contains("命中了 2 处"));
    }

    #[test]
    fn truncated_patch_is_fed_back_and_then_repaired() {
        let broken = patch(
            LINE,
            "tl.add(box, { x: 460, duration: 500, ease: \"outCubic\" }, 400;",
        );
        let mut script = Script::new(vec![broken, patch(LINE, FASTER)]);
        let result = drive(&revise_input(FILM), &mut script).expect("run");
        assert!(result.ok && result.steps == 2);
        assert!(result.code.unwrap().contains("duration: 500"));
        assert!(joined(&script.seen[1]).contains("括号没有成对"));
    }

    #[test]
    fn gsap_is_rejected_then_a_clean_program_is_kept() {
        let banned = fenced(
            "const box = document.createElement(\"div\");\nroot.appendChild(box);\ngsap.to(box, { x: 120, duration: 400 });\nreturn root;",
            "[]",
        );
        let mut script = Script::new(vec![banned, fenced(FILM, "[]")]);
        let result = drive(&create_input(), &mut script).expect("run");
        let code = result.code.expect("code");
        assert!(result.ok && result.steps == 2);
        assert!(!code.contains("gsap") && code.contains("createTimeline"));
        assert!(joined(&script.seen[1]).contains("禁止的库"));
    }

    #[test]
    fn legacy_anime_is_rejected_and_the_original_stays_the_base() {
        let legacy = patch(
            "const tl = createTimeline({ autoplay: false });",
            "const tl = anime.timeline({ autoplay: false });",
        );
        let fixed = patch(
            LINE,
            "tl.add(box, { x: 460, duration: 700, ease: \"outCubic\" }, 400);",
        );
        let mut script = Script::new(vec![legacy, fixed]);
        let result = drive(&revise_input(FILM), &mut script).expect("run");
        let code = result.code.expect("code");
        assert!(result.ok && result.steps == 2);
        assert!(code.contains("duration: 700"));
        assert!(code.contains("createTimeline") && !code.contains("anime"));
        assert!(joined(&script.seen[1]).contains("旧版 anime"));
    }

    #[test]
    fn an_oversized_patch_must_be_narrowed() {
        let mut script = Script::new(vec![
            patch(FILM, &FILM.replace("duration: 900", "duration: 500")),
            patch(LINE, FASTER),
        ]);
        let result = drive(&revise_input(FILM), &mut script).expect("run");
        assert!(result.ok && result.steps == 2);
        assert!(joined(&script.seen[1]).contains("几乎是整片"));
    }

    #[test]
    fn deleting_and_hollow_rewrites_are_rejected() {
        let mut deleted = Script::new(vec![patch(CSS, ""), patch(LINE, FASTER)]);
        let deleted_result = drive(&revise_input(FILM), &mut deleted).expect("delete");
        assert!(deleted_result.ok && deleted_result.steps == 2);
        assert!(joined(&deleted.seen[1]).contains("删掉了"));

        let mut hollow = Script::new(vec![fenced("return root;", "[]"), patch(LINE, FASTER)]);
        let hollow_result = drive(&revise_input(FILM), &mut hollow).expect("shell");
        assert!(hollow_result.ok && hollow_result.steps == 2);
        assert!(joined(&hollow.seen[1]).contains("截成空壳"));
    }

    #[test]
    fn the_loop_stops_at_four_steps_and_does_not_invent_code() {
        let broken = patch(
            LINE,
            "tl.add(box, { x: 460, duration: 500, ease: \"outCubic\" }, 400;",
        );
        let input = revise_input(FILM);
        let mut script = Script::new(vec![broken.clone(), broken.clone(), broken.clone(), broken]);
        let result = drive(&input, &mut script).expect("stop");
        assert!(!result.ok);
        assert_eq!(result.steps, MAX_STEPS);
        let message = result.message.as_deref().expect("message");
        assert!(
            message.starts_with("已重试 3 次，语法仍有错，已保留原代码"),
            "{message}"
        );
        assert!(result.code.is_none());
        let json = serde_json::to_string(&result).expect("json");
        assert!(!json.contains("\"code\""));
        assert_eq!(script.cursor, 4);
        match input {
            GenerateInput::Revise { code, .. } => assert_eq!(code, FILM),
            _ => panic!("revise"),
        }
    }

    #[test]
    fn a_transport_error_stops_the_loop() {
        let mut calls = 0;
        let input = revise_input(FILM);
        let error = ready(run_harness(&input, &[], |_messages| {
            calls += 1;
            std::future::ready(if calls == 1 {
                Ok(patch("missing", "x"))
            } else {
                Err(CommandError::new("请求超时", "timeout"))
            })
        }))
        .expect_err("timeout");
        assert_eq!(error.to_string(), "请求超时");
        assert_eq!(calls, 2);
    }

    #[test]
    fn a_same_sized_full_rewrite_is_still_accepted() {
        let rewritten = FILM.replace("duration: 900", "duration: 500");
        let mut script = Script::new(vec![fenced(&rewritten, "[]")]);
        let result = drive(&revise_input(FILM), &mut script).expect("rewrite");
        let code = result.code.expect("code");
        assert!(result.ok && result.steps == 1);
        assert!(code.contains("duration: 500") && code.contains("return tl;"));
    }

    #[test]
    fn prompt_carries_the_code_and_bad_requests_stop() {
        let message = crate::prompt::build_user_message(&revise_input(FILM));
        assert!(message.contains(FILM));
        assert!(message.contains("SEARCH/REPLACE"));
        assert!(message.contains("400"));
        let error = parse_body(GenerateBody {
            mode: "create".to_string(),
            prompt: "  ".to_string(),
            duration_ms: Some(12_000),
            duration_auto: false,
            time_ms: 0,
            start_ms: 0,
            end_ms: 0,
            code: String::new(),
            cues: Vec::new(),
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() })
        .expect_err("prompt");
        assert_eq!(error.to_string(), "需要 Prompt");
    }

    fn clip_input(code: &str) -> GenerateInput {
        GenerateInput::ReviseClip {
            prompt: "这段重讲".to_string(),
            start_ms: 2_000,
            end_ms: 6_000,
            duration_ms: 12_000,
            code: code.to_string(),
            cues: vec![CueDraft {
                time_ms: 0,
                title: "开场".to_string(),
            }],
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() }
    }

    fn clip_body(start_ms: i64, end_ms: i64) -> GenerateBody {
        GenerateBody {
            mode: "revise-clip".to_string(),
            prompt: "这段重讲".to_string(),
            duration_ms: Some(12_000),
            duration_auto: false,
            time_ms: 0,
            start_ms,
            end_ms,
            code: FILM.to_string(),
            cues: Vec::new(),
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() }
    }

    #[test]
    fn revise_clip_rejects_a_range_outside_the_film() {
        for (start_ms, end_ms) in [(0, 200), (-1, 2_000), (11_000, 13_000), (4_000, 4_000)] {
            let error = parse_body(clip_body(start_ms, end_ms)).expect_err("range");
            assert_eq!(error.to_string(), "时间区间不对");
        }
        let input = parse_body(clip_body(2_000, 6_000)).expect("range");
        match input {
            GenerateInput::ReviseClip {
                start_ms, end_ms, ..
            } => {
                assert_eq!((start_ms, end_ms), (2_000, 6_000));
            }
            _ => panic!("revise-clip"),
        }
    }

    #[test]
    fn revise_clip_prompt_names_the_range_and_the_outside() {
        let message = crate::prompt::build_user_message(&clip_input(FILM));
        assert!(message.contains(FILM));
        assert!(message.contains("整段逻辑重写"));
        assert!(message.contains("叙事和动画逻辑"));
        assert!(message.contains("保持连贯"));
        assert!(message.contains("2000") && message.contains("6000"));
        assert!(message.contains("SEARCH/REPLACE"));
    }

    #[test]
    fn revise_clip_patch_passes_then_a_miss_repairs() {
        let mut hit = Script::new(vec![patch(LINE, FASTER)]);
        let result = drive(&clip_input(FILM), &mut hit).expect("hit");
        assert!(result.ok && result.steps == 1 && result.mode == "revise-clip");
        assert!(result.code.unwrap().contains("duration: 500"));

        let mut missed = Script::new(vec![
            patch("tl.add(box, { x: 1 }, 0);", FASTER),
            patch(LINE, FASTER),
        ]);
        let repaired = drive(&clip_input(FILM), &mut missed).expect("repair");
        assert!(repaired.ok && repaired.steps == 2);
        assert!(joined(&missed.seen[1]).contains("没有命中原代码"));
    }

    #[test]
    fn revise_clip_rejects_a_hollow_rewrite_and_an_oversized_patch() {
        let mut hollow = Script::new(vec![fenced("return root;", "[]"), patch(LINE, FASTER)]);
        let hollow_result = drive(&clip_input(FILM), &mut hollow).expect("shell");
        assert!(hollow_result.ok && hollow_result.steps == 2);
        assert!(joined(&hollow.seen[1]).contains("截成空壳"));

        let mut wide = Script::new(vec![
            patch(FILM, &FILM.replace("duration: 900", "duration: 500")),
            patch(LINE, FASTER),
        ]);
        let wide_result = drive(&clip_input(FILM), &mut wide).expect("wide");
        assert!(wide_result.ok && wide_result.steps == 2);
        assert!(joined(&wide.seen[1]).contains("几乎是整片"));
    }

    #[test]
    fn revise_clip_stops_at_four_steps_and_keeps_the_original() {
        let broken = patch(
            LINE,
            "tl.add(box, { x: 460, duration: 500, ease: \"outCubic\" }, 400;",
        );
        let input = clip_input(FILM);
        let mut script = Script::new(vec![broken.clone(), broken.clone(), broken.clone(), broken]);
        let result = drive(&input, &mut script).expect("stop");
        assert!(!result.ok);
        assert_eq!(result.steps, MAX_STEPS);
        assert_eq!(result.mode, "revise-clip");
        let message = result.message.as_deref().expect("message");
        assert!(
            message.starts_with("已重试 3 次，语法仍有错，已保留原代码"),
            "{message}"
        );
        assert!(result.code.is_none());
        match input {
            GenerateInput::ReviseClip { code, .. } => assert_eq!(code, FILM),
            _ => panic!("revise-clip"),
        }
    }

    #[test]
    fn requests_without_skills_stay_compatible_and_only_selected_text_is_injected() {
        let body: GenerateBody = serde_json::from_str(
            r#"{"mode":"create","prompt":"淡入","durationMs":12000}"#,
        )
        .expect("json");
        assert!(body.skills.is_empty());
        let input = parse_body(body).expect("parse");
        assert!(input.skills().is_empty());
        let bad = parse_body(GenerateBody {
            mode: "revise".to_string(),
            prompt: "加快".to_string(),
            duration_ms: Some(12_000),
            duration_auto: false,
            time_ms: 400,
            start_ms: 0,
            end_ms: 0,
            code: FILM.to_string(),
            cues: Vec::new(),
            skills: vec!["../secret".to_string()], references: Vec::new(), workspace_files: Vec::new() })
        .expect_err("slug");
        assert_eq!(bad.to_string(), "风格 Skill 名称不合法");
        let mut script = Script::new(vec![fenced(FILM, "[]")]);
        let selected = vec![crate::skills::SkillText {
            name: "geometric-intuition".to_string(),
            body: "数值刻度要能读".to_string(),
        }];
        let result = ready(run_harness(&create_input(), &selected, |messages| {
            std::future::ready(script.reply(messages))
        }))
        .expect("run");
        assert!(result.ok);
        let system = &script.seen[0][0].content;
        assert!(system.contains("数值刻度要能读"));
        assert!(!system.contains("一块黑板只讲一条主线"));
        assert!(!system.contains("留白大于装饰"));
        assert!(!script.seen[0][1].content.contains("数值刻度要能读"));
    }


    #[test]
    fn revise_clip_rejects_wiping_outside_absolute_times() {
        let bad = patch(
            "tl.add(label, { opacity: 0, duration: 400 }, 10000);",
            "tl.add(label, { opacity: 0, duration: 400 }, 200);",
        );
        let good = patch(LINE, FASTER);
        let mut script = Script::new(vec![bad, good]);
        let result = drive(&clip_input(FILM), &mut script).expect("run");
        assert!(result.ok && result.steps == 2);
        let feedback = script.seen[1]
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(feedback.contains("圈定范围外") && feedback.contains("10000"), "{feedback}");
        let code = result.code.expect("code");
        assert!(code.contains("duration: 500") && code.contains("10000"));
    }

    #[test]
    fn revise_rejects_wiping_head_outside_near_window() {
        let bad = patch(
            "tl.add(label, { opacity: [0, 1], duration: 400 }, 200);",
            "tl.add(label, { opacity: [0, 1], duration: 400 }, 9000);",
        );
        let good = patch(LINE, FASTER);
        let input = GenerateInput::Revise {
            prompt: "收尾再亮一点".to_string(),
            time_ms: 10_000,
            duration_ms: 12_000,
            code: FILM.to_string(),
            cues: vec![CueDraft {
                time_ms: 0,
                title: "开场".to_string(),
            }],
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() };
        let mut script = Script::new(vec![bad, good]);
        let result = drive(&input, &mut script).expect("run");
        assert!(result.ok && result.steps == 2);
        let feedback = script.seen[1]
            .iter()
            .map(|message| message.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(feedback.contains("圈定范围外") && feedback.contains("200"), "{feedback}");
    }

    #[test]
    fn revise_clip_injects_only_the_selected_skill() {
        let mut script = Script::new(vec![patch(LINE, FASTER)]);
        let selected = vec![crate::skills::SkillText {
            name: "geometric-intuition".to_string(),
            body: "数值刻度要能读".to_string(),
        }];
        let result = ready(run_harness(&clip_input(FILM), &selected, |messages| {
            std::future::ready(script.reply(messages))
        }))
        .expect("run");
        assert!(result.ok && result.mode == "revise-clip");
        let system = &script.seen[0][0].content;
        assert!(system.contains("数值刻度要能读"));
        assert!(!system.contains("一块黑板只讲一条主线"));
        assert!(!system.contains("留白大于装饰"));
        let user = &script.seen[0][1].content;
        assert!(user.contains("整段逻辑重写"));
        assert!(!user.contains("数值刻度要能读"));
    }

    #[test]
    fn auto_create_requires_duration_in_json_and_reports_it() {
        let film = r#"const box = document.createElement("div");
root.appendChild(box);
const tl = createTimeline({ autoplay: false });
tl.add(box, { x: 10, duration: 400 }, 200);
tl.add(box, { x: 20, duration: 800 }, 50000);
return tl;"#;
        let without = format!(
            "```js\n{film}\n```\n```json\n[{{\"timeMs\":0,\"title\":\"开场\"}},{{\"timeMs\":50000,\"title\":\"收尾\"}}]\n```"
        );
        let with = format!(
            "```js\n{film}\n```\n```json\n{{\"durationMs\":60000,\"cues\":[{{\"timeMs\":0,\"title\":\"开场\"}},{{\"timeMs\":50000,\"title\":\"收尾\"}}]}}\n```"
        );
        let input = GenerateInput::Create {
            prompt: "自定时长".to_string(),
            duration_ms: 12_000,
            duration_auto: true,
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() };
        let mut script = Script::new(vec![without, with]);
        let result = drive(&input, &mut script).expect("auto");
        assert!(result.ok && result.steps == 2);
        assert_eq!(result.duration_ms, Some(60_000));
        let feedback = joined(&script.seen[1]);
        assert!(feedback.contains("durationMs"), "{feedback}");
    }

    #[test]
    fn manual_create_ignores_model_duration_ms() {
        let film = r#"const box = document.createElement("div");
root.appendChild(box);
const tl = createTimeline({ autoplay: false });
tl.add(box, { x: 10, duration: 400 }, 200);
tl.add(box, { x: 20, duration: 800 }, 10000);
return tl;"#;
        let raw = format!(
            "```js\n{film}\n```\n```json\n{{\"durationMs\":90000,\"cues\":[{{\"timeMs\":0,\"title\":\"开场\"}},{{\"timeMs\":10000,\"title\":\"收尾\"}}]}}\n```"
        );
        let mut script = Script::new(vec![raw]);
        let result = drive(&create_input(), &mut script).expect("manual");
        assert!(result.ok && result.steps == 1);
        assert!(result.duration_ms.is_none());
    }

    #[test]
    fn auto_create_request_may_omit_scaffold_duration() {
        let body: GenerateBody = serde_json::from_str(
            r#"{"mode":"create","prompt":"淡入","durationAuto":true}"#,
        )
        .expect("json");
        let input = parse_body(body).expect("parse");
        match input {
            GenerateInput::Create {
                duration_auto,
                duration_ms,
                ..
            } => {
                assert!(duration_auto);
                assert_eq!(duration_ms, 12_000);
            }
            _ => panic!("create"),
        }
        let message = crate::prompt::build_user_message(&GenerateInput::Create {
            prompt: "淡入".to_string(),
            duration_ms: 12_000,
            duration_auto: true,
            skills: Vec::new(), references: Vec::new(), workspace_files: Vec::new() });
        assert!(message.contains("自定整片时长"));
        assert!(!message.contains("整片时长 12000"));
    }

}
