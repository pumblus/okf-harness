import path from "node:path";
import {
  assertSnapshotReadable,
  readWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import type { OkfMarkdownFile } from "../okf/concepts.js";
import { analyzeOkfFile, tokenizeFast } from "../okf/document.js";
import { resolveOkfLinkTarget } from "../okf/links.js";

export type SearchFilter = { type?: string; tag?: string; path?: string };
export type SearchScoreBreakdown = { field: string; reason: string; score: number };
export type SearchResultCard = {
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
export type SearchWarning = { code: string; message: string; path?: string };
export type SearchWorkspaceOptions = {
  workspaceRoot: string;
  query: string;
  limit?: number | undefined;
};
export type SearchWorkspaceResult = {
  workspaceRoot: string;
  query: string;
  filtersApplied: SearchFilter;
  limit: number;
  totalMatches: number;
  truncated: boolean;
  results: SearchResultCard[];
  warnings: SearchWarning[];
};

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_SEARCH_BODY_CHARS = 200_000;

export async function searchWorkspace(
  options: SearchWorkspaceOptions,
): Promise<SearchWorkspaceResult> {
  const snapshot = await readWorkspaceSnapshot(path.resolve(options.workspaceRoot));
  assertSnapshotReadable(snapshot);
  return searchWorkspaceFromSnapshot(snapshot, options, new Set());
}

export function searchWorkspaceFromSnapshot(
  snapshot: WorkspaceSnapshot,
  options: Omit<SearchWorkspaceOptions, "workspaceRoot">,
  excludedConceptIds: ReadonlySet<string>,
): SearchWorkspaceResult {
  const limit = clampLimit(options.limit);
  const indexMentions = indexMentionsFromSnapshot(snapshot.files);
  const query = parseSearchQuery(options.query);
  const warnings: SearchWarning[] = [];
  const scored: Array<{ card: SearchResultCard; exactIdentity: boolean; titlePhrase: boolean }> =
    [];

  for (const file of snapshot.files) {
    if (file.isReserved) continue;
    const analyzed = analyzeOkfFile(file);
    const { view, tokens } = analyzed;
    if (!view.frontmatterOk) {
      warnings.push({
        code: "FRONTMATTER_DEGRADED",
        path: file.workspacePath,
        message: `Search used fallback metadata because frontmatter is invalid: ${file.workspacePath}`,
      });
    }
    if (view.body.length > MAX_SEARCH_BODY_CHARS) {
      warnings.push({
        code: "SEARCH_BODY_SKIPPED",
        path: file.workspacePath,
        message: `Search skipped body scoring for a large markdown file: ${file.workspacePath}`,
      });
    }
    if (!matchesFilters(tokens.typeLower, tokens.tagsLower, file.workspacePath, query.filters))
      continue;

    const indexTitles = indexMentions.get(file.conceptId);
    const indexLower = indexTitles ? indexTitles.join(" ").toLowerCase() : "";
    const indexTokens = indexLower.length > 0 ? tokenizeFast(indexLower) : undefined;

    const matchedFields = new Set<string>();
    const scoreBreakdown: SearchScoreBreakdown[] = [];
    let score = 0;
    const add = (field: string, reason: string, pts: number) => {
      if (pts <= 0) return;
      matchedFields.add(field);
      scoreBreakdown.push({ field, reason, score: pts });
      score += pts;
    };

    const phrase = query.phraseLower;
    const exactIdentity =
      phrase.length > 0 &&
      (tokens.titleLower === phrase ||
        tokens.conceptIdLower === phrase ||
        tokens.pathLower === phrase);
    if (exactIdentity) add("identity", "exact title/id/path match", 100);

    const titlePhrase = phrase.length > 0 && tokens.titleLower.includes(phrase);
    if (titlePhrase) add("title", "title phrase match", 60);
    if (
      phrase.length > 0 &&
      (tokens.conceptIdLower.includes(phrase) || tokens.pathLower.includes(phrase))
    ) {
      add("path", "id/path phrase match", 50);
    }
    if (phrase.length > 0 && tokens.tagsLower.includes(phrase)) add("tags", "exact tag match", 40);
    if (query.filters.type !== undefined && tokens.typeLower === query.filters.type.toLowerCase()) {
      add("type", "type filter match", 25);
    }
    if (phrase.length > 0 && tokens.descriptionLower.includes(phrase)) {
      add("description", "description phrase match", 20);
    }
    if (phrase.length > 0 && indexLower.includes(phrase)) add("index", "index link match", 30);

    let bodyHitCount = 0;
    if (query.tokens.length > 0) {
      add("title", "title token hits", countHits(query.tokens, tokens.title, 5) * 12);
      add("path", "path token hits", countHits(query.tokens, tokens.path, 5) * 10);
      add("tags", "tags token hits", countHits(query.tokens, tokens.tags, 5) * 8);
      add(
        "description",
        "description token hits",
        countHits(query.tokens, tokens.description, 5) * 4,
      );
      if (indexTokens)
        add("index", "index token hits", countHits(query.tokens, indexTokens, 5) * 6);
    }
    if (phrase.length > 0 && tokens.bodyLower.length > 0) {
      bodyHitCount = countOccurrencesBounded(tokens.bodyLower, phrase, 5);
      add("body", "body phrase hits", bodyHitCount * 4);
    }
    if (query.tokens.length > 0 && tokens.body.size > 0) {
      add("body", "body unique token hits", countHits(query.tokens, tokens.body, 10) * 2);
    }

    if (score <= 0) continue;
    const card: SearchResultCard = {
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
    };
    scored.push({ card, exactIdentity, titlePhrase });
  }

  scored.sort(
    (a, b) =>
      b.card.score - a.card.score ||
      Number(b.exactIdentity) - Number(a.exactIdentity) ||
      Number(b.titlePhrase) - Number(a.titlePhrase) ||
      a.card.conceptId.localeCompare(b.card.conceptId),
  );

  const available = scored
    .map((s) => s.card)
    .filter((card) => !excludedConceptIds.has(card.conceptId));
  return {
    workspaceRoot: snapshot.workspaceRoot,
    query: options.query,
    filtersApplied: query.filters,
    limit,
    totalMatches: scored.length,
    truncated: available.length > limit,
    results: available.slice(0, limit),
    warnings,
  };
}

function countHits(
  queryTokens: readonly string[],
  fieldTokens: ReadonlySet<string>,
  cap: number,
): number {
  let hits = 0;
  for (let i = 0; i < queryTokens.length; i += 1) {
    if (fieldTokens.has(queryTokens[i] as string)) {
      hits += 1;
      if (hits >= cap) return cap;
    }
  }
  return hits;
}

function countOccurrencesBounded(input: string, needle: string, cap: number): number {
  let count = 0;
  let idx = 0;
  while (count < cap) {
    const next = input.indexOf(needle, idx);
    if (next === -1) break;
    count += 1;
    idx = next + needle.length;
  }
  return count;
}

function parseSearchQuery(query: string): {
  phraseLower: string;
  tokens: string[];
  filters: SearchFilter;
} {
  const filters: SearchFilter = {};
  const terms: string[] = [];
  for (const part of query.split(/\s+/)) {
    if (part.length === 0) continue;
    const m = /^(type|tag|path):(.+)$/i.exec(part);
    if (m?.[1] !== undefined && m[2] !== undefined) {
      filters[m[1].toLowerCase() as keyof SearchFilter] = m[2];
    } else {
      terms.push(part);
    }
  }
  const phraseLower = terms.join(" ").trim().toLowerCase();
  return { phraseLower, tokens: [...tokenizeFast(phraseLower)], filters };
}

function matchesFilters(
  typeLower: string,
  tagsLower: readonly string[],
  wsPath: string,
  filters: SearchFilter,
): boolean {
  if (filters.type !== undefined && typeLower !== filters.type.toLowerCase()) return false;
  if (filters.tag !== undefined) {
    const want = filters.tag.toLowerCase();
    if (!tagsLower.includes(want)) return false;
  }
  if (filters.path !== undefined) {
    const prefix = filters.path.startsWith("wiki/")
      ? filters.path
      : `wiki/${filters.path.replace(/^\/+/, "")}`;
    if (!wsPath.startsWith(prefix)) return false;
  }
  return true;
}

function indexMentionsFromSnapshot(files: OkfMarkdownFile[]): Map<string, string[]> {
  const mentions = new Map<string, string[]>();
  const rootIndex = files.find((f) => f.bundlePath === "index.md");
  if (!rootIndex) return mentions;
  for (const link of analyzeOkfFile(rootIndex).bodyLinks) {
    const id = resolveOkfLinkTarget(link.target, "index.md");
    if (id === undefined) continue;
    const list = mentions.get(id);
    if (list) list.push(link.text);
    else mentions.set(id, [link.text]);
  }
  return mentions;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || Number.isNaN(limit)) return DEFAULT_LIMIT;
  if (limit === Number.POSITIVE_INFINITY) return MAX_LIMIT;
  if (limit === Number.NEGATIVE_INFINITY) return 1;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}
