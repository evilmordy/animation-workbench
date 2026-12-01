const AWAIT_MSG: &str = "无法解析：await 只能写在 async 函数里";
const YIELD_MSG: &str = "无法解析：yield 只能写在生成器里";
const MODULE_MSG: &str = "无法解析：不能使用 import 或 export";
const WITH_MSG: &str = "无法解析：不能使用 with";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Code,
    Line,
    Block,
    Single,
    Double,
    Template,
    Regex,
}

#[derive(Clone, Copy)]
enum Nest {
    Block,
    Object,
    Class,
    Function { async_fn: bool, generator: bool },
    Paren,
    Bracket,
    Interp,
}

#[derive(Clone, Copy)]
struct Expr {
    paren: i32,
    brace: i32,
    bracket: i32,
    async_fn: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lead {
    None,
    Async,
    Name { async_fn: bool, method: bool },
    MaybeArrow,
    Function { async_fn: bool, star: bool },
    Method { async_fn: bool },
    Class,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Prev {
    Start,
    Eq,
    Colon,
    Comma,
    LParen,
    LBracket,
    Return,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Hold {
    Await { after_for: bool, allowed: bool },
    Yield { allowed: bool },
    Import,
    Export,
    With,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tok {
    Word,
    Value,
    LParen,
    RParen,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Colon,
    Semi,
    Comma,
    Dot,
    Star,
    Eq,
    Other,
}

struct Scanner<'a> {
    code: &'a str,
    bytes: &'a [u8],
    index: usize,
    mode: Mode,
    class_depth: i32,
    nests: Vec<Nest>,
    exprs: Vec<Expr>,
    paren: i32,
    brace: i32,
    bracket: i32,
    lead: Lead,
    prev: Prev,
    prev_word: &'a str,
    after_dot: bool,
    regex_ok: bool,
    after_arrow: Option<bool>,
    hold: Option<Hold>,
    control_header: bool,
    control_body: bool,
}

pub fn function_body_syntax(code: &str) -> Option<&'static str> {
    Scanner::new(code).run()
}

impl<'a> Scanner<'a> {
    fn new(code: &'a str) -> Self {
        Self {
            code,
            bytes: code.as_bytes(),
            index: 0,
            mode: Mode::Code,
            class_depth: 0,
            nests: Vec::new(),
            exprs: Vec::new(),
            paren: 0,
            brace: 0,
            bracket: 0,
            lead: Lead::None,
            prev: Prev::Start,
            prev_word: "",
            after_dot: false,
            regex_ok: true,
            after_arrow: None,
            hold: None,
            control_header: false,
            control_body: false,
        }
    }

    fn run(mut self) -> Option<&'static str> {
        while self.index < self.bytes.len() {
            let before = self.index;
            if let Some(problem) = self.step() {
                return Some(problem);
            }
            if self.index == before {
                self.index += 1;
            }
        }
        None
    }

    fn step(&mut self) -> Option<&'static str> {
        let byte = self.bytes[self.index];
        let next = self.bytes.get(self.index + 1).copied().unwrap_or(0);
        if self.mode != Mode::Code {
            self.skip_literal(byte, next);
            return None;
        }
        if byte == b'/' && next == b'/' {
            self.mode = Mode::Line;
            self.index += 2;
            return None;
        }
        if byte == b'/' && next == b'*' {
            self.mode = Mode::Block;
            self.index += 2;
            return None;
        }
        if byte.is_ascii_whitespace() {
            self.index += 1;
            return None;
        }
        if byte == b'?' && next == b'.' {
            self.index += 2;
            if let Some(problem) = self.settle(Tok::Other) {
                return Some(problem);
            }
            self.after_dot = true;
            self.lead = Lead::None;
            self.prev = Prev::Other;
            self.regex_ok = false;
            return None;
        }
        if byte == b'\'' || byte == b'"' || byte == b'`' {
            if let Some(problem) = self.settle(Tok::Value) {
                return Some(problem);
            }
            self.mode = match byte {
                b'\'' => Mode::Single,
                b'"' => Mode::Double,
                _ => Mode::Template,
            };
            self.index += 1;
            self.saw_value();
            return None;
        }
        if byte == b'/' && self.regex_ok {
            if let Some(problem) = self.settle(Tok::Value) {
                return Some(problem);
            }
            self.mode = Mode::Regex;
            self.class_depth = 0;
            self.index += 1;
            self.saw_value();
            return None;
        }
        if self.ident_start(byte) {
            return self.word();
        }
        if byte.is_ascii_digit() {
            self.index += 1;
            while self.index < self.bytes.len()
                && (self.bytes[self.index].is_ascii_digit() || self.bytes[self.index] == b'.')
            {
                self.index += 1;
            }
            if let Some(problem) = self.settle(Tok::Value) {
                return Some(problem);
            }
            self.saw_value();
            return None;
        }
        self.symbol(byte, next)
    }

