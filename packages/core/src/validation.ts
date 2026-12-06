import { createHash } from "node:crypto";
import { access, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { OkfConcept, OkfMarkdownFile, WorkspaceConfig } from "./okf.js";
import * as okf from "./okf.js";
import type {
  ReconciliationEdge,
  ReconciliationLedgerIssue,
  SourceManifestEntry,
  SourceManifestIssue,
} from "./sources.js";
import * as src from "./sources.js";

export const REFERENCE_SOURCE_MISSING = "REFERENCE_SOURCE_MISSING" as const;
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
export const WORKSPACE_NOT_FOUND = "WORKSPACE_NOT_FOUND" as const;

export type ReferenceSourceLink = { sourceId: string; referencePath: string };
type ErrorIssue = {
  code: string;
  severity: "error";
  message: string;
  path: string;
  line?: number;
};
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

const errIssue = (code: string, p: string, message: string, line?: number): ErrorIssue => ({
  code,
  severity: "error",
  path: p,
  message,
  ...(line === undefined ? {} : { line }),
});
const warnIssue = (code: string, p: string, message: string, line?: number): LintIssue => ({
  code,
  severity: "warning",
  path: p,
  message,
  ...(line === undefined ? {} : { line }),
});
const readFailed = (wsPath: string): LintIssue =>
  errIssue(WORKSPACE_READ_FAILED, wsPath, `Workspace data could not be read: ${wsPath}`);

export async function readWorkspaceSnapshot(workspaceRootInput: string) {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfgRes = await okf.readWorkspaceConfig(workspaceRoot);
  if (!cfgRes.ok) {
    return {
      workspaceRoot,
      config: undefined as WorkspaceConfig | undefined,
      bundleRoot: cfgRes.bundleRoot as string | undefined,
      files: [] as OkfMarkdownFile[],
      concepts: [] as OkfConcept[],
      conceptCount: 0,
      referencePathsBySource: new Map() as ReadonlyMap<string, string[]>,
      referenceLinks: [] as ReferenceSourceLink[],
      referenceIssues: [] as ErrorIssue[],
      manifestEntries: [] as SourceManifestEntry[],
      manifestIssues: [] as SourceManifestIssue[],
      ledgerIssues: [] as ReconciliationLedgerIssue[],
      issues: cfgRes.issues.map((i): ErrorIssue => ({ ...i, severity: "error" })),
      dangling: [] as ReconciliationEdge[],
    };
  }

  const config = cfgRes.config;
  let ledgerPath = config.paths.manifest;
  try {
    ledgerPath = src.reconciliationLedgerPath(config);
  } catch {
    // captured in ledgerRead
  }

  const [scanRead, manifestRead, ledgerRead] = await Promise.all([
    tryRead(
      () => okf.scanConcepts(workspaceRoot, config),
      config.okf.bundle_root,
      okf.SCAN_FAILED,
      "Could not scan OKF wiki.",
    ),
    tryRead(
      () => src.readSourceManifest(workspaceRoot, config),
      config.paths.manifest,
      src.MANIFEST_INVALID,
      "Could not read source manifest.",
    ),
    tryRead(
      () => src.readReconciliationLedger(workspaceRoot, config),
      ledgerPath,
      src.RECONCILIATION_LEDGER_INVALID,
      "Could not read reconciliation ledger.",
      (e) => {
        const c = okf.errorCode(e);
        return c?.startsWith("RECONCILIATION_") ? c : src.RECONCILIATION_LEDGER_INVALID;
      },
    ),
  ]);

  const scan = scanRead.ok ? scanRead.value : undefined;
  const manifest = manifestRead.ok ? manifestRead.value : { entries: [], issues: [] };
  const ledger = ledgerRead.ok ? ledgerRead.value : { entries: [], issues: [] };
  const referenceLinks: ReferenceSourceLink[] = [];
  const referenceIssues: ErrorIssue[] = [];
  const referencePathsBySource = new Map<string, string[]>();

  if (scan && manifestRead.ok && manifest.issues.length === 0) {
    const known = new Set(manifest.entries.map((e) => e.id));
    for (const file of scan.files) {
      if (file.isReserved || !file.bundlePath.startsWith("references/") || !file.frontmatter.ok)
        continue;
      const sourceId = okf.frontmatterSingleSourceId(file.frontmatter.data);
      if (!sourceId) continue;
      referenceLinks.push({ sourceId, referencePath: file.workspacePath });
      const list = referencePathsBySource.get(sourceId);
      if (list) list.push(file.workspacePath);
      else referencePathsBySource.set(sourceId, [file.workspacePath]);
      if (!known.has(sourceId)) {
        const msg = `Reference document points to an unregistered source id: ${sourceId}`;
        referenceIssues.push(errIssue(REFERENCE_SOURCE_MISSING, file.workspacePath, msg));
      }
    }
  }

  const canReconcile =
    manifestRead.ok && manifest.issues.length === 0 && ledgerRead.ok && ledger.issues.length === 0;
  return {
    workspaceRoot,
    config: config as WorkspaceConfig | undefined,
    bundleRoot: config.okf.bundle_root as string | undefined,
    files: scan?.files ?? [],
    concepts: scan?.concepts ?? [],
    conceptCount: scan?.concepts.length ?? 0,
    referencePathsBySource: referencePathsBySource as ReadonlyMap<string, string[]>,
    referenceLinks,
    referenceIssues,
    manifestEntries: manifest.entries,
    manifestIssues: manifest.issues,
    ledgerIssues: ledger.issues,
    issues: [scanRead, manifestRead, ledgerRead].flatMap((r) => (r.ok ? [] : [r.issue])),
    dangling: canReconcile ? src.danglingReconciliations(manifest.entries, ledger.entries) : [],
  };
}
export type WorkspaceSnapshot = Awaited<ReturnType<typeof readWorkspaceSnapshot>>;

export function assertSnapshotScannable(snapshot: WorkspaceSnapshot): void {
  const issue = snapshot.issues.find((i) => i.code === okf.SCAN_FAILED);
  if (issue) throw new okf.ConceptScanError(issue.message, { wikiRoot: snapshot.bundleRoot });
}

export function assertSnapshotReadable(snapshot: WorkspaceSnapshot): void {
  if (!snapshot.config) {
    throw new okf.WorkspaceConfigError(
      snapshot.issues
        .filter((i) => i.code === okf.CONFIG_INVALID)
        .map((i) => ({ code: okf.CONFIG_INVALID, path: i.path, message: i.message })),
    );
  }
  assertSnapshotScannable(snapshot);
}

async function tryRead<T>(
  fn: () => Promise<T>,
  p: string,
  defaultCode: string,
  fallback: string,
  mapCode?: (err: unknown) => string,
): Promise<{ ok: true; value: T } | { ok: false; issue: ErrorIssue }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    const code = mapCode ? mapCode(e) : defaultCode;
    return { ok: false, issue: errIssue(code, p, e instanceof Error ? e.message : fallback) };
  }
}

