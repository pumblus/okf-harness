import { parse as parseYaml } from "yaml";

export type MarkdownFrontmatter =
  | { ok: true; hasFrontmatter: true; data: Record<string, unknown>; body: string }
  | { ok: false; hasFrontmatter: false; error: "missing"; message: string }
  | { ok: false; hasFrontmatter: true; error: "invalid"; message: string };

const CLOSING_FENCE_RE = /^---/m;
const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export function parseMarkdownFrontmatter(markdown: string): MarkdownFrontmatter {
  if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) {
    return {
      ok: false,
      hasFrontmatter: false,
      error: "missing",
      message: "Markdown file is missing YAML frontmatter.",
    };
  }
  const afterOpen = markdown.indexOf("\n") + 1;
  const rest = markdown.slice(afterOpen);
  const close = CLOSING_FENCE_RE.exec(rest);
  const block = close === null ? rest : rest.slice(0, close.index);
  const body = close === null ? "" : rest.slice(close.index + 3).replace(/^\r?\n/, "");

  const fast = fastParseSimpleYaml(block);
  if (fast !== undefined) {
    return { ok: true, hasFrontmatter: true, data: fast, body };
  }

  try {
    const data = parseYaml(block) as unknown;
    return {
      ok: true,
      hasFrontmatter: true,
      data:
        typeof data === "object" && data !== null && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {},
      body,
    };
  } catch (error) {
    return {
      ok: false,
      hasFrontmatter: true,
      error: "invalid",
      message: error instanceof Error ? error.message : "Invalid YAML frontmatter.",
    };
  }
}

function fastParseSimpleYaml(block: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  let sectionKey: string | undefined;
  let sectionMap: Record<string, unknown> | undefined;
  let sectionList: unknown[] | undefined;

  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.length === 0 || rawLine.trim().length === 0) continue;
    if (rawLine.includes("\t")) return undefined;

    if (rawLine.startsWith("  ")) {
      if (sectionKey === undefined || rawLine.startsWith("    ")) return undefined;
      const trimmed = rawLine.slice(2);
      if (trimmed.startsWith("- ")) {
        if (sectionMap !== undefined) return undefined;
        sectionList ??= out[sectionKey] = [];
        const val = parseSimpleScalar(trimmed.slice(2).trim());
        if (val === undefined) return undefined;
        sectionList.push(val);
        continue;
      }
      if (sectionList !== undefined) return undefined;
      const nested = splitKeyValue(trimmed);
      if (nested === undefined || nested.key in (sectionMap ?? {})) return undefined;
      sectionMap ??= out[sectionKey] = {};
      if (nested.rawVal === "") return undefined;
      const parsed = parseSimpleValue(nested.rawVal);
      if (parsed === undefined) return undefined;
      sectionMap[nested.key] = parsed;
      continue;
    }

    if (rawLine.startsWith(" ")) return undefined;
    sectionKey = undefined;
    sectionMap = undefined;
    sectionList = undefined;

    const top = splitKeyValue(rawLine);
    if (top === undefined || top.key in out) return undefined;
    if (top.rawVal === "") {
      sectionKey = top.key;
      out[top.key] = null;
      continue;
    }
    const parsed = parseSimpleValue(top.rawVal);
    if (parsed === undefined) return undefined;
    out[top.key] = parsed;
  }
  return out;
}

function splitKeyValue(line: string): { key: string; rawVal: string } | undefined {
  const idx = line.indexOf(":");
  if (idx <= 0) return undefined;
  const key = line.slice(0, idx);
  if (!/^[A-Za-z0-9_-]+$/.test(key)) return undefined;
  const after = line.slice(idx + 1);
  if (after.length > 0 && after[0] !== " ") return undefined;
  return { key, rawVal: after.trim() };
}

function parseSimpleValue(rawVal: string): unknown {
  if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
    const inner = rawVal.slice(1, -1).trim();
    if (inner.length === 0) return [];
    const items: unknown[] = [];
    for (const part of inner.split(",")) {
      const val = parseSimpleScalar(part.trim());
      if (val === undefined) return undefined;
      items.push(val);
    }
    return items;
  }
  return parseSimpleScalar(rawVal);
}

function parseSimpleScalar(val: string): unknown {
  if (val.length === 0) return null;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    const inner = val.slice(1, -1);
    return inner.includes("\\") || inner.includes('"') ? undefined : inner;
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    const inner = val.slice(1, -1);
    return inner.includes("'") ? undefined : inner;
  }
  if (/[:[\]{}#&*!|>%@`"']/.test(val) || /^[-?](\s|$)/.test(val) || /^0\d/.test(val)) {
    return undefined;
  }
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "null" || val === "~") return null;
  if (DECIMAL_RE.test(val)) {
    const n = Number(val);
    return Number.isSafeInteger(n) || !val.includes(".") ? n : Number(val);
  }
  return val;
}
