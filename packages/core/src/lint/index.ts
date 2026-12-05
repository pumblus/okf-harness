import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  REFERENCE_SOURCE_MISSING,
  readWorkspaceSnapshot,
  toErrorIssue,
  type WorkspaceSnapshot,
} from "../lineage/index.js";
import type { OkfMarkdownFile } from "../okf/concepts.js";
import { analyzeOkfFile } from "../okf/document.js";
import { resolveOkfLinkTarget } from "../okf/links.js";
import { errorCode, safeResolveWorkspacePath, toPosixRelativePath } from "../paths/index.js";
import { MANIFEST_INVALID, type SourceManifestEntry } from "../source/index.js";
import type { ReconciliationEdge } from "../source/reconciliation.js";

export type LintSeverity = "error" | "warning" | "info";
export type LintIssue = {
  code: string;
  severity: LintSeverity;
  message: string;
  path?: string;
  line?: number;
  fixable?: boolean;
};
export type LintResult = { ok: boolean; issues: LintIssue[] };

export const OKF_MISSING_FRONTMATTER = "OKF_MISSING_FRONTMATTER" as const;
export const OKF_INVALID_FRONTMATTER = "OKF_INVALID_FRONTMATTER" as const;
export const OKF_MISSING_TYPE = "OKF_MISSING_TYPE" as const;
export const RESERVED_FILE_HAS_CONCEPT_FRONTMATTER =
  "RESERVED_FILE_HAS_CONCEPT_FRONTMATTER" as const;
export const SOURCE_HASH_DRIFT = "SOURCE_HASH_DRIFT" as const;
export const SOURCE_LINEAGE_SUSPECTED = "SOURCE_LINEAGE_SUSPECTED" as const;
export const SOURCE_MISSING = "SOURCE_MISSING" as const;
export const BROKEN_LINK = "BROKEN_LINK" as const;
export const MISSING_INDEX_ENTRY = "MISSING_INDEX_ENTRY" as const;
export const WORKSPACE_READ_FAILED = "WORKSPACE_READ_FAILED" as const;

const RACY_NS = 25_000_000n;
const rawHashCache = new Map<
  string,
  { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; sha256: string }
>();

export async function lintWorkspace(workspaceRoot: string): Promise<LintResult> {
  return lintWorkspaceFromSnapshot(await readWorkspaceSnapshot(workspaceRoot));
}

export async function lintWorkspaceFromSnapshot(snapshot: WorkspaceSnapshot): Promise<LintResult> {
  if (snapshot.config === undefined) return { ok: false, issues: snapshot.issues };

  const files = snapshot.files;
  const manifestReadable = !snapshot.issues.some((i) => i.code === MANIFEST_INVALID);
  const sourceIssues =
    manifestReadable && snapshot.manifestIssues.length === 0
      ? [
          ...(await lintRegisteredSources(snapshot.workspaceRoot, snapshot.manifestEntries)),
          ...lintSourceLineage(snapshot.dangling, snapshot.manifestEntries),
          ...snapshot.referenceIssues.filter((i) => i.code === REFERENCE_SOURCE_MISSING),
          ...(await lintUnregisteredRawSources(
            snapshot.workspaceRoot,
            snapshot.config.paths.raw_sources,
            snapshot.manifestEntries,
          )),
        ]
      : [];

  const issues = [
    ...files.flatMap(lintMarkdownFile),
    ...lintWikiWarnings(files),
    ...snapshot.issues,
    ...snapshot.ledgerIssues.map(toErrorIssue),
    ...snapshot.manifestIssues.map(toErrorIssue),
    ...sourceIssues,
  ];
  return { ok: issues.every((i) => i.severity !== "error"), issues };
}

async function lintRegisteredSources(
  workspaceRoot: string,
  entries: SourceManifestEntry[],
): Promise<LintIssue[]> {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const nested = await Promise.all(
    entries.map(async (entry): Promise<LintIssue[]> => {
      let absolutePath: string;
      try {
        absolutePath = (await safeResolveWorkspacePath(workspaceRoot, entry.path)).absolutePath;
      } catch {
        return [readFailed(entry.path)];
      }
      let st: Awaited<ReturnType<typeof lstat>> & {
        mtimeNs: bigint;
        ctimeNs: bigint;
        dev: bigint;
        ino: bigint;
        size: bigint;
      };
      try {
        st = (await lstat(absolutePath, { bigint: true })) as typeof st;
      } catch (error) {
        return [
          errorCode(error) === "ENOENT"
            ? {
                code: SOURCE_MISSING,
                severity: "error",
                path: entry.path,
                message: `Registered source is missing: ${entry.path}`,
              }
            : readFailed(entry.path),
        ];
      }
      if (st.isSymbolicLink() || !st.isFile()) return [readFailed(entry.path)];

      const cached = rawHashCache.get(absolutePath);
      let actual: string;
      if (
        cached !== undefined &&
        cached.dev === st.dev &&
        cached.ino === st.ino &&
        cached.size === st.size &&
        cached.mtimeNs === st.mtimeNs &&
        cached.ctimeNs === st.ctimeNs &&
        nowNs - st.mtimeNs > RACY_NS &&
        nowNs - st.ctimeNs > RACY_NS
      ) {
        actual = cached.sha256;
      } else {
        try {
          const buf = await readFile(absolutePath);
          actual = createHash("sha256").update(buf).digest("hex");
          if (rawHashCache.size > 4096) rawHashCache.clear();
          rawHashCache.set(absolutePath, {
            dev: st.dev,
            ino: st.ino,
            size: st.size,
            mtimeNs: st.mtimeNs,
            ctimeNs: st.ctimeNs,
            sha256: actual,
          });
        } catch {
          return [readFailed(entry.path)];
        }
      }

      return actual === entry.sha256
        ? []
        : [
            {
              code: SOURCE_HASH_DRIFT,
              severity: "error",
              path: entry.path,
              message: `Registered source hash changed: ${entry.path}`,
            },
          ];
    }),
  );
  return nested.flat();
}