const rawHashCache = new Map<string, { key: string; sha256: string }>();

export const lintWorkspace = async (workspaceRoot: string): Promise<LintResult> =>
  lintWorkspaceFromSnapshot(await readWorkspaceSnapshot(workspaceRoot));

export async function lintWorkspaceFromSnapshot(snapshot: WorkspaceSnapshot): Promise<LintResult> {
  if (!snapshot.config) return { ok: false, issues: snapshot.issues };
  const manifestReadable = !snapshot.issues.some((i) => i.code === src.MANIFEST_INVALID);
  const pathsById = new Map(snapshot.manifestEntries.map((e) => [e.id, e.path]));
  const sourceIssues =
    manifestReadable && snapshot.manifestIssues.length === 0
      ? [
          ...(await lintRegisteredSources(snapshot.workspaceRoot, snapshot.manifestEntries)),
          ...snapshot.dangling.map((edge) =>
            warnIssue(
              SOURCE_LINEAGE_SUSPECTED,
              pathsById.get(edge.revisionSourceId) as string,
              `Source ${edge.revisionSourceId} may revise ${edge.priorSourceId}; both were registered as ${edge.original}.`,
            ),
          ),
          ...snapshot.referenceIssues.filter((i) => i.code === REFERENCE_SOURCE_MISSING),
          ...(await lintUnregisteredRawSources(
            snapshot.workspaceRoot,
            snapshot.config.paths.raw_sources,
            snapshot.manifestEntries,
          )),
        ]
      : [];

  const toErr = (i: { code: string; message: string; path: string; line: number }): ErrorIssue =>
    errIssue(i.code, i.path, i.message, i.line);
  const issues = [
    ...snapshot.files.flatMap(lintMarkdownFile),
    ...lintWikiWarnings(snapshot.files),
    ...snapshot.issues,
    ...snapshot.ledgerIssues.map(toErr),
    ...snapshot.manifestIssues.map(toErr),
    ...sourceIssues,
  ];
  return { ok: issues.every((i) => i.severity !== "error"), issues };
}

