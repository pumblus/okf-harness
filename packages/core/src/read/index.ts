import path from "node:path";
import {
  assertSnapshotReadable,
  readWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import type { OkfMarkdownFile } from "../okf/concepts.js";
import {
  analyzeOkfFile,
  countLinesBefore,
  frontmatterSingleSourceId,
  type OkfDocumentView,
  type ParsedSection,
} from "../okf/document.js";
import { resolveOkfLinkTarget } from "../okf/links.js";
import type { SourceManifestEntry } from "../source/index.js";

const INVALID_TARGET = "INVALID_TARGET" as const;
export const TARGET_NOT_FOUND = "TARGET_NOT_FOUND" as const;
const AMBIGUOUS_SECTION = "AMBIGUOUS_SECTION" as const;
export const READ_LIMIT_EXCEEDED = "READ_LIMIT_EXCEEDED" as const;
const NON_MARKDOWN_TARGET = "NON_MARKDOWN_TARGET" as const;
export const NON_UTF8_TARGET = "NON_UTF8_TARGET" as const;

export type ReadWorkspaceErrorCode =
  | typeof INVALID_TARGET
  | typeof TARGET_NOT_FOUND
  | typeof AMBIGUOUS_SECTION
  | typeof READ_LIMIT_EXCEEDED
  | typeof NON_MARKDOWN_TARGET
  | typeof NON_UTF8_TARGET;

export class ReadWorkspaceError extends Error {
  constructor(
    message: string,
    readonly code: ReadWorkspaceErrorCode,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ReadWorkspaceError";
  }
}

export type ReadWorkspaceOptions = {
  workspaceRoot: string;
  target: string;
  section?: string | undefined;
  sectionId?: string | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  full?: boolean | undefined;
};
export type ReadWorkspaceTargetOptions = Omit<ReadWorkspaceOptions, "workspaceRoot">;
export type ReadTarget = {
  input: string;
  conceptId: string;
  path: string;
  bundlePath: string;
  reserved: boolean;
};
export type ReadFrontmatter =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: "missing" | "invalid"; message: string };
export type ReadMetadata = {
  title: string;
  type: string;
  tags: string[];
  description?: string;
  timestamp?: string;
};
export type ReadSection = ParsedSection;
export type ReadLink = {
  text: string;
  target: string;
  conceptId?: string;
  exists: boolean;
  line: number;
};
export type ReadCitation =
  | { kind: "reference"; target: string; conceptId?: string; exists: boolean; line: number }
  | {
      kind: "source";
      sourceId: string;
      exists: boolean;
      source?: SourceManifestEntry;
      line: number;
    };
export type CitationIssue = { code: string; message: string; line?: number };
export type ReadContent = {
  mode: "preview" | "section" | "range" | "full";
  text: string;
  startOffset: number;
  endOffset: number;
  contentLength: number;
  returnedChars: number;
  truncated: boolean;
};
export type ReadWorkspaceResult = {
  workspaceRoot: string;
  target: ReadTarget;
  frontmatter: ReadFrontmatter;
  metadata: ReadMetadata;
  outline: ReadSection[];
  availableSections: ReadSection[];
  links: ReadLink[];
  citations: ReadCitation[];
  citationIssues: CitationIssue[];
  content: ReadContent;
  source?: SourceManifestEntry;
  indexLinks?: Array<{ title: string; target: string; conceptId?: string; exists: boolean }>;
  warnings: Array<{ code: string; message: string; path?: string }>;
};

const DEFAULT_PREVIEW_CHARS = 12_000;
const MAX_FULL_CHARS = 100_000;

export async function readWorkspaceDocument(
  options: ReadWorkspaceOptions,
): Promise<ReadWorkspaceResult> {
  const snapshot = await readWorkspaceSnapshot(path.resolve(options.workspaceRoot));
  assertSnapshotReadable(snapshot);
  return readWorkspaceDocumentFromSnapshot(snapshot, options);
}

