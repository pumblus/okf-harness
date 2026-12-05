import { readdir } from "node:fs/promises";
import path from "node:path";
import { type CheckResult, type HarnessPriority, runCheckPipeline } from "../check/index.js";
import { CONFIG_INVALID } from "../config/index.js";
import { buildWorkspaceGraphDataFromSnapshot, type GraphBacklinksData } from "../graph/index.js";
import {
  assertSnapshotScannable,
  REFERENCE_SOURCE_MISSING,
  readWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import { BROKEN_LINK, type LintIssue, SOURCE_HASH_DRIFT, SOURCE_MISSING } from "../lint/index.js";
import { type OkfMarkdownFile, scanConcepts } from "../okf/concepts.js";
import { analyzeOkfFile, tokenizeFast } from "../okf/document.js";
import { safeResolveWorkspacePath, toPosixRelativePath } from "../paths/index.js";
import {
  type CitationIssue,
  type ReadCitation,
  type ReadContent,
  type ReadSection,
  type ReadWorkspaceResult,
  readWorkspaceDocumentFromSnapshot,
} from "../read/index.js";
import {
  type SearchResultCard,
  type SearchWorkspaceResult,
  searchWorkspaceFromSnapshot,
} from "../search/index.js";
import { MANIFEST_INVALID, type SourceManifestEntry } from "../source/index.js";

const evidenceBudgetPresets = {
  compact: 256_000,
  standard: 400_000,
  large: 1_000_000,
} as const;

export type EvidenceBudgetPreset = keyof typeof evidenceBudgetPresets;
export type EvidenceCandidate = {
  item: number;
  conceptId: string;
  path: string;
  title: string;
  type: string;
  matchedFields: string[];
  matchReasons: string[];
};
export type EvidenceContinuationCue = {
  target: string;
  offset: number;
  limit: number;
  command: string;
};
export type EvidenceSourcePointer = Pick<
  SourceManifestEntry,
  | "id"
  | "kind"
  | "original"
  | "path"
  | "sha256"
  | "added_at"
  | "mime"
  | "title"
  | "reference_concept"
>;
export type EvidenceReferencePointer = {
  target: string;
  exists: boolean;
  line: number;
  conceptId?: string;
  sourceIds: string[];
  sources: EvidenceSourcePointer[];
  citationIssues: CitationIssue[];
};
export type EvidenceItem = {
  item: number;
  conceptId: string;
  path: string;
  title: string;
  type: string;
  section?: { sectionId: string; heading: string; headingPath: string[]; level: number };
  range: {
    mode: ReadContent["mode"];
    startOffset: number;
    endOffset: number;
    contentLength: number;
    returnedChars: number;
    truncated: boolean;
  };
  continuationCues: EvidenceContinuationCue[];
  excerpt: string;
  matchedFields: string[];
  matchReasons: string[];
  provenance: {
    citations: ReadCitation[];
    citationIssues: CitationIssue[];
    references: EvidenceReferencePointer[];
    sourceIds: string[];
    sources: EvidenceSourcePointer[];
  };
};
export type EvidenceLimit = { code: string; message: string };
export type EvidenceWarning = SearchWorkspaceResult["warnings"][number] & {
  line?: number;
  severity?: LintIssue["severity"];
  priority?: HarnessPriority;
};
export type EvidenceSealCode =
  | typeof REFERENCE_SOURCE_MISSING
  | typeof SOURCE_HASH_DRIFT
  | typeof SOURCE_MISSING
  | typeof CONFIG_INVALID
  | typeof MANIFEST_INVALID;
export type EvidenceSeal = {
  code: EvidenceSealCode;
  sourceId?: string;
  sourcePath?: string;
  sealed: string[];
  basis: string;
};
export type EvidenceBriefResult = {
  workspaceRoot: string;
  question: string;
  budget: { preset: EvidenceBudgetPreset; maxChars: number; override: boolean; usedChars: number };
  evidence: EvidenceItem[];
  candidates: EvidenceCandidate[];
  seals: EvidenceSeal[];
  limits: EvidenceLimit[];
  guidance: string[];
  warnings: EvidenceWarning[];
};
export type PlanEvidenceBriefOptions = {
  workspaceRoot: string;
  question: string;
  budget?: EvidenceBudgetPreset | undefined;
  maxChars?: number | undefined;
};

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
  BROKEN_LINK,
  CONFIG_INVALID,
  REFERENCE_SOURCE_MISSING,
  SOURCE_HASH_DRIFT,
  SOURCE_MISSING,
  "UNREGISTERED_RAW_SOURCE",
]);
const SECTION_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "by",
  "for",
  "in",
  "is",
  "of",
  "or",
  "the",
  "to",
]);

