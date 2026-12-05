import path from "node:path";
import { loadWorkspaceConfig } from "../config/index.js";
import { scanConcepts } from "../okf/concepts.js";
import { toPosixPath } from "../paths/index.js";
import {
  MANIFEST_INVALID,
  parseHttpUrl,
  readSourceManifest,
  SOURCE_NOT_REGISTERED,
  SourceManagementError,
  type SourceManifestEntry,
  safeSlug,
  titleFromFilename,
  titleFromUrl,
} from "./index.js";

export type CreateIngestPlanOptions = { workspaceRoot: string; source: string };
export type IngestPlanCandidateConcept = {
  id: string;
  path: string;
  type: string;
  title?: string;
  reason: string;
};
export type IngestPlanSuggestedNewConcept = {
  type: "Topic";
  title: string;
  path: string;
  reason: string;
};
export type IngestPlanResult = {
  workspaceRoot: string;
  source: SourceManifestEntry;
  recommendedReferencePath: string;
  candidateConcepts: IngestPlanCandidateConcept[];
  suggestedNewConcept?: IngestPlanSuggestedNewConcept;
  nextStep: string;
  checklist: string[];
};

const STOP_WORDS = new Set([
  "raw",
  "sources",
  "source",
  "http",
  "https",
  "www",
  "com",
  "org",
  "net",
]);

export async function createIngestPlan(
  options: CreateIngestPlanOptions,
): Promise<IngestPlanResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await loadWorkspaceConfig(workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot, config);
  if (manifest.issues.length > 0) {
    throw new SourceManagementError("Source manifest contains invalid rows.", MANIFEST_INVALID);
  }
  const normalized = toPosixPath(options.source);
  const source = manifest.entries.find(
    (e) =>
      e.id === options.source ||
      e.path === normalized ||
      path.posix.basename(e.path) === normalized,
  );
  if (source === undefined) {
    throw new SourceManagementError(
      `Source is not registered: ${options.source}`,
      SOURCE_NOT_REGISTERED,
      workspaceRoot,
    );
  }

  const scan = await scanConcepts(workspaceRoot, config);
  const srcTokens = tokenizeMeta([source.id, source.original, source.path, source.title ?? ""]);
  const title = referenceTitle(source);
  const suggestedPath = `wiki/topics/${safeSlug(title) || source.id}.md`;
  const suggestedExists = scan.files.some((f) => f.workspacePath === suggestedPath);

  const candidateConcepts = scan.concepts
    .filter((c) => !c.id.startsWith("references/") && c.type.trim().toLowerCase() !== "reference")
    .flatMap((c) => {
      const cTokens = tokenizeMeta([c.id, c.title ?? "", c.type, c.tags.join(" ")]);
      const matches = [...srcTokens].filter((t) => cTokens.has(t));
      const sameTopicPath = c.workspacePath === suggestedPath;
      if (matches.length === 0 && !sameTopicPath) return [];
      const reasons = [
        ...(sameTopicPath ? ["metadata-derived topic path already exists"] : []),
        ...(matches.length > 0 ? [`metadata token match: ${matches.sort().join(", ")}`] : []),
      ];
      return [
        {
          rank: (sameTopicPath ? 1000 : 0) + matches.length,
          candidate: {
            id: c.id,
            path: c.workspacePath,
            type: c.type,
            ...(c.title === undefined ? {} : { title: c.title }),
            reason: reasons.join("; "),
          } satisfies IngestPlanCandidateConcept,
        },
      ];
    })
    .sort((a, b) => b.rank - a.rank || a.candidate.id.localeCompare(b.candidate.id))
    .slice(0, 5)
    .map((x) => x.candidate);

  const recommendedReferencePath =
    source.reference_concept ?? `wiki/references/${safeSlug(title) || source.id}.md`;
  const suggestedNewConcept: IngestPlanSuggestedNewConcept | undefined =
    candidateConcepts.length === 0 && !suggestedExists
      ? {
          type: "Topic",
          title,
          path: suggestedPath,
          reason: "metadata-derived Topic suggestion; confirm after reading the source.",
        }
      : undefined;

  const nextStep =
    suggestedNewConcept !== undefined
      ? `Read ${source.path}, create or update ${recommendedReferencePath}, then confirm whether to create ${suggestedNewConcept.path}.`
      : candidateConcepts.length > 0
        ? `Read ${source.path}, create or update ${recommendedReferencePath}, then update only the listed candidate concepts that the source actually affects.`
        : `Read ${source.path}, create or update ${recommendedReferencePath}, then update only affected content pages.`;

  return {
    workspaceRoot,
    source,
    recommendedReferencePath,
    candidateConcepts,
    ...(suggestedNewConcept === undefined ? {} : { suggestedNewConcept }),
    nextStep,
    checklist: [
      `Read the full registered source at ${source.path} before writing wiki content.`,
      `Create or update exactly one reference document at ${recommendedReferencePath}.`,
      "Update only affected topic, entity, project, decision, or question concept documents.",
      `If the planned or actual wiki edit would exceed ${config.safety.max_files_changed_per_ingest} wiki files, stop and ask the user before editing more files.`,
      "Preserve uncertainty and contradictions; do not invent claims or citations.",
      "Run okfh check --workspace <workspace> --json after wiki edits.",
    ],
  };
}

function tokenizeMeta(values: string[]): Set<string> {
  return new Set(
    values
      .join(" ")
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^\p{Letter}\p{Number}]+/u)
      .filter((t) => t.length >= 3 && !STOP_WORDS.has(t)),
  );
}

function referenceTitle(source: SourceManifestEntry): string {
  if (source.title !== undefined) return source.title;
  if (source.kind === "file") return titleFromFilename(source.original);
  const url = parseHttpUrl(source.original);
  return url ? titleFromUrl(url) : source.original;
}