async function lintRegisteredSources(
  workspaceRoot: string,
  entries: SourceManifestEntry[],
): Promise<LintIssue[]> {
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  let diskCachePromise: ReturnType<typeof okf.workspaceDiskCache.load> | undefined;
  const getDiskCache = () => {
    if (diskCachePromise === undefined)
      diskCachePromise = okf.workspaceDiskCache.load(workspaceRoot);
    return diskCachePromise;
  };
  let diskDirty = false;
  const nested = await Promise.all(
    entries.map(async (entry): Promise<LintIssue[]> => {
      let abs: string;
      let lexicalAbs: string;
      try {
        const res = await okf.safeResolveWorkspacePath(workspaceRoot, entry.path);
        abs = res.absolutePath;
        lexicalAbs = path.join(res.workspaceRoot, entry.path);
      } catch {
        return [readFailed(entry.path)];
      }
      if (abs !== lexicalAbs) return [readFailed(entry.path)];
      let st: import("node:fs").BigIntStats;
      try {
        st = await lstat(abs, { bigint: true });
      } catch (e) {
        const msg = `Registered source is missing: ${entry.path}`;
        return [
          okf.errorCode(e) === "ENOENT"
            ? errIssue(SOURCE_MISSING, entry.path, msg)
            : readFailed(entry.path),
        ];
      }
      if (st.isSymbolicLink() || !st.isFile()) return [readFailed(entry.path)];

      const statKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      const racySafe = okf.workspaceDiskCache.isRacySafe(nowNs, st);
      let actual: string | undefined;
      if (racySafe) {
        const cached = rawHashCache.get(abs);
        if (cached?.key === statKey) {
          actual = cached.sha256;
        } else {
          const disk = await getDiskCache();
          const diskEntry = disk?.data.rawHashes[entry.path];
          if (
            diskEntry &&
            typeof diskEntry.key === "string" &&
            typeof diskEntry.sha256 === "string" &&
            diskEntry.key === statKey
          ) {
            actual = diskEntry.sha256;
            if (rawHashCache.size > 4096) rawHashCache.clear();
            rawHashCache.set(abs, { key: statKey, sha256: actual });
          }
        }
      }
      if (actual === undefined) {
        try {
          actual = createHash("sha256")
            .update(await readFile(abs))
            .digest("hex");
          const disk = await getDiskCache();
          if (racySafe) {
            if (rawHashCache.size > 4096) rawHashCache.clear();
            rawHashCache.set(abs, { key: statKey, sha256: actual });
            if (disk) {
              if (Object.keys(disk.data.rawHashes).length > 4096) disk.data.rawHashes = {};
              disk.data.rawHashes[entry.path] = { key: statKey, sha256: actual };
              diskDirty = true;
            }
          } else {
            rawHashCache.delete(abs);
            if (disk && entry.path in disk.data.rawHashes) {
              delete disk.data.rawHashes[entry.path];
              diskDirty = true;
            }
          }
        } catch {
          return [readFailed(entry.path)];
        }
      }
      const msg = `Registered source hash changed: ${entry.path}`;
      return actual === entry.sha256 ? [] : [errIssue(SOURCE_HASH_DRIFT, entry.path, msg)];
    }),
  );
  if (diskDirty && diskCachePromise !== undefined) {
    const disk = await diskCachePromise;
    if (disk) await okf.workspaceDiskCache.save(disk.cachePath, disk.data);
  }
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
    resolvedRoot = (await okf.safeResolveWorkspacePath(workspaceRoot, rawSourcesPath))
      .workspaceRoot;
    dirEntries = await readdir(path.join(resolvedRoot, rawSourcesPath), {
      recursive: true,
      withFileTypes: true,
    });
  } catch (e) {
    return okf.errorCode(e) === "ENOENT" ? [] : [readFailed(rawSourcesPath)];
  }
  return dirEntries.flatMap((d): LintIssue[] => {
    if (!d.isFile()) return [];
    const wsPath = okf.toPosixRelativePath(resolvedRoot, path.join(d.parentPath, d.name));
    if (
      registered.has(wsPath) ||
      wsPath === "raw/sources/README.md" ||
      wsPath.endsWith("/.gitkeep")
    )
      return [];
    const msg = `Raw source file is not registered in the manifest: ${wsPath}`;
    return [warnIssue("UNREGISTERED_RAW_SOURCE", wsPath, msg)];
  });
}