export async function planEvidenceBrief(
  options: PlanEvidenceBriefOptions,
): Promise<EvidenceBriefResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const budget = resolveBudget(options);
  const snapshot = await readWorkspaceSnapshot(workspaceRoot);
  assertSnapshotScannable(snapshot);
  const { check } = await runCheckPipeline(snapshot);
  if (check.status === "blocked") {
    throw new EvidenceWorkspaceBlockedError({
      okfConformanceFindings: check.okfConformance.findings,
    });
  }

  const riskWarnings = collectRiskWarnings(check);
  const unanchored = riskWarnings.filter(
    (w): w is EvidenceWarning & { code: typeof CONFIG_INVALID | typeof MANIFEST_INVALID } =>
      w.code === CONFIG_INVALID || w.code === MANIFEST_INVALID,
  );
  if (unanchored.length > 0) {
    const files =
      snapshot.config === undefined
        ? snapshot.bundleRoot === undefined
          ? await discoverBundleFiles(workspaceRoot)
          : (await scanConcepts(workspaceRoot, { okf: { bundle_root: snapshot.bundleRoot } })).files
        : snapshot.files;
    const sealed = [...new Set(files.filter((f) => !f.isReserved).map((f) => f.conceptId))].sort();
    return {
      workspaceRoot,
      question: options.question,
      budget: { ...budget, usedChars: 0 },
      evidence: [],
      candidates: [],
      seals: unanchored.map((w) => ({ code: w.code, sealed, basis: w.message })),
      limits: [],
      guidance: [
        "Treat this as a successful withheld-evidence result, not a command failure.",
        "Do not answer from documents named by a seal.",
      ],
      warnings: riskWarnings,
    };
  }

  const graph = await buildWorkspaceGraphDataFromSnapshot(snapshot);
  const seals = buildSeals(riskWarnings, snapshot, graph);
  const sealedIds = new Set(seals.flatMap((s) => s.sealed));
  const search = searchWorkspaceFromSnapshot(snapshot, { query: options.question }, sealedIds);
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

  const fileByConceptId = new Map(snapshot.files.map((f) => [f.conceptId, f]));
  const refReadCache = new Map<string, Promise<ReadWorkspaceResult>>();
  const evidence: EvidenceItem[] = [];
  let remainingChars = budget.maxChars;
  const qLower = options.question.trim().toLowerCase();
  const qTokens = [...tokenizeFast(qLower, SECTION_STOP_WORDS)].filter((t) => t.length > 1);

  for (let i = 0; i < selected.length; i += 1) {
    if (remainingChars <= 0) break;
    const card = selected[i] as SearchResultCard;
    const excerptLimit = Math.ceil(remainingChars / (selected.length - i));
    const docRead = await readWorkspaceDocumentFromSnapshot(snapshot, { target: card.conceptId });
    const rawFile = fileByConceptId.get(card.conceptId);
    const fullBody = rawFile ? analyzeOkfFile(rawFile).view.body : docRead.content.text;
    const excerptChoice = selectExcerptInMemory(
      fullBody,
      docRead.availableSections,
      qLower,
      qTokens,
      excerptLimit,
    );
    const range: EvidenceItem["range"] = {
      mode: excerptChoice.mode,
      startOffset: excerptChoice.startOffset,
      endOffset: excerptChoice.endOffset,
      contentLength: fullBody.length,
      returnedChars: excerptChoice.text.length,
      truncated:
        excerptChoice.mode === "section" ? false : excerptChoice.endOffset < fullBody.length,
    };
    const provenance = await buildProvenance(snapshot, docRead, refReadCache);
    const reasons = new Set(card.scoreBreakdown.map((x) => x.reason));
    for (const r of excerptChoice.reasons) reasons.add(r);
    if (excerptChoice.mode === "range") reasons.add("bounded range fallback");

    const readLimit = Math.max(1, excerptLimit);
    const sq = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
    const item: EvidenceItem = {
      item: evidence.length + 1,
      conceptId: card.conceptId,
      path: card.path,
      title: card.title,
      type: card.type,
      ...(excerptChoice.section === undefined
        ? {}
        : {
            section: {
              sectionId: excerptChoice.section.sectionId,
              heading: excerptChoice.section.heading,
              headingPath: excerptChoice.section.headingPath,
              level: excerptChoice.section.level,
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
      excerpt: excerptChoice.text,
      matchedFields: card.matchedFields,
      matchReasons: [...reasons],
      provenance,
    };
    evidence.push(item);
    remainingChars = Math.max(0, remainingChars - range.returnedChars);
  }

  const usedChars = evidence.reduce((sum, item) => sum + item.range.returnedChars, 0);
  const truncated = evidence.some((item) => item.range.truncated);
  return {
    workspaceRoot,
    question: options.question,
    budget: { ...budget, usedChars },
    evidence,
    candidates,
    seals,
    limits:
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
          : [],
    guidance:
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
            ],
    warnings: [...search.warnings, ...riskWarnings],
  };
}

function selectExcerptInMemory(
  body: string,
  allSections: ReadSection[],
  qLower: string,
  qTokens: readonly string[],
  limit: number,
): {
  text: string;
  startOffset: number;
  endOffset: number;
  mode: ReadContent["mode"];
  section?: ReadSection;
  reasons: string[];
} {
  const sections = allSections.filter((s) => {
    const h = s.heading.toLowerCase();
    return h !== "citations" && h !== "references";
  });
  if (sections.length === 0) {
    const end = Math.min(body.length, limit);
    return {
      text: body.slice(0, end),
      startOffset: 0,
      endOffset: end,
      mode: "range",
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
    const headingLower = sec.headingPath.join(" ").toLowerCase();
    const textLower = text.toLowerCase();
    const hTokens = tokenizeFast(headingLower, SECTION_STOP_WORDS);
    const bTokens = tokenizeFast(textLower, SECTION_STOP_WORDS);
    const reasons = new Set<string>();
    let score = 0;
    if (qLower.length > 0 && headingLower.includes(qLower)) {
      score += 20;
      reasons.add(`section heading match: ${sec.heading}`);
    }
    if (qLower.length > 0 && textLower.includes(qLower)) {
      score += 10;
      reasons.add(`section body match: ${sec.heading}`);
    }
    for (const tok of qTokens) {
      if (hTokens.has(tok)) {
        score += 3;
        reasons.add(`section heading match: ${sec.heading}`);
      }
      if (bTokens.has(tok)) {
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
    section: bestSec,
    reasons: bestReasons,
  };
}

async function buildProvenance(
  snapshot: WorkspaceSnapshot,
  read: ReadWorkspaceResult,
  refCache: Map<string, Promise<ReadWorkspaceResult>>,
): Promise<EvidenceItem["provenance"]> {
  const refCitations = read.citations.filter(
    (c): c is Extract<ReadCitation, { kind: "reference" }> => c.kind === "reference",
  );
  const references = await Promise.all(
    refCitations.map(async (cit): Promise<EvidenceReferencePointer> => {
      const base = {
        target: cit.target,
        exists: cit.exists,
        line: cit.line,
        ...(cit.conceptId === undefined ? {} : { conceptId: cit.conceptId }),
      };
      if (!cit.exists || cit.conceptId === undefined) {
        return { ...base, sourceIds: [], sources: [], citationIssues: [] };
      }
      let promise = refCache.get(cit.conceptId);
      if (!promise) {
        promise = readWorkspaceDocumentFromSnapshot(snapshot, { target: cit.conceptId });
        refCache.set(cit.conceptId, promise);
      }
      const refRead = await promise;
      return {
        ...base,
        sourceIds: sourceIdsOf(refRead),
        sources: sourcePointersOf(refRead),
        citationIssues: refRead.citationIssues,
      };
    }),
  );
  const sources = dedupeSources([
    ...sourcePointersOf(read),
    ...references.flatMap((r) => r.sources),
  ]);
  const sourceIds = [
    ...new Set([...sourceIdsOf(read), ...references.flatMap((r) => r.sourceIds)]),
  ].sort();
  return {
    citations: read.citations,
    citationIssues: read.citationIssues,
    references,
    sourceIds,
    sources,
  };
}

function sourceIdsOf(read: ReadWorkspaceResult): string[] {
  const ids = new Set<string>();
  if (read.source !== undefined) ids.add(read.source.id);
  for (const c of read.citations) if (c.kind === "source") ids.add(c.sourceId);
  return [...ids].sort();
}

function sourcePointersOf(read: ReadWorkspaceResult): EvidenceSourcePointer[] {
  const list: EvidenceSourcePointer[] = [];
  if (read.source !== undefined) list.push(toPointer(read.source));
  for (const c of read.citations) {
    if (c.kind === "source" && c.source !== undefined) list.push(toPointer(c.source));
  }
  return dedupeSources(list);
}

const dedupeSources = (sources: EvidenceSourcePointer[]): EvidenceSourcePointer[] =>
  [...new Map(sources.map((s) => [s.id, s])).values()].sort((a, b) => a.id.localeCompare(b.id));

const toPointer = (s: SourceManifestEntry): EvidenceSourcePointer => ({
  id: s.id,
  kind: s.kind,
  original: s.original,
  path: s.path,
  sha256: s.sha256,
  added_at: s.added_at,
  ...(s.mime === undefined ? {} : { mime: s.mime }),
  ...(s.title === undefined ? {} : { title: s.title }),
  ...(s.reference_concept === undefined ? {} : { reference_concept: s.reference_concept }),
});

function buildSeals(
  warnings: EvidenceWarning[],
  snapshot: WorkspaceSnapshot,
  graph: GraphBacklinksData,
): EvidenceSeal[] {
  const linkedBySource = new Map<string, Set<string>>(
    [...snapshot.referencePathsBySource].map(([id, paths]) => [id, new Set(paths)]),
  );
  for (const file of snapshot.files) {
    if (file.isReserved) continue;
    for (const sourceId of analyzeOkfFile(file).allDirectSourceIds) {
      const set = linkedBySource.get(sourceId) ?? new Set<string>();
      set.add(file.workspacePath);
      linkedBySource.set(sourceId, set);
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
    const anchorIds = new Set(
      [...paths].map((p) => idByPath.get(p)).filter((id): id is string => id !== undefined),
    );
    const sealed = new Set(anchorIds);
    for (const edge of graph.edges) {
      if (edge.kind === "citation" && anchorIds.has(edge.to)) sealed.add(edge.from);
    }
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
      if (w.code === SOURCE_MISSING || w.code === SOURCE_HASH_DRIFT) {
        const src = snapshot.manifestEntries.find((e) => e.path === w.path);
        return src === undefined
          ? []
          : [mkSeal(w.code, w.message, src.id, src.path, linkedBySource.get(src.id) ?? new Set())];
      }
      if (w.code === REFERENCE_SOURCE_MISSING && w.path !== undefined) {
        return snapshot.referenceLinks
          .filter((l) => l.referencePath === w.path)
          .map((l) =>
            mkSeal(
              REFERENCE_SOURCE_MISSING,
              w.message,
              l.sourceId,
              undefined,
              new Set([l.referencePath]),
            ),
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

function resolveBudget(options: PlanEvidenceBriefOptions): {
  preset: EvidenceBudgetPreset;
  maxChars: number;
  override: boolean;
} {
  const preset = options.budget ?? "standard";
  const presetMax = evidenceBudgetPresets[preset];
  if (presetMax === undefined) {
    throw new EvidenceBudgetError(`Unknown evidence budget preset: ${String(preset)}`, { preset });
  }
  const maxChars = options.maxChars ?? presetMax;
  if (!Number.isFinite(maxChars) || maxChars < 1) {
    throw new EvidenceBudgetError("Evidence max characters must be a positive integer.", {
      maxChars,
    });
  }
  return { preset, maxChars: Math.trunc(maxChars), override: options.maxChars !== undefined };
}

async function discoverBundleFiles(workspaceRoot: string): Promise<OkfMarkdownFile[]> {
  try {
    const ws = await safeResolveWorkspacePath(workspaceRoot, ".");
    const candidates = await collectBundleCandidates(ws.absolutePath, 0);
    const best = candidates.sort(
      (a, b) => b.categories - a.categories || a.depth - b.depth || a.dir.localeCompare(b.dir),
    )[0]?.dir;
    if (best === undefined) return [];
    return (
      await scanConcepts(ws.workspaceRoot, {
        okf: { bundle_root: toPosixRelativePath(ws.workspaceRoot, best) || "." },
      })
    ).files.sort((a, b) => a.workspacePath.localeCompare(b.workspacePath));
  } catch {
    return [];
  }
}

async function collectBundleCandidates(
  dir: string,
  depth: number,
): Promise<Array<{ dir: string; depth: number; categories: number }>> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const subdirs = entries.filter(
      (e) =>
        e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "raw",
    );
    const nested = (
      await Promise.all(
        subdirs.map((e) => collectBundleCandidates(path.join(dir, e.name), depth + 1)),
      )
    ).flat();
    if (!entries.some((e) => e.isFile() && e.name === "index.md")) return nested;
    const categories = nested.filter((c) => path.dirname(c.dir) === dir).length;
    return [{ dir, depth, categories }, ...nested];
  } catch {
    return [];
  }
}
