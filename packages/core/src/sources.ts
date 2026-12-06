import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { access, appendFile, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceConfig } from "./okf.js";
import * as okf from "./okf.js";

export const MANIFEST_INVALID = "MANIFEST_INVALID" as const;
export const SOURCE_ADD_BUSY = "SOURCE_ADD_BUSY" as const;
export const SOURCE_REGISTRATION_FAILED = "SOURCE_REGISTRATION_FAILED" as const;
const SOURCE_INPUT_NOT_FOUND = "SOURCE_INPUT_NOT_FOUND" as const;
export const SOURCE_INPUT_UNSUPPORTED = "SOURCE_INPUT_UNSUPPORTED" as const;
export const SOURCE_NOT_REGISTERED = "SOURCE_NOT_REGISTERED" as const;
export const RECONCILIATION_EDGE_UNKNOWN = "RECONCILIATION_EDGE_UNKNOWN" as const;
export const RECONCILIATION_LEDGER_INVALID = "RECONCILIATION_LEDGER_INVALID" as const;
export const RECONCILIATION_LEDGER_PATH_UNSAFE = "RECONCILIATION_LEDGER_PATH_UNSAFE" as const;
export const RECONCILIATION_NOTE_REQUIRED = "RECONCILIATION_NOTE_REQUIRED" as const;

const SOURCE_ID_RE = /^src_\d{8}_(?!0+$)\d{4,}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export type SourceKind = "file" | "url";
type JsonlRow =
  | { ok: true; line: number; value: unknown }
  | { ok: false; line: number; message: string };
export type SourceManifestEntry = {
  id: string;
  kind: SourceKind;
  original: string;
  path: string;
  sha256: string;
  added_at: string;
  mime?: string;
  title?: string;
  reference_concept?: string;
  notes?: string;
};
export type SourceManifestIssue = {
  code: typeof MANIFEST_INVALID;
  message: string;
  path: string;
  line: number;
};
export type SourceManifestReadResult = {
  entries: SourceManifestEntry[];
  issues: SourceManifestIssue[];
};
export type AddSourceOptions = {
  workspaceRoot: string;
  input: string;
  dryRun?: boolean;
  now?: Date;
};
export type SourceAddResult = {
  workspaceRoot: string;
  input: string;
  action: "registered" | "reused" | "planned";
  dryRun: boolean;
  source: SourceManifestEntry;
};
export type ListSourcesOptions = { workspaceRoot: string };
export type ListSourcesResult = { workspaceRoot: string; sources: SourceManifestEntry[] };

export class SourceManagementError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly workspaceRoot?: string,
  ) {
    super(message);
    this.name = "SourceManagementError";
  }
}
const srcErr = (code: string, msg: string, ws?: string) => new SourceManagementError(msg, code, ws);
export const isSourceId = (v: string): boolean => SOURCE_ID_RE.test(v);

async function readJsonlRows(absolutePath: string): Promise<JsonlRow[]> {
  const rows: JsonlRow[] = [];
  const lines = (await readFile(absolutePath, "utf8")).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim().length === 0) continue;
    try {
      rows.push({ ok: true, line: i + 1, value: JSON.parse(line) });
    } catch (e) {
      const message = e instanceof Error ? e.message : "Invalid JSON row.";
      rows.push({ ok: false, line: i + 1, message });
    }
  }
  return rows;
}

export const safeSlug = (input: string): string =>
  input
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80)
    .replace(/-+$/g, "");

const titleFromFilename = (filename: string): string => {
  const ext = path.extname(filename);
  const stem = ext.length > 0 ? filename.slice(0, -ext.length) : filename;
  return stem.trim().length > 0 ? stem : filename;
};
const titleFromUrl = (url: URL): string =>
  url.pathname.split("/").filter(Boolean).at(-1) || url.hostname;

export function parseHttpUrl(input: string): URL | undefined {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
};

