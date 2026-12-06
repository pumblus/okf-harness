import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { OkfMarkdownFile, ParsedSection } from "./okf.js";
import * as okf from "./okf.js";
import {
  MANIFEST_INVALID,
  parseHttpUrl,
  readSourceManifest,
  type SourceManifestEntry,
} from "./sources.js";
import type { CheckResult, HarnessPriority, LintIssue, WorkspaceSnapshot } from "./validation.js";
import * as val from "./validation.js";

export type SearchFilter = { type?: string; tag?: string; path?: string };
export type SearchScoreBreakdown = { field: string; reason: string; score: number };
export type SearchWarning = { code: string; message: string; path?: string };
export type SearchWorkspaceOptions = {
  workspaceRoot: string;
  query: string;
  limit?: number | undefined;
};
export type SearchWorkspaceResult = ReturnType<typeof searchWorkspaceFromSnapshot>;
export type SearchResultCard = SearchWorkspaceResult["results"][number];

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_SEARCH_BODY_CHARS = 200_000;

export async function searchWorkspace(options: SearchWorkspaceOptions) {
  const snapshot = await val.readWorkspaceSnapshot(path.resolve(options.workspaceRoot));
  val.assertSnapshotReadable(snapshot);
  return searchWorkspaceFromSnapshot(snapshot, options, new Set());
}

export function searchWorkspaceFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: Omit<SearchWorkspaceOptions, "workspaceRoot">,
  excludedConceptIds: ReadonlySet<string>,
) {
  const limit =
    options.limit === undefined || Number.isNaN(options.limit)
      ? DEFAULT_LIMIT
      : options.limit === Number.POSITIVE_INFINITY
        ? MAX_LIMIT
        : options.limit === Number.NEGATIVE_INFINITY
          ? 1
          : Math.max(1, Math.min(MAX_LIMIT, Math.trunc(options.limit)));

  const indexMentions = new Map<string, string[]>();
  const rootIndex = snapshot.files.find((f) => f.bundlePath === "index.md");
  if (rootIndex) {
    for (const link of okf.analyzeOkfFile(rootIndex).bodyLinks) {
      const id = okf.resolveOkfLinkTarget(link.target, "index.md");
      if (id) indexMentions.set(id, [...(indexMentions.get(id) ?? []), link.text]);
    }
  }

  const filters: SearchFilter = {};
  const terms: string[] = [];
  for (const part of options.query.split(/\s+/)) {
    if (!part) continue;
    const m = /^(type|tag|path):(.+)$/i.exec(part);
    if (m?.[1] && m[2]) filters[m[1].toLowerCase() as keyof SearchFilter] = m[2];
    else terms.push(part);
  }
  const phrase = terms.join(" ").trim().toLowerCase();
  const qTokens = [...okf.tokenizeFast(phrase)];
  const warnings: SearchWarning[] = [];
  type ScoredCard = {
    conceptId: string;
    path: string;
    title: string;
    type: string;
    tags: string[];
    description?: string;
    frontmatterOk: boolean;
    indexMentioned: boolean;
    score: number;
    scoreBreakdown: SearchScoreBreakdown[];
    matchedFields: string[];
    bodyHitCount: number;
  };
  const scored: Array<{ card: ScoredCard; exactIdentity: boolean; titlePhrase: boolean }> = [];

  for (const file of snapshot.files) {
    if (file.isReserved) continue;
    const { view, tokens } = okf.analyzeOkfFile(file);
    if (!view.frontmatterOk) {
      const message = `Search used fallback metadata because frontmatter is invalid: ${file.workspacePath}`;
      warnings.push({ code: "FRONTMATTER_DEGRADED", path: file.workspacePath, message });
    }
    if (view.body.length > MAX_SEARCH_BODY_CHARS) {
      const message = `Search skipped body scoring for a large markdown file: ${file.workspacePath}`;
      warnings.push({ code: "SEARCH_BODY_SKIPPED", path: file.workspacePath, message });
    }
    if (filters.type !== undefined && tokens.typeLower !== filters.type.toLowerCase()) continue;
    if (filters.tag !== undefined && !tokens.tagsLower.includes(filters.tag.toLowerCase()))
      continue;
    if (filters.path !== undefined) {
      const prefix = filters.path.startsWith("wiki/")
        ? filters.path
        : `wiki/${filters.path.replace(/^\/+/, "")}`;
      if (!file.workspacePath.startsWith(prefix)) continue;
    }

    const indexTitles = indexMentions.get(file.conceptId);
    const indexLower = indexTitles ? indexTitles.join(" ").toLowerCase() : "";
    const indexTokens = indexLower.length > 0 ? okf.tokenizeFast(indexLower) : undefined;
    const matchedFields = new Set<string>();
    const scoreBreakdown: SearchScoreBreakdown[] = [];
    let score = 0;
    const add = (field: string, reason: string, pts: number) => {
      if (pts <= 0) return;
      matchedFields.add(field);
      scoreBreakdown.push({ field, reason, score: pts });
      score += pts;
    };

    const exactIdentity =
      phrase.length > 0 &&
      (tokens.titleLower === phrase ||
        tokens.conceptIdLower === phrase ||
        tokens.pathLower === phrase);
    const titlePhrase = phrase.length > 0 && tokens.titleLower.includes(phrase);
    if (exactIdentity) add("identity", "exact title/id/path match", 100);
    if (titlePhrase) add("title", "title phrase match", 60);
    if (
      phrase.length > 0 &&
      (tokens.conceptIdLower.includes(phrase) || tokens.pathLower.includes(phrase))
    )
      add("path", "id/path phrase match", 50);
    if (phrase.length > 0 && tokens.tagsLower.includes(phrase)) add("tags", "exact tag match", 40);
    if (filters.type !== undefined && tokens.typeLower === filters.type.toLowerCase())
      add("type", "type filter match", 25);
    if (phrase.length > 0 && tokens.descriptionLower.includes(phrase))
      add("description", "description phrase match", 20);
    if (phrase.length > 0 && indexLower.includes(phrase)) add("index", "index link match", 30);

    let bodyHitCount = 0;
    if (qTokens.length > 0) {
      for (const [f, reason, set, wt] of [
        ["title", "title token hits", tokens.title, 12],
        ["path", "path token hits", tokens.path, 10],
        ["tags", "tags token hits", tokens.tags, 8],
        ["description", "description token hits", tokens.description, 4],
      ] as const) {
        add(f, reason, countHits(qTokens, set, 5) * wt);
      }
      if (indexTokens) add("index", "index token hits", countHits(qTokens, indexTokens, 5) * 6);
    }
    if (phrase.length > 0 && tokens.bodyLower.length > 0) {
      bodyHitCount = countOccurrencesBounded(tokens.bodyLower, phrase, 5);
      add("body", "body phrase hits", bodyHitCount * 4);
    }
    if (qTokens.length > 0 && tokens.body.size > 0)
      add("body", "body unique token hits", countHits(qTokens, tokens.body, 10) * 2);
    if (score <= 0) continue;

    scored.push({
      exactIdentity,
      titlePhrase,
      card: {
        conceptId: file.conceptId,
        path: file.workspacePath,
        title: view.title,
        type: view.type ?? "Unknown",
        tags: view.tags,
        ...(view.description === undefined ? {} : { description: view.description }),
        frontmatterOk: view.frontmatterOk,
        indexMentioned: (indexTitles?.length ?? 0) > 0,
        score,
        scoreBreakdown,
        matchedFields: [...matchedFields].sort(),
        bodyHitCount,
      },
    });
  }

  scored.sort(
    (a, b) =>
      b.card.score - a.card.score ||
      Number(b.exactIdentity) - Number(a.exactIdentity) ||
      Number(b.titlePhrase) - Number(a.titlePhrase) ||
      a.card.conceptId.localeCompare(b.card.conceptId),
  );
  const available = scored.map((s) => s.card).filter((c) => !excludedConceptIds.has(c.conceptId));
  return {
    workspaceRoot: snapshot.workspaceRoot,
    query: options.query,
    filtersApplied: filters,
    limit,
    totalMatches: scored.length,
    truncated: available.length > limit,
    results: available.slice(0, limit),
    warnings,
  };
}

function countHits(qTokens: readonly string[], fTokens: ReadonlySet<string>, cap: number): number {
  let hits = 0;
  for (let i = 0; i < qTokens.length; i += 1)
    if (fTokens.has(qTokens[i] as string) && ++hits >= cap) return cap;
  return hits;
}

function countOccurrencesBounded(input: string, needle: string, cap: number): number {
  let count = 0;
  for (let idx = 0; count < cap; ) {
    const next = input.indexOf(needle, idx);
    if (next === -1) break;
    count += 1;
    idx = next + needle.length;
  }
  return count;
}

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
const readErr = (code: ReadWorkspaceErrorCode, msg: string, details?: Record<string, unknown>) =>
  new ReadWorkspaceError(msg, code, details);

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
export type ReadFrontmatter =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: "missing" | "invalid"; message: string };
export type ReadSection = ParsedSection;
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
export type ReadMetadata = {
  title: string;
  type: string;
  tags: string[];
  description?: string;
  timestamp?: string;
};
export type ReadWorkspaceResult = Awaited<ReturnType<typeof readWorkspaceDocumentFromSnapshot>>;
export type ReadTarget = ReadWorkspaceResult["target"];
export type ReadLink = ReadWorkspaceResult["links"][number];

const DEFAULT_PREVIEW_CHARS = 12_000;
const MAX_FULL_CHARS = 100_000;
const RESERVED_READ_NAMES = new Set(["index.md", "log.md"]);
const readFatalUtf8 = new TextDecoder("utf-8", { fatal: true });

export async function readWorkspaceDocument(options: ReadWorkspaceOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const cfgRes = await okf.readWorkspaceConfig(workspaceRoot);
  if (!cfgRes.ok) throw new okf.WorkspaceConfigError(cfgRes.issues);
  const config = cfgRes.config;

  let wikiRoot: okf.WorkspacePathResolution;
  let dirEntries: import("node:fs").Dirent<string>[];
  try {
    wikiRoot = await okf.safeResolveWorkspacePath(workspaceRoot, config.okf.bundle_root);
    dirEntries = await readdir(wikiRoot.absolutePath, { recursive: true, withFileTypes: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Could not scan OKF wiki.";
    throw new okf.ConceptScanError(msg, { wikiRoot: config.okf.bundle_root });
  }

  const mdEntries = dirEntries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => {
      const absolutePath = path.join(e.parentPath, e.name);
      const bundlePath = okf.toPosixRelativePath(wikiRoot.absolutePath, absolutePath);
      const workspacePath = okf.toPosixRelativePath(wikiRoot.workspaceRoot, absolutePath);
      return {
        absolutePath,
        workspacePath,
        bundlePath,
        conceptId: bundlePath.slice(0, -3),
        isReserved: RESERVED_READ_NAMES.has(path.posix.basename(bundlePath)),
      };
    })
    .sort((a, b) => a.bundlePath.localeCompare(b.bundlePath));

  const targetMeta = resolveReadTarget(mdEntries, options.target);
  const resolvedTarget = await okf.safeResolveWorkspacePath(
    workspaceRoot,
    targetMeta.workspacePath,
  );
  const [bytes, manifestEntries] = await Promise.all([
    readFile(resolvedTarget.absolutePath).catch((error) => {
      const msg = error instanceof Error ? error.message : "Could not scan OKF wiki.";
      throw new okf.ConceptScanError(msg, { wikiRoot: config.okf.bundle_root });
    }),
    readSourceManifest(workspaceRoot, config).then(
      (m) => m.entries,
      () => [] as SourceManifestEntry[],
    ),
  ]);
  let markdown: string;
  try {
    markdown = readFatalUtf8.decode(bytes);
  } catch {
    throw readErr(NON_UTF8_TARGET, "Read target is not valid UTF-8 markdown.", {
      path: targetMeta.workspacePath,
    });
  }
  const file: OkfMarkdownFile = {
    ...targetMeta,
    absolutePath: resolvedTarget.absolutePath,
    markdown,
    frontmatter: okf.parseMarkdownFrontmatter(markdown),
    validUtf8: true,
  };
  const conceptIds = new Set(mdEntries.filter((f) => !f.isReserved).map((f) => f.conceptId));
  const readableIds = new Set(
    mdEntries.filter((f) => path.posix.basename(f.bundlePath) !== "log.md").map((f) => f.conceptId),
  );
  return buildReadDocumentResult(
    workspaceRoot,
    file,
    conceptIds,
    readableIds,
    new Map(manifestEntries.map((e) => [e.id, e])),
    options,
  );
}

export async function readWorkspaceDocumentFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: ReadWorkspaceTargetOptions,
) {
  const file = resolveReadTarget(snapshot.files, options.target);
  if (file.validUtf8 === false) {
    throw readErr(NON_UTF8_TARGET, "Read target is not valid UTF-8 markdown.", {
      path: file.workspacePath,
    });
  }
  const conceptIds = new Set(snapshot.files.filter((f) => !f.isReserved).map((f) => f.conceptId));
  const readableIds = new Set(
    snapshot.files
      .filter((f) => path.posix.basename(f.bundlePath) !== "log.md")
      .map((f) => f.conceptId),
  );
  return buildReadDocumentResult(
    snapshot.workspaceRoot,
    file,
    conceptIds,
    readableIds,
    new Map(snapshot.manifestEntries.map((e) => [e.id, e])),
    options,
  );
}

