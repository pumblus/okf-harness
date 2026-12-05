import path from "node:path";
import { toPosixPath } from "../paths/index.js";

export type MarkdownLink = { text: string; target: string; line: number };
export type BareReferenceTarget = { target: string; line: number };

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;
const BARE_REF_RE = /(^|\s)(\/?(?:wiki\/)?references\/[^\s)]+\.md)\b/g;

/** Replaces fenced code blocks with spaces while preserving exact char offsets and newlines. */
export function maskFencedCode(markdown: string): string {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return markdown;
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let start = 0;
  while (start <= markdown.length) {
    const nl = markdown.indexOf("\n", start);
    const end = nl === -1 ? markdown.length : nl;
    const hasCr = end > start && markdown.charCodeAt(end - 1) === 13;
    const line = markdown.slice(start, hasCr ? end - 1 : end);
    const suffix = nl === -1 ? "" : hasCr ? "\r\n" : "\n";

    if (fenceLen === 0) {
      const m = FENCE_OPEN_RE.exec(line);
      const marker = m?.[1];
      if (
        m !== null &&
        marker !== undefined &&
        (marker[0] !== "`" || !line.slice(m.index + marker.length).includes("`"))
      ) {
        fenceChar = marker[0] as string;
        fenceLen = marker.length;
        out.push(" ".repeat(line.length) + suffix);
      } else {
        out.push(line + suffix);
      }
    } else {
      const trimmed = line.replace(/^[ \t]{0,3}/, "").replace(/[ \t]+$/, "");
      if (trimmed.length >= fenceLen && [...trimmed].every((ch) => ch === fenceChar)) {
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(" ".repeat(line.length) + suffix);
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return out.join("");
}

export function parseMarkdownLinks(markdown: string): MarkdownLink[] {
  const masked = maskFencedCode(markdown);
  const links: MarkdownLink[] = [];
  const lines = masked.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!line.includes("](")) continue;
    for (const match of line.matchAll(LINK_RE)) {
      if (match[1] !== undefined && match[2] !== undefined) {
        links.push({ text: match[1], target: match[2], line: i + 1 });
      }
    }
  }
  return links;
}

export function parseBareReferenceTargets(markdown: string): BareReferenceTarget[] {
  const masked = maskFencedCode(markdown);
  const refs: BareReferenceTarget[] = [];
  const lines = masked.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!line.includes("references/")) continue;
    for (const match of line.matchAll(BARE_REF_RE)) {
      if (match[2] !== undefined) refs.push({ target: match[2], line: i + 1 });
    }
  }
  return refs;
}

export function resolveOkfLinkTarget(target: string, fromBundlePath: string): string | undefined {
  if (
    target.startsWith("http://") ||
    target.startsWith("https://") ||
    target.startsWith("mailto:") ||
    target.startsWith("#")
  ) {
    return undefined;
  }
  const withoutFragment = toPosixPath(target.split("#", 1)[0] ?? "");
  if (withoutFragment.length === 0 || !withoutFragment.endsWith(".md")) return undefined;

  const raw = withoutFragment.startsWith("/")
    ? withoutFragment.slice(1)
    : withoutFragment.startsWith("wiki/")
      ? withoutFragment.slice(5)
      : path.posix.join(path.posix.dirname(toPosixPath(fromBundlePath)), withoutFragment);
  const normalized = path.posix.normalize(raw);
  if (
    normalized === "." ||
    normalized === ".md" ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return undefined;
  }
  return normalized.slice(0, -3);
}