export async function addSource(options: AddSourceOptions): Promise<SourceAddResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  const release = options.dryRun === true ? undefined : await acquireLock(workspaceRoot, config);
  try {
    const manifest = await readSourceManifest(workspaceRoot, config);
    if (manifest.issues.length > 0)
      throw srcErr(MANIFEST_INVALID, "Source manifest contains invalid rows.");
    const now = options.now ?? new Date();
    const dryRun = options.dryRun === true;
    const url = parseHttpUrl(options.input);

    if (url !== undefined) {
      const original = url.href;
      const existing = manifest.entries.find((e) => e.kind === "url" && e.original === original);
      if (existing)
        return { workspaceRoot, input: options.input, action: "reused", dryRun, source: existing };
      const contents = `# URL Source\n\nURL: ${original}\nRegistered at: ${now.toISOString()}\n`;
      const slugBase = url.pathname.split("/").filter(Boolean).join("-");
      const nameHint = slugBase.length > 0 ? `${url.hostname}-${slugBase}` : url.hostname;
      const rawPath = await nextRawSourcePath(
        workspaceRoot,
        config,
        now,
        nameHint,
        ".url.md",
        manifest.entries,
      );
      return await commitSource(workspaceRoot, config, options.input, dryRun, contents, {
        id: nextSourceId(manifest.entries, now),
        kind: "url",
        original,
        path: rawPath,
        sha256: createHash("sha256").update(contents).digest("hex"),
        added_at: now.toISOString(),
        mime: "text/markdown",
        title: titleFromUrl(url),
      });
    }

    const sourcePath = path.resolve(options.input);
    const st: Stats = await stat(sourcePath).catch((e) => {
      if (okf.errorCode(e) === "ENOENT")
        throw srcErr(
          SOURCE_INPUT_NOT_FOUND,
          `Source file does not exist: ${options.input}`,
          workspaceRoot,
        );
      throw e;
    });
    if (!st.isFile()) {
      throw srcErr(
        SOURCE_INPUT_UNSUPPORTED,
        "Source add supports ordinary files and URLs only.",
        workspaceRoot,
      );
    }
    const contents = await readFile(sourcePath);
    const sha256 = createHash("sha256").update(contents).digest("hex");
    const existing = manifest.entries.find((e) => e.kind === "file" && e.sha256 === sha256);
    if (existing)
      return { workspaceRoot, input: options.input, action: "reused", dryRun, source: existing };
    const original = path.basename(sourcePath);
    const ext = path.extname(original);
    return await commitSource(workspaceRoot, config, options.input, dryRun, contents, {
      id: nextSourceId(manifest.entries, now),
      kind: "file",
      original,
      path: await nextRawSourcePath(workspaceRoot, config, now, original, ext, manifest.entries),
      sha256,
      added_at: now.toISOString(),
      mime: MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream",
      title: titleFromFilename(original),
    });
  } finally {
    await release?.();
  }
}

async function commitSource(
  workspaceRoot: string,
  config: WorkspaceConfig,
  input: string,
  dryRun: boolean,
  contents: Buffer | string,
  entry: SourceManifestEntry,
): Promise<SourceAddResult> {
  if (dryRun) return { workspaceRoot, input, action: "planned", dryRun: true, source: entry };
  const { absolutePath: rawAbs } = await okf.safeResolveWorkspacePath(workspaceRoot, entry.path);
  await mkdir(path.dirname(rawAbs), { recursive: true });
  await writeFile(rawAbs, contents, { flag: "wx" });
  try {
    const { absolutePath: manifestPath } = await okf.safeResolveWorkspacePath(
      workspaceRoot,
      config.paths.manifest,
    );
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await appendFile(manifestPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (e) {
    await rm(rawAbs, { force: true });
    if (e instanceof okf.WorkspacePathError) throw e;
    const msg = e instanceof Error ? e.message : "Could not append source manifest entry.";
    throw srcErr(SOURCE_REGISTRATION_FAILED, msg, workspaceRoot);
  }
  return { workspaceRoot, input, action: "registered", dryRun: false, source: entry };
}

async function acquireLock(
  workspaceRoot: string,
  config: WorkspaceConfig,
): Promise<() => Promise<void>> {
  const lockRel = path.posix.join(path.posix.dirname(config.paths.manifest), "source-add.lock");
  const { absolutePath } = await okf.safeResolveWorkspacePath(workspaceRoot, lockRel);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  const payload = `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`;
  await writeFile(absolutePath, payload, { encoding: "utf8", flag: "wx" }).catch((e) => {
    if (okf.errorCode(e) === "EEXIST")
      throw srcErr(
        SOURCE_ADD_BUSY,
        "Another source add is already running for this workspace.",
        workspaceRoot,
      );
    throw e;
  });
  return () => rm(absolutePath, { force: true });
}

export async function listSources(options: ListSourcesOptions): Promise<ListSourcesResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot);
  if (manifest.issues.length > 0)
    throw srcErr(MANIFEST_INVALID, "Source manifest contains invalid rows.");
  return { workspaceRoot, sources: manifest.entries };
}