    fn skip_literal(&mut self, byte: u8, next: u8) {
        match self.mode {
            Mode::Line => {
                if byte == b'\n' {
                    self.mode = Mode::Code;
                }
                self.index += 1;
            }
            Mode::Block => {
                if byte == b'*' && next == b'/' {
                    self.mode = Mode::Code;
                    self.index += 2;
                } else {
                    self.index += 1;
                }
            }
            Mode::Single | Mode::Double | Mode::Template => {
                if byte == b'\\' {
                    self.index = (self.index + 2).min(self.bytes.len());
                    return;
                }
                if self.mode == Mode::Template && byte == b'$' && next == b'{' {
                    self.nests.push(Nest::Interp);
                    self.mode = Mode::Code;
                    self.index += 2;
                    self.regex_ok = true;
                    return;
                }
                let quote = match self.mode {
                    Mode::Single => b'\'',
                    Mode::Double => b'"',
                    _ => b'`',
                };
                if byte == quote {
                    self.mode = Mode::Code;
                }
                self.index += 1;
            }
            Mode::Regex => {
                if byte == b'\\' {
                    self.index = (self.index + 2).min(self.bytes.len());
                    return;
                }
                if byte == b'[' {
                    self.class_depth += 1;
                } else if byte == b']' && self.class_depth > 0 {
                    self.class_depth -= 1;
                } else if byte == b'/' && self.class_depth == 0 {
                    self.index += 1;
                    while self.index < self.bytes.len()
                        && self.bytes[self.index].is_ascii_alphabetic()
                    {
                        self.index += 1;
                    }
                    self.mode = Mode::Code;
                    return;
                }
                self.index += 1;
            }
            Mode::Code => self.index += 1,
        }
    }

