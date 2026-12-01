const UNBALANCED = "代码不完整：括号没有成对。";
const OPEN_TEXT = "代码不完整：字符串或模板没有结束。";
const OPEN_COMMENT = "代码不完整：注释没有结束。";
const CUT_OFF = "代码不完整：语句被截断。";
const EMPTY_FN = "有空函数体。请写完整语句，不要留空壳。";

const OPEN_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "class",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "catch",
  "import",
  "export",
  "new",
  "delete",
  "void",
  "typeof",
  "case",
  "throw",
  "do",
  "try",
  "finally",
  "extends",
  "in",
  "of",
  "instanceof",
  "yield",
  "await",
  "with",
]);

type Last = "other" | "fn" | "fnparen" | "arrow";
type Frame =
  | { kind: "brace"; fn: boolean; at: number }
  | { kind: "paren"; fn: boolean }
  | { kind: "bracket" }
  | { kind: "interp" };
type Mode = "code" | "template" | "squote" | "dquote" | "line" | "block" | "regex";

function isIdentStart(char: string): boolean {
  return /[A-Za-z_$]/.test(char) || char.charCodeAt(0) > 127;
}

function isIdentPart(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char) || char.charCodeAt(0) > 127;
}

function bodyIsEmpty(body: string): boolean {
  let index = 0;
  while (index < body.length) {
    const char = body[index] ?? "";
    const next = body[index + 1] ?? "";
    if (char === "/" && next === "/") {
      index += 2;
      while (index < body.length && body[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = body.indexOf("*/", index + 2);
      if (end < 0) return false;
      index = end + 2;
      continue;
    }
    if (!/\s/.test(char)) return false;
    index += 1;
  }
  return true;
}

export function checkStructure(code: string): string | null {
  const frames: Frame[] = [];
  let mode: Mode = "code";
  let classDepth = 0;
  let last: Last = "other";
  let afterDot = false;
  let canEnd = false;
  let regexOk = true;
  let sawToken = false;
  let index = 0;

  const asValue = () => {
    sawToken = true;
    canEnd = true;
    regexOk = false;
    last = "other";
    afterDot = false;
  };
  const asGap = () => {
    sawToken = true;
    canEnd = false;
    regexOk = true;
    last = "other";
    afterDot = false;
  };

  while (index < code.length) {
    const char = code[index] ?? "";
    const next = code[index + 1] ?? "";

    if (mode === "line") {
      if (char === "\n") mode = "code";
      index += 1;
      continue;
    }
    if (mode === "block") {
      if (char === "*" && next === "/") {
        mode = "code";
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === "squote" || mode === "dquote") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if ((mode === "squote" && char === "'") || (mode === "dquote" && char === '"')) {
        mode = "code";
        asValue();
      }
      index += 1;
      continue;
    }
    if (mode === "template") {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "`") {
        mode = "code";
        asValue();
        index += 1;
        continue;
      }
      if (char === "$" && next === "{") {
        frames.push({ kind: "interp" });
        mode = "code";
        asGap();
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    if (mode === "regex") {
      if (char === "\n") return OPEN_TEXT;
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === "[") classDepth += 1;
      else if (char === "]" && classDepth > 0) classDepth -= 1;
      else if (char === "/" && classDepth === 0) {
        index += 1;
        while (index < code.length && /[a-z]/i.test(code[index] ?? "")) index += 1;
        mode = "code";
        asValue();
        continue;
      }
      index += 1;
      continue;
    }

    if (char === "/" && next === "/") {
      mode = "line";
      index += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      mode = "block";
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      mode = char === "'" ? "squote" : "dquote";
      index += 1;
      continue;
    }
    if (char === "`") {
      mode = "template";
      index += 1;
      continue;
    }
    if (char === "/" && regexOk) {
      mode = "regex";
      classDepth = 0;
      index += 1;
      continue;
    }
    if (char === "/") {
      sawToken = true;
      last = "other";
      afterDot = false;
      canEnd = false;
      regexOk = true;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (isIdentStart(char)) {
      const start = index;
      index += 1;
      while (index < code.length && isIdentPart(code[index] ?? "")) index += 1;
      const word = code.slice(start, index);
      sawToken = true;
      if (afterDot) {
        afterDot = false;
        last = "other";
        canEnd = true;
        regexOk = false;
        continue;
      }
      if (word === "function") {
        last = "fn";
        canEnd = false;
        regexOk = false;
        continue;
      }
      if (last === "fn") {
        canEnd = false;
        regexOk = false;
        continue;
      }
      if (word === "return") {
        last = "other";
        canEnd = true;
        regexOk = true;
        continue;
      }
      last = "other";
      if (OPEN_KEYWORDS.has(word)) {
        canEnd = false;
        regexOk = true;
      } else {
        canEnd = true;
        regexOk = false;
      }
      continue;
    }
    if (/[0-9]/.test(char)) {
      index += 1;
      while (index < code.length && /[0-9.]/.test(code[index] ?? "")) index += 1;
      asValue();
      continue;
    }
    if (char === "=" && next === ">") {
      sawToken = true;
      last = "arrow";
      canEnd = false;
      regexOk = true;
      afterDot = false;
      index += 2;
      continue;
    }
    if (char === "(") {
      frames.push({ kind: "paren", fn: last === "fn" });
      asGap();
      index += 1;
      continue;
    }
    if (char === ")") {
      const frame = frames.pop();
      if (!frame || frame.kind !== "paren") return UNBALANCED;
      sawToken = true;
      last = frame.fn ? "fnparen" : "other";
      canEnd = true;
      regexOk = false;
      afterDot = false;
      index += 1;
      continue;
    }
    if (char === "[") {
      frames.push({ kind: "bracket" });
      asGap();
      index += 1;
      continue;
    }
    if (char === "]") {
      const frame = frames.pop();
      if (!frame || frame.kind !== "bracket") return UNBALANCED;
      asValue();
      index += 1;
      continue;
    }
    if (char === "{") {
      frames.push({ kind: "brace", fn: last === "fnparen" || last === "arrow", at: index });
      asGap();
      index += 1;
      continue;
    }
    if (char === "}") {
      const frame = frames.pop();
      if (!frame) return UNBALANCED;
      if (frame.kind === "interp") {
        mode = "template";
        asGap();
        index += 1;
        continue;
      }
      if (frame.kind !== "brace") return UNBALANCED;
      if (frame.fn && bodyIsEmpty(code.slice(frame.at + 1, index))) return EMPTY_FN;
      asValue();
      index += 1;
      continue;
    }
    if (char === ".") {
      sawToken = true;
      afterDot = true;
      canEnd = false;
      regexOk = false;
      last = "other";
      index += 1;
      continue;
    }
    sawToken = true;
    last = "other";
    afterDot = false;
    canEnd = char === ";";
    regexOk = true;
    index += 1;
  }

  if (mode === "squote" || mode === "dquote" || mode === "template" || mode === "regex") return OPEN_TEXT;
  if (mode === "block") return OPEN_COMMENT;
  if (frames.length > 0) return UNBALANCED;
  if (sawToken && !canEnd) return CUT_OFF;
  return null;
}
