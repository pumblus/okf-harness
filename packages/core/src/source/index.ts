import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { access, appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../config/index.js";
import {
  errorCode,
  safeResolveWorkspacePath,
  toPosixPath,
  WorkspacePathError,
} from "../paths/index.js";

export const MANIFEST_INVALID = "MANIFEST_INVALID" as const;
export const SOURCE_ADD_BUSY = "SOURCE_ADD_BUSY" as const;
export const SOURCE_REGISTRATION_FAILED = "SOURCE_REGISTRATION_FAILED" as const;
const SOURCE_INPUT_NOT_FOUND = "SOURCE_INPUT_NOT_FOUND" as const;
export const SOURCE_INPUT_UNSUPPORTED = "SOURCE_INPUT_UNSUPPORTED" as const;
export const SOURCE_NOT_REGISTERED = "SOURCE_NOT_REGISTERED" as const;

const SOURCE_ID_RE = /^src_\d{8}_(?!0+$)\d{4,}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export type SourceKind = "file" | "url";
export type JsonlRow =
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

export const isSourceId = (value: string): boolean => SOURCE_ID_RE.test(value);

export async function readJsonlRows(absolutePath: string): Promise<JsonlRow[]> {
  const source = await readFile(absolutePath, "utf8");
  const rows: JsonlRow[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (line.trim().length === 0) continue;
    try {
      rows.push({ ok: true, line: i + 1, value: JSON.parse(line) });
    } catch (error) {
      rows.push({
        ok: false,
        line: i + 1,
        message: error instanceof Error ? error.message : "Invalid JSON row.",
      });
    }
  }
  return rows;
}

export function safeSlug(input: string): string {
  return input
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

export function titleFromFilename(filename: string): string {
  const ext = path.extname(filename);
  const stem = ext.length > 0 ? filename.slice(0, -ext.length) : filename;
  return stem.trim().length > 0 ? stem : filename;
}

export function titleFromUrl(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).at(-1);
  return last !== undefined && last.length > 0 ? last : url.hostname;
}

export function parseHttpUrl(input: string): URL | undefined {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

export async function addSource(options: AddSourceOptions): Promise<SourceAddResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await loadWorkspaceConfig(workspaceRoot);
  const releaseLock =
    options.dryRun === true ? undefined : await acquireLock(workspaceRoot, config);
  try {
    const manifest = await readSourceManifest(workspaceRoot, config);
    if (manifest.issues.length > 0) {
      throw new SourceManagementError("Source manifest contains invalid rows.", MANIFEST_INVALID);
    }
    const now = options.now ?? new Date();
    const dryRun = options.dryRun === true;
    const url = parseHttpUrl(options.input);

    if (url !== undefined) {
      const original = url.href;
      const existing = manifest.entries.find((e) => e.kind === "url" && e.original === original);
      if (existing !== undefined) {
        return { workspaceRoot, input: options.input, action: "reused", dryRun, source: existing };
      }
      const contents = `# URL Source\n\nURL: ${original}\nRegistered at: ${now.toISOString()}\n`;
      const slugBase = url.pathname.split("/").filter(Boolean).join("-");
      const rawPath = await nextRawSourcePath(
        workspaceRoot,
        config,
        now,
        slugBase.length > 0 ? `${url.hostname}-${slugBase}` : url.hostname,
        ".url.md",
        manifest.entries,
      );
      const entry: SourceManifestEntry = {
        id: nextSourceId(manifest.entries, now),
        kind: "url",
        original,
        path: rawPath,
        sha256: createHash("sha256").update(contents).digest("hex"),
        added_at: now.toISOString(),
        mime: "text/markdown",
        title: titleFromUrl(url),
      };
      return commitSource(workspaceRoot, config, options.input, dryRun, entry, contents);
    }

    const sourcePath = path.resolve(options.input);
    let sourceStat: Stats;
    try {
      sourceStat = await stat(sourcePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        throw new SourceManagementError(
          `Source file does not exist: ${options.input}`,
          SOURCE_INPUT_NOT_FOUND,
          workspaceRoot,
        );
      }
      throw error;
    }
    if (!sourceStat.isFile()) {
      throw new SourceManagementError(
        "Source add supports ordinary files and URLs only.",
        SOURCE_INPUT_UNSUPPORTED,
        workspaceRoot,
      );
    }
    const contents = await readFile(sourcePath);
    const sha256 = createHash("sha256").update(contents).digest("hex");
    const existing = manifest.entries.find((e) => e.kind === "file" && e.sha256 === sha256);
    if (existing !== undefined) {
      return { workspaceRoot, input: options.input, action: "reused", dryRun, source: existing };
    }
    const original = path.basename(sourcePath);
    const rawPath = await nextRawSourcePath(
      workspaceRoot,
      config,
      now,
      original,
      path.extname(original),
      manifest.entries,
    );
    const entry: SourceManifestEntry = {
      id: nextSourceId(manifest.entries, now),
      kind: "file",
      original,
      path: rawPath,
      sha256,
      added_at: now.toISOString(),
      mime: mimeFromFilename(original),
      title: titleFromFilename(original),
    };
    return commitSource(workspaceRoot, config, options.input, dryRun, entry, contents);
  } finally {
    await releaseLock?.();
  }
}

async function commitSource(
  workspaceRoot: string,
  config: WorkspaceConfig,
  input: string,
  dryRun: boolean,
  entry: SourceManifestEntry,
  contents: Buffer | string,
): Promise<SourceAddResult> {
  if (dryRun) return { workspaceRoot, input, action: "planned", dryRun: true, source: entry };
  const { absolutePath: rawAbs } = await safeResolveWorkspacePath(workspaceRoot, entry.path);
  await mkdir(path.dirname(rawAbs), { recursive: true });
  await writeFile(rawAbs, contents, { flag: "wx" });
  try {
    const { absolutePath: manifestPath } = await safeResolveWorkspacePath(
      workspaceRoot,
      config.paths.manifest,
    );
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await appendFile(manifestPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (error) {
    await rm(rawAbs, { force: true });
    if (error instanceof WorkspacePathError) throw error;
    throw new SourceManagementError(
      error instanceof Error ? error.message : "Could not append source manifest entry.",
      SOURCE_REGISTRATION_FAILED,
      workspaceRoot,
    );
  }
  return { workspaceRoot, input, action: "registered", dryRun: false, source: entry };
}

async function acquireLock(
  workspaceRoot: string,
  config: WorkspaceConfig,
): Promise<() => Promise<void>> {
  const lockRel = path.posix.join(path.posix.dirname(config.paths.manifest), "source-add.lock");
  const { absolutePath } = await safeResolveWorkspacePath(workspaceRoot, lockRel);
  await mkdir(path.dirname(absolutePath), { recursive: true });
  try {
    await writeFile(
      absolutePath,
      `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`,
      {
        encoding: "utf8",
        flag: "wx",
      },
    );
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new SourceManagementError(
        "Another source add is already running for this workspace.",
        SOURCE_ADD_BUSY,
        workspaceRoot,
      );
    }
    throw error;
  }
  return async () => {
    await rm(absolutePath, { force: true });
  };
}

export async function listSources(options: ListSourcesOptions): Promise<ListSourcesResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const config = await loadWorkspaceConfig(workspaceRoot);
  const manifest = await readSourceManifest(workspaceRoot, config);
  if (manifest.issues.length > 0) {
    throw new SourceManagementError("Source manifest contains invalid rows.", MANIFEST_INVALID);
  }
  return { workspaceRoot, sources: manifest.entries };
}

export async function readSourceManifest(
  workspaceRootInput: string,
  config?: WorkspaceConfig,
): Promise<SourceManifestReadResult> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfg = config ?? (await loadWorkspaceConfig(workspaceRoot));
  const entries: SourceManifestEntry[] = [];
  const issues: SourceManifestIssue[] = [];
  const ids = new Set<string>();
  const paths = new Set<string>();

  for (const row of await readJsonlRows(path.join(workspaceRoot, cfg.paths.manifest))) {
    if (!row.ok) {
      issues.push({
        code: MANIFEST_INVALID,
        path: cfg.paths.manifest,
        line: row.line,
        message: row.message,
      });
      continue;
    }
    const parsed = parseManifestEntry(row.value, cfg);
    if (!parsed.ok) {
      issues.push({
        code: MANIFEST_INVALID,
        path: cfg.paths.manifest,
        line: row.line,
        message: parsed.message,
      });
      continue;
    }
    const dupId = ids.has(parsed.entry.id);
    const dupPath = paths.has(parsed.entry.path);
    ids.add(parsed.entry.id);
    paths.add(parsed.entry.path);
    if (dupId || dupPath) {
      issues.push({
        code: MANIFEST_INVALID,
        path: cfg.paths.manifest,
        line: row.line,
        message: dupId
          ? `Manifest source id must be unique: ${parsed.entry.id}`
          : `Manifest source path must be unique: ${parsed.entry.path}`,
      });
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
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: "Manifest row must be a JSON object." };
  }
  const row = value as Record<string, unknown>;
  for (const field of ["id", "kind", "original", "path", "sha256", "added_at"]) {
    if (typeof row[field] !== "string" || (row[field] as string).trim().length === 0) {
      return { ok: false, message: `Manifest row is missing a non-empty ${field} field.` };
    }
  }
  if (row.kind !== "file" && row.kind !== "url")
    return { ok: false, message: "Manifest kind must be file or url." };
  if (row.kind === "url" && parseHttpUrl(String(row.original)) === undefined) {
    return { ok: false, message: "Manifest url original must be a valid http or https URL." };
  }
  if (row.status !== undefined && row.status !== "registered")
    return { ok: false, message: "Manifest status must be registered." };
  if (!isSourceId(String(row.id)))
    return { ok: false, message: "Manifest source id must match src_YYYYMMDD_NNNN." };
  if (!SHA256_RE.test(String(row.sha256)))
    return { ok: false, message: "Manifest sha256 must be a lowercase hex digest." };
  if (!isSafeSubpath(String(row.path), config.paths.raw_sources, true)) {
    return { ok: false, message: "Manifest path must be a safe raw source relative path." };
  }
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
    path: toPosixPath(String(row.path)),
    sha256: String(row.sha256),
    added_at: String(row.added_at),
  };
  for (const opt of ["mime", "title", "reference_concept", "notes"] as const) {
    if (typeof row[opt] === "string" && (row[opt] as string).trim().length > 0)
      entry[opt] = String(row[opt]);
  }
  return { ok: true, entry };
}

