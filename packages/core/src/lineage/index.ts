import path from "node:path";
import {
  CONFIG_INVALID,
  readWorkspaceConfig,
  type WorkspaceConfig,
  WorkspaceConfigError,
} from "../config/index.js";
import {
  ConceptScanError,
  type OkfConcept,
  type OkfMarkdownFile,
  SCAN_FAILED,
  scanConcepts,
} from "../okf/concepts.js";
import { frontmatterSingleSourceId } from "../okf/document.js";
import { errorCode } from "../paths/index.js";
import {
  MANIFEST_INVALID,
  readSourceManifest,
  type SourceManifestEntry,
  type SourceManifestIssue,
} from "../source/index.js";
import {
  danglingReconciliations,
  RECONCILIATION_LEDGER_INVALID,
  type ReconciliationEdge,
  type ReconciliationLedgerIssue,
  readReconciliationLedger,
  reconciliationLedgerPath,
} from "../source/reconciliation.js";

export const REFERENCE_SOURCE_MISSING = "REFERENCE_SOURCE_MISSING" as const;

export type ReferenceSourceLink = { sourceId: string; referencePath: string };
export type LineageIssue = {
  code: string;
  severity: "error";
  message: string;
  path: string;
  line?: number;
};

export type WorkspaceSnapshot = {
  workspaceRoot: string;
  config: WorkspaceConfig | undefined;
  bundleRoot: string | undefined;
  files: OkfMarkdownFile[];
  concepts: OkfConcept[];
  conceptCount: number;
  referencePathsBySource: ReadonlyMap<string, string[]>;
  referenceLinks: ReferenceSourceLink[];
  referenceIssues: LineageIssue[];
  manifestEntries: SourceManifestEntry[];
  manifestIssues: SourceManifestIssue[];
  ledgerIssues: ReconciliationLedgerIssue[];
  issues: LineageIssue[];
  dangling: ReconciliationEdge[];
};

export async function readWorkspaceSnapshot(
  workspaceRootInput: string,
): Promise<WorkspaceSnapshot> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfgRes = await readWorkspaceConfig(workspaceRoot);
  if (!cfgRes.ok) {
    return {
      workspaceRoot,
      config: undefined,
      bundleRoot: cfgRes.bundleRoot,
      files: [],
      concepts: [],
      conceptCount: 0,
      referencePathsBySource: new Map(),
      referenceLinks: [],
      referenceIssues: [],
      manifestEntries: [],
      manifestIssues: [],
      ledgerIssues: [],
      issues: cfgRes.issues.map((i) => ({ ...i, severity: "error" as const })),
      dangling: [],
    };
  }

  const config = cfgRes.config;
  let ledgerPath = config.paths.manifest;
  try {
    ledgerPath = reconciliationLedgerPath(config);
  } catch {
    // captured in ledgerRead below
  }

  const [scanRead, manifestRead, ledgerRead] = await Promise.all([
    tryRead(
      () => scanConcepts(workspaceRoot, config),
      config.okf.bundle_root,
      SCAN_FAILED,
      "Could not scan OKF wiki.",
    ),
    tryRead(
      () => readSourceManifest(workspaceRoot, config),
      config.paths.manifest,
      MANIFEST_INVALID,
      "Could not read source manifest.",
    ),
    tryRead(
      () => readReconciliationLedger(workspaceRoot, config),
      ledgerPath,
      RECONCILIATION_LEDGER_INVALID,
      "Could not read reconciliation ledger.",
      (err) => {
        const c = errorCode(err);
        return c?.startsWith("RECONCILIATION_") ? c : RECONCILIATION_LEDGER_INVALID;
      },
    ),
  ]);

  const scan = scanRead.ok ? scanRead.value : undefined;
  const manifest = manifestRead.ok ? manifestRead.value : { entries: [], issues: [] };
  const ledger = ledgerRead.ok ? ledgerRead.value : { entries: [], issues: [] };
  const referenceLinks: ReferenceSourceLink[] = [];
  const referenceIssues: LineageIssue[] = [];
  const referencePathsBySource = new Map<string, string[]>();

  if (scan !== undefined && manifestRead.ok && manifest.issues.length === 0) {
    const knownIds = new Set(manifest.entries.map((e) => e.id));
    for (const file of scan.files) {
      if (file.isReserved || !file.bundlePath.startsWith("references/") || !file.frontmatter.ok)
        continue;
      const sourceId = frontmatterSingleSourceId(file.frontmatter.data);
      if (sourceId === undefined) continue;
      referenceLinks.push({ sourceId, referencePath: file.workspacePath });
      const list = referencePathsBySource.get(sourceId);
      if (list) list.push(file.workspacePath);
      else referencePathsBySource.set(sourceId, [file.workspacePath]);
      if (!knownIds.has(sourceId)) {
        referenceIssues.push({
          code: REFERENCE_SOURCE_MISSING,
          severity: "error",
          path: file.workspacePath,
          message: `Reference document points to an unregistered source id: ${sourceId}`,
        });
      }
    }
  }

  const canReconcile =
    manifestRead.ok && manifest.issues.length === 0 && ledgerRead.ok && ledger.issues.length === 0;
  return {
    workspaceRoot,
    config,
    bundleRoot: config.okf.bundle_root,
    files: scan?.files ?? [],
    concepts: scan?.concepts ?? [],
    conceptCount: scan?.concepts.length ?? 0,
    referencePathsBySource,
    referenceLinks,
    referenceIssues,
    manifestEntries: manifest.entries,
    manifestIssues: manifest.issues,
    ledgerIssues: ledger.issues,
    issues: [scanRead, manifestRead, ledgerRead].flatMap((r) => (r.ok ? [] : [r.issue])),
    dangling: canReconcile ? danglingReconciliations(manifest.entries, ledger.entries) : [],
  };
}

export function assertSnapshotScannable(snapshot: WorkspaceSnapshot): void {
  const issue = snapshot.issues.find((i) => i.code === SCAN_FAILED);
  if (issue !== undefined)
    throw new ConceptScanError(issue.message, { wikiRoot: snapshot.bundleRoot });
}

export function assertSnapshotReadable(snapshot: WorkspaceSnapshot): void {
  if (snapshot.config === undefined) {
    throw new WorkspaceConfigError(
      snapshot.issues
        .filter((i) => i.code === CONFIG_INVALID)
        .map((i) => ({ code: CONFIG_INVALID, path: i.path, message: i.message })),
    );
  }
  assertSnapshotScannable(snapshot);
}

export function toErrorIssue(issue: {
  code: string;
  message: string;
  path: string;
  line: number;
}): LineageIssue {
  return {
    code: issue.code,
    severity: "error",
    message: issue.message,
    path: issue.path,
    line: issue.line,
  };
}

async function tryRead<T>(
  fn: () => Promise<T>,
  p: string,
  defaultCode: string,
  fallback: string,
  mapCode?: (err: unknown) => string,
): Promise<{ ok: true; value: T } | { ok: false; issue: LineageIssue }> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return {
      ok: false,
      issue: {
        code: mapCode ? mapCode(error) : defaultCode,
        severity: "error",
        path: p,
        message: error instanceof Error ? error.message : fallback,
      },
    };
  }
}