export async function readSourceManifest(
  workspaceRootInput: string,
  config?: WorkspaceConfig,
): Promise<SourceManifestReadResult> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfg = config ?? (await okf.loadWorkspaceConfig(workspaceRoot));
  const entries: SourceManifestEntry[] = [];
  const issues: SourceManifestIssue[] = [];
  const ids = new Set<string>();
  const paths = new Set<string>();
  const addIssue = (line: number, message: string) =>
    issues.push({ code: MANIFEST_INVALID, path: cfg.paths.manifest, line, message });

  for (const row of await readJsonlRows(path.join(workspaceRoot, cfg.paths.manifest))) {
    if (!row.ok) {
      addIssue(row.line, row.message);
      continue;
    }
    const parsed = parseManifestEntry(row.value, cfg);
    if (!parsed.ok) {
      addIssue(row.line, parsed.message);
      continue;
    }
    const dupId = ids.has(parsed.entry.id);
    const dupPath = paths.has(parsed.entry.path);
    ids.add(parsed.entry.id);
    paths.add(parsed.entry.path);
    if (dupId || dupPath) {
      addIssue(
        row.line,
        dupId
          ? `Manifest source id must be unique: ${parsed.entry.id}`
          : `Manifest source path must be unique: ${parsed.entry.path}`,
      );
      continue;
    }
    entries.push(parsed.entry);
  }
  return { entries, issues };
}

function parseManifestEntry(
  value: unknown,
  config: WorkspaceConfig,
): { ok: true; entry: SourceManifestEntry } | { ok: false; message: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, message: "Manifest row must be a JSON object." };
  const row = value as Record<string, unknown>;
  for (const f of "id kind original path sha256 added_at".split(" ")) {
    if (typeof row[f] !== "string" || (row[f] as string).trim().length === 0)
      return { ok: false, message: `Manifest row is missing a non-empty ${f} field.` };
  }
  if (row.kind !== "file" && row.kind !== "url")
    return { ok: false, message: "Manifest kind must be file or url." };
  if (row.kind === "url" && parseHttpUrl(String(row.original)) === undefined)
    return { ok: false, message: "Manifest url original must be a valid http or https URL." };
  if (row.status !== undefined && row.status !== "registered")
    return { ok: false, message: "Manifest status must be registered." };
  if (!isSourceId(String(row.id)))
    return { ok: false, message: "Manifest source id must match src_YYYYMMDD_NNNN." };
  if (!SHA256_RE.test(String(row.sha256)))
    return { ok: false, message: "Manifest sha256 must be a lowercase hex digest." };
  if (!isSafeSubpath(String(row.path), config.paths.raw_sources, true))
    return { ok: false, message: "Manifest path must be a safe raw source relative path." };
  if (
    typeof row.reference_concept === "string" &&
    row.reference_concept.trim().length > 0 &&
    (!row.reference_concept.endsWith(".md") ||
      !isSafeSubpath(row.reference_concept, `${config.paths.wiki_root}/references`, false))
  ) {
    return {
      ok: false,
      message: "Manifest reference_concept must be a safe reference document path.",
    };
  }
  const entry: SourceManifestEntry = {
    id: String(row.id),
    kind: row.kind,
    original: String(row.original),
    path: okf.toPosixPath(String(row.path)),
    sha256: String(row.sha256),
    added_at: String(row.added_at),
  };
  for (const opt of ["mime", "title", "reference_concept", "notes"] as const) {
    if (typeof row[opt] === "string" && (row[opt] as string).trim().length > 0)
      entry[opt] = String(row[opt]);
  }
  return { ok: true, entry };
}

