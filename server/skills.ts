import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILLS,
  SKILL_DIR_MISSING,
  SKILL_NAME_INVALID,
  SKILL_TOO_LARGE,
  SKILL_TOO_MANY,
  composeSystemPrompt,
  isSkillSlug,
  missingSkillMessage,
  parseSkillMarkdown,
  unusableSkillMessage,
  type SkillCatalog,
  type SkillDocument,
  type SkillIssue,
  type SkillSource,
  type SkillText,
} from "../src/skills";

const SKILL_FILE = "SKILL.md";

type Scan = {
  skills: SkillDocument[];
  errors: SkillIssue[];
  missing: boolean;
};

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function clipLabel(name: string): string {
  return Array.from(name).slice(0, 80).join("");
}

async function canonicalDir(root: string): Promise<{ real: string } | { missing: true } | { message: string }> {
  let meta;
  try {
    meta = await lstat(root);
  } catch {
    return { missing: true };
  }
  if (!meta.isDirectory() && !meta.isSymbolicLink()) return { message: "无法读取风格目录" };
  let real: string;
  try {
    real = await realpath(root);
  } catch {
    return { message: "拒绝路径穿越" };
  }
  let resolved;
  try {
    resolved = await stat(real);
  } catch {
    return { message: "拒绝路径穿越" };
  }
  if (!resolved.isDirectory()) return { message: "无法读取风格目录" };
  return { real };
}

async function readSkillFile(rootReal: string, slug: string): Promise<{ text: string } | { message: string }> {
  if (!isSkillSlug(slug)) return { message: SKILL_NAME_INVALID };
  const dir = path.join(rootReal, slug);
  let dirMeta;
  try {
    dirMeta = await lstat(dir);
  } catch {
    return { message: "找不到风格 Skill" };
  }
  if (!dirMeta.isDirectory() && !dirMeta.isSymbolicLink()) return { message: "找不到风格 Skill" };
  let dirReal: string;
  try {
    dirReal = await realpath(dir);
  } catch {
    return { message: "拒绝路径穿越" };
  }
  if (!isInside(rootReal, dirReal)) return { message: "拒绝路径穿越" };
  const file = path.join(dirReal, SKILL_FILE);
  let fileMeta;
  try {
    fileMeta = await lstat(file);
  } catch {
    return { message: "缺少 SKILL.md" };
  }
  if (!fileMeta.isFile() && !fileMeta.isSymbolicLink()) return { message: "缺少 SKILL.md" };
  let fileReal: string;
  try {
    fileReal = await realpath(file);
  } catch {
    return { message: "拒绝路径穿越" };
  }
  if (!isInside(dirReal, fileReal)) return { message: "拒绝路径穿越" };
  let fileStat;
  try {
    fileStat = await stat(fileReal);
  } catch {
    return { message: "拒绝路径穿越" };
  }
  if (!fileStat.isFile()) return { message: "缺少 SKILL.md" };
  if (fileStat.size > MAX_SKILL_FILE_BYTES) return { message: "SKILL.md 太大" };
  let text = "";
  try {
    text = await readFile(fileReal, "utf8");
  } catch {
    return { message: "无法读取风格目录" };
  }
  if (Buffer.byteLength(text) > MAX_SKILL_FILE_BYTES) return { message: "SKILL.md 太大" };
  return { text };
}

async function hasSkillFile(dir: string): Promise<boolean> {
  try {
    const meta = await lstat(path.join(dir, SKILL_FILE));
    return meta.isFile() || meta.isSymbolicLink();
  } catch {
    return false;
  }
}