function lintMarkdownFile(file: OkfMarkdownFile): LintIssue[] {
  const issues: LintIssue[] = [];
  const { view } = okf.analyzeOkfFile(file);
  const p = file.workspacePath;
  if (file.isReserved && view.type !== undefined) {
    const msg = `${file.bundlePath} is reserved and must not define concept frontmatter.`;
    issues.push(errIssue(RESERVED_FILE_HAS_CONCEPT_FRONTMATTER, p, msg));
  }
  if (!file.frontmatter.ok && file.frontmatter.hasFrontmatter)
    issues.push(errIssue(OKF_INVALID_FRONTMATTER, p, file.frontmatter.message));
  if (!file.isReserved) {
    if (!file.frontmatter.ok && !file.frontmatter.hasFrontmatter)
      issues.push(
        errIssue(OKF_MISSING_FRONTMATTER, p, `${file.bundlePath} is missing YAML frontmatter.`),
      );
    if (file.frontmatter.ok && view.type === undefined)
      issues.push(
        errIssue(OKF_MISSING_TYPE, p, `${file.bundlePath} is missing a non-empty type field.`),
      );
  }
  return issues;
}

function lintWikiWarnings(files: OkfMarkdownFile[]): LintIssue[] {
  const existing = new Set(files.map((f) => f.conceptId));
  const indexed = new Set<string>();
  const broken: LintIssue[] = [];
  for (const file of files) {
    const analyzed = okf.analyzeOkfFile(file);
    const isIndex = path.posix.basename(file.bundlePath) === "index.md";
    for (const link of analyzed.bodyLinks) {
      const targetId = okf.resolveOkfLinkTarget(link.target, file.bundlePath);
      if (!targetId) continue;
      if (isIndex) indexed.add(targetId);
      if (!existing.has(targetId)) {
        const msg = `Markdown link target does not exist: ${link.target}`;
        broken.push(
          warnIssue(BROKEN_LINK, file.workspacePath, msg, analyzed.bodyStartLine + link.line - 1),
        );
      }
    }
  }
  const missing = files
    .filter((f) => !f.isReserved && !indexed.has(f.conceptId))
    .map((f) =>
      warnIssue(
        MISSING_INDEX_ENTRY,
        f.workspacePath,
        `Concept is not linked from a root or directory index: ${f.workspacePath}`,
      ),
    );
  return [...broken, ...missing];
}