const isSafeSubpath = (input: string, prefix: string, allowExact: boolean): boolean =>
  !input.startsWith("/") &&
  !input.includes("\\") &&
  !input.includes("\0") &&
  input.split("/").every((s) => s.length > 0 && s !== "." && s !== "..") &&
  ((allowExact && input === prefix) || input.startsWith(`${prefix}/`));

async function nextRawSourcePath(
  workspaceRoot: string,
  config: WorkspaceConfig,
  now: Date,
  original: string,
  extInput: string,
  entries: SourceManifestEntry[],
): Promise<string> {
  const iso = now.toISOString().slice(0, 10);
  const dir = `${config.paths.raw_sources}/${iso.slice(0, 4)}/${iso.slice(5, 7)}`;
  const ext = extInput.toLowerCase();
  const stem =
    ext.length > 0 && original.toLowerCase().endsWith(ext)
      ? original.slice(0, -ext.length)
      : original;
  const slug = safeSlug(stem) || "source";
  const taken = new Set(entries.map((e) => e.path));
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${dir}/${slug}${suffix === 1 ? "" : `-${suffix}`}${ext}`;
    if (taken.has(candidate)) continue;
    try {
      await access(path.join(workspaceRoot, candidate));
    } catch (e) {
      if (okf.errorCode(e) === "ENOENT") return candidate;
      throw e;
    }
  }
}

function nextSourceId(entries: SourceManifestEntry[], now: Date): string {
  const prefix = `src_${now.toISOString().slice(0, 10).replaceAll("-", "")}_`;
  let maxSeq = 0;
  for (const e of entries) {
    if (e.id.startsWith(prefix)) {
      const n = Number(e.id.slice(prefix.length));
      if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, "0")}`;
}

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
export type ClearReconciliationResult = Awaited<ReturnType<typeof clearReconciliation>>;

export function reconciliationLedgerPath(config: WorkspaceConfig): string {
  const dir = path.posix.dirname(config.paths.manifest);
  const ledgerPath = dir === "." ? "reconciliation.jsonl" : `${dir}/reconciliation.jsonl`;
  for (const root of [config.paths.raw_sources, config.paths.raw_inbox]) {
    if (ledgerPath === root || ledgerPath.startsWith(`${root}/`)) {
      throw srcErr(
        RECONCILIATION_LEDGER_PATH_UNSAFE,
        `Reconciliation ledger would fall under immutable ${root}; move paths.manifest out of it.`,
      );
    }
  }
  return ledgerPath;
}

function suspectedRevisions(entries: SourceManifestEntry[]): ReconciliationEdge[] {
  const byOriginal = new Map<string, SourceManifestEntry[]>();
  for (const e of entries) {
    if (e.kind !== "file") continue;
    const list = byOriginal.get(e.original);
    if (list) list.push(e);
    else byOriginal.set(e.original, [e]);
  }
  const edges: ReconciliationEdge[] = [];
  for (const siblings of byOriginal.values()) {
    const rev = siblings.at(-1);
    if (!rev) continue;
    for (let i = 0; i < siblings.length - 1; i += 1) {
      const prior = siblings[i] as SourceManifestEntry;
      if (prior.sha256 !== rev.sha256)
        edges.push({ original: rev.original, priorSourceId: prior.id, revisionSourceId: rev.id });
    }
  }
  return edges;
}

export function danglingReconciliations(
  entries: SourceManifestEntry[],
  acknowledgements: ReconciliationAcknowledgement[],
): ReconciliationEdge[] {
  const ack = new Set(acknowledgements.map((a) => `${a.prior_source_id}\0${a.revision_source_id}`));
  return suspectedRevisions(entries).filter(
    (e) => !ack.has(`${e.priorSourceId}\0${e.revisionSourceId}`),
  );
}