function buildReadDocumentResult(
  workspaceRoot: string,
  file: OkfMarkdownFile,
  conceptIds: Set<string>,
  readableIds: Set<string>,
  sourceEntries: Map<string, SourceManifestEntry>,
  options: ReadWorkspaceTargetOptions,
) {
  const analyzed = okf.analyzeOkfFile(file);
  const { view, sections, citationRange } = analyzed;

  const links = analyzed.bodyLinks.flatMap((link) => {
    if (citationRange && link.line >= citationRange.startLine && link.line <= citationRange.endLine)
      return [];
    const conceptId = okf.resolveOkfLinkTarget(link.target, file.bundlePath);
    return conceptId
      ? [
          {
            text: link.text,
            target: link.target,
            conceptId: conceptId as string | undefined,
            exists: conceptIds.has(conceptId),
            line: link.line,
          },
        ]
      : [];
  });

  const { citations, citationIssues } = buildCitations(file, analyzed, conceptIds, sourceEntries);
  const singleSrcId =
    file.frontmatter.ok && file.workspacePath.startsWith("wiki/references/")
      ? okf.frontmatterSingleSourceId(file.frontmatter.data)
      : undefined;
  const source = singleSrcId === undefined ? undefined : sourceEntries.get(singleSrcId);
  const frontmatter: ReadFrontmatter = file.frontmatter.ok
    ? { ok: true, data: file.frontmatter.data }
    : { ok: false, error: file.frontmatter.error, message: file.frontmatter.message };
  const metadata: ReadMetadata = {
    title: view.title,
    type: view.frontmatterOk ? (view.type ?? "Reserved") : "Unknown",
    tags: view.tags,
    ...(view.description === undefined ? {} : { description: view.description }),
    ...(view.timestamp === undefined ? {} : { timestamp: view.timestamp }),
  };

  return {
    workspaceRoot,
    target: {
      input: options.target,
      conceptId: file.conceptId,
      path: file.workspacePath,
      bundlePath: file.bundlePath,
      reserved: file.isReserved,
    },
    frontmatter,
    metadata,
    outline: sections,
    availableSections: sections,
    links,
    citations,
    citationIssues,
    content: selectContent(view.body, sections, options),
    ...(source === undefined ? {} : { source }),
    ...(file.bundlePath === "index.md"
      ? {
          indexLinks: analyzed.bodyLinks.map((l) => {
            const conceptId = okf.resolveOkfLinkTarget(l.target, file.bundlePath);
            return {
              title: l.text,
              target: l.target,
              exists: conceptId !== undefined && readableIds.has(conceptId),
              ...(conceptId === undefined ? {} : { conceptId }),
            };
          }),
        }
      : {}),
    warnings: file.frontmatter.ok
      ? ([] as Array<{ code: string; message: string; path?: string }>)
      : [
          {
            code: "FRONTMATTER_DEGRADED",
            path: file.workspacePath,
            message: file.frontmatter.message,
          },
        ],
  };
}

function buildCitations(
  file: OkfMarkdownFile,
  analyzed: ReturnType<typeof okf.analyzeOkfFile>,
  conceptIds: Set<string>,
  sourceEntries: Map<string, SourceManifestEntry>,
): { citations: ReadCitation[]; citationIssues: CitationIssue[] } {
  const citations: ReadCitation[] = [];
  const citationIssues: CitationIssue[] = [];
  const citedSrcIds = new Set<string>();
  const pushSrc = (sourceId: string, line: number) => {
    const src = sourceEntries.get(sourceId);
    citations.push({
      kind: "source",
      sourceId,
      exists: src !== undefined,
      ...(src === undefined ? {} : { source: src }),
      line,
    });
    if (!src) {
      const message = `Citation source id is not registered: ${sourceId}`;
      citationIssues.push({ code: "BROKEN_CITATION_SOURCE", line, message });
    }
  };
  for (const id of analyzed.view.sourceIds) {
    citedSrcIds.add(id);
    pushSrc(id, okf.countLinesBefore(file.markdown, Math.max(0, file.markdown.indexOf(id))));
  }
  if (!analyzed.citationRange) return { citations, citationIssues };

  const linked = new Set<string>();
  const pushRef = (target: string, relLine: number) => {
    const conceptId = okf.resolveOkfLinkTarget(target, file.bundlePath);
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
      const message = `Citation reference does not resolve: ${target}`;
      citationIssues.push({ code: "BROKEN_CITATION_REFERENCE", line, message });
    }
  };
  for (const link of analyzed.citationLinks) {
    linked.add(link.target);
    pushRef(link.target, link.line);
  }
  for (const ref of analyzed.citationBareRefs)
    if (!linked.has(ref.target)) pushRef(ref.target, ref.line);
  for (const item of analyzed.citationBodySourceIds) {
    if (!citedSrcIds.has(item.sourceId)) {
      citedSrcIds.add(item.sourceId);
      pushSrc(item.sourceId, item.line);
    }
  }
  return { citations, citationIssues };
}

function resolveReadTarget<
  T extends { bundlePath: string; conceptId: string; workspacePath: string },
>(files: T[], targetInput: string): T {
  const target = targetInput.trim();
  if (target.length === 0 || target.includes("\\"))
    throw readErr(INVALID_TARGET, "Read target must be a non-empty OKF path.");
  if (/\.[^./]+$/.test(target) && !target.endsWith(".md"))
    throw readErr(NON_MARKDOWN_TARGET, "Read target must be a markdown document.", { target });
  const noWiki = target.startsWith("wiki/") ? target.slice(5) : target;
  const noSlash = noWiki.startsWith("/") ? noWiki.slice(1) : noWiki;
  const withExt = noSlash.endsWith(".md") ? noSlash : `${noSlash}.md`;
  const aliases = new Set(
    target === "index" || target === "wiki/index.md"
      ? ["index", "wiki/index.md", "index.md", "/index.md"]
      : [target, noSlash, withExt, withExt.slice(0, -3), `wiki/${withExt}`, `/${withExt}`],
  );
  const file = files.find(
    (c) =>
      path.posix.basename(c.bundlePath) !== "log.md" &&
      (aliases.has(c.conceptId) ||
        aliases.has(c.workspacePath) ||
        aliases.has(c.bundlePath) ||
        aliases.has(`/${c.bundlePath}`)),
  );
  if (!file)
    throw readErr(TARGET_NOT_FOUND, "No OKF concept document matched the read target.", { target });
  return file;
}

function selectContent(
  body: string,
  sections: ReadSection[],
  options: ReadWorkspaceTargetOptions,
): ReadContent {
  const slice = (
    startOffset: number,
    endOffset: number,
    mode: ReadContent["mode"],
  ): ReadContent => {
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
  };
  if (options.full === true) {
    if (body.length > MAX_FULL_CHARS) {
      throw readErr(
        READ_LIMIT_EXCEEDED,
        "Full read exceeds the current hard cap. Use section or range reads.",
        { contentLength: body.length, maxFullReadChars: MAX_FULL_CHARS },
      );
    }
    return slice(0, body.length, "full");
  }
  if (options.sectionId !== undefined) {
    const sec = sections.find((s) => s.sectionId === options.sectionId);
    if (!sec) {
      throw readErr(TARGET_NOT_FOUND, "No section matched the requested section id.", {
        sectionId: options.sectionId,
      });
    }
    return slice(sec.startOffset, sec.endOffset, "section");
  }
  if (options.section !== undefined) {
    const matches = sections.filter(
      (s) => s.heading.toLowerCase() === options.section?.toLowerCase(),
    );
    if (matches.length === 1) {
      const m = matches[0] as ReadSection;
      return slice(m.startOffset, m.endOffset, "section");
    }
    if (matches.length > 1) {
      const candidates = matches.map((s) => ({
        sectionId: s.sectionId,
        headingPath: s.headingPath,
      }));
      throw readErr(AMBIGUOUS_SECTION, "Multiple sections matched the requested heading.", {
        section: options.section,
        candidates,
      });
    }
    throw readErr(TARGET_NOT_FOUND, "No section matched the requested heading.", {
      section: options.section,
    });
  }
  if (options.offset !== undefined || options.limit !== undefined) {
    const start = Math.max(0, Math.trunc(options.offset ?? 0));
    const len = Math.max(0, Math.trunc(options.limit ?? DEFAULT_PREVIEW_CHARS));
    return slice(start, Math.min(body.length, start + len), "range");
  }
  return slice(0, Math.min(body.length, DEFAULT_PREVIEW_CHARS), "preview");
}

const GRAPH_WRITE_FAILED = "GRAPH_WRITE_FAILED" as const;
export class GraphWorkspaceError extends Error {
  constructor(
    message: string,
    readonly code: typeof GRAPH_WRITE_FAILED,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "GraphWorkspaceError";
  }
}

export type GraphNode = { id: string; path: string; title: string; type: string; tags: string[] };
export type GraphEdge = { from: string; to: string; kind: "link" | "citation" };
export type GraphIssue = { code: string; message: string; path?: string };
export type MissingGraphTarget = { from: string; target: string; path: string };
export type BuildWorkspaceGraphOptions = { workspaceRoot: string; now?: Date };
export type GraphBacklinksData = Awaited<ReturnType<typeof buildWorkspaceGraphDataFromSnapshot>>;
export type BuildWorkspaceGraphResult = Awaited<ReturnType<typeof buildWorkspaceGraph>>;

export async function buildWorkspaceGraphData(options: BuildWorkspaceGraphOptions) {
  const snapshot = await val.readWorkspaceSnapshot(path.resolve(options.workspaceRoot));
  val.assertSnapshotReadable(snapshot);
  return buildWorkspaceGraphDataFromSnapshot(snapshot, options);
}

export async function buildWorkspaceGraphDataFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: { now?: Date | undefined } = {},
) {
  const files = snapshot.files.filter((f) => !f.isReserved);
  const nodes: GraphNode[] = files.map((f) => {
    const { view } = okf.analyzeOkfFile(f);
    return {
      id: f.conceptId,
      path: f.workspacePath,
      title: view.title,
      type: view.type ?? "Unknown",
      tags: view.tags,
    };
  });
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edgeMap = new Map<string, GraphEdge>();
  const missingTargets: MissingGraphTarget[] = [];
  const issues: GraphIssue[] = [];

  for (const file of files) {
    const analyzed = okf.analyzeOkfFile(file);
    for (const item of [
      ...analyzed.bodyLinks.map((l) => ({ target: l.target, kind: "link" as const })),
      ...analyzed.bareRefs.map((r) => ({ target: r.target, kind: "citation" as const })),
    ]) {
      const conceptId = okf.resolveOkfLinkTarget(item.target, file.bundlePath);
      if (!conceptId) continue;
      if (!nodeIds.has(conceptId)) {
        missingTargets.push({
          from: file.conceptId,
          target: item.target,
          path: file.workspacePath,
        });
        const message = `Graph link target does not exist: ${item.target}`;
        issues.push({ code: "MISSING_TARGET", path: file.workspacePath, message });
        continue;
      }
      if (conceptId === file.conceptId) continue;
      const kind: GraphEdge["kind"] =
        item.kind === "citation" || conceptId.startsWith("references/") ? "citation" : "link";
      edgeMap.set(`${file.conceptId}\0${conceptId}\0${kind}`, {
        from: file.conceptId,
        to: conceptId,
        kind,
      });
    }
  }

  const edges = [...edgeMap.values()].sort(
    (a, b) =>
      a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind),
  );
  const backlinks: Record<string, string[]> = {};
  for (const e of edges) {
    const list = backlinks[e.to] ?? [];
    list.push(e.from);
    backlinks[e.to] = list;
  }
  for (const list of Object.values(backlinks)) list.sort();

  return {
    generatedAt: (options.now ?? new Date()).toISOString(),
    workspaceRoot: snapshot.workspaceRoot,
    nodes,
    edges,
    backlinks,
    issues,
    missingTargets,
  };
}