async function lintUnregisteredRawSources(
  workspaceRoot: string,
  rawSourcesPath: string,
  entries: SourceManifestEntry[],
): Promise<LintIssue[]> {
  const registered = new Set(entries.map((e) => e.path));
  let resolvedRoot: string;
  let dirEntries: import("node:fs").Dirent<string>[];
  try {
    resolvedRoot = (await safeResolveWorkspacePath(workspaceRoot, rawSourcesPath)).workspaceRoot;
    const rawRoot = path.join(resolvedRoot, rawSourcesPath);
    dirEntries = await readdir(rawRoot, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    return [readFailed(rawSourcesPath)];
  }
  const out: LintIssue[] = [];
  for (const d of dirEntries) {
    if (!d.isFile()) continue;
    const wsPath = toPosixRelativePath(resolvedRoot, path.join(d.parentPath, d.name));
    if (
      registered.has(wsPath) ||
      wsPath === "raw/sources/README.md" ||
      wsPath.endsWith("/.gitkeep")
    )
      continue;
    out.push({
      code: "UNREGISTERED_RAW_SOURCE",
      severity: "warning",
      path: wsPath,
      message: `Raw source file is not registered in the manifest: ${wsPath}`,
    });
  }
  return out;
}

const readFailed = (wsPath: string): LintIssue => ({
  code: WORKSPACE_READ_FAILED,
  severity: "error",
  path: wsPath,
  message: `Workspace data could not be read: ${wsPath}`,
});

function lintSourceLineage(
  dangling: ReconciliationEdge[],
  entries: SourceManifestEntry[],
): LintIssue[] {
  const paths = new Map(entries.map((e) => [e.id, e.path]));
  return dangling.map((edge) => ({
    code: SOURCE_LINEAGE_SUSPECTED,
    severity: "warning",
    path: paths.get(edge.revisionSourceId) as string,
    message: `Source ${edge.revisionSourceId} may revise ${edge.priorSourceId}; both were registered as ${edge.original}.`,
  }));
}

function lintMarkdownFile(file: OkfMarkdownFile): LintIssue[] {
  const issues: LintIssue[] = [];
  const { view } = analyzeOkfFile(file);
  if (file.isReserved && view.type !== undefined) {
    issues.push({
      code: RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
      severity: "error",
      path: file.workspacePath,
      message: `${file.bundlePath} is reserved and must not define concept frontmatter.`,
    });
  }
  if (!file.frontmatter.ok && file.frontmatter.hasFrontmatter) {
    issues.push({
      code: OKF_INVALID_FRONTMATTER,
      severity: "error",
      path: file.workspacePath,
      message: file.frontmatter.message,
    });
  }
  if (!file.isReserved) {
    if (!file.frontmatter.ok && !file.frontmatter.hasFrontmatter) {
      issues.push({
        code: OKF_MISSING_FRONTMATTER,
        severity: "error",
        path: file.workspacePath,
        message: `${file.bundlePath} is missing YAML frontmatter.`,
      });
    }
    if (file.frontmatter.ok && view.type === undefined) {
      issues.push({
        code: OKF_MISSING_TYPE,
        severity: "error",
        path: file.workspacePath,
        message: `${file.bundlePath} is missing a non-empty type field.`,
      });
    }
  }
  return issues;
}

function lintWikiWarnings(files: OkfMarkdownFile[]): LintIssue[] {
  const existingIds = new Set(files.map((f) => f.conceptId));
  const indexed = new Set<string>();
  const broken: LintIssue[] = [];

  for (const file of files) {
    const analyzed = analyzeOkfFile(file);
    const isIndex = path.posix.basename(file.bundlePath) === "index.md";
    for (const link of analyzed.bodyLinks) {
      const targetId = resolveOkfLinkTarget(link.target, file.bundlePath);
      if (targetId === undefined) continue;
      if (isIndex) indexed.add(targetId);
      if (!existingIds.has(targetId)) {
        broken.push({
          code: BROKEN_LINK,
          severity: "warning",
          path: file.workspacePath,
          line: analyzed.bodyStartLine + link.line - 1,
          message: `Markdown link target does not exist: ${link.target}`,
        });
      }
    }
  }

  const missingIndex: LintIssue[] = [];
  for (const file of files) {
    if (!file.isReserved && !indexed.has(file.conceptId)) {
      missingIndex.push({
        code: MISSING_INDEX_ENTRY,
        severity: "warning",
        path: file.workspacePath,
        message: `Concept is not linked from a root or directory index: ${file.workspacePath}`,
      });
    }
  }
  return [...broken, ...missingIndex];
}