export async function readWorkspaceDocumentFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: ReadWorkspaceTargetOptions,
): Promise<ReadWorkspaceResult> {
  const file = resolveReadTarget(snapshot.files, options.target);
  if (file.validUtf8 === false) {
    throw new ReadWorkspaceError("Read target is not valid UTF-8 markdown.", NON_UTF8_TARGET, {
      path: file.workspacePath,
    });
  }
  const sourceEntries = new Map(snapshot.manifestEntries.map((e) => [e.id, e]));
  const conceptIds = new Set(snapshot.files.filter((f) => !f.isReserved).map((f) => f.conceptId));
  const readableIds = new Set(
    snapshot.files
      .filter((f) => path.posix.basename(f.bundlePath) !== "log.md")
      .map((f) => f.conceptId),
  );
  const analyzed = analyzeOkfFile(file);
  const { view, sections, citationRange } = analyzed;
  const body = view.body;

  const links: ReadLink[] = [];
  for (const link of analyzed.bodyLinks) {
    if (
      citationRange !== undefined &&
      link.line >= citationRange.startLine &&
      link.line <= citationRange.endLine
    ) {
      continue;
    }
    const conceptId = resolveOkfLinkTarget(link.target, file.bundlePath);
    if (conceptId === undefined) continue;
    links.push({
      text: link.text,
      target: link.target,
      conceptId,
      exists: conceptIds.has(conceptId),
      line: link.line,
    });
  }

  const { citations, citationIssues } = buildCitations(file, analyzed, conceptIds, sourceEntries);
  const singleSrcId =
    file.frontmatter.ok && file.workspacePath.startsWith("wiki/references/")
      ? frontmatterSingleSourceId(file.frontmatter.data)
      : undefined;
  const source = singleSrcId === undefined ? undefined : sourceEntries.get(singleSrcId);

  const result: ReadWorkspaceResult = {
    workspaceRoot: snapshot.workspaceRoot,
    target: {
      input: options.target,
      conceptId: file.conceptId,
      path: file.workspacePath,
      bundlePath: file.bundlePath,
      reserved: file.isReserved,
    },
    frontmatter: file.frontmatter.ok
      ? { ok: true, data: file.frontmatter.data }
      : { ok: false, error: file.frontmatter.error, message: file.frontmatter.message },
    metadata: buildMetadata(view),
    outline: sections,
    availableSections: sections,
    links,
    citations,
    citationIssues,
    content: selectContent(body, sections, options),
    warnings: file.frontmatter.ok
      ? []
      : [
          {
            code: "FRONTMATTER_DEGRADED",
            path: file.workspacePath,
            message: file.frontmatter.message,
          },
        ],
  };
  if (source !== undefined) result.source = source;
  if (file.bundlePath === "index.md") {
    result.indexLinks = analyzed.bodyLinks.map((link) => {
      const conceptId = resolveOkfLinkTarget(link.target, file.bundlePath);
      const item = {
        title: link.text,
        target: link.target,
        exists: conceptId !== undefined && readableIds.has(conceptId),
      };
      return conceptId === undefined ? item : { ...item, conceptId };
    });
  }
  return result;
}

function buildMetadata(view: OkfDocumentView): ReadMetadata {
  return {
    title: view.title,
    type: view.frontmatterOk ? (view.type ?? "Reserved") : "Unknown",
    tags: view.tags,
    ...(view.description === undefined ? {} : { description: view.description }),
    ...(view.timestamp === undefined ? {} : { timestamp: view.timestamp }),
  };
}

function buildCitations(
  file: OkfMarkdownFile,
  analyzed: ReturnType<typeof analyzeOkfFile>,
  conceptIds: Set<string>,
  sourceEntries: Map<string, SourceManifestEntry>,
): { citations: ReadCitation[]; citationIssues: CitationIssue[] } {
  const citations: ReadCitation[] = [];
  const citationIssues: CitationIssue[] = [];
  const citedSrcIds = new Set<string>();

  const pushSource = (sourceId: string, line: number) => {
    const src = sourceEntries.get(sourceId);
    citations.push({
      kind: "source",
      sourceId,
      exists: src !== undefined,
      ...(src === undefined ? {} : { source: src }),
      line,
    });
    if (src === undefined) {
      citationIssues.push({
        code: "BROKEN_CITATION_SOURCE",
        line,
        message: `Citation source id is not registered: ${sourceId}`,
      });
    }
  };

  for (const sourceId of analyzed.view.sourceIds) {
    citedSrcIds.add(sourceId);
    pushSource(
      sourceId,
      countLinesBefore(file.markdown, Math.max(0, file.markdown.indexOf(sourceId))),
    );
  }
  if (analyzed.citationRange === undefined) return { citations, citationIssues };

  const linkedTargets = new Set<string>();
  const pushRef = (target: string, relLine: number) => {
    const conceptId = resolveOkfLinkTarget(target, file.bundlePath);
    const exists = conceptId !== undefined && conceptIds.has(conceptId);
    const line = (analyzed.citationRange?.startLine ?? 1) + relLine - 1;
    citations.push({
      kind: "reference",
      target,
      ...(conceptId === undefined ? {} : { conceptId }),
      exists,
      line,
    });
    if (!exists) {
      citationIssues.push({
        code: "BROKEN_CITATION_REFERENCE",
        line,
        message: `Citation reference does not resolve: ${target}`,
      });
    }
  };

  for (const link of analyzed.citationLinks) {
    linkedTargets.add(link.target);
    pushRef(link.target, link.line);
  }
  for (const ref of analyzed.citationBareRefs) {
    if (!linkedTargets.has(ref.target)) pushRef(ref.target, ref.line);
  }
  for (const item of analyzed.citationBodySourceIds) {
    if (citedSrcIds.has(item.sourceId)) continue;
    citedSrcIds.add(item.sourceId);
    pushSource(item.sourceId, item.line);
  }
  return { citations, citationIssues };
}

