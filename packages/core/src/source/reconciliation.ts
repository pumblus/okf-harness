import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../config/index.js";
import { errorCode } from "../paths/index.js";
import {
  isSourceId,
  type JsonlRow,
  MANIFEST_INVALID,
  readJsonlRows,
  readSourceManifest,
  SOURCE_NOT_REGISTERED,
  SourceManagementError,
  type SourceManifestEntry,
} from "./index.js";

export const RECONCILIATION_EDGE_UNKNOWN = "RECONCILIATION_EDGE_UNKNOWN" as const;
export const RECONCILIATION_LEDGER_INVALID = "RECONCILIATION_LEDGER_INVALID" as const;
export const RECONCILIATION_LEDGER_PATH_UNSAFE = "RECONCILIATION_LEDGER_PATH_UNSAFE" as const;
export const RECONCILIATION_NOTE_REQUIRED = "RECONCILIATION_NOTE_REQUIRED" as const;

export type ReconciliationAcknowledgement = {
  prior_source_id: string;
  revision_source_id: string;
  note: string;
};
export type ReconciliationEdge = {
  original: string;
  priorSourceId: string;
  revisionSourceId: string;
};
export type DanglingReconciliation = ReconciliationEdge;
export type ReconciliationLedgerIssue = {
  code: typeof RECONCILIATION_LEDGER_INVALID;
  message: string;
  path: string;
  line: number;
};
export type ReconciliationLedgerReadResult = {
  entries: ReconciliationAcknowledgement[];
  issues: ReconciliationLedgerIssue[];
};
export type ClearReconciliationOptions = {
  workspaceRoot: string;
  priorSourceId: string;
  revisionSourceId: string;
  note: string;
};
export type ClearReconciliationResult = {
  workspaceRoot: string;
  ledgerPath: string;
  acknowledgement: ReconciliationAcknowledgement;
};

export function reconciliationLedgerPath(config: WorkspaceConfig): string {
  const dir = path.posix.dirname(config.paths.manifest);
  const ledgerPath = dir === "." ? "reconciliation.jsonl" : `${dir}/reconciliation.jsonl`;
  for (const root of [config.paths.raw_sources, config.paths.raw_inbox]) {
    if (ledgerPath === root || ledgerPath.startsWith(`${root}/`)) {
      throw new SourceManagementError(
        `Reconciliation ledger would fall under immutable ${root}; move paths.manifest out of it.`,
        RECONCILIATION_LEDGER_PATH_UNSAFE,
      );
    }
  }
  return ledgerPath;
}

function suspectedRevisions(entries: SourceManifestEntry[]): ReconciliationEdge[] {
  const byOriginal = new Map<string, SourceManifestEntry[]>();
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const list = byOriginal.get(entry.original);
    if (list) list.push(entry);
    else byOriginal.set(entry.original, [entry]);
  }
  const edges: ReconciliationEdge[] = [];
  for (const siblings of byOriginal.values()) {
    const rev = siblings.at(-1);
    if (!rev) continue;
    for (let i = 0; i < siblings.length - 1; i += 1) {
      const prior = siblings[i] as SourceManifestEntry;
      if (prior.sha256 !== rev.sha256) {
        edges.push({ original: rev.original, priorSourceId: prior.id, revisionSourceId: rev.id });
      }
    }
  }
  return edges;
}

export function danglingReconciliations(
  entries: SourceManifestEntry[],
  acknowledgements: ReconciliationAcknowledgement[],
): ReconciliationEdge[] {
  const ackSet = new Set(
    acknowledgements.map((a) => `${a.prior_source_id}\0${a.revision_source_id}`),
  );
  return suspectedRevisions(entries).filter(
    (e) => !ackSet.has(`${e.priorSourceId}\0${e.revisionSourceId}`),
  );
}