export async function clearReconciliation(options: ClearReconciliationOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot, config);
  if (manifest.issues.length > 0)
    throw srcErr(MANIFEST_INVALID, "Source manifest contains invalid rows.");
  const known = new Set(manifest.entries.map((e) => e.id));
  for (const id of [options.priorSourceId, options.revisionSourceId]) {
    if (!known.has(id))
      throw srcErr(SOURCE_NOT_REGISTERED, `Source is not registered: ${id}`, workspaceRoot);
  }
  const note = options.note.trim();
  if (note.length === 0)
    throw srcErr(
      RECONCILIATION_NOTE_REQUIRED,
      "Reconciliation requires a non-empty judgment note.",
      workspaceRoot,
    );
  const edge = suspectedRevisions(manifest.entries).find(
    (e) =>
      e.priorSourceId === options.priorSourceId && e.revisionSourceId === options.revisionSourceId,
  );
  if (!edge) {
    throw srcErr(
      RECONCILIATION_EDGE_UNKNOWN,
      `No suspected-revision edge from ${options.priorSourceId} to ${options.revisionSourceId}.`,
      workspaceRoot,
    );
  }
  const ledger = await readReconciliationLedger(workspaceRoot, config);
  if (ledger.issues.length > 0) {
    throw srcErr(
      RECONCILIATION_LEDGER_INVALID,
      "Reconciliation ledger contains invalid rows.",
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
  const cfg = config ?? (await okf.loadWorkspaceConfig(workspaceRoot));
  const ledgerPath = reconciliationLedgerPath(cfg);
  const rows = await readJsonlRows(path.join(workspaceRoot, ledgerPath)).catch((e) =>
    okf.errorCode(e) === "ENOENT" ? ([] as JsonlRow[]) : Promise.reject(e),
  );
  const entries: ReconciliationAcknowledgement[] = [];
  const issues: ReconciliationLedgerIssue[] = [];
  const fail = (line: number, message: string) =>
    issues.push({ code: RECONCILIATION_LEDGER_INVALID, path: ledgerPath, line, message });

  for (const row of rows) {
    if (!row.ok) {
      fail(row.line, row.message);
      continue;
    }
    const v = row.value as Record<string, unknown> | null;
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      fail(row.line, "Ledger row must be a JSON object.");
      continue;
    }
    const miss = (["prior_source_id", "revision_source_id", "note"] as const).find(
      (f) => typeof v[f] !== "string" || (v[f] as string).trim().length === 0,
    );
    if (miss) {
      fail(row.line, `Ledger row is missing a non-empty ${miss} field.`);
      continue;
    }
    const badId = (["prior_source_id", "revision_source_id"] as const).find(
      (f) => !isSourceId(String(v[f])),
    );
    if (badId) {
      fail(row.line, `Ledger ${badId} must match src_YYYYMMDD_NNNN.`);
      continue;
    }
    entries.push({
      prior_source_id: String(v.prior_source_id),
      revision_source_id: String(v.revision_source_id),
      note: String(v.note),
    });
  }
  return { entries, issues };
}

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

const INGEST_STOP = new Set("raw sources source http https www com org net".split(" "));
const metaTokens = (vals: string[]): Set<string> =>
  new Set(
    vals
      .join(" ")
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^\p{Letter}\p{Number}]+/u)
      .filter((t) => t.length >= 3 && !INGEST_STOP.has(t)),
  );

