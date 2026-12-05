import type { OkfMarkdownFile } from "./concepts.js";
import {
  type BareReferenceTarget,
  type MarkdownLink,
  maskFencedCode,
  parseBareReferenceTargets,
  parseMarkdownLinks,
} from "./links.js";

export type OkfDocumentView = {
  title: string;
  type?: string;
  description?: string;
  tags: string[];
  timestamp?: string;
  sourceIds: string[];
  body: string;
  frontmatterOk: boolean;
};

export type ParsedSection = {
  sectionId: string;
  headingPath: string[];
  heading: string;
  level: number;
  startOffset: number;
  endOffset: number;
};

export type ParsedCitationRange = {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
};

export type AnalyzedOkfFile = {
  view: OkfDocumentView;
  bodyStartLine: number;
  sections: ParsedSection[];
  citationRange: ParsedCitationRange | undefined;
  bodyLinks: MarkdownLink[];
  bareRefs: BareReferenceTarget[];
  citationLinks: MarkdownLink[];
  citationBareRefs: BareReferenceTarget[];
  citationBodySourceIds: Array<{ sourceId: string; line: number }>;
  allDirectSourceIds: string[];
  tokens: {
    title: Set<string>;
    path: Set<string>;
    tags: Set<string>;
    description: Set<string>;
    body: Set<string>;
    titleLower: string;
    conceptIdLower: string;
    pathLower: string;
    typeLower: string;
    descriptionLower: string;
    tagsLower: string[];
    bodyLower: string;
  };
};

const SEARCH_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "for",
  "in",
  "is",
  "of",
  "or",
  "the",
  "to",
]);
const MAX_SEARCH_BODY_CHARS = 200_000;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/gm;
const SOURCE_ID_BODY_RE = /\b(src_\d{8}_(?!0+$)\d{4,})\b/g;
const analysisCache = new WeakMap<OkfMarkdownFile, AnalyzedOkfFile>();

export function okfDocumentView(file: OkfMarkdownFile): OkfDocumentView {
  return analyzeOkfFile(file).view;
}

export function analyzeOkfFile(file: OkfMarkdownFile): AnalyzedOkfFile {
  const cached = analysisCache.get(file);
  if (cached !== undefined) return cached;

  const body = file.frontmatter.ok ? file.frontmatter.body : stripFrontmatterFence(file.markdown);
  const fmData = file.frontmatter.ok ? file.frontmatter.data : undefined;
  const fmTitle = fmData ? stringValue(fmData.title) : undefined;
  const view: OkfDocumentView = {
    title:
      fmTitle ??
      firstHeading(maskFencedCode(body)) ??
      firstHeading(file.markdown) ??
      file.conceptId,
    tags: fmData ? stringArrayValue(fmData.tags) : [],
    sourceIds: fmData ? okfhSourceIds(fmData) : [],
    body,
    frontmatterOk: file.frontmatter.ok,
  };
  if (fmData) {
    const type = stringValue(fmData.type);
    const description = stringValue(fmData.description);
    const timestamp = stringValue(fmData.timestamp);
    if (type !== undefined) view.type = type;
    if (description !== undefined) view.description = description;
    if (timestamp !== undefined) view.timestamp = timestamp;
  }

  const bodyOffset =
    body.length === 0 ? file.markdown.length : Math.max(0, file.markdown.length - body.length);
  const bodyStartLine = countLinesBefore(file.markdown, bodyOffset);
  const maskedBody = maskFencedCode(body);
  const sections = parseSectionsFromMasked(maskedBody, body);
  const citationSection = sections.find(
    (s) => s.level === 1 && s.heading.trim().toLowerCase() === "citations",
  );
  const citationRange =
    citationSection === undefined
      ? undefined
      : {
          startOffset: citationSection.startOffset,
          endOffset: citationSection.endOffset,
          startLine: countLinesBefore(body, citationSection.startOffset),
          endLine: countLinesBefore(body, citationSection.endOffset),
        };

  const bodyLinks = parseMarkdownLinks(maskedBody);
  const bareRefs = parseBareReferenceTargets(maskedBody);
  let citationLinks: MarkdownLink[] = [];
  let citationBareRefs: BareReferenceTarget[] = [];
  const citationBodySourceIds: Array<{ sourceId: string; line: number }> = [];

  if (citationRange !== undefined) {
    const citSlice = maskedBody.slice(citationRange.startOffset, citationRange.endOffset);
    citationLinks = parseMarkdownLinks(citSlice);
    citationBareRefs = parseBareReferenceTargets(citSlice);
    for (const m of citSlice.matchAll(SOURCE_ID_BODY_RE)) {
      if (m[1] !== undefined) {
        citationBodySourceIds.push({
          sourceId: m[1],
          line: citationRange.startLine + countLinesBefore(citSlice, m.index ?? 0) - 1,
        });
      }
    }
  }

  const directSet = new Set<string>(view.sourceIds);
  const singleSourceId = fmData ? frontmatterSingleSourceId(fmData) : undefined;
  if (singleSourceId !== undefined) directSet.add(singleSourceId);
  for (const item of citationBodySourceIds) directSet.add(item.sourceId);

  const titleLower = view.title.toLowerCase();
  const conceptIdLower = file.conceptId.toLowerCase();
  const pathLower = file.workspacePath.toLowerCase();
  const typeLower = (view.type ?? "Unknown").toLowerCase();
  const descriptionLower = (view.description ?? "").toLowerCase();
  const tagsLower = view.tags.map((t) => t.toLowerCase());
  const bodyLower = body.length > MAX_SEARCH_BODY_CHARS ? "" : body.toLowerCase();

  const analyzed: AnalyzedOkfFile = {
    view,
    bodyStartLine,
    sections,
    citationRange,
    bodyLinks,
    bareRefs,
    citationLinks,
    citationBareRefs,
    citationBodySourceIds,
    allDirectSourceIds: [...directSet],
    tokens: {
      title: tokenizeFast(titleLower, SEARCH_STOP_WORDS),
      path: tokenizeFast(`${conceptIdLower} ${pathLower}`, SEARCH_STOP_WORDS),
      tags: tokenizeFast(tagsLower.join(" "), SEARCH_STOP_WORDS),
      description: tokenizeFast(descriptionLower, SEARCH_STOP_WORDS),
      body: bodyLower.length === 0 ? new Set() : tokenizeFast(bodyLower, SEARCH_STOP_WORDS),
      titleLower,
      conceptIdLower,
      pathLower,
      typeLower,
      descriptionLower,
      tagsLower,
      bodyLower,
    },
  };
  analysisCache.set(file, analyzed);
  return analyzed;
}