export async function clearReconciliation(
  options: ClearReconciliationOptions,
): Promise<ClearReconciliationResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await loadWorkspaceConfig(workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot, config);
  if (manifest.issues.length > 0) {
    throw new SourceManagementError("Source manifest contains invalid rows.", MANIFEST_INVALID);
  }
  const knownIds = new Set(manifest.entries.map((e) => e.id));
  for (const id of [options.priorSourceId, options.revisionSourceId]) {
    if (!knownIds.has(id)) {
      throw new SourceManagementError(
        `Source is not registered: ${id}`,
        SOURCE_NOT_REGISTERED,
        workspaceRoot,
      );
    }
  }
  const note = options.note.trim();
  if (note.length === 0) {
    throw new SourceManagementError(
      "Reconciliation requires a non-empty judgment note.",
      RECONCILIATION_NOTE_REQUIRED,
      workspaceRoot,
    );
  }
  const edge = suspectedRevisions(manifest.entries).find(
    (e) =>
      e.priorSourceId === options.priorSourceId && e.revisionSourceId === options.revisionSourceId,
  );
  if (edge === undefined) {
    throw new SourceManagementError(
      `No suspected-revision edge from ${options.priorSourceId} to ${options.revisionSourceId}.`,
      RECONCILIATION_EDGE_UNKNOWN,
      workspaceRoot,
    );
  }
  const ledger = await readReconciliationLedger(workspaceRoot, config);
  if (ledger.issues.length > 0) {
    throw new SourceManagementError(
      "Reconciliation ledger contains invalid rows.",
      RECONCILIATION_LEDGER_INVALID,
      workspaceRoot,
    );
  }
  const acknowledgement: ReconciliationAcknowledgement = {
    prior_source_id: edge.priorSourceId,
    revision_source_id: edge.revisionSourceId,
    note,
  };
  const ledgerPath = reconciliationLedgerPath(config);
  const absPath = path.join(workspaceRoot, ledgerPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await appendFile(absPath, `${JSON.stringify(acknowledgement)}\n`, "utf8");
  return { workspaceRoot, ledgerPath, acknowledgement };
}

export async function readReconciliationLedger(
  workspaceRootInput: string,
  config?: WorkspaceConfig,
): Promise<ReconciliationLedgerReadResult> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfg = config ?? (await loadWorkspaceConfig(workspaceRoot));
  const ledgerPath = reconciliationLedgerPath(cfg);
  let rows: JsonlRow[];
  try {
    rows = await readJsonlRows(path.join(workspaceRoot, ledgerPath));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    rows = [];
  }
  const entries: ReconciliationAcknowledgement[] = [];
  const issues: ReconciliationLedgerIssue[] = [];
  for (const row of rows) {
    if (!row.ok) {
      issues.push({
        code: RECONCILIATION_LEDGER_INVALID,
        path: ledgerPath,
        line: row.line,
        message: row.message,
      });
      continue;
    }
    const val = row.value as Record<string, unknown> | null;
    if (typeof val !== "object" || val === null || Array.isArray(val)) {
      issues.push({
        code: RECONCILIATION_LEDGER_INVALID,
        path: ledgerPath,
        line: row.line,
        message: "Ledger row must be a JSON object.",
      });
      continue;
    }
    const missing = (["prior_source_id", "revision_source_id", "note"] as const).find(
      (f) => typeof val[f] !== "string" || (val[f] as string).trim().length === 0,
    );
    if (missing !== undefined) {
      issues.push({
        code: RECONCILIATION_LEDGER_INVALID,
        path: ledgerPath,
        line: row.line,
        message: `Ledger row is missing a non-empty ${missing} field.`,
      });
      continue;
    }
    const badId = (["prior_source_id", "revision_source_id"] as const).find(
      (f) => !isSourceId(String(val[f])),
    );
    if (badId !== undefined) {
      issues.push({
        code: RECONCILIATION_LEDGER_INVALID,
        path: ledgerPath,
        line: row.line,
        message: `Ledger ${badId} must match src_YYYYMMDD_NNNN.`,
      });
      continue;
    }
    entries.push({
      prior_source_id: String(val.prior_source_id),
      revision_source_id: String(val.revision_source_id),
      note: String(val.note),
    });
  }
  return { entries, issues };
}