export async function createIngestPlan(
  options: CreateIngestPlanOptions,
): Promise<IngestPlanResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot, config);
  if (manifest.issues.length > 0)
    throw srcErr(MANIFEST_INVALID, "Source manifest contains invalid rows.");
  const norm = okf.toPosixPath(options.source);
  const source = manifest.entries.find(
    (e) => e.id === options.source || e.path === norm || path.posix.basename(e.path) === norm,
  );
  if (!source)
    throw srcErr(
      SOURCE_NOT_REGISTERED,
      `Source is not registered: ${options.source}`,
      workspaceRoot,
    );

  const scan = await okf.scanConcepts(workspaceRoot, config);
  const srcToks = metaTokens([source.id, source.original, source.path, source.title ?? ""]);
  const parsedUrl = source.kind === "url" ? parseHttpUrl(source.original) : undefined;
  const title =
    source.title ??
    (source.kind === "file"
      ? titleFromFilename(source.original)
      : parsedUrl
        ? titleFromUrl(parsedUrl)
        : source.original);
  const suggestedPath = `wiki/topics/${safeSlug(title) || source.id}.md`;
  const suggestedExists = scan.files.some((f) => f.workspacePath === suggestedPath);

  const candidateConcepts = scan.concepts
    .filter((c) => !c.id.startsWith("references/") && c.type.trim().toLowerCase() !== "reference")
    .flatMap((c) => {
      const cToks = metaTokens([c.id, c.title ?? "", c.type, c.tags.join(" ")]);
      const matches = [...srcToks].filter((t) => cToks.has(t));
      const same = c.workspacePath === suggestedPath;
      if (matches.length === 0 && !same) return [];
      const reasons = [
        ...(same ? ["metadata-derived topic path already exists"] : []),
        ...(matches.length > 0 ? [`metadata token match: ${matches.sort().join(", ")}`] : []),
      ];
      return [
        {
          rank: (same ? 1000 : 0) + matches.length,
          candidate: {
            id: c.id,
            path: c.workspacePath,
            type: c.type,
            ...(c.title === undefined ? {} : { title: c.title }),
            reason: reasons.join("; "),
          } as IngestPlanCandidateConcept,
        },
      ];
    })
    .sort((a, b) => b.rank - a.rank || a.candidate.id.localeCompare(b.candidate.id))
    .slice(0, 5)
    .map((x) => x.candidate);

  const recommendedReferencePath =
    source.reference_concept ?? `wiki/references/${safeSlug(title) || source.id}.md`;
  const suggestedNewConcept =
    candidateConcepts.length === 0 && !suggestedExists
      ? {
          type: "Topic" as const,
          title,
          path: suggestedPath,
          reason: "metadata-derived Topic suggestion; confirm after reading the source.",
        }
      : undefined;

  const nextStep = suggestedNewConcept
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

export type Completion = { id: string; judgment: string };
export class RecoveryError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "RecoveryError";
  }
}
const recErr = (code: string, msg: string) => new RecoveryError(msg, code);

const INITIAL_SUBJECT = "OKF Harness workspace initialized";
const CHECKPOINT_SUBJECT = "OKF Harness workspace checkpoint";
const RESTORE_SUBJECT = "OKF Harness workspace restore";
const COMPLETION_PREFIX = "completion_";
const COMMIT_BASE = [
  "-c",
  "user.name=OKF Harness",
  "-c",
  "user.email=workspace@okf-harness.local",
  "-c",
  "commit.gpgSign=false",
  "commit",
  "--quiet",
  "--no-verify",
];
const execFileAsync = promisify(execFile);
type RecoveryAction = "initialize" | "read" | "write";
const FAILURES: Record<RecoveryAction, [string, string]> = {
  initialize: ["Workspace recovery could not be initialized.", "RECOVERY_INIT_FAILED"],
  read: ["Workspace recovery could not be read.", "RECOVERY_READ_FAILED"],
  write: ["Workspace recovery could not be completed.", "RECOVERY_WRITE_FAILED"],
};

export async function initializeRecovery(workspaceRootInput: string): Promise<void> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  const env = recoveryEnv(config.workspace.created_at);
  await runGit(workspaceRoot, ["init", "--quiet"], "initialize", env);
  await runGit(workspaceRoot, ["add", "--all"], "initialize", env);
  await runGit(workspaceRoot, [...COMMIT_BASE, "-m", INITIAL_SUBJECT], "initialize", env);
}