    fn word(&mut self) -> Option<&'static str> {
        let start = self.index;
        self.index += 1;
        while self.index < self.bytes.len() && self.ident_part(self.bytes[self.index]) {
            self.index += 1;
        }
        let word = self.code.get(start..self.index).unwrap_or("");
        self.open_arrow(Tok::Word);
        if self.after_dot {
            self.after_dot = false;
            if let Some(problem) = self.settle_hold(Tok::Value) {
                return Some(problem);
            }
            self.saw_value();
            return None;
        }
        if let Some(problem) = self.settle_hold(Tok::Word) {
            return Some(problem);
        }
        self.keyword(word);
        None
    }

    fn keyword(&mut self, word: &'a str) {
        if self.control_body && !matches!(word, "if" | "for" | "while" | "catch") {
            self.control_body = false;
        }
        match word {
            "await" => {
                let after_for = self.prev_word == "for";
                self.prev_word = "";
                self.hold = Some(Hold::Await {
                    after_for,
                    allowed: self.allows_await(),
                });
                self.lead = Lead::None;
                self.regex_ok = true;
                return;
            }
            "yield" => {
                self.hold = Some(Hold::Yield {
                    allowed: self.allows_yield(),
                });
                self.lead = Lead::None;
                self.regex_ok = true;
                self.prev_word = "";
                return;
            }
            "import" => {
                self.hold = Some(Hold::Import);
                self.lead = Lead::None;
                self.regex_ok = true;
                return;
            }
            "export" => {
                self.hold = Some(Hold::Export);
                self.lead = Lead::None;
                self.regex_ok = true;
                return;
            }
            "with" => {
                self.hold = Some(Hold::With);
                self.lead = Lead::None;
                self.regex_ok = true;
                return;
            }
            "async" => {
                self.lead = Lead::Async;
                self.saw_gap();
                self.prev_word = "";
                return;
            }
            "function" => {
                let async_fn = self.lead == Lead::Async;
                self.lead = Lead::Function {
                    async_fn,
                    star: false,
                };
                self.saw_gap();
                self.prev_word = "";
                return;
            }
            "class" => {
                self.lead = Lead::Class;
                self.saw_gap();
                self.prev_word = "";
                return;
            }
            "return" => {
                self.lead = Lead::None;
                self.prev = Prev::Return;
                self.regex_ok = true;
                self.after_dot = false;
                self.prev_word = "";
                return;
            }
            "for" | "if" | "while" | "switch" | "catch" => {
                self.lead = Lead::None;
                self.control_header = true;
                self.control_body = false;
                self.saw_gap();
                self.prev_word = word;
                return;
            }
            "else" | "do" | "try" | "finally" => {
                self.lead = Lead::None;
                self.control_header = false;
                self.control_body = true;
                self.saw_gap();
                self.prev_word = "";
                return;
            }
            _ => {}
        }
        match self.lead {
            Lead::Async => {
                self.lead = Lead::Name {
                    async_fn: true,
                    method: false,
                }
            }
            Lead::Function { .. } | Lead::Class | Lead::MaybeArrow => {}
            _ => {
                if self.in_object() {
                    self.lead = Lead::Name {
                        async_fn: false,
                        method: true,
                    };
                } else {
                    self.lead = Lead::None;
                }
            }
        }
        self.prev_word = word;
        self.saw_value();
    }

    fn symbol(&mut self, byte: u8, next: u8) -> Option<&'static str> {
        if byte == b'=' && next == b'>' {
            let async_fn = matches!(
                self.lead,
                Lead::Name { async_fn: true, .. } | Lead::MaybeArrow
            );
            self.lead = Lead::None;
            self.index += 2;
            if let Some(problem) = self.settle_hold(Tok::Other) {
                return Some(problem);
            }
            self.after_arrow = Some(async_fn);
            self.prev = Prev::Other;
            self.regex_ok = true;
            self.after_dot = false;
            self.prev_word = "";
            return None;
        }
        let tok = match byte {
            b'(' => Tok::LParen,
            b')' => Tok::RParen,
            b'[' => Tok::LBracket,
            b']' => Tok::RBracket,
            b'{' => Tok::LBrace,
            b'}' => Tok::RBrace,
            b':' => Tok::Colon,
            b';' => Tok::Semi,
            b',' => Tok::Comma,
            b'.' => Tok::Dot,
            b'*' => Tok::Star,
            b'=' => Tok::Eq,
            _ => Tok::Other,
        };
        if self.open_arrow(tok) {
            self.index += 1;
            return None;
        }
        if let Some(problem) = self.settle(tok) {
            return Some(problem);
        }
        self.apply_symbol(tok);
        self.index += 1;
        None
    }

    fn open_arrow(&mut self, tok: Tok) -> bool {
        let Some(async_fn) = self.after_arrow.take() else {
            self.end_exprs(tok);
            return false;
        };
        if tok == Tok::LBrace {
            self.push_function(async_fn, false);
            return true;
        }
        self.exprs.push(Expr {
            paren: self.paren,
            brace: self.brace,
            bracket: self.bracket,
            async_fn,
        });
        self.end_exprs(tok);
        false
    }

    fn settle(&mut self, tok: Tok) -> Option<&'static str> {
        self.settle_hold(tok)
    }

    fn settle_hold(&mut self, tok: Tok) -> Option<&'static str> {
        let Some(hold) = self.hold.take() else {
            return None;
        };
        match hold {
            Hold::Await { after_for, allowed } => {
                if after_for && !allowed {
                    return Some(AWAIT_MSG);
                }
                if !after_for && !allowed && !matches!(tok, Tok::Colon | Tok::LParen) {
                    return Some(AWAIT_MSG);
                }
                None
            }
            Hold::Yield { allowed } => {
                if tok == Tok::Colon {
                    return None;
                }
                if tok == Tok::LParen && self.in_object() {
                    return None;
                }
                if !allowed {
                    return Some(YIELD_MSG);
                }
                None
            }
            Hold::Import => {
                if matches!(tok, Tok::LParen | Tok::Colon) {
                    None
                } else {
                    Some(MODULE_MSG)
                }
            }
            Hold::Export => {
                if tok == Tok::Colon {
                    None
                } else {
                    Some(MODULE_MSG)
                }
            }
            Hold::With => {
                if tok == Tok::Colon || (tok == Tok::LParen && self.in_object()) {
                    None
                } else if tok == Tok::LParen {
                    Some(WITH_MSG)
                } else {
                    None
                }
            }
        }
    }

    fn apply_symbol(&mut self, tok: Tok) {
        match tok {
            Tok::LParen => {
                match self.lead {
                    Lead::Async => self.lead = Lead::MaybeArrow,
                    Lead::Name { async_fn, .. } => {
                        self.lead = Lead::Name {
                            async_fn,
                            method: true,
                        }
                    }
                    Lead::Function { .. } | Lead::Class | Lead::MaybeArrow => {}
                    _ => self.lead = Lead::None,
                }
                self.nests.push(Nest::Paren);
                self.paren += 1;
                self.prev = Prev::LParen;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::RParen => {
                if matches!(self.nests.last(), Some(Nest::Paren)) {
                    self.nests.pop();
                }
                if self.paren > 0 {
                    self.paren -= 1;
                }
                match self.lead {
                    Lead::Name {
                        async_fn,
                        method: true,
                    } => self.lead = Lead::Method { async_fn },
                    Lead::MaybeArrow | Lead::Function { .. } => {}
                    _ => self.lead = Lead::None,
                }
                if self.control_header {
                    self.control_header = false;
                    self.control_body = true;
                }
                self.prev = Prev::Other;
                self.regex_ok = false;
                self.after_dot = false;
            }
            Tok::LBracket => {
                self.nests.push(Nest::Bracket);
                self.bracket += 1;
                self.lead = Lead::None;
                self.prev = Prev::LBracket;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::RBracket => {
                if matches!(self.nests.last(), Some(Nest::Bracket)) {
                    self.nests.pop();
                }
                if self.bracket > 0 {
                    self.bracket -= 1;
                }
                self.saw_value();
            }
            Tok::LBrace => {
                if self.control_body {
                    self.control_body = false;
                    self.push_plain(Nest::Block);
                } else if let Lead::Function { async_fn, star } = self.lead {
                    self.push_function(async_fn, star);
                } else if let Lead::Method { async_fn } = self.lead {
                    self.push_function(async_fn, false);
                } else if self.lead == Lead::Class {
                    self.lead = Lead::None;
                    self.push_plain(Nest::Class);
                } else if self.object_brace() {
                    self.lead = Lead::None;
                    self.push_plain(Nest::Object);
                } else {
                    self.lead = Lead::None;
                    self.push_plain(Nest::Block);
                }
            }
            Tok::RBrace => {
                if matches!(self.nests.last(), Some(Nest::Interp)) {
                    self.nests.pop();
                    self.mode = Mode::Template;
                    self.regex_ok = true;
                    self.lead = Lead::None;
                    self.prev = Prev::Other;
                    return;
                }
                if matches!(
                    self.nests.last(),
                    Some(Nest::Function { .. } | Nest::Block | Nest::Object | Nest::Class)
                ) {
                    self.nests.pop();
                    if self.brace > 0 {
                        self.brace -= 1;
                    }
                }
                self.saw_value();
            }
            Tok::Colon => {
                self.lead = Lead::None;
                self.prev = Prev::Colon;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::Semi => {
                self.lead = Lead::None;
                self.control_body = false;
                self.prev = Prev::Other;
                self.regex_ok = true;
                self.after_dot = false;
                self.prev_word = "";
            }
            Tok::Comma => {
                if !matches!(self.lead, Lead::MaybeArrow | Lead::Function { .. }) {
                    self.lead = Lead::None;
                }
                self.prev = Prev::Comma;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::Dot => {
                self.after_dot = true;
                self.lead = Lead::None;
                self.prev = Prev::Other;
                self.regex_ok = false;
            }
            Tok::Star => {
                if let Lead::Function { async_fn, .. } = self.lead {
                    self.lead = Lead::Function {
                        async_fn,
                        star: true,
                    };
                } else {
                    self.lead = Lead::None;
                }
                self.prev = Prev::Other;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::Eq => {
                if !matches!(self.lead, Lead::MaybeArrow | Lead::Function { .. }) {
                    self.lead = Lead::None;
                }
                self.prev = Prev::Eq;
                self.regex_ok = true;
                self.after_dot = false;
            }
            Tok::Other | Tok::Word | Tok::Value => {
                self.lead = Lead::None;
                self.prev = Prev::Other;
                self.regex_ok = true;
                self.after_dot = false;
            }
        }
    }

    fn end_exprs(&mut self, tok: Tok) {
        if !matches!(
            tok,
            Tok::Semi | Tok::Comma | Tok::RParen | Tok::RBracket | Tok::RBrace
        ) {
            return;
        }
        while let Some(expr) = self.exprs.last().copied() {
            if self.paren != expr.paren || self.brace != expr.brace || self.bracket != expr.bracket
            {
                break;
            }
            self.exprs.pop();
        }
    }

    fn push_function(&mut self, async_fn: bool, generator: bool) {
        self.nests.push(Nest::Function {
            async_fn,
            generator,
        });
        self.brace += 1;
        self.lead = Lead::None;
        self.prev = Prev::Other;
        self.regex_ok = true;
        self.after_dot = false;
    }

    fn push_plain(&mut self, nest: Nest) {
        self.nests.push(nest);
        self.brace += 1;
        self.lead = Lead::None;
        self.prev = Prev::Other;
        self.regex_ok = true;
        self.after_dot = false;
    }

    fn object_brace(&self) -> bool {
        matches!(
            self.prev,
            Prev::Eq | Prev::Colon | Prev::Comma | Prev::LParen | Prev::LBracket | Prev::Return
        )
    }

    fn in_object(&self) -> bool {
        matches!(self.nests.last(), Some(Nest::Object | Nest::Class))
    }

    fn allows_await(&self) -> bool {
        if let Some(expr) = self.exprs.last() {
            return expr.async_fn;
        }
        for nest in self.nests.iter().rev() {
            if let Nest::Function { async_fn, .. } = nest {
                return *async_fn;
            }
        }
        false
    }

    fn allows_yield(&self) -> bool {
        if !self.exprs.is_empty() {
            return false;
        }
        for nest in self.nests.iter().rev() {
            if let Nest::Function { generator, .. } = nest {
                return *generator;
            }
        }
        false
    }

    fn saw_value(&mut self) {
        self.prev = Prev::Other;
        self.regex_ok = false;
        self.after_dot = false;
    }

    fn saw_gap(&mut self) {
        self.prev = Prev::Other;
        self.regex_ok = true;
        self.after_dot = false;
    }

    fn ident_start(&self, byte: u8) -> bool {
        byte.is_ascii_alphabetic() || byte == b'_' || byte == b'$' || byte >= 128
    }

    fn ident_part(&self, byte: u8) -> bool {
        byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || byte >= 128
    }
}

#[cfg(test)]
mod tests {
    use super::function_body_syntax;

    #[test]
    fn rejects_top_level_await_and_keeps_nested_async() {
        assert!(function_body_syntax("await animate(root);\nreturn root;")
            .unwrap()
            .contains("await"));
        assert!(function_body_syntax("async function f(){ await 1 }\nreturn root;").is_none());
        assert!(
            function_body_syntax("const run = async () => { await 1 };\nreturn root;").is_none()
        );
        assert!(
            function_body_syntax("const run = async x => { await x };\nreturn root;").is_none()
        );
        assert!(function_body_syntax(
            "async function f(){ function g(){ await 1 } }\nreturn root;"
        )
        .unwrap()
        .contains("await"));
        assert!(
            function_body_syntax("for await (const x of []) {}\nreturn root;")
                .unwrap()
                .contains("await")
        );
        assert!(function_body_syntax("class A { async m(){ await 1 } }\nreturn root;").is_none());
        assert!(
            function_body_syntax("const o = { async m(){ await 1 } };\nreturn root;").is_none()
        );
        assert!(function_body_syntax("const o = { await: 1 };\nreturn root;").is_none());
        assert!(function_body_syntax("return root.await;").is_none());
        assert!(function_body_syntax("return root?.await;").is_none());
        assert!(function_body_syntax("const re = /await/;\nreturn root;").is_none());
        assert!(function_body_syntax("/* await */\nreturn root;").is_none());
        assert!(function_body_syntax("const s = \"await\";\nreturn root;").is_none());
        assert!(function_body_syntax("const s = `await ${1}`;\nreturn root;").is_none());
    }

    #[test]
    fn rejects_module_syntax_yield_and_with() {
        assert!(function_body_syntax("import x from \"y\";\nreturn root;")
            .unwrap()
            .contains("import"));
        assert!(function_body_syntax("export const x = 1;\nreturn root;")
            .unwrap()
            .contains("import"));
        assert!(function_body_syntax("import.meta;\nreturn root;")
            .unwrap()
            .contains("import"));
        assert!(function_body_syntax("const x = import(\"y\");\nreturn root;").is_none());
        assert!(function_body_syntax("yield 1;\nreturn root;")
            .unwrap()
            .contains("yield"));
        assert!(function_body_syntax("function* g(){ yield 1 }\nreturn root;").is_none());
        assert!(
            function_body_syntax("function* g(){ function h(){ yield 1 } }\nreturn root;")
                .unwrap()
                .contains("yield")
        );
        assert!(function_body_syntax("with (root) {}\nreturn root;")
            .unwrap()
            .contains("with"));
        assert!(
            function_body_syntax("if (root) { with (root) {} }\nreturn root;")
                .unwrap()
                .contains("with")
        );
        assert!(function_body_syntax("const o = { with(a){ return a } };\nreturn root;").is_none());
        assert!(function_body_syntax("const o = { export: 1 };\nreturn root;").is_none());
    }
}
