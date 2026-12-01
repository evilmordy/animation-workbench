const IDENTIFIER =
  /\b(gsap|greensock|tweenmax|tweenlite|timelinemax|timelinelite|scrolltrigger|scrollsmoother|morphsvgplugin|drawsvgplugin|motionpathplugin|customease|gsap-core)\b/i;

function isBannedSpecifier(specifier: string): boolean {
  const normalized = specifier.toLowerCase();
  return normalized.includes("gsap") || normalized.includes("greensock");
}

function stripCommentsAndStrings(code: string): string {
  let out = "";
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    const next = code[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < code.length && code[index] !== "\n") index += 1;
      out += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) index += 1;
      index = Math.min(code.length, index + 2);
      out += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index += 1;
      while (index < code.length && code[index] !== quote) {
        index += code[index] === "\\" ? 2 : 1;
      }
      index += 1;
      out += " ";
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function bannedImport(code: string): string | null {
  const pattern =
    /\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(pattern)) {
    const specifier = match[1] ?? "";
    if (isBannedSpecifier(specifier)) return specifier;
  }
  return null;
}

export function findBannedLibrary(code: string): string | null {
  if (/greensock\.com|\/gsap(?:@|\/|\.min\.js|\.js)/i.test(code)) return "gsap";
  const imported = bannedImport(code);
  if (imported) return imported;
  const identifier = IDENTIFIER.exec(stripCommentsAndStrings(code));
  return identifier ? identifier[0] : null;
}

export function findLegacyAnime(code: string): boolean {
  return /\banime\b/.test(stripCommentsAndStrings(code));
}
