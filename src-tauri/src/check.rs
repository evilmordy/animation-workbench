const UNBALANCED: &str = "代码不完整：括号没有成对。";
const OPEN_TEXT: &str = "代码不完整：字符串或模板没有结束。";
const OPEN_COMMENT: &str = "代码不完整：注释没有结束。";
const CUT_OFF: &str = "代码不完整：语句被截断。";
const EMPTY_FN: &str = "有空函数体。请写完整语句，不要留空壳。";

const BANNED: &[&str] = &[
    "gsap",
    "greensock",
    "tweenmax",
    "tweenlite",
    "timelinemax",
    "timelinelite",
    "scrolltrigger",
    "scrollsmoother",
    "morphsvgplugin",
    "drawsvgplugin",
    "motionpathplugin",
    "customease",
    "gsap-core",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Last {
    Other,
    Fn,
    FnParen,
    Arrow,
}

#[derive(Clone, Copy)]
enum Frame {
    Brace { function: bool, at: usize },
    Paren { function: bool },
    Bracket,
    Interp,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Code,
    Template,
    Single,
    Double,
    Line,
    Block,
    Regex,
}

fn ident_start(byte: u8) -> bool {
    byte.is_ascii_alphabetic() || byte == b'_' || byte == b'$' || byte >= 128
}

fn ident_part(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || byte >= 128
}

fn word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn open_keyword(word: &str) -> bool {
    matches!(
        word,
        "const"
            | "let"
            | "var"
            | "class"
            | "if"
            | "else"
            | "for"
            | "while"
            | "switch"
            | "catch"
            | "import"
            | "export"
            | "new"
            | "delete"
            | "void"
            | "typeof"
            | "case"
            | "throw"
            | "do"
            | "try"
            | "finally"
            | "extends"
            | "in"
            | "of"
            | "instanceof"
            | "yield"
            | "await"
            | "with"
    )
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
            let before = index == 0 || !word_byte(bytes[index - 1]);
            let after =
                index + needle.len() == bytes.len() || !word_byte(bytes[index + needle.len()]);
            if before && after {
                return true;
            }
        }
        index += 1;
    }
    false
}

fn body_is_empty(body: &str) -> bool {
    let bytes = body.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied().unwrap_or(0);
        if byte == b'/' && next == b'/' {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        if byte == b'/' && next == b'*' {
            index += 2;
            let mut closed = false;
            while index + 1 < bytes.len() {
                if bytes[index] == b'*' && bytes[index + 1] == b'/' {
                    index += 2;
                    closed = true;
                    break;
                }
                index += 1;
            }
            if !closed {
                return false;
            }
            continue;
        }
        if !byte.is_ascii_whitespace() {
            return false;
        }
        index += 1;
    }
    true
}