export type ViewerHealthStatus = "healthy" | "attention" | "needs_fix";
export type ViewerHealthLabel = "健康" | "有待处理项" | "需要修复";
export type ViewerActionItem = {
  severity: "error" | "warning" | "info";
  title: string;
  detail: string;
  path?: string;
};
export type ViewerRevisionNotice = {
  originalFilename: string;
  priorSourceId: string;
  revisionSourceId: string;
  affectedPaths: string[];
  summary: string;
};
export type ViewerWorkspaceSummary = {
  name: string;
  generatedAt: string;
  healthStatus: ViewerHealthStatus;
  healthLabel: ViewerHealthLabel;
  healthSummary: string;
  verifiedSourceCount: number;
  registeredSourceCount: number;
  conceptCount: number;
  currencyUpToDate: boolean;
  revisionNotices: ViewerRevisionNotice[];
  actionItems: ViewerActionItem[];
};
export type ViewerDoc = {
  id: string;
  title: string;
  type: string;
  tags: string[];
  path: string;
  description?: string;
  bodyMarkdown: string;
  sourceIds: string[];
  outgoing: string[];
  backlinks: string[];
};
export type ViewerSource = {
  id: string;
  title: string;
  kind: string;
  sourceUrl?: string;
  originalFilename?: string;
  registeredAt: string;
};
export type ViewerPayload = {
  workspace: ViewerWorkspaceSummary;
  docs: ViewerDoc[];
  sources: ViewerSource[];
  graph: {
    nodes: GraphNode[];
    edges: GraphEdge[];
    issues: GraphIssue[];
    missingTargets: MissingGraphTarget[];
  };
};

