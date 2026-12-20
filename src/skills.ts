import {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_INJECT_CHARS,
  MAX_SKILL_SLUG_CHARS,
  MAX_SKILLS,
} from "./shared";

export {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_INJECT_CHARS,
  MAX_SKILL_SLUG_CHARS,
  MAX_SKILLS,
};

export const SKILL_NAME_INVALID = "风格 Skill 名称不合法";
export const SKILL_TOO_MANY = "风格 Skill 太多";
export const SKILL_TOO_LARGE = "风格 Skill 太大";
export const SKILL_DIR_MISSING = "找不到内置风格目录";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const KEY_PATTERN = /^[a-z][a-z0-9-]*$/;

export type SkillSource = "builtin" | "user";

export type SkillInfo = {
  slug: string;
  name: string;
  description: string;
  source: SkillSource;
  editable?: boolean;
};

export type SkillDetail = SkillInfo & {
  body: string;
};

export type SkillIssue = {
  slug: string;
  message: string;
};

export type SkillCatalog = {
  skills: SkillInfo[];
  errors: SkillIssue[];
};

export type SkillText = {
  name: string;
  body: string;
};

export type SkillDocument = SkillText & {
  slug: string;
  description: string;
  source: SkillSource;
};

export function charLength(value: string): number {
  return Array.from(value).length;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function isSkillSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SKILL_SLUG_CHARS && SLUG_PATTERN.test(value);
}

export function suggestSkillSlug(input: string): string {
  const base = input
    .trim()
    .replace(/\.(md|markdown)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_SKILL_SLUG_CHARS)
    .replace(/-+$/, "");
  return isSkillSlug(base) ? base : "custom-skill";
}

function quoteYaml(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").trim();
  return JSON.stringify(clean);
}

export function formatSkillMarkdown(slug: string, description: string, body: string): string {
  return `---\nname: ${slug}\ndescription: ${quoteYaml(description)}\n---\n\n${body.trim()}\n`;
}

export function parseImportedMarkdown(
  raw: string,
  filename = "",
): { slug: string; description: string; body: string } {
  const text = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = text.split("\n");
  let slug = "";
  let description = "";
  let body = text.trim();
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) {
      for (let i = 1; i < end; i += 1) {
        const line = lines[i];
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim();
        const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
        if (key === "name" && val) slug = suggestSkillSlug(val);
        if (key === "description" && val) description = val;
      }
      body = lines.slice(end + 1).join("\n").trim();
    }
  }
  const headingMatch = body.match(/^#+\s+(.+)$/m);
  const heading = headingMatch ? headingMatch[1].trim() : "";
  if (!slug) slug = suggestSkillSlug(filename || heading || "imported-skill");
  if (!description) {
    const firstLine = body
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find((l) => l.length > 0);
    description = (heading || firstLine || slug).slice(0, 120);
  }
  return { slug, description, body: body || `# ${slug}\n` };
}

export function missingSkillMessage(slug: string): string {
  return `找不到风格 Skill：${slug}`;
}

export function unusableSkillMessage(slug: string, reason: string): string {
  return `风格 Skill 无法使用：${slug}（${reason}）`;
}

export function parseSkillMarkdown(
  text: string,
  slug: string,
): { ok: true; name: string; description: string; body: string } | { ok: false; message: string } {
  let source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  source = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (utf8Bytes(source) > MAX_SKILL_FILE_BYTES) return { ok: false, message: "SKILL.md 太大" };
  const lines = source.split("\n");
  if (lines[0] !== "---") return { ok: false, message: "frontmatter 不完整" };
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      end = index;
      break;
    }
  }
  if (end < 0) return { ok: false, message: "frontmatter 不完整" };
  const fields = new Map<string, string>();
  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    if (line.startsWith(" ") || line.startsWith("\t")) return { ok: false, message: "frontmatter 无法解析" };
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, message: "frontmatter 无法解析" };
    const key = line.slice(0, colon);
    if (!KEY_PATTERN.test(key)) return { ok: false, message: "frontmatter 无法解析" };
    if (fields.has(key)) return { ok: false, message: "frontmatter 无法解析" };
    const unquoted = unquote(line.slice(colon + 1).trim());
    if (!unquoted.ok) return { ok: false, message: "frontmatter 无法解析" };
    fields.set(key, unquoted.value);
  }
  const name = fields.get("name") ?? "";
  const description = fields.get("description") ?? "";
  if (!name) return { ok: false, message: "缺少 name" };
  if (!description) return { ok: false, message: "缺少 description" };
  if (name !== slug) return { ok: false, message: "name 与目录不一致" };
  if (!isSkillSlug(name)) return { ok: false, message: "风格 Skill 名称不合法" };
  if (charLength(description) > MAX_SKILL_DESCRIPTION_CHARS) return { ok: false, message: "description 太长" };
  const body = lines.slice(end + 1).join("\n").trim();
  if (!body) return { ok: false, message: "SKILL.md 缺少正文" };
  if (charLength(body) > MAX_SKILL_INJECT_CHARS) return { ok: false, message: "SKILL.md 太大" };
  return { ok: true, name, description, body };
}

function unquote(value: string): { ok: true; value: string } | { ok: false } {
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value[value.length - 1] === quote) {
      const inner = value.slice(1, -1);
      if (inner.includes(quote)) return { ok: false };
      return { ok: true, value: inner };
    }
  }
  if (value.startsWith('"') || value.startsWith("'")) return { ok: false };
  return { ok: true, value };
}

export function composeSystemPrompt(
  base: string,
  skills: readonly SkillText[],
): { ok: true; prompt: string } | { ok: false; message: string } {
  if (skills.length === 0) return { ok: true, prompt: base };
  let total = 0;
  const blocks: string[] = [];
  for (const skill of skills) {
    total += charLength(skill.body);
    if (total > MAX_SKILL_INJECT_CHARS) return { ok: false, message: SKILL_TOO_LARGE };
    blocks.push(`## ${skill.name}\n${skill.body}`);
  }
  return {
    ok: true,
    prompt: `${base}\n\n# 风格 Skill\n只遵循下面列出的风格。不要套用没有给出正文的风格。\n\n${blocks.join("\n\n")}`,
  };
}

export function readSkillSlugs(value: unknown): { ok: true; skills: string[] } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, skills: [] };
  if (!Array.isArray(value)) return { ok: false, message: "请求格式不对" };
  if (value.length > MAX_SKILLS) return { ok: false, message: SKILL_TOO_MANY };
  const skills: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isSkillSlug(item)) return { ok: false, message: SKILL_NAME_INVALID };
    if (!skills.includes(item)) skills.push(item);
  }
  return { ok: true, skills };
}
