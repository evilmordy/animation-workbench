use crate::film::CueDraft;

pub const MIN_COVERAGE_RATIO: f64 = 0.8;

/// 单段 duration 达到整片此时长比例，视为瞬时铺满，硬拒。
pub const MAX_SINGLE_DURATION_RATIO: f64 = 0.8;

/// 有参考分割且片长足够时，大约每这么多毫秒至少一条。
pub const CUE_DENSITY_MS: i64 = 30_000;

/// 断点「附近」半径：窗外绝对时间字面量应守恒。
pub const REVISE_NEAR_MS: i64 = 8_000;

fn strip_comments_and_strings(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    let mut chars = code.chars().peekable();
    while let Some(char) = chars.next() {
        if char == '/' && chars.peek() == Some(&'/') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '\n' {
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        if char == '/' && chars.peek() == Some(&'*') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        if char == '\'' || char == '"' || char == '`' {
            let quote = char;
            while let Some(next) = chars.next() {
                if next == '\\' {
                    let _ = chars.next();
                    continue;
                }
                if next == quote {
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        out.push(char);
    }
    out
}

fn strip_comments_keep_strings(code: &str) -> String {
    let mut out = String::with_capacity(code.len());
    let mut chars = code.chars().peekable();
    while let Some(char) = chars.next() {
        if char == '/' && chars.peek() == Some(&'/') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '\n' {
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        if char == '/' && chars.peek() == Some(&'*') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        if char == '\'' || char == '"' || char == '`' {
            let quote = char;
            out.push(char);
            while let Some(next) = chars.next() {
                out.push(next);
                if next == '\\' {
                    if let Some(escaped) = chars.next() {
                        out.push(escaped);
                    }
                    continue;
                }
                if next == quote {
                    break;
                }
            }
            continue;
        }
        out.push(char);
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
            let before = index == 0
                || (!bytes[index - 1].is_ascii_alphanumeric() && bytes[index - 1] != b'_');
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

fn parse_u64_digits(text: &str) -> Option<u64> {
    let trimmed = text.trim();
    if trimmed.len() < 2 || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    trimmed.parse().ok()
}

#[derive(Debug)]
enum Position {
    Abs(u64),
    Rel(i64),
    Unknown,
}

fn parse_position_literal(raw: &str) -> Position {
    let text = raw.trim();
    if text.is_empty() {
        return Position::Unknown;
    }
    if let Some(value) = parse_u64_digits(text) {
        return Position::Abs(value);
    }
    let bytes = text.as_bytes();
    if bytes.len() >= 2 {
        let quote = bytes[0];
        if (quote == b'\'' || quote == b'"' || quote == b'`') && *bytes.last().unwrap_or(&0) == quote {
            let inner = text[1..text.len() - 1].trim();
            return parse_rel_inner(inner);
        }
    }
    parse_rel_inner(text)
}

fn parse_rel_inner(inner: &str) -> Position {
    let trimmed = inner.trim();
    if let Some(rest) = trimmed.strip_prefix("+=") {
        return match parse_u64_digits(rest.trim()) {
            Some(value) => Position::Rel(value as i64),
            None => Position::Unknown,
        };
    }
    if let Some(rest) = trimmed.strip_prefix("-=") {
        return match parse_u64_digits(rest.trim()) {
            Some(value) => Position::Rel(-(value as i64)),
            None => Position::Unknown,
        };
    }
    Position::Unknown
}

fn duration_in_args(args: &str) -> u64 {
    let bytes = args.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if args[index..].starts_with("duration") {
            let after = index + "duration".len();
            if after < bytes.len()
                && (bytes[after].is_ascii_alphanumeric() || bytes[after] == b'_')
            {
                index += 1;
                continue;
            }
            let mut look = after;
            while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < bytes.len() && bytes[look] == b':' {
                look += 1;
                while look < bytes.len() && bytes[look].is_ascii_whitespace() {
                    look += 1;
                }
                let start = look;
                while look < bytes.len() && bytes[look].is_ascii_digit() {
                    look += 1;
                }
                if look - start >= 2 {
                    if let Ok(value) = args[start..look].parse::<u64>() {
                        return value;
                    }
                }
            }
        }
        index += 1;
    }
    0
}

fn extract_add_arg_lists(text: &str) -> Option<Vec<String>> {
    let mut args = Vec::new();
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let Some(rel) = text[index..].find(".add") else {
            break;
        };
        let at = index + rel;
        let mut cursor = at + 4;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() || bytes[cursor] != b'(' {
            index = at + 4;
            continue;
        }
        cursor += 1;
        let start = cursor;
        let mut depth = 1i32;
        let mut mode = 0u8; // 0 code, 1 single, 2 double, 3 template
        while cursor < bytes.len() && depth > 0 {
            let byte = bytes[cursor];
            if mode == 1 || mode == 2 {
                let quote = if mode == 1 { b'\'' } else { b'"' };
                if byte == b'\\' {
                    cursor += 2;
                    continue;
                }
                if byte == quote {
                    mode = 0;
                }
                cursor += 1;
                continue;
            }
            if mode == 3 {
                if byte == b'\\' {
                    cursor += 2;
                    continue;
                }
                if byte == b'`' {
                    mode = 0;
                    cursor += 1;
                    continue;
                }
                cursor += 1;
                continue;
            }
            if byte == b'\'' || byte == b'"' || byte == b'`' {
                mode = match byte {
                    b'\'' => 1,
                    b'"' => 2,
                    _ => 3,
                };
                cursor += 1;
                continue;
            }
            if byte == b'(' || byte == b'{' || byte == b'[' {
                depth += 1;
                cursor += 1;
                continue;
            }
            if byte == b')' || byte == b'}' || byte == b']' {
                depth -= 1;
                cursor += 1;
                continue;
            }
            cursor += 1;
        }
        if depth != 0 {
            return None;
        }
        args.push(text[start..cursor - 1].to_string());
        index = cursor;
    }
    Some(args)
}

fn split_top_level_args(args: &str) -> Option<Vec<&str>> {
    let mut parts = Vec::new();
    let bytes = args.as_bytes();
    let mut start = 0usize;
    let mut depth = 0i32;
    let mut mode = 0u8;
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if mode == 1 || mode == 2 {
            let quote = if mode == 1 { b'\'' } else { b'"' };
            if byte == b'\\' {
                index += 2;
                continue;
            }
            if byte == quote {
                mode = 0;
            }
            index += 1;
            continue;
        }
        if mode == 3 {
            if byte == b'\\' {
                index += 2;
                continue;
            }
            if byte == b'`' {
                mode = 0;
            }
            index += 1;
            continue;
        }
        if byte == b'\'' || byte == b'"' || byte == b'`' {
            mode = match byte {
                b'\'' => 1,
                b'"' => 2,
                _ => 3,
            };
            index += 1;
            continue;
        }
        if byte == b'(' || byte == b'{' || byte == b'[' {
            depth += 1;
            index += 1;
            continue;
        }
        if byte == b')' || byte == b'}' || byte == b']' {
            depth -= 1;
            if depth < 0 {
                return None;
            }
            index += 1;
            continue;
        }
        if byte == b',' && depth == 0 {
            parts.push(&args[start..index]);
            start = index + 1;
        }
        index += 1;
    }
    if depth != 0 {
        return None;
    }
    parts.push(&args[start..]);
    Some(parts)
}

fn scan_relative_extent_ms(code: &str) -> Option<i64> {
    if !has_word(code, "createTimeline") && !code.contains(".add") {
        return None;
    }
    let text = strip_comments_keep_strings(code);
    let lists = extract_add_arg_lists(&text)?;
    if lists.is_empty() {
        return None;
    }
    let mut cursor: i64 = 0;
    let mut max_end: i64 = 0;
    let mut saw = false;
    for list in lists {
        let parts = split_top_level_args(&list)?;
        if parts.is_empty() {
            return None;
        }
        let duration = duration_in_args(&list) as i64;
        let position_raw = if parts.len() >= 3 {
            parts[parts.len() - 1]
        } else {
            ""
        };
        match parse_position_literal(position_raw) {
            Position::Unknown => return None,
            Position::Abs(value) => cursor = value as i64,
            Position::Rel(delta) => cursor = (cursor + delta).max(0),
        }
        let end = cursor + duration;
        if end > max_end {
            max_end = end;
        }
        saw = true;
    }
    if saw {
        Some(max_end)
    } else {
        None
    }
}

fn scan_absolute_extent_ms(code: &str) -> Option<i64> {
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
            let start = look;
            while look < bytes.len() && bytes[look].is_ascii_digit() {
                look += 1;
            }
            if look - start >= 2 {
                let mut end = look;
                while end < bytes.len() && bytes[end].is_ascii_whitespace() {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == b')' {
                    if let Ok(value) = text[start..look].parse::<u64>() {
                        positions.push(value);
                        index = end + 1;
                        continue;
                    }
                }
            }
        }
        if text[index..].starts_with("duration") {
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
                let start = look;
                while look < bytes.len() && bytes[look].is_ascii_digit() {
                    look += 1;
                }
                if look - start >= 2 {
                    if let Ok(value) = text[start..look].parse::<u64>() {
                        durations.push(value);
                        index = look;
                        continue;
                    }
                }
            }
        }
        index += 1;
    }
    if positions.is_empty() {
        return None;
    }
    let max_pos = positions.into_iter().max().unwrap_or(0);
    let max_dur = durations.into_iter().max().unwrap_or(0);
    Some((max_pos + max_dur) as i64)
}

/// 从 createTimeline / .add 估计最晚时刻。优先顺序累计绝对与 += / -=；拿不准返回 None。
pub fn scan_timeline_extent_ms(code: &str) -> Option<i64> {
    scan_relative_extent_ms(code).or_else(|| scan_absolute_extent_ms(code))
}

fn min_required_ms(duration_ms: i64) -> i64 {
    ((duration_ms.max(0) as f64) * MIN_COVERAGE_RATIO).floor() as i64
}

fn max_single_duration_ms(duration_ms: i64) -> i64 {
    ((duration_ms.max(0) as f64) * MAX_SINGLE_DURATION_RATIO).floor() as i64
}

/// 片长 ≥ 30s 且有参考分割时，至少需要的条数。
pub fn min_cue_count(duration_ms: i64) -> usize {
    if duration_ms < CUE_DENSITY_MS {
        return 0;
    }
    ((duration_ms / CUE_DENSITY_MS) as usize).max(2)
}

fn scan_literal_durations(code: &str) -> Vec<u64> {
    let text = strip_comments_and_strings(code);
    let bytes = text.as_bytes();
    let mut values = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if text[index..].starts_with("duration") {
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
                let start = look;
                while look < bytes.len() && bytes[look].is_ascii_digit() {
                    look += 1;
                }
                if look - start >= 2 {
                    if let Ok(value) = text[start..look].parse::<u64>() {
                        values.push(value);
                        index = look;
                        continue;
                    }
                }
            }
        }
        index += 1;
    }
    values
}