export type CheckStatus = "ready" | "needs_attention" | "blocked";
export type HarnessPriority = "high" | "medium" | "low";
export type CheckCurrency = ReturnType<typeof checkCurrencyFromSnapshot>;
export type CheckResult = ReturnType<typeof checkLintResult>;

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
  src.RECONCILIATION_LEDGER_INVALID,
]);

export async function runCheckPipeline(
  snapshot: WorkspaceSnapshot,
): Promise<{ lint: LintResult; check: CheckResult }> {
  const lint = await lintWorkspaceFromSnapshot(snapshot);
  return { lint, check: checkLintResult(lint, checkCurrencyFromSnapshot(snapshot, lint)) };
}
export const checkWorkspace = async (workspaceRoot: string): Promise<CheckResult> =>
  (await runCheckPipeline(await readWorkspaceSnapshot(workspaceRoot))).check;

export function checkLintResult(lint: LintResult, currency: CheckCurrency) {
  const okfFindings: LintIssue[] = [];
  const findings: Record<HarnessPriority, LintIssue[]> = { high: [], medium: [], low: [] };
  for (const issue of lint.issues) {
    if (OKF_CODES.has(issue.code)) okfFindings.push(issue);
    else if (issue.code === BROKEN_LINK) findings.low.push(issue);
    else if (issue.code.startsWith("MANIFEST_") || HIGH_CODES.has(issue.code))
      findings.high.push(issue);
    else findings.medium.push(issue);
  }
  const harnessOk =
    findings.high.length === 0 && findings.medium.length === 0 && findings.low.length === 0;
  const status: CheckStatus =
    okfFindings.length > 0 ? "blocked" : harnessOk ? "ready" : "needs_attention";
  return {
    status,
    okfVersion: "0.1" as const,
    currency,
    okfConformance: { ok: okfFindings.length === 0, findings: okfFindings },
    harnessLint: { ok: harnessOk, findings },
  };
}

export function checkCurrencyFromSnapshot(snapshot: WorkspaceSnapshot, lint: LintResult) {
  const promotedSources = snapshot.referencePathsBySource.size;
  const diagnostics = lint.issues.filter((i) => i.severity === "error");
  type DanglingItem = ReconciliationEdge & { promotedBy: string[] };
  if (diagnostics.length > 0)
    return { sealed: false, promotedSources, dangling: [] as DanglingItem[], diagnostics };
  const dangling: DanglingItem[] = snapshot.dangling.flatMap((edge) => {
    const promotedBy = [
      ...(snapshot.referencePathsBySource.get(edge.priorSourceId) ?? []),
      ...(snapshot.referencePathsBySource.get(edge.revisionSourceId) ?? []),
    ];
    return promotedBy.length === 0 ? [] : [{ ...edge, promotedBy: [...new Set(promotedBy)] }];
  });
  return { sealed: dangling.length === 0, promotedSources, dangling, diagnostics };
}

export type WorkspaceWarning = { code: string; message: string };
export type InitWorkspaceOptions = {
  workspaceRoot: string;
  name: string;
  now?: Date;
  dryRun?: boolean;
};
export type WorkspacePlanFile = { path: string; contents: string };
export type WorkspacePlan = ReturnType<typeof createWorkspacePlan>;
export type InitWorkspaceResult = Awaited<ReturnType<typeof initWorkspace>>;
export type WorkspaceStatus = {
  workspaceRoot: string;
  initialized: boolean;
  name?: string;
  wikiFiles: number;
  concepts: number;
  inbox: src.InboxFileEntry[];
  lint: LintResult;
  check: CheckResult;
  warnings: WorkspaceWarning[];
};

export class WorkspaceResolutionError extends Error {
  readonly code = WORKSPACE_NOT_FOUND;
  constructor(
    message: string,
    readonly startDir: string,
  ) {
    super(message);
    this.name = "WorkspaceResolutionError";
  }
}

export class WorkspaceInitError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "WorkspaceInitError";
  }
}

