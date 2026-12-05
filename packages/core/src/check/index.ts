import {
  REFERENCE_SOURCE_MISSING,
  readWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import {
  BROKEN_LINK,
  type LintIssue,
  type LintResult,
  lintWorkspaceFromSnapshot,
  OKF_INVALID_FRONTMATTER,
  OKF_MISSING_FRONTMATTER,
  OKF_MISSING_TYPE,
  RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
  SOURCE_HASH_DRIFT,
  SOURCE_MISSING,
  WORKSPACE_READ_FAILED,
} from "../lint/index.js";
import {
  RECONCILIATION_LEDGER_INVALID,
  type ReconciliationEdge,
} from "../source/reconciliation.js";

export type CheckStatus = "ready" | "needs_attention" | "blocked";
export type HarnessPriority = "high" | "medium" | "low";

export type CheckCurrency = {
  sealed: boolean;
  promotedSources: number;
  dangling: Array<ReconciliationEdge & { promotedBy: string[] }>;
  diagnostics: LintIssue[];
};

export type CheckResult = {
  status: CheckStatus;
  okfVersion: "0.1";
  currency: CheckCurrency;
  okfConformance: { ok: boolean; findings: LintIssue[] };
  harnessLint: { ok: boolean; findings: Record<HarnessPriority, LintIssue[]> };
};

export type CheckPipelineResult = { lint: LintResult; check: CheckResult };

const OKF_CODES = new Set<string>([
  OKF_MISSING_FRONTMATTER,
  OKF_INVALID_FRONTMATTER,
  OKF_MISSING_TYPE,
  RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
]);

const HIGH_CODES = new Set<string>([
  SOURCE_HASH_DRIFT,
  SOURCE_MISSING,
  WORKSPACE_READ_FAILED,
  REFERENCE_SOURCE_MISSING,
  RECONCILIATION_LEDGER_INVALID,
]);

export async function runCheckPipeline(snapshot: WorkspaceSnapshot): Promise<CheckPipelineResult> {
  const lint = await lintWorkspaceFromSnapshot(snapshot);
  return { lint, check: checkLintResult(lint, checkCurrencyFromSnapshot(snapshot, lint)) };
}

export async function checkWorkspace(workspaceRoot: string): Promise<CheckResult> {
  return (await runCheckPipeline(await readWorkspaceSnapshot(workspaceRoot))).check;
}

export function checkLintResult(lint: LintResult, currency: CheckCurrency): CheckResult {
  const okfFindings: LintIssue[] = [];
  const findings: Record<HarnessPriority, LintIssue[]> = { high: [], medium: [], low: [] };
  for (const issue of lint.issues) {
    if (OKF_CODES.has(issue.code)) {
      okfFindings.push(issue);
    } else if (issue.code === BROKEN_LINK) {
      findings.low.push(issue);
    } else if (issue.code.startsWith("MANIFEST_") || HIGH_CODES.has(issue.code)) {
      findings.high.push(issue);
    } else {
      findings.medium.push(issue);
    }
  }
  const harnessOk =
    findings.high.length === 0 && findings.medium.length === 0 && findings.low.length === 0;
  return {
    status: okfFindings.length > 0 ? "blocked" : harnessOk ? "ready" : "needs_attention",
    okfVersion: "0.1",
    currency,
    okfConformance: { ok: okfFindings.length === 0, findings: okfFindings },
    harnessLint: { ok: harnessOk, findings },
  };
}

export function checkCurrencyFromSnapshot(
  snapshot: WorkspaceSnapshot,
  lint: LintResult,
): CheckCurrency {
  const promotedBySource = snapshot.referencePathsBySource;
  const promotedSources = promotedBySource.size;
  const diagnostics = lint.issues.filter((i) => i.severity === "error");
  if (diagnostics.length > 0) {
    return { sealed: false, promotedSources, dangling: [], diagnostics };
  }
  const dangling = snapshot.dangling.flatMap((edge) => {
    const promotedBy = [
      ...(promotedBySource.get(edge.priorSourceId) ?? []),
      ...(promotedBySource.get(edge.revisionSourceId) ?? []),
    ];
    return promotedBy.length === 0 ? [] : [{ ...edge, promotedBy: [...new Set(promotedBy)] }];
  });
  return { sealed: dangling.length === 0, promotedSources, dangling, diagnostics };
}