export function tokenizeFast(
  lowerInput: string,
  stopWords: ReadonlySet<string> = SEARCH_STOP_WORDS,
): Set<string> {
  const tokens = new Set<string>();
  const len = lowerInput.length;
  let wordStart = -1;
  let prevHan = "";
  let hasOtherNonAscii = false;

  for (let i = 0; i < len; i += 1) {
    const code = lowerInput.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (wordStart === -1) wordStart = i;
      continue;
    }
    if (wordStart !== -1) {
      const tok = lowerInput.slice(wordStart, i);
      if (!stopWords.has(tok)) tokens.add(tok);
      wordStart = -1;
    }
    if (code >= 128) {
      if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) {
        const ch = lowerInput[i] as string;
        tokens.add(ch);
        if (prevHan.length > 0) tokens.add(prevHan + ch);
        prevHan = ch;
        // Also capture full contiguous Han run to match /\p{L}+/u behavior:
        let runEnd = i + 1;
        while (runEnd < len) {
          const c2 = lowerInput.charCodeAt(runEnd);
          if ((c2 >= 0x4e00 && c2 <= 0x9fff) || (c2 >= 0x3400 && c2 <= 0x4dbf)) {
            const ch2 = lowerInput[runEnd] as string;
            tokens.add(ch2);
            tokens.add(prevHan + ch2);
            prevHan = ch2;
            runEnd += 1;
          } else {
            break;
          }
        }
        if (runEnd - i > 2) tokens.add(lowerInput.slice(i, runEnd));
        i = runEnd - 1;
      } else {
        hasOtherNonAscii = true;
      }
    }
  }
  if (wordStart !== -1) {
    const tok = lowerInput.slice(wordStart);
    if (!stopWords.has(tok)) tokens.add(tok);
  }
  if (hasOtherNonAscii) {
    for (const part of lowerInput.split(/[^\p{L}\p{N}]+/u)) {
      if (part.length > 0 && !stopWords.has(part)) tokens.add(part);
    }
  }
  return tokens;
}

export function countLinesBefore(input: string, offset: number): number {
  let lines = 1;
  const end = Math.min(offset, input.length);
  for (let i = 0; i < end; i += 1) {
    if (input.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function parseSectionsFromMasked(maskedBody: string, rawBody: string): ParsedSection[] {
  const headings: ParsedSection[] = [];
  const slugCounts = new Map<string, number>();
  const stack: Array<{ level: number; heading: string }> = [];
  HEADING_RE.lastIndex = 0;
  for (let m = HEADING_RE.exec(maskedBody); m !== null; m = HEADING_RE.exec(maskedBody)) {
    const marker = m[1];
    const lineEnd = m.index + m[0].length;
    const rawLine = rawBody.slice(m.index, lineEnd);
    const rawMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(rawLine);
    const heading = rawMatch?.[2] ?? m[2];
    if (marker === undefined || heading === undefined) continue;
    const level = marker.length;
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, heading });
    const baseSlug = slugifyHeading(stack.map((s) => s.heading).join(" "));
    const count = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, count + 1);
    headings.push({
      sectionId: count === 0 ? baseSlug : `${baseSlug}-${count + 1}`,
      headingPath: stack.map((s) => s.heading),
      heading,
      level,
      startOffset: m.index,
      endOffset: rawBody.length,
    });
  }
  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i] as ParsedSection;
    for (let j = i + 1; j < headings.length; j += 1) {
      if ((headings[j] as ParsedSection).level <= cur.level) {
        cur.endOffset = (headings[j] as ParsedSection).startOffset;
        break;
      }
    }
  }
  return headings;
}

function slugifyHeading(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "section";
}

function stripFrontmatterFence(markdown: string): string {
  if (!markdown.startsWith("---")) return markdown;
  const end = markdown.indexOf("\n---", 3);
  return end === -1 ? markdown : markdown.slice(end + 4);
}

function firstHeading(markdown: string): string | undefined {
  return /^#\s+(.+?)\s*$/m.exec(markdown)?.[1];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function stringArrayValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function okfhSourceIds(frontmatter: Record<string, unknown>): string[] {
  const okfh = frontmatter.okfh;
  if (typeof okfh !== "object" || okfh === null || Array.isArray(okfh)) return [];
  return [...new Set(stringArrayValue((okfh as { sources?: unknown }).sources))].filter(Boolean);
}

export function frontmatterSingleSourceId(
  frontmatter: Record<string, unknown>,
): string | undefined {
  const okfh = frontmatter.okfh;
  if (typeof okfh !== "object" || okfh === null || Array.isArray(okfh)) return undefined;
  return stringValue((okfh as { source_id?: unknown }).source_id);
}