const GITKEEP_DIRS = ".agents/skills .claude/skills .codex .okfh/cache .okfh/reports".split(" ");
const WORKSPACE_DIRS = [
  ...GITKEEP_DIRS,
  ..."raw/assets raw/inbox raw/sources wiki/decisions wiki/entities wiki/projects wiki/questions wiki/references wiki/topics".split(
    " ",
  ),
];
const WIKI_SECTIONS: ReadonlyArray<[string, string]> = [
  ["decisions", "Decisions"],
  ["entities", "Entities"],
  ["projects", "Projects"],
  ["questions", "Questions"],
  ["references", "References"],
  ["topics", "Topics"],
];

export async function initWorkspace(options: InitWorkspaceOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const plan = createWorkspacePlan(
    options.now === undefined ? { name: options.name } : { name: options.name, now: options.now },
  );
  await assertInitializable(workspaceRoot);
  const files = plan.files.map((f) => f.path);
  if (options.dryRun === true) {
    return {
      workspaceRoot,
      name: plan.name,
      dryRun: true as boolean,
      files,
      directories: plan.directories,
      lint: { ok: true, issues: [] } as LintResult,
      warnings: plan.warnings,
    };
  }
  await mkdir(workspaceRoot, { recursive: true });
  await Promise.all(
    plan.directories.map((d) => mkdir(path.join(workspaceRoot, d), { recursive: true })),
  );
  await Promise.all(
    plan.files.map(async (f) => {
      const target = path.join(workspaceRoot, f.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, f.contents, "utf8");
    }),
  );
  return {
    workspaceRoot,
    name: plan.name,
    dryRun: false as boolean,
    files,
    directories: plan.directories,
    lint: await lintWorkspace(workspaceRoot),
    warnings: plan.warnings,
  };
}

export async function readWorkspaceStatusFromSnapshot(
  snapshot: WorkspaceSnapshot,
): Promise<WorkspaceStatus> {
  const { workspaceRoot } = snapshot;
  const { lint, check } = await runCheckPipeline(snapshot);
  const warnings: WorkspaceWarning[] = [];
  if (!snapshot.config) {
    const initialized = await lstat(path.join(workspaceRoot, "okfh.config.yaml")).then(
      () => true,
      (e) => okf.errorCode(e) !== "ENOENT" && okf.errorCode(e) !== "ENOTDIR",
    );
    return {
      workspaceRoot,
      initialized,
      wikiFiles: 0,
      concepts: 0,
      inbox: [],
      lint,
      check,
      warnings,
    };
  }
  let inbox: src.InboxFileEntry[] = [];
  try {
    inbox = await src.listInboxFiles(workspaceRoot, snapshot.config);
  } catch (e) {
    if (e instanceof okf.WorkspacePathError) {
      warnings.push({ code: e.code, message: e.message });
    } else {
      const msg = e instanceof Error ? e.message : "Could not scan workspace inbox.";
      warnings.push({ code: WORKSPACE_READ_FAILED, message: msg });
    }
  }
  return {
    workspaceRoot,
    initialized: true,
    name: snapshot.config.workspace.name,
    wikiFiles: snapshot.files.length,
    concepts: snapshot.conceptCount,
    inbox,
    lint,
    check,
    warnings,
  };
}

export async function readWorkspaceStatus(workspaceRootInput: string): Promise<WorkspaceStatus> {
  return readWorkspaceStatusFromSnapshot(await readWorkspaceSnapshot(workspaceRootInput));
}

export async function resolveWorkspaceRoot(options: {
  workspaceRoot?: string | undefined;
  startDir?: string | undefined;
}): Promise<string> {
  if (options.workspaceRoot !== undefined && options.workspaceRoot.trim().length > 0)
    return path.resolve(options.workspaceRoot);
  const startDir = path.resolve(options.startDir ?? process.cwd());
  const nearest = await findNearestWorkspaceRoot(startDir);
  if (!nearest) {
    throw new WorkspaceResolutionError(
      "Could not find okfh.config.yaml in the current directory or its parents.",
      startDir,
    );
  }
  return nearest;
}