async function scanRoot(root: string, source: SkillSource): Promise<Scan> {
  const canonical = await canonicalDir(root);
  if ("missing" in canonical) return { skills: [], errors: [], missing: true };
  if ("message" in canonical) return { skills: [], errors: [{ slug: "", message: canonical.message }], missing: false };
  let names: string[];
  try {
    names = await readdir(canonical.real);
  } catch {
    return { skills: [], errors: [{ slug: "", message: "无法读取风格目录" }], missing: false };
  }
  const skills: SkillDocument[] = [];
  const errors: SkillIssue[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const child = path.join(canonical.real, name);
    let isDirectory = false;
    try {
      const meta = await lstat(child);
      if (meta.isDirectory()) isDirectory = true;
      else if (meta.isSymbolicLink()) {
        try {
          isDirectory = (await stat(child)).isDirectory();
        } catch {
          errors.push({ slug: clipLabel(name), message: "拒绝路径穿越" });
          continue;
        }
      }
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    if (!(await hasSkillFile(child))) continue;
    if (!isSkillSlug(name)) {
      errors.push({ slug: clipLabel(name), message: SKILL_NAME_INVALID });
      continue;
    }
    const read = await readSkillFile(canonical.real, name);
    if ("message" in read) {
      errors.push({ slug: name, message: read.message });
      continue;
    }
    const parsed = parseSkillMarkdown(read.text, name);
    if (!parsed.ok) {
      errors.push({ slug: name, message: parsed.message });
      continue;
    }
    skills.push({
      slug: name,
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
      source,
    });
  }
  return { skills, errors, missing: false };
}

function withoutBody(skill: SkillDocument) {
  return {
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    source: skill.source,
  };
}

export async function listSkills(builtinDir: string, userDir?: string | null): Promise<SkillCatalog> {
  const builtin = await scanRoot(builtinDir, "builtin");
  const user = userDir ? await scanRoot(userDir, "user") : { skills: [], errors: [], missing: true };
  const touched = new Set<string>();
  for (const skill of user.skills) touched.add(skill.slug);
  for (const issue of user.errors) {
    if (issue.slug) touched.add(issue.slug);
  }
  const bySlug = new Map<string, SkillDocument>();
  for (const skill of builtin.skills) {
    if (!touched.has(skill.slug)) bySlug.set(skill.slug, skill);
  }
  for (const skill of user.skills) bySlug.set(skill.slug, skill);
  const overridden = new Set(user.skills.map((skill) => skill.slug));
  const errors: SkillIssue[] = [];
  if (builtin.missing) errors.push({ slug: "", message: SKILL_DIR_MISSING });
  for (const issue of builtin.errors) {
    if (issue.slug && overridden.has(issue.slug)) continue;
    errors.push(issue);
  }
  errors.push(...user.errors);
  errors.sort((left, right) => left.slug.localeCompare(right.slug) || left.message.localeCompare(right.message));
  const skills = [...bySlug.values()].map(withoutBody).sort((left, right) => left.slug.localeCompare(right.slug));
  return { skills, errors };
}

type Loaded = { status: "found"; name: string; body: string } | { status: "missing" } | { status: "invalid"; message: string };

async function loadOne(root: string, slug: string): Promise<Loaded> {
  const canonical = await canonicalDir(root);
  if ("missing" in canonical) return { status: "missing" };
  if ("message" in canonical) return { status: "invalid", message: canonical.message };
  const read = await readSkillFile(canonical.real, slug);
  if ("message" in read) {
    if (read.message === "找不到风格 Skill") return { status: "missing" };
    return { status: "invalid", message: read.message };
  }
  const parsed = parseSkillMarkdown(read.text, slug);
  if (!parsed.ok) return { status: "invalid", message: parsed.message };
  return { status: "found", name: parsed.name, body: parsed.body };
}

export async function loadSkillTexts(
  builtinDir: string,
  userDir: string | null,
  slugs: readonly string[],
): Promise<{ ok: true; skills: SkillText[] } | { ok: false; message: string }> {
  if (slugs.length > MAX_SKILLS) return { ok: false, message: SKILL_TOO_MANY };
  const skills: SkillText[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    if (!isSkillSlug(slug)) return { ok: false, message: SKILL_NAME_INVALID };
    const fromUser = userDir ? await loadOne(userDir, slug) : ({ status: "missing" } as const);
    const chosen = fromUser.status === "missing" ? await loadOne(builtinDir, slug) : fromUser;
    if (chosen.status === "missing") return { ok: false, message: missingSkillMessage(slug) };
    if (chosen.status === "invalid") return { ok: false, message: unusableSkillMessage(slug, chosen.message) };
    skills.push({ name: chosen.name, body: chosen.body });
  }
  const budget = composeSystemPrompt("", skills);
  if (!budget.ok) return { ok: false, message: SKILL_TOO_LARGE };
  return { ok: true, skills };
}
