use crate::film::CueDraft;

pub const MIN_COVERAGE_RATIO: f64 = 0.8;

fn strip_comments_and_strings(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied().unwrap_or(0);
        if byte == b'/' && next == b'/' {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            out.push(' ');
            continue;
        }
        if byte == b'/' && next == b'*' {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 2).min(bytes.len());
            out.push(' ');
            continue;
        }
        if byte == b'\'' || byte == b'"' || byte == b'`' {
            let quote = byte;
            index += 1;
            while index < bytes.len() && bytes[index] != quote {
                if bytes[index] == b'\\' {
                    index += 2;
                } else {
                    index += 1;
                }
            }
            if index < bytes.len() {
                index += 1;
            }
            out.push(' ');
            continue;
        }
        out.push(byte as char);
        index += 1;
    }
    out
}

fn has_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || needle.len() > bytes.len() {
        return false;
    }
    let mut index = 0;
    while index + needle.len() <= bytes.len() {
        if &bytes[index..index + needle.len()] == needle {
            let before = index == 0 || !bytes[index - 1].is_ascii_alphanumeric() && bytes[index - 1] != b'_';
            let after = index + needle.len() == bytes.len()
                || (!bytes[index + needle.len()].is_ascii_alphanumeric()
                    && bytes[index + needle.len()] != b'_');
            if before && after {
                return true;
            }
        }
        index += 1;
    }
    false
}

fn parse_u64_digits(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
    if start >= bytes.len() || !bytes[start].is_ascii_digit() {
        return None;
    }
    let mut index = start;
    let mut value: u64 = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        value = value.saturating_mul(10).saturating_add((bytes[index] - b'0') as u64);
        index += 1;
    }
    if index - start < 2 {
        return None;
    }
    Some((value, index))
}

/// 从 createTimeline / .add 的绝对位置与 duration 字面量估计最晚时刻。
pub fn scan_timeline_extent_ms(code: &str) -> Option<i64> {
    let text = strip_comments_and_strings(code);
    if !has_word(&text, "createTimeline") && !text.contains(".add") {
        return None;
    }
    let bytes = text.as_bytes();
    let mut positions: Vec<u64> = Vec::new();
    let mut durations: Vec<u64> = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b',' {
            let mut look = index + 1;
            while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                look += 1;
            }
            if let Some((value, after)) = parse_u64_digits(bytes, look) {
                let mut end = after;
                while end < bytes.len() && bytes[end].is_ascii_whitespace() {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == b')' {
                    positions.push(value);
                    index = end + 1;
                    continue;
                }
            }
        }
        if text.get(index..).is_some_and(|slice| slice.starts_with("duration")) {
            let after_word = index + "duration".len();
            if after_word < bytes.len()
                && (bytes[after_word].is_ascii_alphanumeric() || bytes[after_word] == b'_')
            {
                index += 1;
                continue;
            }
            let mut look = after_word;
            while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < bytes.len() && bytes[look] == b':' {
                look += 1;
                while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                    look += 1;
                }
                if let Some((value, after)) = parse_u64_digits(bytes, look) {
                    durations.push(value);
                    index = after;
                    continue;
                }
            }
        }
        index += 1;
    }
    if positions.is_empty() && durations.is_empty() {
        return None;
    }
    let max_pos = positions.into_iter().max().unwrap_or(0);
    let max_dur = durations.into_iter().max().unwrap_or(0);
    Some((max_pos + max_dur) as i64)
}

fn min_required_ms(duration_ms: i64) -> i64 {
    ((duration_ms.max(0) as f64) * MIN_COVERAGE_RATIO).floor() as i64
}

fn cue_coverage_problem(duration_ms: i64, cues: Option<&[CueDraft]>) -> Option<String> {
    let cues = cues.filter(|items| !items.is_empty())?;
    let last = cues.iter().map(|cue| cue.time_ms).max()?;
    let need = min_required_ms(duration_ms);
    if last >= need {
        return None;
    }
    Some(format!(
        "参考分割最后一处只有 {last}ms，整片 {duration_ms}ms；请把参考分割铺到至少 {need}ms 附近，不要把后半段留空。"
    ))
}

fn code_coverage_problem(duration_ms: i64, code: &str) -> Option<String> {
    let extent = scan_timeline_extent_ms(code)?;
    let need = min_required_ms(duration_ms);
    if extent >= need {
        return None;
    }
    Some(format!(
        "时间轴里扫到的最晚时刻约 {extent}ms，整片 {duration_ms}ms；请把 createTimeline / add 的位置铺开到至少 {need}ms，不要把后半段留空。"
    ))
}

pub fn coverage_problem(duration_ms: i64, code: &str, cues: Option<&[CueDraft]>) -> Option<String> {
    if duration_ms <= 0 {
        return None;
    }
    cue_coverage_problem(duration_ms, cues).or_else(|| code_coverage_problem(duration_ms, code))
}

#[cfg(test)]
mod tests {
    use super::{coverage_problem, scan_timeline_extent_ms};
    use crate::film::CueDraft;

    #[test]
    fn rejects_cues_clustered_early() {
        let cues = vec![
            CueDraft {
                time_ms: 0,
                title: "开场".into(),
            },
            CueDraft {
                time_ms: 25_000,
                title: "前段".into(),
            },
        ];
        let problem = coverage_problem(120_000, "const tl = createTimeline({ autoplay: false });\nreturn tl;", Some(&cues));
        assert!(problem.unwrap().contains("参考分割"));
    }

    #[test]
    fn rejects_short_timeline_literals() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 900 }, 400);\nreturn tl;";
        let problem = coverage_problem(120_000, code, None);
        assert!(problem.unwrap().contains("时间轴"));
        assert!(scan_timeline_extent_ms(code).unwrap() < 96_000);
    }

    #[test]
    fn accepts_spread_timeline() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 900 }, 400);\ntl.add(box, { x: 20, duration: 800 }, 100000);\nreturn tl;";
        assert!(coverage_problem(120_000, code, None).is_none());
    }
}
