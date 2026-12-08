#[derive(Clone, Debug)]
pub struct Patch {
    pub search: String,
    pub replace: String,
}

const SCOPE_MIN: usize = 80;
const MAX_BLOCKS: usize = 8;

fn clip(text: &str) -> String {
    let trimmed = text.trim();
    let lines: Vec<&str> = trimmed
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let mut shown = lines.iter().take(3).cloned().collect::<Vec<_>>().join("\n");
    if lines.len() > 3 {
        shown.push_str("\n…");
    }
    if shown.chars().count() > 180 {
        shown = shown.chars().take(180).collect();
        shown.push('…');
    }
    shown
}

fn compact_len(text: &str) -> usize {
    text.chars().filter(|char| !char.is_whitespace()).count()
}

pub fn has_patch_marker(raw: &str) -> bool {
    raw.split('\n')
        .any(|line| line.trim().trim_end_matches('\r') == "<<<<<<< SEARCH")
}

pub fn parse_patches(raw: &str) -> Result<Vec<Patch>, String> {
    let lines: Vec<&str> = raw
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let mut patches = Vec::new();
    let mut phase = "out";
    let mut search: Vec<&str> = Vec::new();
    let mut replace: Vec<&str> = Vec::new();
    let incomplete = |count: usize| {
        format!(
            "第 {} 块补丁不完整，需要 SEARCH、======= 和 REPLACE。",
            count + 1
        )
    };

    for line in lines {
        let mark = line.trim();
        if phase == "out" {
            if mark == "<<<<<<< SEARCH" {
                phase = "search";
                search = Vec::new();
                replace = Vec::new();
            }
            continue;
        }
        if phase == "search" {
            if mark == "=======" {
                phase = "replace";
                continue;
            }
            if mark == "<<<<<<< SEARCH" || mark == ">>>>>>> REPLACE" {
                return Err(incomplete(patches.len()));
            }
            search.push(line);
            continue;
        }
        if mark == ">>>>>>> REPLACE" {
            let search_text = search.join("\n");
            if search_text.trim().is_empty() {
                return Err(format!(
                    "第 {} 块 SEARCH 是空的，无法定位。",
                    patches.len() + 1
                ));
            }
            patches.push(Patch {
                search: search_text,
                replace: replace.join("\n"),
            });
            phase = "out";
            continue;
        }
        if mark == "<<<<<<< SEARCH" || mark == "=======" {
            return Err(incomplete(patches.len()));
        }
        replace.push(line);
    }
    if phase != "out" {
        return Err(incomplete(patches.len()));
    }
    if patches.is_empty() {
        return Err(incomplete(0));
    }
    Ok(patches)
}

fn count_of(haystack: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }
    let mut count = 0;
    let mut from = 0;
    while from <= haystack.len() {
        match haystack[from..].find(needle) {
            Some(at) => {
                count += 1;
                from += at + needle.len();
            }
            None => break,
        }
    }
    count
}

pub fn apply_patches(source: &str, patches: &[Patch]) -> Result<String, String> {
    let mut working = source.to_string();
    for (index, patch) in patches.iter().enumerate() {
        let count = count_of(&working, &patch.search);
        let shown = clip(&patch.search);
        let block = index + 1;
        if count == 0 {
            return Err(format!(
                "第 {block} 块 SEARCH 没有命中原代码。请原样复制要改的片段，空白也要一致：{shown}"
            ));
        }
        if count > 1 {
            return Err(format!(
                "第 {block} 块 SEARCH 命中了 {count} 处。请补上前后文，让它只对应一处：{shown}"
            ));
        }
        let at = working.find(&patch.search).unwrap_or(0);
        working.replace_range(at..at + patch.search.len(), &patch.replace);
    }
    Ok(working)
}

pub fn scope_problem(original: &str, patches: &[Patch]) -> Option<String> {
    if patches.len() > MAX_BLOCKS {
        return Some("补丁太多。请收窄到少数几块，不要重写无关结构。".to_string());
    }
    // 与前端 codePointLength 对齐：按 Unicode 码位，不用 UTF-8 字节。
    let original_len = original.chars().count();
    if original_len < SCOPE_MIN {
        return None;
    }
    let mut total = 0usize;
    for (index, patch) in patches.iter().enumerate() {
        let search_points = patch.search.chars().count();
        total += search_points;
        if search_points as f64 > original_len as f64 * 0.6 {
            return Some(format!(
                "第 {} 块 SEARCH 几乎是整片代码。请只框出需要修改的局部。",
                index + 1
            ));
        }
        let search_len = compact_len(&patch.search);
        let replace_len = compact_len(&patch.replace);
        if search_len >= 40 && replace_len * 5 < search_len {
            return Some(format!(
                "第 {} 块把成段代码删掉了。请保留无关结构，只改要动的语句。",
                index + 1
            ));
        }
    }
    if total as f64 > original_len as f64 * 0.75 {
        return Some(
            "这些补丁覆盖了整片的大部分。请收窄到需要修改的局部，不要重写无关结构。".to_string(),
        );
    }
    None
}

pub fn shell_problem(original: &str, next: &str) -> Option<String> {
    let before = compact_len(original);
    let after = compact_len(next);
    if before < SCOPE_MIN {
        return None;
    }
    if after * 2 < before {
        return Some("代码被截成空壳。请保留现有结构，只改需要的局部。".to_string());
    }
    None
}


#[cfg(test)]
mod tests {
    use super::{scope_problem, Patch};

    #[test]
    fn chinese_search_scoped_by_code_points_not_bytes() {
        // 50 ASCII + 40 汉字 = 90 码位；SEARCH 35 汉字。
        // 按字节会 >0.6 误拒；按码位约 0.39，且不足 DELETE_MIN，应放行。
        let ascii = "a".repeat(50);
        let chinese_tail: String = "中".repeat(40);
        let original = format!("{ascii}{chinese_tail}");
        let search: String = "注".repeat(35);
        assert_eq!(original.chars().count(), 90);
        assert_eq!(search.chars().count(), 35);
        assert!(search.len() as f64 > original.len() as f64 * 0.6);
        let problem = scope_problem(
            &original,
            &[Patch {
                search,
                replace: "x".into(),
            }],
        );
        assert!(problem.is_none(), "should pass by code points: {problem:?}");
    }

    #[test]
    fn chinese_search_still_rejects_when_code_points_too_large() {
        let original: String = "码".repeat(100);
        let search: String = "块".repeat(61);
        let problem = scope_problem(
            &original,
            &[Patch {
                search,
                replace: "y".repeat(20),
            }],
        );
        assert!(
            problem.as_deref().unwrap_or("").contains("几乎是整片"),
            "{problem:?}"
        );
    }
}