const FILE_URL_RE = /file:\/\/[^\s"'`<>)\]}|]+/gi;
const WINDOWS_ABS_PATH_RE = /(^|[\s"'`([{:：|,;=<>])([A-Za-z]:[\\/][^\s"'`<>)\]}|]+)/g;
const UNC_PATH_RE = /(^|[\s"'`([{:：|,;=<>])(\\\\[A-Za-z0-9._-]+\\[^\s"'`<>)\]}|]+)/g;
const POSIX_ABS_PATH_RE =
  /(^|[\s"'`([{:：|,;=<>])(\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|root|Applications|Library|System)(?:\/[^\s"'`<>)\]}|]+)*)/g;

function sanitizeOriginalFilename(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const withoutScheme = trimmed.replace(/^file:\/\/(?:localhost)?/i, "");
  const normalized = withoutScheme
    .replaceAll("\\", "/")
    .replace(/^\/+(?=[A-Za-z]:)/, "")
    .replace(/^[A-Za-z]:/, "");
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== "." && s !== "..");
  const base = segments.at(-1)?.trim();
  if (!base || base === "." || base === "..") return undefined;
  return base;
}

function buildStripRoots(roots: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const raw of roots) {
    if (!raw) continue;
    for (const candidate of [raw, okf.toPosixPath(raw)]) {
      const cleaned = candidate.replace(/[\\/]+$/, "");
      if (cleaned.length > 1) {
        variants.add(cleaned);
        if (cleaned.startsWith("/private/")) {
          const alias = cleaned.slice("/private".length);
          if (alias.length > 1) variants.add(alias);
        }
      }
    }
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

function sanitizeLocalPaths(text: string, stripRoots: readonly string[]): string {
  let out = text;
  for (const root of stripRoots) {
    if (out.includes(root)) {
      out = out.replaceAll(`${root}/`, "").replaceAll(`${root}\\`, "").replaceAll(root, ".");
    }
  }
  out = out.replace(FILE_URL_RE, (m) => sanitizeOriginalFilename(m) ?? "[local-path]");
  out = out.replace(
    WINDOWS_ABS_PATH_RE,
    (_full, prefix: string, absPath: string) =>
      `${prefix}${sanitizeOriginalFilename(absPath) ?? "[local-path]"}`,
  );
  out = out.replace(
    UNC_PATH_RE,
    (_full, prefix: string, absPath: string) =>
      `${prefix}${sanitizeOriginalFilename(absPath) ?? "[local-path]"}`,
  );
  out = out.replace(
    POSIX_ABS_PATH_RE,
    (_full, prefix: string, absPath: string) =>
      `${prefix}${sanitizeOriginalFilename(absPath) ?? "[local-path]"}`,
  );
  return out;
}

function sanitizeRelativePath(
  rawPath: string | undefined,
  stripRoots: readonly string[],
): string | undefined {
  if (!rawPath) return undefined;
  let cleaned = okf.toPosixPath(rawPath.trim());
  for (const root of stripRoots) {
    const posixRoot = okf.toPosixPath(root);
    if (cleaned.startsWith(`${posixRoot}/`)) {
      cleaned = cleaned.slice(posixRoot.length + 1);
    } else if (cleaned === posixRoot) {
      return undefined;
    }
  }
  if (
    cleaned.startsWith("/") ||
    /^[A-Za-z]:/.test(cleaned) ||
    /^file:\/\//i.test(cleaned) ||
    cleaned.startsWith("//")
  ) {
    return sanitizeOriginalFilename(cleaned);
  }
  return sanitizeLocalPaths(cleaned, stripRoots);
}

function sanitizeViewerSource(
  entry: SourceManifestEntry,
  stripRoots: readonly string[],
): ViewerSource {
  const rawSourceUrl =
    typeof entry.source_url === "string" && entry.source_url.trim().length > 0
      ? entry.source_url
      : entry.kind === "url"
        ? entry.original
        : undefined;
  const parsedUrl = rawSourceUrl !== undefined ? parseHttpUrl(rawSourceUrl) : undefined;
  const sourceUrl = parsedUrl?.href;

  const rawFilename =
    typeof entry.original_filename === "string" && entry.original_filename.trim().length > 0
      ? entry.original_filename
      : entry.kind !== "url" && parseHttpUrl(entry.original) === undefined
        ? entry.original
        : undefined;
  const originalFilename =
    rawFilename !== undefined ? sanitizeOriginalFilename(rawFilename) : undefined;

  const rawTitle = entry.title?.trim();
  let title: string;
  if (rawTitle && rawTitle.length > 0) {
    const looksLikeLocalPath =
      /^[A-Za-z]:[\\/]/.test(rawTitle) ||
      /^file:\/\//i.test(rawTitle) ||
      /^\\\\/.test(rawTitle) ||
      /^\/(?:Users|home|private|var|tmp|opt|etc|Volumes|mnt|root|Applications|Library|System)(?:\/|$)/.test(
        rawTitle,
      );
    title = looksLikeLocalPath
      ? (sanitizeOriginalFilename(rawTitle) ?? originalFilename ?? entry.id)
      : sanitizeLocalPaths(rawTitle, stripRoots);
  } else {
    title =
      originalFilename ??
      (parsedUrl
        ? parsedUrl.pathname.split("/").filter(Boolean).at(-1) || parsedUrl.hostname
        : undefined) ??
      entry.id;
  }

  return {
    id: entry.id,
    title,
    kind: entry.kind,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
    ...(originalFilename === undefined ? {} : { originalFilename }),
    registeredAt: entry.added_at,
  };
}

function translateIssueToActionItem(
  issue: LintIssue,
  stripRoots: readonly string[],
): ViewerActionItem {
  const safePath = sanitizeRelativePath(issue.path, stripRoots);
  const pathPart = safePath ? { path: safePath } : {};
  const lineSuffix = issue.line !== undefined ? `（第 ${issue.line} 行）` : "";
  switch (issue.code) {
    case val.OKF_MISSING_FRONTMATTER:
      return {
        severity: "error",
        title: "文档缺少头部元信息",
        detail: "请为该文档补齐 YAML 头部元信息（至少包含 type 类型字段）。",
        ...pathPart,
      };
    case val.OKF_INVALID_FRONTMATTER:
      return {
        severity: "error",
        title: "文档头部元信息格式有误",
        detail: "YAML 元信息无法正常解析，请检查缩进、冒号或引号格式。",
        ...pathPart,
      };
    case val.OKF_MISSING_TYPE:
      return {
        severity: "error",
        title: "文档缺少类型标注",
        detail: "请在文档头部元信息中补充非空的 type 字段。",
        ...pathPart,
      };
    case val.RESERVED_FILE_HAS_CONCEPT_FRONTMATTER:
      return {
        severity: "error",
        title: "目录索引页误含概念元信息",
        detail: "目录索引文档不应设置概念文档的 type 字段。",
        ...pathPart,
      };
    case val.SOURCE_MISSING:
      return {
        severity: "error",
        title: "原始资料文件缺失",
        detail: "已登记的原始资料文件找不到，已暂停引用相关页面，请核查文件是否被移动或删除。",
        ...pathPart,
      };
    case val.SOURCE_HASH_DRIFT:
      return {
        severity: "error",
        title: "原始资料内容已变动",
        detail: "原始资料文件内容与登记快照不一致，已暂停引用相关页面，建议重新登记新版本并核对。",
        ...pathPart,
      };
    case val.REFERENCE_SOURCE_MISSING:
      return {
        severity: "error",
        title: "参考文档关联了未登记来源",
        detail: "参考文档指向的来源编号不在来源台账中，已暂停引用相关页面。",
        ...pathPart,
      };
    case MANIFEST_INVALID:
      return {
        severity: "error",
        title: "来源台账存在异常记录",
        detail: `来源台账中有无法解析或格式不合法的条目${lineSuffix}，请修复后再核对。`,
        ...pathPart,
      };
    case "RECONCILIATION_LEDGER_INVALID":
      return {
        severity: "error",
        title: "来源版本核对记录有异常",
        detail: `版本核对记录文件包含无效条目${lineSuffix}，请检查修复。`,
        ...pathPart,
      };
    case val.SOURCE_LINEAGE_SUSPECTED:
      return {
        severity: "warning",
        title: "有原始资料更新待核对",
        detail: "检测到同名原始资料存在内容不同的新版本，请核对相关知识页面是否需要同步更新。",
        ...pathPart,
      };
    case "UNREGISTERED_RAW_SOURCE":
      return {
        severity: "warning",
        title: "存在未登记的原始资料",
        detail: "原始资料目录中有尚未登记到台账的文件，可让知识库助手协助登记整理。",
        ...pathPart,
      };
    case val.MISSING_INDEX_ENTRY:
      return {
        severity: "info",
        title: "文档尚未收录到目录页",
        detail: "该概念文档暂未出现在目录索引链接中，建议补充到对应目录以便浏览。",
        ...pathPart,
      };
    case val.BROKEN_LINK:
      return {
        severity: "warning",
        title: "存在失效的站内链接",
        detail: `文档内有链接指向了不存在的目标页面${lineSuffix}，请核对链接路径。`,
        ...pathPart,
      };
    default:
      return {
        severity: issue.severity,
        title: "资料核对发现提醒",
        detail: sanitizeLocalPaths(issue.message, stripRoots),
        ...pathPart,
      };
  }
}

export function buildViewerPayloadFromSnapshot(
  snapshot: WorkspaceSnapshot,
  data: GraphBacklinksData,
  check: CheckResult,
  extraRoots: readonly string[] = [],
): ViewerPayload {
  const stripRoots = buildStripRoots([snapshot.workspaceRoot, data.workspaceRoot, ...extraRoots]);
  const conceptFiles = snapshot.files.filter((f) => !f.isReserved);

  const directSourcesByDocId = new Map<string, string[]>();
  const analyzedByDocId = new Map<string, ReturnType<typeof okf.analyzeOkfFile>>();
  for (const file of conceptFiles) {
    const analyzed = okf.analyzeOkfFile(file);
    analyzedByDocId.set(file.conceptId, analyzed);
    directSourcesByDocId.set(file.conceptId, [...new Set(analyzed.allDirectSourceIds)].sort());
  }

  const outgoingByDocId = new Map<string, Set<string>>();
  const citationTargetsByDocId = new Map<string, Set<string>>();
  for (const edge of data.edges) {
    const out = outgoingByDocId.get(edge.from) ?? new Set<string>();
    out.add(edge.to);
    outgoingByDocId.set(edge.from, out);
    if (edge.kind === "citation") {
      const cits = citationTargetsByDocId.get(edge.from) ?? new Set<string>();
      cits.add(edge.to);
      citationTargetsByDocId.set(edge.from, cits);
    }
  }

  const docs: ViewerDoc[] = conceptFiles.map((file) => {
    const analyzed = analyzedByDocId.get(file.conceptId) ?? okf.analyzeOkfFile(file);
    const { view } = analyzed;
    const directIds = directSourcesByDocId.get(file.conceptId) ?? [];
    const inheritedIds = [...(citationTargetsByDocId.get(file.conceptId) ?? [])].flatMap(
      (refId) => directSourcesByDocId.get(refId) ?? [],
    );
    const sourceIds = [...new Set([...directIds, ...inheritedIds])].sort();
    const outgoing = [...(outgoingByDocId.get(file.conceptId) ?? [])].sort();
    const backlinks = [...new Set(data.backlinks[file.conceptId] ?? [])].sort();
    const safePath = sanitizeRelativePath(file.workspacePath, stripRoots) ?? file.workspacePath;
    const safeTitle = sanitizeLocalPaths(view.title, stripRoots);
    const safeDesc =
      view.description === undefined ? undefined : sanitizeLocalPaths(view.description, stripRoots);
    const safeBody = sanitizeLocalPaths(view.body, stripRoots);
    return {
      id: file.conceptId,
      title: safeTitle,
      type: view.type ?? "Unknown",
      tags: view.tags.map((t) => sanitizeLocalPaths(t, stripRoots)),
      path: safePath,
      ...(safeDesc === undefined ? {} : { description: safeDesc }),
      bodyMarkdown: safeBody,
      sourceIds,
      outgoing,
      backlinks,
    };
  });

  const sources: ViewerSource[] = snapshot.manifestEntries.map((entry) =>
    sanitizeViewerSource(entry, stripRoots),
  );

  const revisionNotices: ViewerRevisionNotice[] = check.currency.dangling.map((edge) => {
    const originalFilename = sanitizeOriginalFilename(edge.original) ?? "未命名资料";
    const affectedPaths = edge.promotedBy
      .map((p) => sanitizeRelativePath(p, stripRoots))
      .filter((p): p is string => p !== undefined)
      .sort();
    return {
      originalFilename,
      priorSourceId: edge.priorSourceId,
      revisionSourceId: edge.revisionSourceId,
      affectedPaths,
      summary: `原始资料「${originalFilename}」有新版本（${edge.revisionSourceId}）待与旧版（${edge.priorSourceId}）核对。`,
    };
  });

  const rawActionItems: ViewerActionItem[] = [
    ...check.okfConformance.findings.map((issue) => translateIssueToActionItem(issue, stripRoots)),
    ...check.harnessLint.findings.high.map((issue) =>
      translateIssueToActionItem(issue, stripRoots),
    ),
    ...check.harnessLint.findings.medium.map((issue) =>
      translateIssueToActionItem(issue, stripRoots),
    ),
    ...check.harnessLint.findings.low.map((issue) => translateIssueToActionItem(issue, stripRoots)),
  ];

  const brokenPaths = new Set(
    check.harnessLint.findings.low
      .filter((i) => i.code === val.BROKEN_LINK && i.path !== undefined)
      .map((i) => sanitizeRelativePath(i.path, stripRoots)),
  );
  for (const mt of data.missingTargets) {
    const safePath = sanitizeRelativePath(mt.path, stripRoots);
    if (safePath && brokenPaths.has(safePath)) continue;
    const safeTarget = sanitizeLocalPaths(mt.target, stripRoots);
    rawActionItems.push({
      severity: "warning",
      title: "存在失效的站内链接",
      detail: `链接目标「${safeTarget}」尚未找到对应概念文档。`,
      ...(safePath === undefined ? {} : { path: safePath }),
    });
  }

  const seenActions = new Set<string>();
  const actionItems = rawActionItems.filter((item) => {
    const key = `${item.severity}\0${item.title}\0${item.path ?? ""}\0${item.detail}`;
    if (seenActions.has(key)) return false;
    seenActions.add(key);
    return true;
  });

  const hasRevisionPending = revisionNotices.length > 0;
  const healthStatus: ViewerHealthStatus =
    check.status === "blocked"
      ? "needs_fix"
      : check.status === "needs_attention" || !check.currency.sealed || actionItems.length > 0
        ? "attention"
        : "healthy";
  const healthLabel: ViewerHealthLabel =
    healthStatus === "needs_fix"
      ? "需要修复"
      : healthStatus === "attention"
        ? "有待处理项"
        : "健康";
  const healthSummary =
    healthStatus === "needs_fix"
      ? "格式检查发现阻塞项，建议先修复文档结构。"
      : healthStatus === "attention"
        ? hasRevisionPending
          ? `有 ${revisionNotices.length} 份原始资料更新待核对，点击展开查看清单。`
          : `资料核对发现 ${actionItems.length} 项待处理提醒，点击展开查看。`
        : check.currency.promotedSources > 0
          ? "格式检查与资料核对通过，已核对来源均为最新。"
          : "格式检查与资料核对通过。";

  const sanitizedNodes: GraphNode[] = data.nodes.map((n) => ({
    id: n.id,
    path: sanitizeRelativePath(n.path, stripRoots) ?? n.path,
    title: sanitizeLocalPaths(n.title, stripRoots),
    type: n.type,
    tags: n.tags.map((t) => sanitizeLocalPaths(t, stripRoots)),
  }));
  const sanitizedIssues: GraphIssue[] = data.issues.map((i) => {
    const safePath = sanitizeRelativePath(i.path, stripRoots);
    return {
      code: i.code,
      message: sanitizeLocalPaths(i.message, stripRoots),
      ...(safePath === undefined ? {} : { path: safePath }),
    };
  });
  const sanitizedMissingTargets: MissingGraphTarget[] = data.missingTargets.map((m) => ({
    from: m.from,
    target: sanitizeLocalPaths(m.target, stripRoots),
    path: sanitizeRelativePath(m.path, stripRoots) ?? m.path,
  }));

  const workspaceName = sanitizeLocalPaths(
    snapshot.config?.workspace.name ?? "OKF 知识库",
    stripRoots,
  );

  return {
    workspace: {
      name: workspaceName,
      generatedAt: data.generatedAt,
      healthStatus,
      healthLabel,
      healthSummary,
      verifiedSourceCount: check.currency.promotedSources,
      registeredSourceCount: sources.length,
      conceptCount: docs.length,
      currencyUpToDate: check.currency.sealed,
      revisionNotices,
      actionItems,
    },
    docs,
    sources,
    graph: {
      nodes: sanitizedNodes,
      edges: data.edges,
      issues: sanitizedIssues,
      missingTargets: sanitizedMissingTargets,
    },
  };
}

export async function buildWorkspaceGraph(options: BuildWorkspaceGraphOptions) {
  const resolvedInputRoot = path.resolve(options.workspaceRoot);
  const snapshot = await val.readWorkspaceSnapshot(resolvedInputRoot);
  val.assertSnapshotReadable(snapshot);
  const data = await buildWorkspaceGraphDataFromSnapshot(snapshot, options);
  const { workspaceRoot, nodes, edges, issues, missingTargets } = data;
  const backlinksPath = path.join(workspaceRoot, ".okfh/backlinks.json");
  const htmlPath = path.join(workspaceRoot, ".okfh/reports/graph.html");
  const [backlinks, html, { check }] = await Promise.all([
    okf.safeResolveWorkspacePath(workspaceRoot, ".okfh/backlinks.json"),
    okf.safeResolveWorkspacePath(workspaceRoot, ".okfh/reports/graph.html"),
    val.runCheckPipeline(snapshot),
  ]);
  const viewerPayload = buildViewerPayloadFromSnapshot(snapshot, data, check, [
    html.workspaceRoot,
    resolvedInputRoot,
  ]);
  try {
    await Promise.all([
      mkdir(path.dirname(backlinks.absolutePath), { recursive: true }),
      mkdir(path.dirname(html.absolutePath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(backlinks.absolutePath, `${JSON.stringify(data, null, 2)}\n`, "utf8"),
      writeFile(html.absolutePath, renderGraphHtml(viewerPayload), "utf8"),
    ]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not write graph artifacts.";
    throw new GraphWorkspaceError(msg, GRAPH_WRITE_FAILED, { backlinksPath, htmlPath });
  }
  return {
    workspaceRoot,
    report: { backlinksPath, htmlPath },
    stats: {
      nodes: nodes.length,
      conceptEdges: edges.filter((e) => e.kind === "link").length,
      evidenceEdges: edges.filter((e) => e.kind === "citation").length,
      missingTargets: missingTargets.length,
    },
    issues,
    missingTargets,
  };
}

function serializeViewerPayload(payload: ViewerPayload): string {
  return JSON.stringify(payload)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function renderGraphHtml(payload: ViewerPayload): string {
  const safeJson = serializeViewerPayload(payload);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OKF 知识库浏览页</title>
<style>
:root{--bg:#f6f7f2;--surface:#ffffff;--surface-alt:#f0f2eb;--ink:#1b2428;--muted:#5b676e;--line:#dde2d8;--accent:#1f6e72;--accent-soft:#e6f2f2;--ref:#8c5a2b;--ref-soft:#f6ede3;--ok:#1f7a4c;--ok-bg:#e7f6ee;--warn:#9a6200;--warn-bg:#fef4de;--err:#b42318;--err-bg:#fdeceb;--radius:10px;--font:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{font:14px/1.65 var(--font);color:var(--ink);background:var(--bg);display:flex;flex-direction:column}
button,input,select{font:inherit;color:inherit}
header.topbar{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 18px;background:var(--surface);border-bottom:1px solid var(--line);flex-wrap:wrap}
.brand{display:flex;align-items:baseline;gap:10px;min-width:0}
.brand h1{margin:0;font-size:17px;font-weight:700;letter-spacing:-.01em}
.brand-meta{font-size:12px;color:var(--muted)}
.health-btn{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;border:1px solid transparent;cursor:pointer;font-size:13px;font-weight:600;transition:opacity .15s}
.health-btn:hover{opacity:.88}
.health-btn.healthy{background:var(--ok-bg);color:var(--ok);border-color:#bfe5cf}
.health-btn.attention{background:var(--warn-bg);color:var(--warn);border-color:#f2d694}
.health-btn.needs_fix{background:var(--err-bg);color:var(--err);border-color:#f4beb8}
.health-dot{width:8px;height:8px;border-radius:50%;background:currentColor}
.health-panel{background:var(--surface);border-bottom:1px solid var(--line);padding:14px 18px;display:none}
.health-panel.open{display:block}
.health-summary{margin:0 0 10px;font-weight:500}
.health-list{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.health-item{padding:10px 12px;border-radius:8px;background:var(--surface-alt);border-left:3px solid var(--muted);font-size:13px}
.health-item.error{border-left-color:var(--err);background:var(--err-bg)}
.health-item.warning{border-left-color:var(--warn);background:var(--warn-bg)}
.health-item.info{border-left-color:var(--accent);background:var(--accent-soft)}
.health-item-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:600}
.health-item p{margin:4px 0 0;color:var(--ink)}
.shell{flex:1;min-height:0;display:grid;grid-template-columns:280px minmax(0,1fr);position:relative}
aside.sidebar{background:var(--surface);border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0}
.side-controls{padding:12px;border-bottom:1px solid var(--line);display:grid;gap:10px}
.tabs,.seg{display:grid;grid-template-columns:1fr 1fr;gap:4px;background:var(--surface-alt);padding:3px;border-radius:8px}
.tabs button,.seg button{border:0;background:transparent;padding:6px 8px;border-radius:6px;cursor:pointer;font-size:13px;color:var(--muted);font-weight:500}
.tabs button.active,.seg button.active{background:var(--surface);color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.06)}
.search-input{width:100%;padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);outline:none}
.search-input:focus{border-color:var(--accent);background:var(--surface)}
.doc-list{flex:1;overflow:auto;padding:8px 10px 18px}
.group-title{font-size:11px;font-weight:700;color:var(--muted);letter-spacing:.04em;text-transform:uppercase;padding:10px 8px 4px;display:flex;justify-content:space-between}
.doc-btn{width:100%;text-align:left;border:0;background:transparent;padding:8px 10px;border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:2px}
.doc-btn:hover{background:var(--surface-alt)}
.doc-btn.active{background:var(--accent-soft);color:var(--accent);font-weight:600}
.doc-btn-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.doc-btn-badge{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--surface-alt);color:var(--muted);flex-shrink:0}
.doc-btn.active .doc-btn-badge{background:#fff;color:var(--accent)}
main.stage{min-width:0;min-height:0;overflow:auto;position:relative;display:flex;flex-direction:column}
.reading-wrap{max-width:820px;width:100%;margin:0 auto;padding:28px 32px 64px}
.doc-header{border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:20px}
.doc-kicker{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px}
.pill{display:inline-flex;align-items:center;gap:4px;font-size:12px;padding:2px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-weight:600}
.pill.ref{background:var(--ref-soft);color:var(--ref)}
.pill.tag{background:var(--surface-alt);color:var(--muted);font-weight:500}
.doc-path{font:12px var(--mono);color:var(--muted)}
.doc-header h2{margin:6px 0 8px;font-size:26px;line-height:1.25;letter-spacing:-.02em}
.doc-desc{margin:0 0 12px;color:var(--muted);font-size:15px}
.cite-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.cite-trigger,.source-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid #d9c5ae;background:var(--ref-soft);color:var(--ref);padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;cursor:pointer}
.cite-trigger:hover,.source-chip:hover{filter:brightness(.96)}
.prose{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:24px 28px}
.prose h1,.prose h2,.prose h3,.prose h4{margin:1.3em 0 .55em;line-height:1.3}
.prose h1:first-child,.prose h2:first-child{margin-top:0}
.prose p{margin:0 0 1em}
.prose ul,.prose ol{margin:0 0 1em;padding-left:1.5em}
.prose li{margin:.25em 0}
.prose blockquote{margin:0 0 1em;padding:10px 14px;border-left:3px solid var(--accent);background:var(--surface-alt);border-radius:0 8px 8px 0;color:var(--muted)}
.prose pre{background:#1c2529;color:#edf2f4;padding:14px 16px;border-radius:8px;overflow:auto;font:13px/1.55 var(--mono);margin:0 0 1em}
.prose code{font:12.5px var(--mono);background:var(--surface-alt);padding:1px 5px;border-radius:4px}
.prose pre code{background:transparent;padding:0;color:inherit}
.prose table{width:100%;border-collapse:collapse;margin:0 0 1em;font-size:13px}
.prose th,.prose td{border:1px solid var(--line);padding:8px 10px;text-align:left}
.prose th{background:var(--surface-alt);font-weight:600}
.prose hr{border:0;border-top:1px solid var(--line);margin:1.5em 0}
.prose a.doc-link,.prose a.ext-link{color:var(--accent);text-decoration:underline;text-underline-offset:2px}
.prose a.cite-chip{color:var(--ref);background:var(--ref-soft);padding:1px 7px;border-radius:6px;text-decoration:none;font-size:12.5px}
.broken-link,.blocked-link{color:var(--muted);text-decoration:line-through;cursor:not-allowed}
.related-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:18px}
.related-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:14px 16px}
.related-card h3{margin:0 0 10px;font-size:13px;color:var(--muted)}
.chip-list{display:flex;flex-wrap:wrap;gap:6px}
.link-chip{border:1px solid var(--line);background:var(--bg);padding:4px 10px;border-radius:999px;font-size:12.5px;cursor:pointer}
.link-chip:hover{border-color:var(--accent);color:var(--accent)}
.graph-wrap{flex:1;display:none;grid-template-columns:minmax(0,1fr) 300px;min-height:0}
.graph-wrap.active{display:grid}
.graph-canvas-col{display:flex;flex-direction:column;min-width:0;min-height:0}
.graph-toolbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--surface);flex-wrap:wrap}
.graph-toolbar select{padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}
.legend{display:flex;gap:12px;font-size:12px;color:var(--muted);align-items:center}
.legend-dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px;vertical-align:-1px}
svg#graph{width:100%;flex:1;min-height:460px;background:var(--bg);display:block}
.edge{stroke:#7c8c84;stroke-width:1.4;opacity:.7}
.edge.citation{stroke:var(--ref);stroke-dasharray:5 4}
.edge.hi{opacity:1;stroke-width:2.4}
.node{cursor:pointer}
.node circle{fill:var(--accent);stroke:#fff;stroke-width:2.2}
.node.reference circle{fill:var(--ref)}
.node.selected circle{stroke:var(--ink);stroke-width:3}
.node text{paint-order:stroke;stroke:var(--bg);stroke-width:4;fill:var(--ink);font-size:12px;font-weight:500}
.graph-side{border-left:1px solid var(--line);background:var(--surface);padding:16px;overflow:auto}
.open-doc-btn{margin-top:10px;padding:6px 12px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer;font-size:13px}
.drawer{position:fixed;top:0;right:0;width:min(420px,92vw);height:100%;background:var(--surface);border-left:1px solid var(--line);box-shadow:-8px 0 28px rgba(0,0,0,.1);transform:translateX(100%);transition:transform .2s ease;display:flex;flex-direction:column;z-index:20}
.drawer.open{transform:translateX(0)}
.drawer-head{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid var(--line)}
.drawer-head h2{margin:0;font-size:15px}
.close-btn{border:1px solid var(--line);background:var(--bg);border-radius:6px;padding:3px 9px;cursor:pointer}
.drawer-body{flex:1;overflow:auto;padding:16px;display:grid;gap:14px;align-content:start}
.drawer-section h3{margin:0 0 8px;font-size:12px;color:var(--muted);letter-spacing:.04em}
.prov-card{border:1px solid var(--line);border-radius:8px;padding:12px;background:var(--bg);margin-bottom:8px}
.prov-card.focus{border-color:var(--ref);background:var(--ref-soft)}
.prov-card h4{margin:0 0 4px;font-size:14px}
.prov-meta{font-size:12px;color:var(--muted);display:grid;gap:3px;margin-top:6px;word-break:break-word}
.muted{color:var(--muted)}
@media (max-width:860px){.shell{grid-template-columns:1fr}.sidebar{max-height:42vh;border-right:0;border-bottom:1px solid var(--line)}.reading-wrap{padding:18px 16px 40px}.related-grid,.graph-wrap.active{grid-template-columns:1fr}.graph-side{border-left:0;border-top:1px solid var(--line)}}
</style></head>
<body>
<header class="topbar">
  <div class="brand"><h1 id="ws-name">OKF 知识库</h1><span id="ws-meta" class="brand-meta"></span></div>
  <button id="health-toggle" class="health-btn" type="button" aria-expanded="false"></button>
</header>
<section id="health-panel" class="health-panel" aria-label="知识库健康状态详情"></section>
<div class="shell">
  <aside class="sidebar">
    <div class="side-controls">
      <div class="tabs" role="tablist">
        <button id="tab-read" type="button" class="active" role="tab" aria-selected="true">阅读视图</button>
        <button id="tab-graph" type="button" role="tab" aria-selected="false">关系图谱视图</button>
      </div>
      <input id="search" class="search-input" type="search" placeholder="搜索标题、标签或正文…" aria-label="搜索概念文档">
      <div class="seg" aria-label="分组方式">
        <button id="grp-type" type="button" class="active">按类型</button>
        <button id="grp-folder" type="button">按目录</button>
      </div>
    </div>
    <nav id="doc-list" class="doc-list" aria-label="概念文档列表"></nav>
  </aside>
  <main class="stage">
    <section id="reading-view" class="reading-wrap"></section>
    <section id="graph-view" class="graph-wrap">
      <div class="graph-canvas-col">
        <div class="graph-toolbar">
          <select id="graph-type" aria-label="按类型筛选节点"><option value="">全部类型</option></select>
          <div class="legend">
            <span><i class="legend-dot" style="background:var(--accent)"></i>概念文档</span>
            <span><i class="legend-dot" style="background:var(--ref)"></i>参考文档</span>
          </div>
        </div>
        <svg id="graph" role="img" aria-label="概念关系图谱"></svg>
      </div>
      <aside id="graph-details" class="graph-side"><p class="muted">点击任意节点查看关联与元信息。</p></aside>
    </section>
  </main>
</div>
<aside id="citation-drawer" class="drawer" aria-label="引用与来源出处" aria-hidden="true">
  <div class="drawer-head"><h2>引用与来源出处</h2><button id="drawer-close" class="close-btn" type="button">关闭</button></div>
  <div id="drawer-body" class="drawer-body"></div>
</aside>
<script>
const DATA=${safeJson};
const docById=new Map(DATA.docs.map((d)=>[d.id,d]));
const srcById=new Map(DATA.sources.map((s)=>[s.id,s]));
const state={view:"read",groupBy:"type",query:"",activeId:DATA.docs[0]?DATA.docs[0].id:null,graphType:"",selectedNodeId:null};
const $=((s)=>document.querySelector(s));
const esc=(v)=>String(v==null?"":v).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const decodeAmp=(s)=>s.replace(/&amp;/g,"&");
function isSafeExternalUrl(raw){
  try{const u=new URL(decodeAmp(String(raw||"").trim()));return(u.protocol==="http:"||u.protocol==="https:")?u.href:null;}catch{return null;}
}
function resolveInternalDocId(rawTarget,fromDoc){
  const t=decodeAmp(String(rawTarget||"").trim()).split("#")[0].split("?")[0];
  if(!t||/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t))return null;
  let rel=t.replace(/\\\\/g,"/");
  if(rel.startsWith("/"))rel=rel.slice(1);
  else if(rel.startsWith("wiki/"))rel=rel.slice(5);
  else if(fromDoc){
    const parts=fromDoc.id.split("/").slice(0,-1);
    for(const seg of rel.split("/")){if(!seg||seg===".")continue;if(seg==="..")parts.pop();else parts.push(seg);}
    rel=parts.join("/");
  }
  const id=rel.endsWith(".md")?rel.slice(0,-3):rel;
  return docById.has(id)?id:null;
}
function resolveWikilink(target){
  const clean=decodeAmp(String(target||"").trim()).replace(/\\.md$/i,"").toLowerCase();
  for(const d of DATA.docs){
    const base=d.id.split("/").pop().toLowerCase();
    if(d.id.toLowerCase()===clean||base===clean||d.title.toLowerCase()===clean)return d.id;
  }
  return null;
}
function renderInline(raw,fromDoc){
  const tokens=[];
  const put=(html)=>{const i=tokens.length;tokens.push(html);return"\\u0000T"+i+"\\u0000";};
  const fmt=(text)=>text.replace(/\\*\\*([^*]+)\\*\\*/g,"<strong>$1</strong>").replace(/(^|[^*])\\*([^*]+)\\*(?!\\*)/g,"$1<em>$2</em>");
  let s=String(raw||"").replaceAll("\\u0000","");
  s=s.replace(/\`([^\`]+)\`/g,(_,c)=>put("<code>"+esc(c)+"</code>"));
  s=esc(s);
  s=s.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+&quot;[^&]*&quot;)?\\)/g,(_,label,target)=>{
    const docId=resolveInternalDocId(target,fromDoc);
    if(docId)return put('<a href="#" class="doc-link" data-doc-id="'+esc(docId)+'">'+fmt(label)+"</a>");
    const ext=isSafeExternalUrl(target);
    if(ext)return put('<a href="'+esc(ext)+'" class="ext-link" target="_blank" rel="noopener noreferrer">'+fmt(label)+"</a>");
    return put('<span class="blocked-link">'+fmt(label)+"</span>");
  });
  s=s.replace(/\\[\\[([^\\]|]+)(?:\\|([^\\]]+))?\\]\\]/g,(_,target,alias)=>{
    const docId=resolveWikilink(target);
    const label=alias||target;
    return docId?put('<a href="#" class="doc-link" data-doc-id="'+esc(docId)+'">'+fmt(label)+"</a>"):put('<span class="broken-link">'+fmt(label)+"</span>");
  });
  s=s.replace(/(^|[\\s(])(\\/?(?:wiki\\/)?references\\/[^\\s)<>&]+\\.md)\\b/g,(full,pre,refPath)=>{
    const docId=resolveInternalDocId(refPath,fromDoc);
    return docId?pre+put('<a href="#" class="cite-chip" data-cite-doc="'+esc(docId)+'">'+refPath+"</a>"):full;
  });
  s=s.replace(/\\b(src_\\d{8}_(?!0+$)\\d{4,})\\b/g,(_,srcId)=>put('<button type="button" class="source-chip" data-source-id="'+esc(srcId)+'">'+esc(srcId)+"</button>"));
  s=fmt(s);
  for(let pass=0;pass<8&&s.includes("\\u0000T");pass++){
    s=s.replace(/\\u0000T(\\d+)\\u0000/g,(_,i)=>tokens[Number(i)]||"");
  }
  return s;
}
function renderMarkdown(md,fromDoc){
  const lines=String(md||"").replace(/\\r\\n?/g,"\\n").split("\\n");
  const out=[];
  let i=0;
  const isSep=(l)=>/^\\s*\\|?\\s*:?-{3,}:?(?:\\s*\\|\\s*:?-{3,}:?)*\\s*\\|?\\s*$/.test(l);
  const splitRow=(l)=>l.trim().replace(/^\\|/,"").replace(/\\|$/,"").split("|").map((c)=>c.trim());
  while(i<lines.length){
    const line=lines[i];
    if(!line.trim()){i++;continue;}
    const fence=/^ {0,3}(\`{3,}|~{3,})/.exec(line);
    if(fence){
      const ch=fence[1][0],len=fence[1].length;i++;const buf=[];
      while(i<lines.length){const t=lines[i].trim();if(t.length>=len&&[...t].every((c)=>c===ch)){i++;break;}buf.push(lines[i++]);}
      out.push("<pre><code>"+esc(buf.join("\\n"))+"</code></pre>");continue;
    }
    const hd=/^(#{1,6})\\s+(.+?)\\s*#*$/.exec(line);
    if(hd){const lv=hd[1].length;out.push("<h"+lv+">"+renderInline(hd[2],fromDoc)+"</h"+lv+">");i++;continue;}
    if(/^ {0,3}(?:---|\\*{3,}|_{3,})\\s*$/.test(line)){out.push("<hr>");i++;continue;}
    if(/^>\\s?/.test(line)){
      const buf=[];while(i<lines.length&&/^>\\s?/.test(lines[i]))buf.push(lines[i++].replace(/^>\\s?/,""));
      out.push("<blockquote>"+buf.map((l)=>renderInline(l,fromDoc)).join("<br>")+"</blockquote>");continue;
    }
    if(line.includes("|")&&i+1<lines.length&&isSep(lines[i+1])){
      const head=splitRow(line);i+=2;const rows=[];
      while(i<lines.length&&lines[i].includes("|")&&lines[i].trim())rows.push(splitRow(lines[i++]));
      out.push("<table><thead><tr>"+head.map((c)=>"<th>"+renderInline(c,fromDoc)+"</th>").join("")+"</tr></thead><tbody>"+rows.map((r)=>"<tr>"+r.map((c)=>"<td>"+renderInline(c,fromDoc)+"</td>").join("")+"</tr>").join("")+"</tbody></table>");continue;
    }
    if(/^ {0,3}[-*+]\\s+/.test(line)){
      const items=[];while(i<lines.length&&/^ {0,3}[-*+]\\s+/.test(lines[i]))items.push(lines[i++].replace(/^ {0,3}[-*+]\\s+/,""));
      out.push("<ul>"+items.map((it)=>"<li>"+renderInline(it,fromDoc)+"</li>").join("")+"</ul>");continue;
    }
    if(/^ {0,3}\\d+\\.\\s+/.test(line)){
      const items=[];while(i<lines.length&&/^ {0,3}\\d+\\.\\s+/.test(lines[i]))items.push(lines[i++].replace(/^ {0,3}\\d+\\.\\s+/,""));
      out.push("<ol>"+items.map((it)=>"<li>"+renderInline(it,fromDoc)+"</li>").join("")+"</ol>");continue;
    }
    const para=[];
    while(i<lines.length&&lines[i].trim()&&!/^(#{1,6}\\s|>\\s?| {0,3}(?:\`{3,}|~{3,}|[-*+]\\s+|\\d+\\.\\s+|(?:---|\\*{3,}|_{3,})\\s*$))/.test(lines[i])&&!(lines[i].includes("|")&&i+1<lines.length&&isSep(lines[i+1])))para.push(lines[i++]);
    out.push("<p>"+para.map((l)=>renderInline(l,fromDoc)).join(" ")+"</p>");
  }
  return out.join("");
}
function docSummary(d){
  if(d.description)return d.description;
  const plain=String(d.bodyMarkdown||"").split(/\\r?\\n/).map((l)=>l.trim()).find((l)=>l&&!l.startsWith("#")&&!l.startsWith("- "));
  return plain?plain.slice(0,180):"暂无摘要。";
}
function filteredDocs(){
  const q=state.query.trim().toLowerCase();
  if(!q)return DATA.docs;
  return DATA.docs.filter((d)=>[d.title,d.id,d.type,d.path,d.tags.join(" "),d.bodyMarkdown].join(" ").toLowerCase().includes(q));
}
function renderHeader(){
  const ws=DATA.workspace;
  document.title=ws.name+" — 知识库浏览页";
  $("#ws-name").textContent=ws.name;
  $("#ws-meta").textContent=ws.conceptCount+" 篇概念文档 · 已核对来源 "+ws.verifiedSourceCount+" 份";
  const btn=$("#health-toggle");
  btn.className="health-btn "+ws.healthStatus;
  btn.innerHTML='<span class="health-dot"></span><span>'+esc(ws.healthLabel)+"</span>";
  const panel=$("#health-panel");
  const revHtml=ws.revisionNotices.map((r)=>'<li class="health-item warning"><div class="health-item-head"><span>待核对原始资料更新</span><span class="doc-path">'+esc(r.originalFilename)+"</span></div><p>"+esc(r.summary)+"</p></li>").join("");
  const actHtml=ws.actionItems.map((a)=>'<li class="health-item '+esc(a.severity)+'"><div class="health-item-head"><span>'+esc(a.title)+"</span>"+(a.path?'<span class="doc-path">'+esc(a.path)+"</span>":"")+"</div><p>"+esc(a.detail)+"</p></li>").join("");
  const curLabel=ws.currencyUpToDate?"来源已是最新":"有原始资料更新待核对";
  panel.innerHTML='<p class="health-summary">'+esc(ws.healthSummary)+' <span class="muted">（'+esc(curLabel)+"）</span></p>"+(revHtml||actHtml?'<ul class="health-list">'+revHtml+actHtml+"</ul>":'<p class="muted" style="margin:0">当前没有待处理项。</p>');
}
function renderSidebar(){
  const docs=filteredDocs(),groups=new Map();
  for(const d of docs){
    const key=state.groupBy==="type"?d.type:(d.id.includes("/")?d.id.split("/")[0]:"根目录");
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(d);
  }
  const el=$("#doc-list");
  if(!docs.length){el.innerHTML='<p class="muted" style="padding:12px">没有匹配的文档。</p>';return;}
  el.innerHTML=[...groups.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([g,list])=>
    '<div class="group-title"><span>'+esc(g)+"</span><span>"+list.length+"</span></div>"+
    list.map((d)=>'<button type="button" class="doc-btn'+(d.id===state.activeId?" active":"")+'" data-select-doc="'+esc(d.id)+'"><span class="doc-btn-title">'+esc(d.title)+'</span><span class="doc-btn-badge">'+(d.sourceIds.length?d.sourceIds.length+" 源":esc(d.type))+"</span></button>").join("")
  ).join("");
}
function linkedReferences(doc){
  const ids=new Set();
  for(const e of DATA.graph.edges){if(e.from===doc.id&&e.kind==="citation"&&docById.has(e.to))ids.add(e.to);}
  for(const outId of doc.outgoing){const t=docById.get(outId);if(t&&(t.type.toLowerCase()==="reference"||t.id.startsWith("references/")))ids.add(outId);}
  return [...ids].map((id)=>docById.get(id)).filter(Boolean);
}
function renderReading(){
  const el=$("#reading-view");
  const doc=state.activeId?docById.get(state.activeId):DATA.docs[0];
  if(!doc){el.innerHTML='<div class="prose"><p class="muted">当前知识库还没有概念文档，可让知识库助手先整理第一份资料。</p></div>';return;}
  state.activeId=doc.id;
  const refs=linkedReferences(doc);
  const srcChips=doc.sourceIds.map((id)=>{
    const s=srcById.get(id);
    return '<button type="button" class="source-chip" data-source-id="'+esc(id)+'">'+esc(s?s.title:id)+"</button>";
  }).join("");
  const chipList=(ids)=>ids.length?ids.map((id)=>{const t=docById.get(id);return '<button type="button" class="link-chip" data-doc-id="'+esc(id)+'">'+esc(t?t.title:id)+"</button>";}).join(""):'<span class="muted">暂无</span>';
  el.innerHTML='<div class="doc-header"><div class="doc-kicker"><span class="pill'+(doc.type.toLowerCase()==="reference"?" ref":"")+'">'+esc(doc.type)+'</span><span class="doc-path">'+esc(doc.path)+"</span>"+doc.tags.map((t)=>'<span class="pill tag">#'+esc(t)+"</span>").join("")+"</div><h2>"+esc(doc.title)+"</h2>"+(doc.description?'<p class="doc-desc">'+esc(doc.description)+"</p>":"")+'<div class="cite-bar"><button type="button" class="cite-trigger" data-open-drawer="1">查看出处（'+(refs.length+doc.sourceIds.length)+"）</button>"+srcChips+"</div></div>"+'<article class="prose">'+renderMarkdown(doc.bodyMarkdown,doc)+'</article><div class="related-grid"><div class="related-card"><h3>引用与外链</h3><div class="chip-list">'+chipList(doc.outgoing)+'</div></div><div class="related-card"><h3>被哪些页面引用</h3><div class="chip-list">'+chipList(doc.backlinks)+"</div></div></div>";
}
function openDrawer(focusSourceId,focusRefId){
  const doc=state.activeId?docById.get(state.activeId):null;
  const body=$("#drawer-body");
  if(!doc){body.innerHTML='<p class="muted">请先选择一篇概念文档。</p>';}
  else{
    const refs=linkedReferences(doc);
    if(focusRefId&&docById.has(focusRefId)&&!refs.some((r)=>r.id===focusRefId))refs.unshift(docById.get(focusRefId));
    const srcIds=new Set(doc.sourceIds);
    if(focusSourceId)srcIds.add(focusSourceId);
    const kindLabel=(s)=>s.kind==="url"?"网页链接":s.sourceUrl?"网页快照":"文件资料";
    const refHtml=refs.length?refs.map((r)=>'<div class="prov-card'+(r.id===focusRefId?" focus":"")+'"><h4>'+esc(r.title)+'</h4><p style="margin:4px 0;font-size:13px">'+esc(docSummary(r))+'</p><div class="prov-meta"><span class="doc-path">'+esc(r.path)+'</span></div><button type="button" class="link-chip" style="margin-top:8px" data-doc-id="'+esc(r.id)+'">打开参考文档</button></div>').join(""):'<p class="muted">当前页面未关联参考文档。</p>';
    const srcHtml=srcIds.size?[...srcIds].map((id)=>{
      const s=srcById.get(id);
      if(!s)return '<div class="prov-card"><h4>'+esc(id)+'</h4><div class="prov-meta"><span>未在来源台账中找到该编号</span></div></div>';
      const url=s.sourceUrl?isSafeExternalUrl(s.sourceUrl):null;
      return '<div class="prov-card'+(id===focusSourceId?" focus":"")+'"><h4>'+esc(s.title)+'</h4><div class="prov-meta"><span>类型：'+esc(kindLabel(s))+"</span>"+(s.originalFilename?"<span>原始文件名："+esc(s.originalFilename)+"</span>":"")+(url?'<span>来源链接：<a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+esc(url)+"</a></span>":"")+"<span>登记时间："+esc(s.registeredAt)+'</span><span class="doc-path">'+esc(s.id)+"</span></div></div>";
    }).join(""):'<p class="muted">当前页面未关联已登记的原始来源。</p>';
    body.innerHTML='<div class="drawer-section"><h3>关联参考文档</h3>'+refHtml+'</div><div class="drawer-section"><h3>原始来源台账</h3>'+srcHtml+"</div>";
  }
  const d=$("#citation-drawer");d.classList.add("open");d.setAttribute("aria-hidden","false");
}
function closeDrawer(){const d=$("#citation-drawer");d.classList.remove("open");d.setAttribute("aria-hidden","true");}
function renderGraph(){
  const svg=$("#graph"),details=$("#graph-details"),q=state.query.trim().toLowerCase();
  const nodes=DATA.graph.nodes.filter((n)=>(!state.graphType||n.type===state.graphType)&&(!q||[n.id,n.title,n.path,n.type,n.tags.join(" ")].join(" ").toLowerCase().includes(q)));
  const w=svg.clientWidth||820,h=svg.clientHeight||560,r=Math.max(100,Math.min(w,h)*.34);
  const pos=nodes.map((n,i)=>{const a=nodes.length<=1?0:(Math.PI*2*i)/nodes.length-Math.PI/2;return{...n,x:w/2+Math.cos(a)*r,y:h/2+Math.sin(a)*r};});
  const byId=new Map(pos.map((n)=>[n.id,n]));
  svg.replaceChildren();
  const ns="http://www.w3.org/2000/svg";
  for(const e of DATA.graph.edges){
    const f=byId.get(e.from),t=byId.get(e.to);if(!f||!t)continue;
    const hi=state.selectedNodeId&&(e.from===state.selectedNodeId||e.to===state.selectedNodeId);
    const l=document.createElementNS(ns,"line");
    l.setAttribute("class","edge "+e.kind+(hi?" hi":""));
    l.setAttribute("x1",String(f.x));l.setAttribute("y1",String(f.y));l.setAttribute("x2",String(t.x));l.setAttribute("y2",String(t.y));
    svg.appendChild(l);
  }
  for(const n of pos){
    const g=document.createElementNS(ns,"g");
    const cls=n.type.toLowerCase().replace(/[^a-z0-9_-]/g,"");
    g.setAttribute("class","node "+cls+(n.id===state.selectedNodeId?" selected":""));
    g.addEventListener("click",()=>{state.selectedNodeId=n.id;renderGraph();renderGraphDetails(n);});
    const c=document.createElementNS(ns,"circle");c.setAttribute("cx",String(n.x));c.setAttribute("cy",String(n.y));c.setAttribute("r","16");
    const tx=document.createElementNS(ns,"text");tx.setAttribute("x",String(n.x+22));tx.setAttribute("y",String(n.y+4));tx.textContent=n.title;
    g.append(c,tx);svg.appendChild(g);
  }
  if(!nodes.length)details.innerHTML='<p class="muted">没有符合筛选条件的节点。</p>';
}
function renderGraphDetails(n){
  const out=DATA.graph.edges.filter((e)=>e.from===n.id),inc=DATA.graph.edges.filter((e)=>e.to===n.id);
  const miss=DATA.graph.missingTargets.filter((m)=>m.from===n.id);
  const mk=(arr,k)=>arr.length?"<ul>"+arr.map((e)=>"<li>"+esc(e[k])+' <span class="muted">('+(e.kind==="citation"?"引用":"链接")+")</span></li>").join("")+"</ul>":'<p class="muted">无</p>';
  const missHtml=miss.length?"<h4>未找到的目标</h4><ul>"+miss.map((m)=>"<li>"+esc(m.target)+"</li>").join("")+"</ul>":"";
  $("#graph-details").innerHTML="<h3>"+esc(n.title)+'</h3><p class="doc-path">'+esc(n.path)+"</p><p><strong>类型：</strong>"+esc(n.type)+"</p><p><strong>标签：</strong>"+esc(n.tags.join("、")||"无")+'</p><button type="button" class="open-doc-btn" data-doc-id="'+esc(n.id)+'">在阅读视图中打开</button><h4>外链</h4>'+mk(out,"to")+"<h4>反向链接</h4>"+mk(inc,"from")+missHtml;
}
function setView(v){
  state.view=v;
  $("#tab-read").classList.toggle("active",v==="read");$("#tab-read").setAttribute("aria-selected",String(v==="read"));
  $("#tab-graph").classList.toggle("active",v==="graph");$("#tab-graph").setAttribute("aria-selected",String(v==="graph"));
  $("#reading-view").style.display=v==="read"?"block":"none";
  $("#graph-view").classList.toggle("active",v==="graph");
  if(v==="graph")renderGraph();else renderReading();
}
function openDoc(id){if(!docById.has(id))return;state.activeId=id;state.selectedNodeId=id;setView("read");renderSidebar();}
for(const t of [...new Set(DATA.graph.nodes.map((n)=>n.type))].sort()){const o=document.createElement("option");o.value=o.textContent=t;$("#graph-type").appendChild(o);}
$("#health-toggle").addEventListener("click",()=>{const p=$("#health-panel");const open=p.classList.toggle("open");$("#health-toggle").setAttribute("aria-expanded",String(open));});
$("#tab-read").addEventListener("click",()=>setView("read"));
$("#tab-graph").addEventListener("click",()=>setView("graph"));
$("#grp-type").addEventListener("click",()=>{state.groupBy="type";$("#grp-type").classList.add("active");$("#grp-folder").classList.remove("active");renderSidebar();});
$("#grp-folder").addEventListener("click",()=>{state.groupBy="folder";$("#grp-folder").classList.add("active");$("#grp-type").classList.remove("active");renderSidebar();});
$("#search").addEventListener("input",(e)=>{state.query=e.target.value;renderSidebar();if(state.view==="graph")renderGraph();});
$("#graph-type").addEventListener("change",(e)=>{state.graphType=e.target.value;renderGraph();});
$("#drawer-close").addEventListener("click",closeDrawer);
document.addEventListener("keydown",(e)=>{if(e.key==="Escape")closeDrawer();});
document.addEventListener("click",(e)=>{
  const t=e.target.closest("[data-select-doc],[data-doc-id],[data-source-id],[data-cite-doc],[data-open-drawer]");
  if(!t)return;
  if(t.hasAttribute("data-open-drawer")){openDrawer();return;}
  if(t.hasAttribute("data-source-id")){openDrawer(t.getAttribute("data-source-id"));return;}
  if(t.hasAttribute("data-cite-doc")){e.preventDefault();openDrawer(null,t.getAttribute("data-cite-doc"));return;}
  const id=t.getAttribute("data-select-doc")||t.getAttribute("data-doc-id");
  if(id){e.preventDefault();closeDrawer();if(state.view==="graph"&&t.hasAttribute("data-select-doc")){state.activeId=id;state.selectedNodeId=id;renderSidebar();renderGraph();const n=DATA.graph.nodes.find((x)=>x.id===id);if(n)renderGraphDetails(n);}else openDoc(id);}
});
window.addEventListener("resize",()=>{if(state.view==="graph")renderGraph();});
renderHeader();renderSidebar();renderReading();
</script></body></html>
`;
}

const evidenceBudgetPresets = { compact: 256_000, standard: 400_000, large: 1_000_000 } as const;
export type EvidenceBudgetPreset = keyof typeof evidenceBudgetPresets;
export type EvidenceSourcePointer = Omit<SourceManifestEntry, "notes">;
export type EvidenceLimit = { code: string; message: string };
export type EvidenceWarning = SearchWarning & {
  line?: number;
  severity?: LintIssue["severity"];
  priority?: HarnessPriority;
};
export type EvidenceSealCode =
  | typeof val.REFERENCE_SOURCE_MISSING
  | typeof val.SOURCE_HASH_DRIFT
  | typeof val.SOURCE_MISSING
  | typeof okf.CONFIG_INVALID
  | typeof MANIFEST_INVALID;
export type EvidenceSeal = {
  code: EvidenceSealCode;
  sourceId?: string;
  sourcePath?: string;
  sealed: string[];
  basis: string;
};
export type PlanEvidenceBriefOptions = {
  workspaceRoot: string;
  question: string;
  budget?: EvidenceBudgetPreset | undefined;
  maxChars?: number | undefined;
};
export type EvidenceBriefResult = Awaited<ReturnType<typeof planEvidenceBrief>>;
export type EvidenceItem = EvidenceBriefResult["evidence"][number];
export type EvidenceCandidate = EvidenceBriefResult["candidates"][number];
export type EvidenceContinuationCue = EvidenceItem["continuationCues"][number];
export type EvidenceReferencePointer = EvidenceItem["provenance"]["references"][number];

const INVALID_EVIDENCE_BUDGET = "INVALID_EVIDENCE_BUDGET" as const;
export const EVIDENCE_WORKSPACE_BLOCKED = "EVIDENCE_WORKSPACE_BLOCKED" as const;

class EvidenceBudgetError extends Error {
  readonly code = INVALID_EVIDENCE_BUDGET;
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "EvidenceBudgetError";
  }
}

class EvidenceWorkspaceBlockedError extends Error {
  readonly code = EVIDENCE_WORKSPACE_BLOCKED;
  constructor(readonly details: Record<string, unknown>) {
    super("OKF conformance is blocked; evidence cannot be prepared from this wiki.");
    this.name = "EvidenceWorkspaceBlockedError";
  }
}

const MAX_EVIDENCE_ITEMS = 3;
const RISK_CODES = new Set<string>([
  val.BROKEN_LINK,
  okf.CONFIG_INVALID,
  val.REFERENCE_SOURCE_MISSING,
  val.SOURCE_HASH_DRIFT,
  val.SOURCE_MISSING,
  "UNREGISTERED_RAW_SOURCE",
]);
const SECTION_STOP_WORDS = new Set("a an and are by for in is of or the to".split(" "));

export async function planEvidenceBrief(options: PlanEvidenceBriefOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const preset = options.budget ?? "standard";
  const presetMax = evidenceBudgetPresets[preset];
  if (presetMax === undefined)
    throw new EvidenceBudgetError(`Unknown evidence budget preset: ${String(preset)}`, { preset });
  const rawMax = options.maxChars ?? presetMax;
  if (!Number.isFinite(rawMax) || rawMax < 1) {
    throw new EvidenceBudgetError("Evidence max characters must be a positive integer.", {
      maxChars: rawMax,
    });
  }
  const budget = { preset, maxChars: Math.trunc(rawMax), override: options.maxChars !== undefined };

  const snapshot = await val.readWorkspaceSnapshot(workspaceRoot);
  val.assertSnapshotScannable(snapshot);
  const { check } = await val.runCheckPipeline(snapshot);
  if (check.status === "blocked") {
    throw new EvidenceWorkspaceBlockedError({
      okfConformanceFindings: check.okfConformance.findings,
    });
  }

  const riskWarnings = collectRiskWarnings(check);
  const unanchored = riskWarnings.filter(
    (w): w is EvidenceWarning & { code: typeof okf.CONFIG_INVALID | typeof MANIFEST_INVALID } =>
      w.code === okf.CONFIG_INVALID || w.code === MANIFEST_INVALID,
  );

  const isUnanchored = unanchored.length > 0;
  const graph = isUnanchored ? undefined : await buildWorkspaceGraphDataFromSnapshot(snapshot);
  const seals = isUnanchored
    ? await (async () => {
        const files =
          snapshot.config === undefined
            ? snapshot.bundleRoot === undefined
              ? await discoverBundleFiles(workspaceRoot)
              : (
                  await okf.scanConcepts(workspaceRoot, {
                    okf: { bundle_root: snapshot.bundleRoot },
                  })
                ).files
            : snapshot.files;
        const sealed = [
          ...new Set(files.filter((f) => !f.isReserved).map((f) => f.conceptId)),
        ].sort();
        return unanchored.map((w): EvidenceSeal => ({ code: w.code, sealed, basis: w.message }));
      })()
    : buildSeals(riskWarnings, snapshot, graph as GraphBacklinksData);

  const search = isUnanchored
    ? { results: [] as SearchResultCard[], totalMatches: 1, warnings: [] as SearchWarning[] }
    : searchWorkspaceFromSnapshot(
        snapshot,
        { query: options.question },
        new Set(seals.flatMap((s) => s.sealed)),
      );
  const selected = search.results.slice(0, MAX_EVIDENCE_ITEMS);
  const candidates = search.results.slice(MAX_EVIDENCE_ITEMS).map((r, i) => ({
    item: MAX_EVIDENCE_ITEMS + i + 1,
    conceptId: r.conceptId,
    path: r.path,
    title: r.title,
    type: r.type,
    matchedFields: r.matchedFields,
    matchReasons: [...new Set(r.scoreBreakdown.map((x) => x.reason))],
  }));

  const fileById = new Map(snapshot.files.map((f) => [f.conceptId, f]));
  const refCache = new Map<string, Promise<ReadWorkspaceResult>>();
  const qLower = options.question.trim().toLowerCase();
  const qTokens = [...okf.tokenizeFast(qLower, SECTION_STOP_WORDS)].filter((t) => t.length > 1);
  const sq = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  let remainingChars = budget.maxChars;
  const evidence: Array<{
    item: number;
    conceptId: string;
    path: string;
    title: string;
    type: string;
    section?: { sectionId: string; heading: string; headingPath: string[]; level: number };
    range: Omit<ReadContent, "text">;
    continuationCues: Array<{ target: string; offset: number; limit: number; command: string }>;
    excerpt: string;
    matchedFields: string[];
    matchReasons: string[];
    provenance: Awaited<ReturnType<typeof buildProvenance>>;
  }> = [];

  for (let i = 0; i < selected.length && remainingChars > 0; i += 1) {
    const card = selected[i] as SearchResultCard;
    const excerptLimit = Math.ceil(remainingChars / (selected.length - i));
    const docRead = await readWorkspaceDocumentFromSnapshot(snapshot, { target: card.conceptId });
    const rawFile = fileById.get(card.conceptId);
    const fullBody = rawFile ? okf.analyzeOkfFile(rawFile).view.body : docRead.content.text;
    const ex = selectExcerptInMemory(
      fullBody,
      docRead.availableSections,
      qLower,
      qTokens,
      excerptLimit,
    );
    const range: Omit<ReadContent, "text"> = {
      mode: ex.mode,
      startOffset: ex.startOffset,
      endOffset: ex.endOffset,
      contentLength: fullBody.length,
      returnedChars: ex.text.length,
      truncated: ex.mode === "section" ? false : ex.endOffset < fullBody.length,
    };
    const provenance = await buildProvenance(snapshot, docRead, refCache);
    const reasons = new Set([
      ...card.scoreBreakdown.map((x) => x.reason),
      ...ex.reasons,
      ...(ex.mode === "range" ? ["bounded range fallback"] : []),
    ]);
    const readLimit = Math.max(1, excerptLimit);

    evidence.push({
      item: evidence.length + 1,
      conceptId: card.conceptId,
      path: card.path,
      title: card.title,
      type: card.type,
      ...(ex.section === undefined
        ? {}
        : {
            section: {
              sectionId: ex.section.sectionId,
              heading: ex.section.heading,
              headingPath: ex.section.headingPath,
              level: ex.section.level,
            },
          }),
      range,
      continuationCues: range.truncated
        ? [
            {
              target: card.conceptId,
              offset: range.endOffset,
              limit: readLimit,
              command: `okfh read --workspace ${sq(snapshot.workspaceRoot)} --offset ${range.endOffset} --limit ${readLimit} --json -- ${sq(card.conceptId)}`,
            },
          ]
        : [],
      excerpt: ex.text,
      matchedFields: card.matchedFields,
      matchReasons: [...reasons],
      provenance,
    });
    remainingChars = Math.max(0, remainingChars - range.returnedChars);
  }

  const usedChars = evidence.reduce((sum, item) => sum + item.range.returnedChars, 0);
  const truncated = evidence.some((item) => item.range.truncated);
  const limits: EvidenceLimit[] =
    search.totalMatches === 0
      ? [
          {
            code: "NO_MATCHES",
            message: "No synthesized wiki concept documents matched the question.",
          },
        ]
      : truncated
        ? [
            {
              code: "EVIDENCE_TRUNCATED",
              message: "One or more evidence items were truncated to fit the character budget.",
            },
          ]
        : [];
  const guidance =
    search.totalMatches === 0
      ? [
          "Treat this as a successful no-match result, not a command failure.",
          "Disclose that the synthesized wiki has no evidence for the question unless the user asks to broaden the search.",
          "On that disclosure you may offer to write the answer back into the synthesized wiki as one concept page. The offer is ephemeral: write nothing without an explicit yes.",
        ]
      : search.results.length === 0
        ? [
            "Treat this as a successful withheld-evidence result, not a command failure.",
            "Do not answer from documents named by a seal.",
          ]
        : [
            "Use selected evidence excerpts as the bounded answer context.",
            "Use thin candidates only for bounded follow-up reads; do not treat unselected candidates as evidence.",
            ...(truncated
              ? ["Follow continuation cues with bounded okfh read calls only when needed."]
              : []),
          ];

  return {
    workspaceRoot,
    question: options.question,
    budget: { ...budget, usedChars },
    evidence,
    candidates,
    seals,
    limits,
    guidance,
    warnings: [...search.warnings, ...riskWarnings],
  };
}

function selectExcerptInMemory(
  body: string,
  allSections: ReadSection[],
  qLower: string,
  qTokens: readonly string[],
  limit: number,
) {
  const sections = allSections.filter(
    (s) => !["citations", "references"].includes(s.heading.toLowerCase()),
  );
  if (sections.length === 0) {
    const end = Math.min(body.length, limit);
    return {
      text: body.slice(0, end),
      startOffset: 0,
      endOffset: end,
      mode: "range" as ReadContent["mode"],
      section: undefined as ReadSection | undefined,
      reasons: ["bounded range fallback"],
    };
  }
  let bestSec = sections[0] as ReadSection;
  let bestScore = -1;
  let bestReasons: string[] = [];
  let bestEnd = 0;
  let bestMode: ReadContent["mode"] = "section";
  let bestText = "";

  for (const sec of sections) {
    const fits = sec.endOffset - sec.startOffset <= limit;
    const end = fits ? sec.endOffset : Math.min(body.length, sec.startOffset + limit);
    const text = body.slice(sec.startOffset, end);
    const hLow = sec.headingPath.join(" ").toLowerCase();
    const bLow = text.toLowerCase();
    const hToks = okf.tokenizeFast(hLow, SECTION_STOP_WORDS);
    const bToks = okf.tokenizeFast(bLow, SECTION_STOP_WORDS);
    const reasons = new Set<string>();
    let score = 0;
    if (qLower.length > 0 && hLow.includes(qLower)) {
      score += 20;
      reasons.add(`section heading match: ${sec.heading}`);
    }
    if (qLower.length > 0 && bLow.includes(qLower)) {
      score += 10;
      reasons.add(`section body match: ${sec.heading}`);
    }
    for (const tok of qTokens) {
      if (hToks.has(tok)) {
        score += 3;
        reasons.add(`section heading match: ${sec.heading}`);
      }
      if (bToks.has(tok)) {
        score += 1;
        reasons.add(`section body match: ${sec.heading}`);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestSec = sec;
      bestReasons = [...reasons];
      bestEnd = end;
      bestMode = fits ? "section" : "range";
      bestText = text;
    }
  }
  return {
    text: bestText,
    startOffset: bestSec.startOffset,
    endOffset: bestEnd,
    mode: bestMode,
    section: bestSec as ReadSection | undefined,
    reasons: bestReasons,
  };
}

const toPointer = ({ notes: _notes, ...s }: SourceManifestEntry): EvidenceSourcePointer => s;
const dedupeSources = (list: EvidenceSourcePointer[]): EvidenceSourcePointer[] =>
  [...new Map(list.map((s) => [s.id, s])).values()].sort((a, b) => a.id.localeCompare(b.id));
const readSrcIds = (r: ReadWorkspaceResult): string[] =>
  [
    ...new Set([
      ...(r.source ? [r.source.id] : []),
      ...r.citations.flatMap((c) => (c.kind === "source" ? [c.sourceId] : [])),
    ]),
  ].sort();
const readSrcPtrs = (r: ReadWorkspaceResult): EvidenceSourcePointer[] =>
  dedupeSources([
    ...(r.source ? [toPointer(r.source)] : []),
    ...r.citations.flatMap((c) => (c.kind === "source" && c.source ? [toPointer(c.source)] : [])),
  ]);

async function buildProvenance(
  snapshot: WorkspaceSnapshot,
  read: ReadWorkspaceResult,
  refCache: Map<string, Promise<ReadWorkspaceResult>>,
) {
  const refCits = read.citations.filter(
    (c): c is Extract<ReadCitation, { kind: "reference" }> => c.kind === "reference",
  );
  const references = await Promise.all(
    refCits.map(async (cit) => {
      const base: { target: string; exists: boolean; line: number; conceptId?: string } = {
        target: cit.target,
        exists: cit.exists,
        line: cit.line,
        ...(cit.conceptId === undefined ? {} : { conceptId: cit.conceptId }),
      };
      if (!cit.exists || !cit.conceptId) {
        return {
          ...base,
          sourceIds: [] as string[],
          sources: [] as EvidenceSourcePointer[],
          citationIssues: [] as CitationIssue[],
        };
      }
      let p = refCache.get(cit.conceptId);
      if (!p) {
        p = readWorkspaceDocumentFromSnapshot(snapshot, { target: cit.conceptId });
        refCache.set(cit.conceptId, p);
      }
      const refRead = await p;
      return {
        ...base,
        sourceIds: readSrcIds(refRead),
        sources: readSrcPtrs(refRead),
        citationIssues: refRead.citationIssues,
      };
    }),
  );
  return {
    citations: read.citations,
    citationIssues: read.citationIssues,
    references,
    sourceIds: [
      ...new Set([...readSrcIds(read), ...references.flatMap((r) => r.sourceIds)]),
    ].sort(),
    sources: dedupeSources([...readSrcPtrs(read), ...references.flatMap((r) => r.sources)]),
  };
}

function buildSeals(
  warnings: EvidenceWarning[],
  snapshot: WorkspaceSnapshot,
  graph: GraphBacklinksData,
): EvidenceSeal[] {
  const linkedBySource = new Map<string, Set<string>>(
    [...snapshot.referencePathsBySource].map(([id, ps]) => [id, new Set(ps)]),
  );
  for (const file of snapshot.files) {
    if (file.isReserved) continue;
    for (const srcId of okf.analyzeOkfFile(file).allDirectSourceIds) {
      const set = linkedBySource.get(srcId) ?? new Set<string>();
      set.add(file.workspacePath);
      linkedBySource.set(srcId, set);
    }
  }
  const idByPath = new Map(graph.nodes.map((n) => [n.path, n.id]));
  const mkSeal = (
    code: EvidenceSealCode,
    basis: string,
    sourceId: string,
    sourcePath: string | undefined,
    paths: Set<string>,
  ): EvidenceSeal => {
    const anchors = new Set(
      [...paths].map((p) => idByPath.get(p)).filter((id): id is string => id !== undefined),
    );
    const sealed = new Set(anchors);
    for (const e of graph.edges) if (e.kind === "citation" && anchors.has(e.to)) sealed.add(e.from);
    return {
      code,
      sourceId,
      ...(sourcePath === undefined ? {} : { sourcePath }),
      sealed: [...sealed].sort(),
      basis,
    };
  };

  return warnings
    .flatMap((w): EvidenceSeal[] => {
      if (w.code === val.SOURCE_MISSING || w.code === val.SOURCE_HASH_DRIFT) {
        const src = snapshot.manifestEntries.find((e) => e.path === w.path);
        return src
          ? [mkSeal(w.code, w.message, src.id, src.path, linkedBySource.get(src.id) ?? new Set())]
          : [];
      }
      if (w.code === val.REFERENCE_SOURCE_MISSING && w.path) {
        const p = w.path;
        return snapshot.referenceLinks
          .filter((l) => l.referencePath === p)
          .map((l) =>
            mkSeal(val.REFERENCE_SOURCE_MISSING, w.message, l.sourceId, undefined, new Set([p])),
          );
      }
      return [];
    })
    .sort(
      (a, b) => a.code.localeCompare(b.code) || (a.sourceId ?? "").localeCompare(b.sourceId ?? ""),
    );
}

function collectRiskWarnings(check: CheckResult): EvidenceWarning[] {
  return (Object.entries(check.harnessLint.findings) as Array<[HarnessPriority, LintIssue[]]>)
    .flatMap(([priority, list]) =>
      list
        .filter((i) => i.code.startsWith("MANIFEST_") || RISK_CODES.has(i.code))
        .map((f) => ({
          code: f.code,
          message: f.message,
          ...(f.path === undefined ? {} : { path: f.path }),
          ...(f.line === undefined ? {} : { line: f.line }),
          severity: f.severity,
          priority,
        })),
    )
    .sort((a, b) => a.code.localeCompare(b.code));
}

async function discoverBundleFiles(workspaceRoot: string): Promise<OkfMarkdownFile[]> {
  try {
    const ws = await okf.safeResolveWorkspacePath(workspaceRoot, ".");
    const all = await readdir(ws.absolutePath, { recursive: true, withFileTypes: true });
    const skip = /(?:^|\/)(?:\.|node_modules|raw)(?:\/|$)/;
    const dirs = all
      .filter(
        (e) =>
          e.isFile() &&
          e.name === "index.md" &&
          !skip.test(okf.toPosixRelativePath(ws.absolutePath, e.parentPath)),
      )
      .map((e) => e.parentPath);
    const dirSet = new Set(dirs);
    const scored = dirs
      .map((dir) => ({
        dir,
        depth: okf.toPosixRelativePath(ws.absolutePath, dir).split("/").filter(Boolean).length,
        categories: dirs.filter((c) => c !== dir && path.dirname(c) === dir && dirSet.has(c))
          .length,
      }))
      .sort(
        (a, b) => b.categories - a.categories || a.depth - b.depth || a.dir.localeCompare(b.dir),
      );
    const best = scored[0]?.dir;
    if (!best) return [];
    const scan = await okf.scanConcepts(ws.workspaceRoot, {
      okf: { bundle_root: okf.toPosixRelativePath(ws.workspaceRoot, best) || "." },
    });
    return scan.files.sort((a, b) => a.workspacePath.localeCompare(b.workspacePath));
  } catch {
    return [];
  }
}