function isSafeSubpath(input: string, prefix: string, allowExact: boolean): boolean {
  if (input.startsWith("/") || input.includes("\\") || input.includes("\0")) return false;
  if (input.split("/").some((s) => s.length === 0 || s === "." || s === "..")) return false;
  return (allowExact && input === prefix) || input.startsWith(`${prefix}/`);
}

async function nextRawSourcePath(
  workspaceRoot: string,
  config: WorkspaceConfig,
  now: Date,
  original: string,
  extInput: string,
  entries: SourceManifestEntry[],
): Promise<string> {
  const isoDate = now.toISOString().slice(0, 10);
  const dir = `${config.paths.raw_sources}/${isoDate.slice(0, 4)}/${isoDate.slice(5, 7)}`;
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
    } catch (error) {
      if (errorCode(error) === "ENOENT") return candidate;
      throw error;
    }
  }
}

function nextSourceId(entries: SourceManifestEntry[], now: Date): string {
  const date = now.toISOString().slice(0, 10).replaceAll("-", "");
  const prefix = `src_${date}_`;
  let maxSeq = 0;
  for (const e of entries) {
    if (e.id.startsWith(prefix)) {
      const n = Number(e.id.slice(prefix.length));
      if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
    }
  }
  return `${prefix}${String(maxSeq + 1).padStart(4, "0")}`;
}

function mimeFromFilename(filename: string): string {
  switch (path.extname(filename).toLowerCase()) {
    case ".md":
    case ".markdown":
      return "text/markdown";
    case ".txt":
      return "text/plain";
    case ".pdf":
      return "application/pdf";
    case ".html":
    case ".htm":
      return "text/html";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}