async function findNearestWorkspaceRoot(startDir: string): Promise<string | undefined> {
  for (let cur = startDir; ; ) {
    try {
      await access(path.join(cur, "okfh.config.yaml"));
      return cur;
    } catch (e) {
      if (okf.errorCode(e) !== "ENOENT") throw e;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

async function assertInitializable(workspaceRoot: string): Promise<void> {
  const parentWs = await findNearestWorkspaceRoot(path.dirname(workspaceRoot));
  if (parentWs) {
    throw new WorkspaceInitError(
      `Cannot initialize a workspace inside existing OKF Harness workspace: ${parentWs}.`,
      "INIT_NESTED_WORKSPACE",
    );
  }
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory())
      throw new WorkspaceInitError(
        "Workspace path exists and is not a directory.",
        "INIT_NOT_DIRECTORY",
      );
    if ((await readdir(workspaceRoot)).length > 0)
      throw new WorkspaceInitError("Workspace path exists and is not empty.", "INIT_NOT_EMPTY");
  } catch (e) {
    if (okf.errorCode(e) !== "ENOENT") throw e;
  }
}

export function createWorkspacePlan(options: { name: string; now?: Date }) {
  const createdAt = (options.now ?? new Date()).toISOString();
  const config: WorkspaceConfig = {
    version: "0.1",
    workspace: { name: options.name, created_at: createdAt },
    runtime: { version: okf.harnessRuntimeVersion },
    okf: { bundle_root: "wiki", profile: "okf-harness-default" },
    paths: {
      raw_inbox: "raw/inbox",
      raw_sources: "raw/sources",
      wiki_root: "wiki",
      manifest: ".okfh/manifest.jsonl",
    },
    safety: { max_files_changed_per_ingest: 20 },
  };
  const entries: Array<[string, string]> = [
    ["README.md", `# ${options.name}\n\nThis is an OKF Harness workspace.\n`],
    [
      "AGENTS.md",
      "# OKF Harness workspace\n\nPlaceholder. Install agent guidance with okfh init or okfh agent.\n",
    ],
    ["CLAUDE.md", "@AGENTS.md\n"],
    ...GITKEEP_DIRS.map((d): [string, string] => [`${d}/.gitkeep`, ""]),
    [
      ".gitignore",
      "# OKF Harness generated caches\n.okfh/cache/\n.okfh/recovery/\n.okfh/*.sqlite\n.okfh/backlinks.json\n.okfh/reports/graph.html\n.okfh/reports/*.tmp\n\n# OS\n.DS_Store\n\n# Secrets\n.env\n.env.*\n!.env.example\n",
    ],
    [".okfh/manifest.jsonl", ""],
    ["okfh.config.yaml", stringifyYaml(config)],
    ["raw/assets/README.md", "# Assets\n\nStore local assets referenced by wiki pages here.\n"],
    [
      "raw/inbox/README.md",
      "# Inbox\n\nDrop unregistered source material here before adding it to OKF Harness.\n",
    ],
    [
      "raw/sources/README.md",
      "# Sources\n\nRegistered raw sources live here and should not be edited in place.\n",
    ],
    [
      "wiki/index.md",
      `# ${options.name} Wiki\n\n## Concepts\n\n- [Topics](/topics/index.md)\n- [References](/references/index.md)\n`,
    ],
    ...WIKI_SECTIONS.map(([dir, label]): [string, string] => [
      `wiki/${dir}/index.md`,
      `# ${label}\n\nNo entries yet.\n`,
    ]),
  ];
  return {
    name: options.name,
    createdAt,
    directories: [...WORKSPACE_DIRS],
    files: entries.map(
      ([p, contents]): WorkspacePlanFile => ({
        path: okf.toPosixRelativePath(".", p),
        contents,
      }),
    ),
    warnings: [] as WorkspaceWarning[],
  };
}
