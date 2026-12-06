import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { OkfMarkdownFile, ParsedSection } from "./okf.js";
import * as okf from "./okf.js";
import { MANIFEST_INVALID, readSourceManifest, type SourceManifestEntry } from "./sources.js";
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

export async function buildWorkspaceGraph(options: BuildWorkspaceGraphOptions) {
  const data = await buildWorkspaceGraphData(options);
  const { workspaceRoot, nodes, edges, issues, missingTargets } = data;
  const backlinksPath = path.join(workspaceRoot, ".okfh/backlinks.json");
  const htmlPath = path.join(workspaceRoot, ".okfh/reports/graph.html");
  const [backlinks, html] = await Promise.all([
    okf.safeResolveWorkspacePath(workspaceRoot, ".okfh/backlinks.json"),
    okf.safeResolveWorkspacePath(workspaceRoot, ".okfh/reports/graph.html"),
  ]);
  try {
    await Promise.all([
      mkdir(path.dirname(backlinks.absolutePath), { recursive: true }),
      mkdir(path.dirname(html.absolutePath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(backlinks.absolutePath, `${JSON.stringify(data, null, 2)}\n`, "utf8"),
      writeFile(html.absolutePath, renderGraphHtml(data), "utf8"),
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

function renderGraphHtml(data: GraphBacklinksData): string {
  const safeJson = JSON.stringify({
    nodes: data.nodes,
    edges: data.edges,
    issues: data.issues,
    missingTargets: data.missingTargets,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OKF Harness Graph</title>
<style>body{margin:0;font:14px system-ui,sans-serif;color:#172026;background:#f7f8f5}header{display:flex;gap:12px;align-items:center;padding:14px 18px;border-bottom:1px solid #d8ddd2;background:#fff}h1{font-size:16px;margin:0}input,select{font:inherit;padding:6px 8px;border:1px solid #bac3b4;border-radius:6px;background:#fff}main{display:grid;grid-template-columns:minmax(0,1fr) 320px;min-height:calc(100vh - 58px)}svg{width:100%;height:calc(100vh - 58px);background:#f7f8f5}aside{border-left:1px solid #d8ddd2;padding:16px;background:#fff;overflow:auto}.node{cursor:pointer}.edge{stroke:#83907b;stroke-width:1.4;opacity:.75}.node circle{fill:#2f6f73;stroke:#fff;stroke-width:2}.node.reference circle{fill:#8b5e34}.node text{paint-order:stroke;stroke:#f7f8f5;stroke-width:4;fill:#172026;font-size:12px}.muted{color:#667064}</style></head>
<body><header><h1>OKF Harness Graph</h1><input id="search" type="search" placeholder="Search nodes" aria-label="Search nodes"><select id="type" aria-label="Filter by type"><option value="">All types</option></select></header>
<main><svg id="graph" role="img" aria-label="OKF concept graph"></svg><aside id="details"><p class="muted">Select a node to inspect links and metadata.</p></aside></main>
<script>
const graph=${safeJson},svg=document.querySelector("#graph"),details=document.querySelector("#details"),search=document.querySelector("#search"),type=document.querySelector("#type"),esc=(v)=>String(v).replace(/[&<>"']/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
for(const t of [...new Set(graph.nodes.map((n)=>n.type))].sort()){const o=document.createElement("option");o.value=o.textContent=t;type.appendChild(o);}
function render(){const q=search.value.trim().toLowerCase(),nodes=graph.nodes.filter((n)=>(!type.value||n.type===type.value)&&(!q||[n.id,n.title,n.path,n.type].join(" ").toLowerCase().includes(q))),w=svg.clientWidth||900,h=svg.clientHeight||620,r=Math.max(120,Math.min(w,h)*.34),pos=nodes.map((n,i)=>{const a=nodes.length<=1?0:(Math.PI*2*i)/nodes.length-Math.PI/2;return{...n,x:w/2+Math.cos(a)*r,y:h/2+Math.sin(a)*r};}),byId=new Map(pos.map((n)=>[n.id,n]));svg.replaceChildren();
for(const e of graph.edges){const f=byId.get(e.from),t=byId.get(e.to);if(!f||!t)continue;const l=document.createElementNS("http://www.w3.org/2000/svg","line");l.setAttribute("class","edge");l.setAttribute("x1",f.x);l.setAttribute("y1",f.y);l.setAttribute("x2",t.x);l.setAttribute("y2",t.y);svg.appendChild(l);}
for(const n of pos){const g=document.createElementNS("http://www.w3.org/2000/svg","g");g.setAttribute("class","node "+n.type.toLowerCase());g.onclick=()=>{const ls=(arr,k)=>arr.length?"<ul>"+arr.map((e)=>"<li>"+esc(e[k])+' <span class="muted">'+e.kind+"</span></li>").join("")+"</ul>":'<p class="muted">None</p>';details.innerHTML="<h2>"+esc(n.title)+"</h2><p><strong>Path:</strong> "+esc(n.path)+"</p><p><strong>Type:</strong> "+esc(n.type)+"</p><p><strong>Tags:</strong> "+esc(n.tags.join(", "))+"</p><h3>Outgoing</h3>"+ls(graph.edges.filter((e)=>e.from===n.id),"to")+"<h3>Backlinks</h3>"+ls(graph.edges.filter((e)=>e.to===n.id),"from");};const c=document.createElementNS("http://www.w3.org/2000/svg","circle");c.setAttribute("cx",n.x);c.setAttribute("cy",n.y);c.setAttribute("r","18");const tx=document.createElementNS("http://www.w3.org/2000/svg","text");tx.setAttribute("x",n.x+24);tx.setAttribute("y",n.y+4);tx.textContent=n.title;g.append(c,tx);svg.appendChild(g);}}
search.oninput=type.onchange=onresize=render;render();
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