function resolveReadTarget(files: OkfMarkdownFile[], targetInput: string): OkfMarkdownFile {
  const target = targetInput.trim();
  if (target.length === 0 || target.includes("\\")) {
    throw new ReadWorkspaceError("Read target must be a non-empty OKF path.", INVALID_TARGET);
  }
  if (/\.[^./]+$/.test(target) && !target.endsWith(".md")) {
    throw new ReadWorkspaceError("Read target must be a markdown document.", NON_MARKDOWN_TARGET, {
      target,
    });
  }
  const aliases = new Set(targetAliases(target));
  const file = files.find(
    (c) =>
      path.posix.basename(c.bundlePath) !== "log.md" &&
      (aliases.has(c.conceptId) ||
        aliases.has(c.workspacePath) ||
        aliases.has(c.bundlePath) ||
        aliases.has(`/${c.bundlePath}`)),
  );
  if (file === undefined) {
    throw new ReadWorkspaceError(
      "No OKF concept document matched the read target.",
      TARGET_NOT_FOUND,
      { target },
    );
  }
  return file;
}

function targetAliases(target: string): string[] {
  if (target === "index" || target === "wiki/index.md") {
    return ["index", "wiki/index.md", "index.md", "/index.md"];
  }
  const noWiki = target.startsWith("wiki/") ? target.slice(5) : target;
  const noSlash = noWiki.startsWith("/") ? noWiki.slice(1) : noWiki;
  const withExt = noSlash.endsWith(".md") ? noSlash : `${noSlash}.md`;
  return [target, noSlash, withExt, withExt.slice(0, -3), `wiki/${withExt}`, `/${withExt}`];
}

function selectContent(
  body: string,
  sections: ReadSection[],
  options: ReadWorkspaceTargetOptions,
): ReadContent {
  if (options.full === true) {
    if (body.length > MAX_FULL_CHARS) {
      throw new ReadWorkspaceError(
        "Full read exceeds the current hard cap. Use section or range reads.",
        READ_LIMIT_EXCEEDED,
        { contentLength: body.length, maxFullReadChars: MAX_FULL_CHARS },
      );
    }
    return sliceContent(body, 0, body.length, "full");
  }
  if (options.sectionId !== undefined || options.section !== undefined) {
    const sec = resolveSection(sections, options);
    return sliceContent(body, sec.startOffset, sec.endOffset, "section");
  }
  if (options.offset !== undefined || options.limit !== undefined) {
    const start = Math.max(0, Math.trunc(options.offset ?? 0));
    const len = Math.max(0, Math.trunc(options.limit ?? DEFAULT_PREVIEW_CHARS));
    return sliceContent(body, start, Math.min(body.length, start + len), "range");
  }
  return sliceContent(body, 0, Math.min(body.length, DEFAULT_PREVIEW_CHARS), "preview");
}

function sliceContent(
  body: string,
  startOffset: number,
  endOffset: number,
  mode: ReadContent["mode"],
): ReadContent {
  const text = body.slice(startOffset, endOffset);
  return {
    mode,
    text,
    startOffset,
    endOffset,
    contentLength: body.length,
    returnedChars: text.length,
    truncated: endOffset < body.length,
  };
}

function resolveSection(sections: ReadSection[], options: ReadWorkspaceTargetOptions): ReadSection {
  if (options.sectionId !== undefined) {
    const sec = sections.find((s) => s.sectionId === options.sectionId);
    if (!sec) {
      throw new ReadWorkspaceError(
        "No section matched the requested section id.",
        TARGET_NOT_FOUND,
        {
          sectionId: options.sectionId,
        },
      );
    }
    return sec;
  }
  const want = options.section?.toLowerCase();
  const matches = sections.filter((s) => s.heading.toLowerCase() === want);
  if (matches.length === 1) return matches[0] as ReadSection;
  if (matches.length > 1) {
    throw new ReadWorkspaceError(
      "Multiple sections matched the requested heading.",
      AMBIGUOUS_SECTION,
      {
        section: options.section,
        candidates: matches.map((s) => ({ sectionId: s.sectionId, headingPath: s.headingPath })),
      },
    );
  }
  throw new ReadWorkspaceError("No section matched the requested heading.", TARGET_NOT_FOUND, {
    section: options.section,
  });
}