export async function createCheckpoint(
  workspaceRootInput: string,
  judgment: string,
): Promise<Completion> {
  const trimmed = judgment.trim();
  if (trimmed.length === 0)
    throw recErr("JUDGMENT_REQUIRED", "A judgment is required to create a checkpoint.");
  const workspaceRoot = path.resolve(workspaceRootInput);
  await okf.loadWorkspaceConfig(workspaceRoot);
  if (!(await hasReadyRepo(workspaceRoot))) await initializeRecovery(workspaceRoot);
  await runGit(workspaceRoot, ["add", "--all"], "write");
  await runGit(
    workspaceRoot,
    [...COMMIT_BASE, "--allow-empty", "-m", CHECKPOINT_SUBJECT, "-m", trimmed],
    "write",
  );
  const [completion] = await listCompletions(workspaceRoot);
  if (!completion) throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  return completion;
}

export async function restoreCompletion(
  workspaceRootInput: string,
  completionId: string,
): Promise<Completion> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  await okf.loadWorkspaceConfig(workspaceRoot);
  const completion = (await listCompletions(workspaceRoot)).find((c) => c.id === completionId);
  if (!completion) throw recErr("COMPLETION_NOT_FOUND", "The completion could not be found.");
  if ((await runGit(workspaceRoot, ["status", "--porcelain"], "read")).trim().length > 0) {
    throw recErr(
      "WORKSPACE_NOT_SEALED",
      "The workspace has changes that are not part of a completion yet.",
    );
  }
  const b64 = completion.id.slice(COMPLETION_PREFIX.length);
  const hex = Buffer.from(b64, "base64url").toString("hex");
  await runGit(workspaceRoot, ["read-tree", "--reset", "-u", hex], "write");
  await runGit(workspaceRoot, [...COMMIT_BASE, "--allow-empty", "-m", RESTORE_SUBJECT], "write");
  return completion;
}

export async function listCompletions(workspaceRootInput: string): Promise<Completion[]> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  await okf.loadWorkspaceConfig(workspaceRoot);
  if (!(await hasReadyRepo(workspaceRoot))) return [];
  const raw = await runGit(workspaceRoot, ["log", "-z", "--format=%H%x00%s%x00%b"], "read");
  const fields = raw.split("\0");
  const revs: Array<Completion & { subject: string }> = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const hash = fields[i];
    if (hash) {
      revs.push({
        id: `${COMPLETION_PREFIX}${Buffer.from(hash, "hex").toString("base64url")}`,
        subject: fields[i + 1] ?? "",
        judgment: fields[i + 2]?.trim() ?? "",
      });
    }
  }
  const baseline = revs.findIndex((r) => r.subject === INITIAL_SUBJECT);
  return baseline === -1
    ? []
    : revs
        .slice(0, baseline)
        .filter((r) => r.subject !== RESTORE_SUBJECT)
        .map(({ id, judgment }) => ({ id, judgment }));
}

async function hasReadyRepo(workspaceRoot: string): Promise<boolean> {
  try {
    await lstat(path.join(workspaceRoot, ".git"));
  } catch (e) {
    const code = okf.errorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  const count = await runGit(workspaceRoot, ["rev-list", "--all", "--count"], "read");
  return (Number.parseInt(count.trim(), 10) || 0) > 0;
}

async function runGit(
  workspaceRoot: string,
  args: string[],
  action: RecoveryAction,
  env: NodeJS.ProcessEnv = recoveryEnv(),
): Promise<string> {
  try {
    return (await execFileAsync("git", args, { cwd: workspaceRoot, env })).stdout;
  } catch (e) {
    if (okf.errorCode(e) === "ENOENT")
      throw recErr("RECOVERY_UNAVAILABLE", "Workspace recovery is unavailable on this machine.");
    throw recErr(FAILURES[action][1], FAILURES[action][0]);
  }
}

function recoveryEnv(timestamp?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
  );
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  if (timestamp !== undefined) {
    env.GIT_AUTHOR_DATE = timestamp;
    env.GIT_COMMITTER_DATE = timestamp;
  }
  return env;
}