fn create_timeline_problem(code: &str) -> Option<String> {
    let text = strip_comments_and_strings(code);
    if has_word(&text, "createTimeline") {
        return None;
    }
    Some(
        "代码里必须出现 createTimeline（并 return 该时间轴）；当前没有扫到 createTimeline。".to_string(),
    )
}

fn single_duration_blanket_problem(duration_ms: i64, code: &str) -> Option<String> {
    if duration_ms < 5_000 {
        return None;
    }
    let limit = max_single_duration_ms(duration_ms);
    if limit <= 0 {
        return None;
    }
    let mut worst: u64 = 0;
    for value in scan_literal_durations(code) {
        if value as i64 >= limit && value > worst {
            worst = value;
        }
    }
    if worst == 0 {
        return None;
    }
    Some(format!(
        "单段 duration 字面量 {worst}ms，整片 {duration_ms}ms（上限约 {limit}ms）；不要用一段动画瞬时铺满全时长，请拆成多步并在时间轴上铺开。"
    ))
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

fn cue_density_problem(duration_ms: i64, cues: Option<&[CueDraft]>) -> Option<String> {
    let need = min_cue_count(duration_ms);
    if need == 0 {
        return None;
    }
    let count = cues.map(|items| items.len()).unwrap_or(0);
    if count >= need {
        return None;
    }
    if count == 0 {
        return Some(format!(
            "参考分割为空，整片 {duration_ms}ms；长片至少需要 {need} 条（大约每 {CUE_DENSITY_MS}ms 一条），请按推导步骤写出 json 参考分割，不要省略。"
        ));
    }
    Some(format!(
        "参考分割只有 {count} 条，整片 {duration_ms}ms；长片至少需要 {need} 条（大约每 {CUE_DENSITY_MS}ms 一条），请按推导步骤拆开，不要过稀。"
    ))
}

fn code_coverage_problem(duration_ms: i64, code: &str) -> Option<String> {
    let extent = scan_timeline_extent_ms(code)?;
    let need = min_required_ms(duration_ms);
    if extent >= need {
        return None;
    }
    Some(format!(
        "时间轴里扫到的最晚时刻约 {extent}ms，整片 {duration_ms}ms；请把 createTimeline / add 的位置铺开到至少 {need}ms（接近片尾），不要把后半段留空。"
    ))
}


/// 收集 `.add(..., 绝对毫秒)` 的位置字面量。扫不清返回 None；没有绝对位置返回空 Vec。
pub fn collect_absolute_add_times(code: &str) -> Option<Vec<i64>> {
    if !has_word(code, "createTimeline") && !code.contains(".add") {
        return Some(Vec::new());
    }
    let text = strip_comments_keep_strings(code);
    let lists = extract_add_arg_lists(&text)?;
    let mut times = Vec::new();
    for list in lists {
        let parts = split_top_level_args(&list)?;
        if parts.len() < 3 {
            continue;
        }
        if let Position::Abs(value) = parse_position_literal(parts[parts.len() - 1]) {
            times.push(value as i64);
        }
    }
    Some(times)
}

/// 顺序走整条 `.add` 链，算出每步绝对时刻（含 `+=` / `-=`）。
/// 任一位置读不出 → None；没有 .add → 空 Vec。
pub fn collect_resolved_add_times(code: &str) -> Option<Vec<i64>> {
    if !has_word(code, "createTimeline") && !code.contains(".add") {
        return Some(Vec::new());
    }
    let text = strip_comments_keep_strings(code);
    let lists = extract_add_arg_lists(&text)?;
    if lists.is_empty() {
        return Some(Vec::new());
    }
    let mut cursor: i64 = 0;
    let mut times = Vec::new();
    for list in lists {
        let parts = split_top_level_args(&list)?;
        if parts.is_empty() {
            return None;
        }
        let position_raw = if parts.len() >= 3 {
            parts[parts.len() - 1]
        } else {
            ""
        };
        match parse_position_literal(position_raw) {
            Position::Unknown => return None,
            Position::Abs(value) => cursor = value as i64,
            Position::Rel(delta) => cursor = (cursor + delta).max(0),
        }
        times.push(cursor);
    }
    Some(times)
}

fn missing_outside_times(
    before_times: Vec<i64>,
    after_times: Vec<i64>,
    start_ms: i64,
    end_ms: i64,
) -> Option<String> {
    let mut outside: Vec<i64> = before_times
        .into_iter()
        .filter(|time| *time < start_ms || *time > end_ms)
        .collect();
    if outside.is_empty() {
        return None;
    }
    outside.sort_unstable();
    outside.dedup();
    let after_set: std::collections::HashSet<i64> = after_times.into_iter().collect();
    let missing: Vec<i64> = outside
        .into_iter()
        .filter(|time| !after_set.contains(time))
        .collect();
    if missing.is_empty() {
        return None;
    }
    let shown = missing
        .iter()
        .take(6)
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join("、");
    Some(format!(
        "圈定范围外的时间轴时刻被删掉了（缺 {shown}ms）。请只改 {start_ms}–{end_ms}ms 内的逻辑，保留范围外仍应存在的 tl.add 时刻。"
    ))
}

/// 改写后：圈定窗外原先存在的时间轴时刻必须仍出现。
/// 优先用整条可解析相对链；扫不清则退回绝对字面量；仍不稳则不误杀。
pub fn outside_window_timeline_problem(
    before: &str,
    after: &str,
    start_ms: i64,
    end_ms: i64,
) -> Option<String> {
    if end_ms < start_ms {
        return None;
    }
    if let (Some(before_resolved), Some(after_resolved)) = (
        collect_resolved_add_times(before),
        collect_resolved_add_times(after),
    ) {
        return missing_outside_times(before_resolved, after_resolved, start_ms, end_ms);
    }
    let before_times = collect_absolute_add_times(before)?;
    let after_times = collect_absolute_add_times(after)?;
    missing_outside_times(before_times, after_times, start_ms, end_ms)
}

pub fn coverage_problem(duration_ms: i64, code: &str, cues: Option<&[CueDraft]>) -> Option<String> {
    if duration_ms <= 0 {
        return None;
    }
    create_timeline_problem(code)
        .or_else(|| single_duration_blanket_problem(duration_ms, code))
        .or_else(|| cue_coverage_problem(duration_ms, cues))
        .or_else(|| cue_density_problem(duration_ms, cues))
        .or_else(|| code_coverage_problem(duration_ms, code))
}

#[cfg(test)]
mod tests {
    use super::{collect_absolute_add_times, collect_resolved_add_times, coverage_problem, min_cue_count, outside_window_timeline_problem, scan_timeline_extent_ms};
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
        let problem = coverage_problem(
            120_000,
            "const tl = createTimeline({ autoplay: false });\nreturn tl;",
            Some(&cues),
        );
        assert!(problem.unwrap().contains("参考分割"));
    }

    #[test]
    fn rejects_short_timeline_literals() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 900 }, 400);\nreturn tl;";
        let cues = dense_cues();
        let problem = coverage_problem(120_000, code, Some(&cues));
        assert!(problem.unwrap().contains("时间轴"));
        assert!(scan_timeline_extent_ms(code).unwrap() < 96_000);
    }

    #[test]
    fn accepts_spread_timeline() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 900 }, 400);\ntl.add(box, { x: 20, duration: 800 }, 100000);\nreturn tl;";
        let cues = dense_cues();
        assert!(coverage_problem(120_000, code, Some(&cues)).is_none());
    }

    #[test]
    fn accumulates_relative_offsets() {
        let mut lines = vec![
            "const tl = createTimeline({ autoplay: false });".to_string(),
        ];
        for _ in 0..100 {
            lines.push("tl.add(box, { x: 10, duration: 200 }, \"+=1000\");".to_string());
        }
        lines.push("return tl;".to_string());
        let code = lines.join("\n");
        let extent = scan_timeline_extent_ms(&code).unwrap();
        assert!(extent >= 100_000, "extent={extent}");
        let cues = dense_cues();
        assert!(coverage_problem(120_000, &code, Some(&cues)).is_none());
    }

    #[test]
    fn rejects_short_relative_chain() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 200 }, \"+=1000\");\ntl.add(box, { x: 10, duration: 200 }, \"+=1000\");\nreturn tl;";
        let extent = scan_timeline_extent_ms(code).unwrap();
        assert!(extent < 96_000);
        let cues = dense_cues();
        assert!(coverage_problem(120_000, code, Some(&cues)).unwrap().contains("时间轴"));
    }

    #[test]
    fn unscannable_position_does_not_false_reject() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 200 }, \"+=1000\");\ntl.add(box, { x: 10, duration: 200 }, \"<\");\nreturn tl;";
        assert_eq!(scan_timeline_extent_ms(code), None);
        assert!(coverage_problem(12_000, code, None).is_none());
    }

    #[test]
    fn rejects_empty_cues_on_long_film() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 800 }, 400);\ntl.add(box, { x: 20, duration: 800 }, 100000);\nreturn tl;";
        let problem = coverage_problem(120_000, code, None).unwrap();
        assert!(problem.contains("参考分割为空"), "{problem}");
    }


    #[test]
    fn outside_window_absolute_times_must_be_conserved() {
        let film = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 1, duration: 400 }, 200);\ntl.add(box, { x: 2, duration: 400 }, 400);\ntl.add(box, { x: 3, duration: 400 }, 10000);\nreturn tl;";
        let times = collect_absolute_add_times(film).unwrap();
        assert!(times.contains(&200) && times.contains(&400) && times.contains(&10000));
        let dropped_tail = film.replace(", 10000);", ", 200);");
        let mid = outside_window_timeline_problem(film, &dropped_tail, 2_000, 6_000).unwrap();
        assert!(mid.contains("圈定范围外") && mid.contains("10000"), "{mid}");
        let moved_head = film.replace(", 200);", ", 9000);");
        let head = outside_window_timeline_problem(film, &moved_head, 8_000, 12_000).unwrap();
        assert!(head.contains("200"), "{head}");
        let local = film.replace("duration: 400 }, 400)", "duration: 200 }, 400)");
        assert!(outside_window_timeline_problem(film, &local, 0, 2_000).is_none());
    }

    #[test]
    fn outside_window_relative_times_must_be_conserved() {
        let film = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 1, duration: 400 }, 200);\ntl.add(box, { x: 2, duration: 400 }, \"+=1800\");\ntl.add(box, { x: 3, duration: 400 }, \"+=8000\");\nreturn tl;";
        let times = collect_resolved_add_times(film).unwrap();
        assert_eq!(times, vec![200, 2_000, 10_000]);
        let dropped_tail = film.replace(", \"+=8000\");", ", \"+=100\");");
        let mid = outside_window_timeline_problem(film, &dropped_tail, 500, 2_500).unwrap();
        assert!(mid.contains("圈定范围外") && mid.contains("10000"), "{mid}");
        let local = film.replace("duration: 400 }, \"+=1800\")", "duration: 200 }, \"+=1800\")");
        assert!(outside_window_timeline_problem(film, &local, 500, 2_500).is_none());
        let noisy = format!("{film}\ntl.add(box, {{ x: 9, duration: 200 }}, \"<\");");
        assert!(collect_resolved_add_times(&noisy).is_none());
        assert!(outside_window_timeline_problem(film, &noisy, 500, 2_500).is_none());
    }

    fn dense_cues() -> Vec<CueDraft> {
        vec![
            CueDraft {
                time_ms: 0,
                title: "开场".into(),
            },
            CueDraft {
                time_ms: 30_000,
                title: "展开".into(),
            },
            CueDraft {
                time_ms: 60_000,
                title: "深入".into(),
            },
            CueDraft {
                time_ms: 100_000,
                title: "收尾".into(),
            },
        ]
    }

    #[test]
    fn rejects_missing_create_timeline() {
        let code = "root.appendChild(document.createElement(\"div\"));\nreturn root;";
        let problem = coverage_problem(12_000, code, None).unwrap();
        assert!(problem.contains("createTimeline"), "{problem}");
    }

    #[test]
    fn rejects_single_duration_blanket() {
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { opacity: 1, duration: 100000 }, 0);\nreturn tl;";
        let problem = coverage_problem(120_000, code, None).unwrap();
        assert!(problem.contains("单段 duration"), "{problem}");
        assert!(problem.contains("100000"), "{problem}");
    }

    #[test]
    fn rejects_sparse_cues_on_long_film() {
        assert_eq!(min_cue_count(120_000), 4);
        let cues = vec![
            CueDraft {
                time_ms: 0,
                title: "开场".into(),
            },
            CueDraft {
                time_ms: 100_000,
                title: "收尾".into(),
            },
        ];
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 800 }, 400);\ntl.add(box, { x: 20, duration: 800 }, 100000);\nreturn tl;";
        let problem = coverage_problem(120_000, code, Some(&cues)).unwrap();
        assert!(problem.contains("参考分割只有"), "{problem}");
        assert!(problem.contains("至少需要 4"), "{problem}");
    }

    #[test]
    fn rejects_four_cues_clustered_in_first_30s() {
        // 与 TS 夹具 bad-cues-clustered-in-first-30s 对齐：条数够密，但全挤在前 30s。
        let cues = vec![
            CueDraft { time_ms: 0, title: "开场".into() },
            CueDraft { time_ms: 10_000, title: "前段甲".into() },
            CueDraft { time_ms: 20_000, title: "前段乙".into() },
            CueDraft { time_ms: 28_000, title: "前段丙".into() },
        ];
        let code = "const tl = createTimeline({ autoplay: false });\ntl.add(box, { x: 10, duration: 400 }, 200);\ntl.add(box, { x: 20, duration: 800 }, 100000);\nreturn tl;";
        let problem = coverage_problem(120_000, code, Some(&cues)).unwrap();
        assert!(problem.contains("参考分割"), "{problem}");
        assert!(problem.contains("28000") || problem.contains("28"), "{problem}");
    }

}