pub fn check_structure(code: &str) -> Option<&'static str> {
    let bytes = code.as_bytes();
    let mut frames: Vec<Frame> = Vec::new();
    let mut mode = Mode::Code;
    let mut class_depth = 0i32;
    let mut last = Last::Other;
    let mut after_dot = false;
    let mut can_end = false;
    let mut regex_ok = true;
    let mut saw_token = false;
    let mut index = 0usize;

    while index < bytes.len() {
        let byte = bytes[index];
        let next = bytes.get(index + 1).copied().unwrap_or(0);

        if mode == Mode::Line {
            if byte == b'\n' {
                mode = Mode::Code;
            }
            index += 1;
            continue;
        }
        if mode == Mode::Block {
            if byte == b'*' && next == b'/' {
                mode = Mode::Code;
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if mode == Mode::Single || mode == Mode::Double {
            if byte == b'\\' {
                index += 1;
                if index < bytes.len() {
                    index += 1;
                }
                continue;
            }
            let quote = if mode == Mode::Single { b'\'' } else { b'"' };
            if byte == quote {
                mode = Mode::Code;
                saw_token = true;
                can_end = true;
                regex_ok = false;
                last = Last::Other;
                after_dot = false;
            }
            index += 1;
            continue;
        }
        if mode == Mode::Template {
            if byte == b'\\' {
                index += 1;
                if index < bytes.len() {
                    index += 1;
                }
                continue;
            }
            if byte == b'`' {
                mode = Mode::Code;
                saw_token = true;
                can_end = true;
                regex_ok = false;
                last = Last::Other;
                after_dot = false;
                index += 1;
                continue;
            }
            if byte == b'$' && next == b'{' {
                frames.push(Frame::Interp);
                mode = Mode::Code;
                saw_token = true;
                can_end = false;
                regex_ok = true;
                last = Last::Other;
                after_dot = false;
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if mode == Mode::Regex {
            if byte == b'\n' {
                return Some(OPEN_TEXT);
            }
            if byte == b'\\' {
                index += 1;
                if index < bytes.len() {
                    index += 1;
                }
                continue;
            }
            if byte == b'[' {
                class_depth += 1;
            } else if byte == b']' && class_depth > 0 {
                class_depth -= 1;
            } else if byte == b'/' && class_depth == 0 {
                index += 1;
                while index < bytes.len() && bytes[index].is_ascii_alphabetic() {
                    index += 1;
                }
                mode = Mode::Code;
                saw_token = true;
                can_end = true;
                regex_ok = false;
                last = Last::Other;
                after_dot = false;
                continue;
            }
            index += 1;
            continue;
        }

        if byte == b'/' && next == b'/' {
            mode = Mode::Line;
            index += 2;
            continue;
        }
        if byte == b'/' && next == b'*' {
            mode = Mode::Block;
            index += 2;
            continue;
        }
        if byte == b'\'' || byte == b'"' {
            mode = if byte == b'\'' {
                Mode::Single
            } else {
                Mode::Double
            };
            index += 1;
            continue;
        }
        if byte == b'`' {
            mode = Mode::Template;
            index += 1;
            continue;
        }
        if byte == b'/' && regex_ok {
            mode = Mode::Regex;
            class_depth = 0;
            index += 1;
            continue;
        }
        if byte == b'/' {
            saw_token = true;
            last = Last::Other;
            after_dot = false;
            can_end = false;
            regex_ok = true;
            index += 1;
            continue;
        }
        if byte.is_ascii_whitespace() {
            index += 1;
            continue;
        }
        if ident_start(byte) {
            let start = index;
            index += 1;
            while index < bytes.len() && ident_part(bytes[index]) {
                index += 1;
            }
            let word = std::str::from_utf8(&bytes[start..index]).unwrap_or("");
            saw_token = true;
            if after_dot {
                after_dot = false;
                last = Last::Other;
                can_end = true;
                regex_ok = false;
                continue;
            }
            if word == "function" {
                last = Last::Fn;
                can_end = false;
                regex_ok = false;
                continue;
            }
            if last == Last::Fn {
                can_end = false;
                regex_ok = false;
                continue;
            }
            if word == "return" {
                last = Last::Other;
                can_end = true;
                regex_ok = true;
                continue;
            }
            last = Last::Other;
            if open_keyword(word) {
                can_end = false;
                regex_ok = true;
            } else {
                can_end = true;
                regex_ok = false;
            }
            continue;
        }
        if byte.is_ascii_digit() {
            index += 1;
            while index < bytes.len() && (bytes[index].is_ascii_digit() || bytes[index] == b'.') {
                index += 1;
            }
            saw_token = true;
            can_end = true;
            regex_ok = false;
            last = Last::Other;
            after_dot = false;
            continue;
        }
        if byte == b'=' && next == b'>' {
            saw_token = true;
            last = Last::Arrow;
            can_end = false;
            regex_ok = true;
            after_dot = false;
            index += 2;
            continue;
        }
        if byte == b'(' {
            frames.push(Frame::Paren {
                function: last == Last::Fn,
            });
            saw_token = true;
            can_end = false;
            regex_ok = true;
            last = Last::Other;
            after_dot = false;
            index += 1;
            continue;
        }
        if byte == b')' {
            let Some(frame) = frames.pop() else {
                return Some(UNBALANCED);
            };
            let Frame::Paren { function } = frame else {
                return Some(UNBALANCED);
            };
            saw_token = true;
            last = if function { Last::FnParen } else { Last::Other };
            can_end = true;
            regex_ok = false;
            after_dot = false;
            index += 1;
            continue;
        }
        if byte == b'[' {
            frames.push(Frame::Bracket);
            saw_token = true;
            can_end = false;
            regex_ok = true;
            last = Last::Other;
            after_dot = false;
            index += 1;
            continue;
        }
        if byte == b']' {
            let Some(frame) = frames.pop() else {
                return Some(UNBALANCED);
            };
            if !matches!(frame, Frame::Bracket) {
                return Some(UNBALANCED);
            }
            saw_token = true;
            can_end = true;
            regex_ok = false;
            last = Last::Other;
            after_dot = false;
            index += 1;
            continue;
        }
        if byte == b'{' {
            frames.push(Frame::Brace {
                function: last == Last::FnParen || last == Last::Arrow,
                at: index,
            });
            saw_token = true;
            can_end = false;
            regex_ok = true;
            last = Last::Other;
            after_dot = false;
            index += 1;
            continue;
        }
        if byte == b'}' {
            let Some(frame) = frames.pop() else {
                return Some(UNBALANCED);
            };
            match frame {
                Frame::Interp => {
                    mode = Mode::Template;
                    saw_token = true;
                    can_end = false;
                    regex_ok = true;
                    last = Last::Other;
                    after_dot = false;
                    index += 1;
                }
                Frame::Brace { function, at } => {
                    if function && body_is_empty(&code[at + 1..index]) {
                        return Some(EMPTY_FN);
                    }
                    saw_token = true;
                    can_end = true;
                    regex_ok = false;
                    last = Last::Other;
                    after_dot = false;
                    index += 1;
                }
                Frame::Paren { .. } | Frame::Bracket => return Some(UNBALANCED),
            }
            continue;
        }
        if byte == b'.' {
            saw_token = true;
            after_dot = true;
            can_end = false;
            regex_ok = false;
            last = Last::Other;
            index += 1;
            continue;
        }
        saw_token = true;
        last = Last::Other;
        after_dot = false;
        can_end = byte == b';';
        regex_ok = true;
        index += 1;
    }

    if matches!(
        mode,
        Mode::Single | Mode::Double | Mode::Template | Mode::Regex
    ) {
        return Some(OPEN_TEXT);
    }
    if mode == Mode::Block {
        return Some(OPEN_COMMENT);
    }
    if !frames.is_empty() {
        return Some(UNBALANCED);
    }
    if saw_token && !can_end {
        return Some(CUT_OFF);
    }
    None
}

pub(crate) fn strip_js_comments(code: &str, keep_strings: bool) -> String {
    let mut out = String::with_capacity(code.len());
    let mut chars = code.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '/' && chars.peek() == Some(&'/') {
            chars.next();
            for next in chars.by_ref() {
                if next == '\n' {
                    break;
                }
            }
            out.push(' ');
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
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
        if ch == '\'' || ch == '"' || ch == '`' {
            let quote = ch;
            if keep_strings {
                out.push(ch);
            }
            while let Some(next) = chars.next() {
                if keep_strings {
                    out.push(next);
                }
                if next == '\\' {
                    if let Some(esc) = chars.next() {
                        if keep_strings {
                            out.push(esc);
                        }
                    }
                    continue;
                }
                if next == quote {
                    break;
                }
            }
            if !keep_strings {
                out.push(' ');
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn banned_import(code: &str) -> Option<String> {
    let bytes = code.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'"' || bytes[index] == b'\'' {
            let quote = bytes[index];
            let start = index + 1;
            index += 1;
            while index < bytes.len() && bytes[index] != quote {
                if bytes[index] == b'\\' {
                    index += 2;
                } else {
                    index += 1;
                }
            }
            if index > bytes.len() || start > index {
                break;
            }
            let spec = code.get(start..index).unwrap_or("");
            let window_start = start.saturating_sub(24);
            let window = code.get(window_start..start).unwrap_or("").to_lowercase();
            let lowered = spec.to_lowercase();
            if (window.contains("from") || window.contains("import") || window.contains("require"))
                && (lowered.contains("gsap") || lowered.contains("greensock"))
            {
                return Some(spec.to_string());
            }
            if index < bytes.len() {
                index += 1;
            }
            continue;
        }
        index += 1;
    }
    None
}

pub fn find_banned_library(code: &str) -> Option<String> {
    let lower = code.to_lowercase();
    if lower.contains("greensock.com") || lower.contains("/gsap") {
        return Some("gsap".to_string());
    }
    if let Some(imported) = banned_import(code) {
        return Some(imported);
    }
    let stripped = strip_js_comments(code, false).to_lowercase();
    for word in BANNED {
        if has_word(&stripped, word) {
            return Some((*word).to_string());
        }
    }
    None
}

pub fn find_legacy_anime(code: &str) -> bool {
    has_word(&strip_js_comments(code, false).to_lowercase(), "anime")
}

pub fn has_root(code: &str) -> bool {
    has_word(code, "root")
}
