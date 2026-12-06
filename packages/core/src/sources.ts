import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import {
  access,
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { WorkspaceConfig } from "./okf.js";
import * as okf from "./okf.js";

export const MANIFEST_INVALID = "MANIFEST_INVALID" as const;
export const SOURCE_ADD_BUSY = "SOURCE_ADD_BUSY" as const;
export const SOURCE_REGISTRATION_FAILED = "SOURCE_REGISTRATION_FAILED" as const;
const SOURCE_INPUT_NOT_FOUND = "SOURCE_INPUT_NOT_FOUND" as const;
export const SOURCE_INPUT_UNSUPPORTED = "SOURCE_INPUT_UNSUPPORTED" as const;
export const SOURCE_URL_INVALID = "SOURCE_URL_INVALID" as const;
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
  source_url?: string;
  original_filename?: string;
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
  input?: string | undefined;
  text?: string | undefined;
  title?: string | undefined;
  sourceUrl?: string | undefined;
  originalFilename?: string | undefined;
  dryRun?: boolean | undefined;
  now?: Date | undefined;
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
export type InboxFileEntry = {
  name: string;
  path: string;
  size: number;
  modifiedAt: string;
};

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

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const stripControlChars = (value: string): string => {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i];
  }
  return out;
};

function isSafeOriginalFilename(name: string): boolean {
  if (name.length === 0 || name.length > 200) return false;
  if (name.trim() !== name) return false;
  if (hasControlChars(name)) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (name === "." || name === "..") return false;
  if (WINDOWS_DRIVE_PREFIX_RE.test(name)) return false;
  return true;
}

export function sanitizeOriginalFilename(raw: string): string | undefined {
  const cleaned = stripControlChars(raw).replaceAll("\\", "/").trim();
  if (cleaned.length === 0) return undefined;
  const withoutDrive = cleaned.replace(WINDOWS_DRIVE_PREFIX_RE, "");
  const segments = withoutDrive.split("/").filter((seg) => seg.length > 0);
  const last = segments.at(-1)?.trim();
  if (!last || last === "." || last === "..") return undefined;
  const trimmed = last.replace(WINDOWS_DRIVE_PREFIX_RE, "").trim();
  if (trimmed.length === 0 || trimmed === "." || trimmed === "..") return undefined;
  if (trimmed.length <= 200) return isSafeOriginalFilename(trimmed) ? trimmed : undefined;
  const ext = path.posix.extname(trimmed);
  const capped =
    ext.length > 0 && ext.length < 32
      ? `${trimmed.slice(0, 200 - ext.length)}${ext}`
      : trimmed.slice(0, 200);
  const finalName = capped.trim();
  return isSafeOriginalFilename(finalName) ? finalName : undefined;
}

export async function addSource(options: AddSourceOptions): Promise<SourceAddResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const hasText = options.text !== undefined;
  const rawInput = options.input;
  const hasInput = rawInput !== undefined && rawInput.trim().length > 0;

  if (hasText && hasInput) {
    throw srcErr(
      SOURCE_INPUT_UNSUPPORTED,
      "Provide either a file/URL input or text content, not both.",
      workspaceRoot,
    );
  }
  if (!hasText && !hasInput) {
    throw srcErr(
      SOURCE_INPUT_UNSUPPORTED,
      "Source add requires a file path, URL, or text content.",
      workspaceRoot,
    );
  }

  let parsedSourceUrl: URL | undefined;
  if (options.sourceUrl !== undefined) {
    parsedSourceUrl = parseHttpUrl(options.sourceUrl);
    if (parsedSourceUrl === undefined) {
      throw srcErr(
        SOURCE_URL_INVALID,
        "Source URL must be a valid http or https URL.",
        workspaceRoot,
      );
    }
  }

  const sanitizedOriginalFilename =
    options.originalFilename === undefined
      ? undefined
      : sanitizeOriginalFilename(options.originalFilename);
  const explicitTitle =
    typeof options.title === "string" && options.title.trim().length > 0
      ? options.title.trim()
      : undefined;

  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  const release = options.dryRun === true ? undefined : await acquireLock(workspaceRoot, config);
  try {
    const manifest = await readSourceManifest(workspaceRoot, config);
    if (manifest.issues.length > 0)
      throw srcErr(MANIFEST_INVALID, "Source manifest contains invalid rows.");
    const now = options.now ?? new Date();
    const dryRun = options.dryRun === true;

    if (hasText) {
      const text = options.text as string;
      if (text.trim().length === 0) {
        throw srcErr(SOURCE_INPUT_UNSUPPORTED, "Source text must not be empty.", workspaceRoot);
      }
      const contents = Buffer.from(text, "utf8");
      const sha256 = createHash("sha256").update(contents).digest("hex");
      const urlSlugBase = parsedSourceUrl
        ? parsedSourceUrl.pathname.split("/").filter(Boolean).join("-")
        : "";
      const urlNameHint = parsedSourceUrl
        ? urlSlugBase.length > 0
          ? `${parsedSourceUrl.hostname}-${urlSlugBase}`
          : parsedSourceUrl.hostname
        : undefined;
      const nameHint =
        explicitTitle ??
        (sanitizedOriginalFilename ? titleFromFilename(sanitizedOriginalFilename) : undefined) ??
        urlNameHint ??
        "snapshot";
      const slug = safeSlug(nameHint) || "snapshot";
      const original = sanitizedOriginalFilename ?? `${slug}.md`;
      const resultInput = sanitizedOriginalFilename ?? parsedSourceUrl?.href ?? original;
      const existing = manifest.entries.find((e) => e.kind === "file" && e.sha256 === sha256);
      if (existing) {
        return { workspaceRoot, input: resultInput, action: "reused", dryRun, source: existing };
      }
      const title =
        explicitTitle ??
        (sanitizedOriginalFilename ? titleFromFilename(sanitizedOriginalFilename) : undefined) ??
        (parsedSourceUrl ? titleFromUrl(parsedSourceUrl) : undefined) ??
        titleFromFilename(original);
      const rawPath = await nextRawSourcePath(
        workspaceRoot,
        config,
        now,
        nameHint,
        ".md",
        manifest.entries,
      );
      return await commitSource(workspaceRoot, config, resultInput, dryRun, contents, {
        id: nextSourceId(manifest.entries, now),
        kind: "file",
        original,
        path: rawPath,
        sha256,
        added_at: now.toISOString(),
        mime: "text/markdown",
        title,
        ...(parsedSourceUrl === undefined ? {} : { source_url: parsedSourceUrl.href }),
        ...(sanitizedOriginalFilename === undefined
          ? {}
          : { original_filename: sanitizedOriginalFilename }),
      });
    }

    const input = rawInput as string;
    const url = parseHttpUrl(input);

    if (url !== undefined) {
      if (parsedSourceUrl !== undefined) {
        throw srcErr(
          SOURCE_INPUT_UNSUPPORTED,
          "Cannot combine sourceUrl with a URL-only pointer; pass a local file or text content to register a snapshot.",
          workspaceRoot,
        );
      }
      const original = url.href;
      const existing = manifest.entries.find((e) => e.kind === "url" && e.original === original);
      if (existing) return { workspaceRoot, input, action: "reused", dryRun, source: existing };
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
      return await commitSource(workspaceRoot, config, input, dryRun, contents, {
        id: nextSourceId(manifest.entries, now),
        kind: "url",
        original,
        path: rawPath,
        sha256: createHash("sha256").update(contents).digest("hex"),
        added_at: now.toISOString(),
        mime: "text/markdown",
        title: explicitTitle ?? titleFromUrl(url),
      });
    }

    const sourcePath = path.resolve(input);
    const st: Stats = await stat(sourcePath).catch((e) => {
      if (okf.errorCode(e) === "ENOENT")
        throw srcErr(SOURCE_INPUT_NOT_FOUND, `Source file does not exist: ${input}`, workspaceRoot);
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
    if (existing) return { workspaceRoot, input, action: "reused", dryRun, source: existing };
    const original = sanitizedOriginalFilename ?? path.basename(sourcePath);
    const ext = path.extname(original);
    return await commitSource(workspaceRoot, config, input, dryRun, contents, {
      id: nextSourceId(manifest.entries, now),
      kind: "file",
      original,
      path: await nextRawSourcePath(workspaceRoot, config, now, original, ext, manifest.entries),
      sha256,
      added_at: now.toISOString(),
      mime: MIME_BY_EXT[ext.toLowerCase()] ?? "application/octet-stream",
      title: explicitTitle ?? titleFromFilename(original),
      ...(parsedSourceUrl === undefined ? {} : { source_url: parsedSourceUrl.href }),
      ...(sanitizedOriginalFilename === undefined
        ? {}
        : { original_filename: sanitizedOriginalFilename }),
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

export async function listInboxFiles(
  workspaceRootInput: string,
  config?: WorkspaceConfig,
): Promise<InboxFileEntry[]> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const cfg = config ?? (await okf.loadWorkspaceConfig(workspaceRoot));
  const inboxRel = path.posix.normalize(okf.toPosixPath(cfg.paths.raw_inbox));
  const inboxRes = await safeResolveNoSymlinkPath(workspaceRoot, inboxRel);
  const resolvedRoot = inboxRes.workspaceRoot;
  const resolvedInboxAbs = inboxRes.absolutePath;

  let inboxStat: Stats;
  try {
    inboxStat = await lstat(resolvedInboxAbs);
  } catch (e) {
    const code = okf.errorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw e;
  }
  if (inboxStat.isSymbolicLink()) {
    throw new okf.WorkspacePathError(
      `Path resolves outside workspace: ${inboxRel}`,
      resolvedRoot,
      inboxRel,
    );
  }
  if (!inboxStat.isDirectory()) return [];

  const results: InboxFileEntry[] = [];
  const stack: string[] = [""];

  while (stack.length > 0) {
    const dirRelInInbox = stack.pop() as string;
    const dirRelWs = dirRelInInbox === "" ? inboxRel : `${inboxRel}/${dirRelInInbox}`;
    const dirRes = await safeResolveNoSymlinkPath(resolvedRoot, dirRelWs);
    const entries = await readdir(dirRes.absolutePath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const relInInbox = dirRelInInbox === "" ? entry.name : `${dirRelInInbox}/${entry.name}`;
      const relWs = `${inboxRel}/${relInInbox}`;

      if (entry.isSymbolicLink()) {
        // Enforce I1: throw PATH_OUTSIDE_WORKSPACE for any symlink escaping workspace,
        // dangling, looping, or pointing outside raw_inbox.
        const resolved = await okf.safeResolveWorkspacePath(resolvedRoot, relWs);
        const relToInbox = path.relative(resolvedInboxAbs, resolved.absolutePath);
        if (relToInbox.startsWith("..") || path.isAbsolute(relToInbox)) {
          throw new okf.WorkspacePathError(
            `Path resolves outside workspace: ${relWs}`,
            resolvedRoot,
            relWs,
          );
        }
        // Do not follow or list intra-inbox symlinks (prevents cycles and duplicate entries).
        continue;
      }

      if (entry.isDirectory()) {
        stack.push(relInInbox);
        continue;
      }

      if (entry.isFile()) {
        if (relInInbox === "README.md") continue;
        const fileRes = await safeResolveNoSymlinkPath(resolvedRoot, relWs);
        const st = await lstat(fileRes.absolutePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        results.push({
          name: relInInbox,
          path: relWs,
          size: st.size,
          modifiedAt: st.mtime.toISOString(),
        });
      }
    }
  }

  results.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return results;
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
  if (row.source_url !== undefined) {
    if (
      typeof row.source_url !== "string" ||
      row.source_url.trim().length === 0 ||
      parseHttpUrl(row.source_url) === undefined
    ) {
      return { ok: false, message: "Manifest source_url must be a valid http or https URL." };
    }
  }
  if (row.original_filename !== undefined) {
    if (
      typeof row.original_filename !== "string" ||
      !isSafeOriginalFilename(row.original_filename)
    ) {
      return {
        ok: false,
        message: "Manifest original_filename must be a safe basename without path separators.",
      };
    }
  }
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
  for (const opt of [
    "mime",
    "title",
    "source_url",
    "original_filename",
    "reference_concept",
    "notes",
  ] as const) {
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
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const RECOVERY_DIR_REL = ".okfh/recovery";
const RECOVERY_OBJECTS_REL = ".okfh/recovery/objects";
const RECOVERY_LEDGER_REL = ".okfh/recovery/ledger.jsonl";
const RECOVERY_LOCK_REL = ".okfh/recovery/lock";
const RECOVERY_LOCK_EVICT_REL = ".okfh/recovery/lock.evict";
const RECOVERY_LOCK_TIMEOUT_MS = 15_000;
const RECOVERY_LOCK_STALE_MS = 30_000;
const RECOVERY_LOCK_DEAD_PID_GRACE_MS = 500;
const SUBSTRATE_WORD_RE = /git|commit|hash|branch/i;
const IO_BATCH_SIZE = 16;

const createNullMap = <V>(): Record<string, V> => Object.create(null) as Record<string, V>;

type RecoveryAction = "initialize" | "read" | "write";
type RecoveryBackend = "native" | "legacy-git" | "none";
type RecoverySnapshotFile = { sha256: string; size: number };
type RecoveryLedgerKind = "baseline" | "checkpoint" | "restore";
type RecoveryLedgerEntry = {
  id: string;
  kind: RecoveryLedgerKind;
  created_at: string;
  judgment?: string;
  restored_from?: string;
  files: Record<string, RecoverySnapshotFile>;
};

const FAILURES: Record<RecoveryAction, [string, string]> = {
  initialize: ["Workspace recovery could not be initialized.", "RECOVERY_INIT_FAILED"],
  read: ["Workspace recovery could not be read.", "RECOVERY_READ_FAILED"],
  write: ["Workspace recovery could not be completed.", "RECOVERY_WRITE_FAILED"],
};

function wrapRecoveryError(error: unknown, action: RecoveryAction): never {
  if (
    error instanceof RecoveryError ||
    error instanceof okf.WorkspacePathError ||
    error instanceof okf.WorkspaceConfigError
  ) {
    throw error;
  }
  throw recErr(FAILURES[action][1], FAILURES[action][0]);
}

function nextCompletionId(): string {
  for (;;) {
    const token = randomBytes(16).toString("base64url");
    if (!SUBSTRATE_WORD_RE.test(token)) return `${COMPLETION_PREFIX}${token}`;
  }
}

function extraExcludedPaths(config: WorkspaceConfig): ReadonlySet<string> {
  const manifestLock = path.posix.join(
    path.posix.dirname(config.paths.manifest),
    "source-add.lock",
  );
  return new Set([manifestLock]);
}

function isRecoveryExcludedPath(relPosix: string, extraExcluded?: ReadonlySet<string>): boolean {
  if (
    relPosix === ".git" ||
    relPosix.startsWith(".git/") ||
    relPosix === RECOVERY_DIR_REL ||
    relPosix.startsWith(`${RECOVERY_DIR_REL}/`) ||
    relPosix === ".okfh/cache" ||
    relPosix.startsWith(".okfh/cache/") ||
    relPosix === ".okfh/reports" ||
    relPosix.startsWith(".okfh/reports/") ||
    relPosix === ".okfh/source-add.lock" ||
    relPosix === ".okfh/backlinks.json"
  ) {
    return true;
  }
  if (extraExcluded?.has(relPosix)) return true;
  return path.posix.basename(relPosix) === ".DS_Store";
}

function isExcludedDirPrefix(relPosix: string, extraExcluded?: ReadonlySet<string>): boolean {
  if (relPosix === ".okfh") return true;
  if (extraExcluded) {
    const prefix = `${relPosix}/`;
    for (const ex of extraExcluded) {
      if (ex.startsWith(prefix)) return true;
    }
  }
  return false;
}

function isSafeSnapshotRelPath(relPosix: string): boolean {
  return (
    relPosix.length > 0 &&
    !relPosix.startsWith("/") &&
    !relPosix.includes("\\") &&
    !relPosix.includes("\0") &&
    relPosix.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..")
  );
}

async function safeResolveNoSymlinkPath(
  workspaceRoot: string,
  relPosix: string,
): Promise<okf.WorkspacePathResolution> {
  if (!isSafeSnapshotRelPath(relPosix)) {
    throw new okf.WorkspacePathError(
      `Path resolves outside workspace: ${relPosix}`,
      workspaceRoot,
      relPosix,
    );
  }
  const res = await okf.safeResolveWorkspacePath(workspaceRoot, relPosix);
  const expectedAbs = path.join(res.workspaceRoot, ...relPosix.split("/"));
  if (res.absolutePath !== expectedAbs) {
    throw new okf.WorkspacePathError(
      `Path resolves outside workspace: ${relPosix}`,
      res.workspaceRoot,
      relPosix,
    );
  }
  return res;
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return okf.errorCode(e) === "ESRCH";
  }
}

const delayMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function withRecoveryLock<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
  const dirRes = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_DIR_REL);
  await mkdir(dirRes.absolutePath, { recursive: true });
  const lockRes = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_LOCK_REL);
  const lockAbs = lockRes.absolutePath;
  const token = randomBytes(12).toString("hex");
  const payload = `${JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() })}\n`;
  const deadline = Date.now() + RECOVERY_LOCK_TIMEOUT_MS;
  let acquired = false;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await writeFile(lockAbs, payload, { encoding: "utf8", flag: "wx" });
      acquired = true;
      break;
    } catch (e) {
      if (okf.errorCode(e) !== "EEXIST") throw e;
      const cleared = await tryClearStaleRecoveryLock(workspaceRoot, lockAbs);
      if (cleared) continue;
      if (Date.now() >= deadline) {
        throw recErr(
          "RECOVERY_WRITE_FAILED",
          "Another workspace recovery operation is already running.",
        );
      }
      const waitMs = Math.min(50, 10 + attempt * 5) + Math.floor(Math.random() * 10);
      await delayMs(waitMs);
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      const current = await readFile(lockAbs, "utf8").catch(() => "");
      if (current.includes(token)) {
        await rm(lockAbs, { force: true }).catch(() => {});
      }
    }
  }
}

async function inspectRecoveryLockStaleness(
  lockAbs: string,
): Promise<{ status: "missing" | "live" | "stale" }> {
  let st: Stats;
  try {
    st = await lstat(lockAbs);
  } catch (e) {
    if (okf.errorCode(e) === "ENOENT") return { status: "missing" };
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw recErr("RECOVERY_WRITE_FAILED", "Workspace recovery could not be completed.");
  }
  const ageMs = Date.now() - st.mtimeMs;
  if (ageMs >= RECOVERY_LOCK_STALE_MS) return { status: "stale" };
  if (ageMs >= RECOVERY_LOCK_DEAD_PID_GRACE_MS) {
    const raw = await readFile(lockAbs, "utf8").catch(() => undefined);
    if (raw === undefined) return { status: "missing" };
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number" && isPidDead(parsed.pid)) return { status: "stale" };
    } catch {
      if (ageMs >= 5_000) return { status: "stale" };
    }
  }
  return { status: "live" };
}

async function tryClearStaleRecoveryLock(workspaceRoot: string, lockAbs: string): Promise<boolean> {
  const initial = await inspectRecoveryLockStaleness(lockAbs);
  if (initial.status === "missing") return true;
  if (initial.status === "live") return false;

  const evictRes = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_LOCK_EVICT_REL);
  const evictAbs = evictRes.absolutePath;
  const evictPayload = `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`;
  try {
    await writeFile(evictAbs, evictPayload, { encoding: "utf8", flag: "wx" });
  } catch (e) {
    if (okf.errorCode(e) !== "EEXIST") throw e;
    const evictSt = await lstat(evictAbs).catch(() => undefined);
    if (evictSt && Date.now() - evictSt.mtimeMs >= RECOVERY_LOCK_STALE_MS) {
      await rm(evictAbs, { force: true }).catch(() => {});
    }
    return false;
  }

  try {
    const rechecked = await inspectRecoveryLockStaleness(lockAbs);
    if (rechecked.status === "missing") return true;
    if (rechecked.status === "live") return false;
    await rm(lockAbs, { force: true });
    return true;
  } finally {
    await rm(evictAbs, { force: true }).catch(() => {});
  }
}

async function hasNativeRecoveryLedger(workspaceRoot: string): Promise<boolean> {
  const res = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_LEDGER_REL);
  try {
    const st = await lstat(res.absolutePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
    }
    return true;
  } catch (e) {
    const code = okf.errorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    if (e instanceof RecoveryError) throw e;
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
}

async function detectRecoveryBackend(workspaceRoot: string): Promise<RecoveryBackend> {
  if (await hasNativeRecoveryLedger(workspaceRoot)) return "native";
  if (await hasReadyLegacyGitRepo(workspaceRoot)) return "legacy-git";
  return "none";
}

function objectRelPath(sha256: string): string {
  return `${RECOVERY_OBJECTS_REL}/${sha256.slice(0, 2)}/${sha256}.gz`;
}

async function writeRecoveryObject(
  workspaceRoot: string,
  sha256: string,
  rawBytes: Buffer,
): Promise<void> {
  if (!SHA256_RE.test(sha256)) {
    throw recErr("RECOVERY_WRITE_FAILED", "Workspace recovery could not be completed.");
  }
  const objRes = await safeResolveNoSymlinkPath(workspaceRoot, objectRelPath(sha256));
  try {
    const st = await lstat(objRes.absolutePath);
    if (st.isFile() && !st.isSymbolicLink()) return;
    throw recErr("RECOVERY_WRITE_FAILED", "Workspace recovery could not be completed.");
  } catch (e) {
    if (okf.errorCode(e) !== "ENOENT") throw e;
  }
  await mkdir(path.dirname(objRes.absolutePath), { recursive: true });
  const compressed = await gzipAsync(rawBytes);
  const tmpPath = `${objRes.absolutePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, compressed, { flag: "wx" });
    await rename(tmpPath, objRes.absolutePath);
  } catch (e) {
    await rm(tmpPath, { force: true }).catch(() => {});
    const code = okf.errorCode(e);
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
      const existing = await lstat(objRes.absolutePath).catch(() => undefined);
      if (existing?.isFile() && !existing.isSymbolicLink()) return;
    }
    throw e;
  }
}

async function readRecoveryObject(
  workspaceRoot: string,
  expected: RecoverySnapshotFile,
): Promise<Buffer> {
  if (!SHA256_RE.test(expected.sha256)) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  const objRes = await safeResolveNoSymlinkPath(workspaceRoot, objectRelPath(expected.sha256));
  const st = await lstat(objRes.absolutePath).catch(() => undefined);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  const raw = await gunzipAsync(await readFile(objRes.absolutePath)).catch(() => {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  });
  const actualSha = createHash("sha256").update(raw).digest("hex");
  if (actualSha !== expected.sha256 || raw.byteLength !== expected.size) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  return raw;
}

async function runBatched<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += IO_BATCH_SIZE) {
    await Promise.all(items.slice(i, i + IO_BATCH_SIZE).map(worker));
  }
}

async function scanWorkspaceForRecovery(
  workspaceRoot: string,
  extraExcluded: ReadonlySet<string>,
  persistObjects: boolean,
): Promise<{ resolvedRoot: string; files: Record<string, RecoverySnapshotFile> }> {
  const rootRes = await okf.safeResolveWorkspacePath(workspaceRoot, ".");
  const resolvedRoot = rootRes.workspaceRoot;
  const collectedPaths: string[] = [];
  const dirs: string[] = [""];

  while (dirs.length > 0) {
    const dirRel = dirs.pop() as string;
    const dirAbs =
      dirRel === ""
        ? resolvedRoot
        : (await safeResolveNoSymlinkPath(resolvedRoot, dirRel)).absolutePath;
    const entries = (await readdir(dirAbs, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const relPosix = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
      if (isRecoveryExcludedPath(relPosix, extraExcluded)) continue;
      if (entry.isSymbolicLink()) {
        // Trigger I1 PATH_OUTSIDE_WORKSPACE for external, broken, or looping symlinks.
        await okf.safeResolveWorkspacePath(resolvedRoot, relPosix);
        throw recErr("RECOVERY_READ_FAILED", "Workspace recovery does not support symbolic links.");
      }
      if (entry.isDirectory()) {
        dirs.push(relPosix);
        continue;
      }
      if (entry.isFile()) {
        collectedPaths.push(relPosix);
        continue;
      }
      throw recErr("RECOVERY_READ_FAILED", "Workspace recovery encountered an unsupported entry.");
    }
  }

  collectedPaths.sort((a, b) => a.localeCompare(b));
  const unsorted = new Map<string, RecoverySnapshotFile>();
  const pendingObjects = new Map<string, Buffer>();
  await runBatched(collectedPaths, async (relPosix) => {
    const fileRes = await safeResolveNoSymlinkPath(resolvedRoot, relPosix);
    const bytes = await readFile(fileRes.absolutePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    unsorted.set(relPosix, { sha256, size: bytes.byteLength });
    if (persistObjects && !pendingObjects.has(sha256)) {
      pendingObjects.set(sha256, bytes);
    }
  });
  if (persistObjects && pendingObjects.size > 0) {
    await runBatched([...pendingObjects.entries()], async ([sha256, bytes]) => {
      await writeRecoveryObject(resolvedRoot, sha256, bytes);
    });
  }

  const files = createNullMap<RecoverySnapshotFile>();
  for (const relPosix of collectedPaths) {
    const meta = unsorted.get(relPosix);
    if (meta) files[relPosix] = meta;
  }
  return { resolvedRoot, files };
}

function parseRecoveryLedgerEntry(value: unknown, workspaceRoot: string): RecoveryLedgerEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row.id !== "string" ||
    !row.id.startsWith(COMPLETION_PREFIX) ||
    row.id.length <= COMPLETION_PREFIX.length
  ) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (row.kind !== "baseline" && row.kind !== "checkpoint" && row.kind !== "restore") {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (typeof row.created_at !== "string" || row.created_at.trim().length === 0) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (
    row.kind === "checkpoint" &&
    (typeof row.judgment !== "string" || row.judgment.trim().length === 0)
  ) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (row.judgment !== undefined && typeof row.judgment !== "string") {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (row.restored_from !== undefined && typeof row.restored_from !== "string") {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (typeof row.files !== "object" || row.files === null || Array.isArray(row.files)) {
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  const files = createNullMap<RecoverySnapshotFile>();
  for (const [k, v] of Object.entries(row.files as Record<string, unknown>)) {
    if (!isSafeSnapshotRelPath(k)) {
      throw new okf.WorkspacePathError(`Path resolves outside workspace: ${k}`, workspaceRoot, k);
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
    }
    const meta = v as Record<string, unknown>;
    if (
      typeof meta.sha256 !== "string" ||
      !SHA256_RE.test(meta.sha256) ||
      typeof meta.size !== "number" ||
      !Number.isInteger(meta.size) ||
      meta.size < 0
    ) {
      throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
    }
    files[k] = { sha256: meta.sha256, size: meta.size };
  }
  return {
    id: row.id,
    kind: row.kind,
    created_at: row.created_at,
    ...(row.judgment === undefined ? {} : { judgment: row.judgment }),
    ...(row.restored_from === undefined ? {} : { restored_from: row.restored_from }),
    files,
  };
}

async function readNativeRecoveryLedger(workspaceRoot: string): Promise<RecoveryLedgerEntry[]> {
  const res = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_LEDGER_REL);
  const rows = await readJsonlRows(res.absolutePath);
  const entries: RecoveryLedgerEntry[] = [];
  for (const row of rows) {
    if (!row.ok) throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
    entries.push(parseRecoveryLedgerEntry(row.value, res.workspaceRoot));
  }
  return entries;
}

async function appendNativeRecoveryLedger(
  workspaceRoot: string,
  entries: RecoveryLedgerEntry | readonly RecoveryLedgerEntry[],
): Promise<void> {
  const res = await safeResolveNoSymlinkPath(workspaceRoot, RECOVERY_LEDGER_REL);
  await mkdir(path.dirname(res.absolutePath), { recursive: true });
  const list = Array.isArray(entries) ? entries : [entries];
  const chunk = `${list.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  await appendFile(res.absolutePath, chunk, "utf8");
}

function snapshotsEqual(
  a: Record<string, RecoverySnapshotFile>,
  b: Record<string, RecoverySnapshotFile>,
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key)) return false;
    const av = a[key];
    const bv = b[key];
    if (!av || !bv || av.sha256 !== bv.sha256 || av.size !== bv.size) return false;
  }
  return true;
}

async function pruneEmptyParentDirs(
  resolvedRoot: string,
  relPosixFile: string,
  extraExcluded: ReadonlySet<string>,
): Promise<void> {
  let dirRel = path.posix.dirname(relPosixFile);
  while (dirRel !== "." && dirRel !== "" && dirRel !== "/") {
    if (isRecoveryExcludedPath(dirRel, extraExcluded)) break;
    const dirRes = await safeResolveNoSymlinkPath(resolvedRoot, dirRel);
    try {
      await rmdir(dirRes.absolutePath);
    } catch (e) {
      const code = okf.errorCode(e);
      if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") break;
      throw e;
    }
    dirRel = path.posix.dirname(dirRel);
  }
}

export async function initializeRecovery(workspaceRootInput: string): Promise<void> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  try {
    const backend = await detectRecoveryBackend(workspaceRoot);
    if (backend === "native" || backend === "legacy-git") return;
    const excluded = extraExcludedPaths(config);
    await withRecoveryLock(workspaceRoot, async () => {
      if (await hasNativeRecoveryLedger(workspaceRoot)) return;
      const { files } = await scanWorkspaceForRecovery(workspaceRoot, excluded, true);
      const entry: RecoveryLedgerEntry = {
        id: nextCompletionId(),
        kind: "baseline",
        created_at: config.workspace.created_at || new Date().toISOString(),
        files,
      };
      await appendNativeRecoveryLedger(workspaceRoot, entry);
    });
  } catch (e) {
    wrapRecoveryError(e, "initialize");
  }
}

export async function createCheckpoint(
  workspaceRootInput: string,
  judgment: string,
): Promise<Completion> {
  const trimmed = judgment.trim();
  if (trimmed.length === 0)
    throw recErr("JUDGMENT_REQUIRED", "A judgment is required to create a checkpoint.");
  const workspaceRoot = path.resolve(workspaceRootInput);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  try {
    const backend = await detectRecoveryBackend(workspaceRoot);
    if (backend === "legacy-git") {
      return await createLegacyGitCheckpoint(workspaceRoot, trimmed);
    }
    const excluded = extraExcludedPaths(config);
    return await withRecoveryLock(workspaceRoot, async () => {
      const hasLedger = await hasNativeRecoveryLedger(workspaceRoot);
      const { files } = await scanWorkspaceForRecovery(workspaceRoot, excluded, true);
      const nowIso = new Date().toISOString();
      const checkpoint: RecoveryLedgerEntry = {
        id: nextCompletionId(),
        kind: "checkpoint",
        created_at: nowIso,
        judgment: trimmed,
        files,
      };
      if (!hasLedger) {
        const baseline: RecoveryLedgerEntry = {
          id: nextCompletionId(),
          kind: "baseline",
          created_at: config.workspace.created_at || nowIso,
          files,
        };
        await appendNativeRecoveryLedger(workspaceRoot, [baseline, checkpoint]);
      } else {
        await appendNativeRecoveryLedger(workspaceRoot, checkpoint);
      }
      return { id: checkpoint.id, judgment: trimmed };
    });
  } catch (e) {
    wrapRecoveryError(e, "write");
  }
}

export async function restoreCompletion(
  workspaceRootInput: string,
  completionId: string,
): Promise<Completion> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const config = await okf.loadWorkspaceConfig(workspaceRoot);
  try {
    const backend = await detectRecoveryBackend(workspaceRoot);
    if (backend === "none") {
      throw recErr("COMPLETION_NOT_FOUND", "The completion could not be found.");
    }
    if (backend === "legacy-git") {
      return await restoreLegacyGitCompletion(workspaceRoot, completionId);
    }
    const excluded = extraExcludedPaths(config);
    return await withRecoveryLock(workspaceRoot, async () => {
      const entries = await readNativeRecoveryLedger(workspaceRoot);
      const target = entries.find((e) => e.kind === "checkpoint" && e.id === completionId);
      if (!target) throw recErr("COMPLETION_NOT_FOUND", "The completion could not be found.");
      const latest = entries.at(-1);
      if (!latest) throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");

      const { resolvedRoot, files: currentFiles } = await scanWorkspaceForRecovery(
        workspaceRoot,
        excluded,
        false,
      );
      if (!snapshotsEqual(currentFiles, latest.files)) {
        throw recErr(
          "WORKSPACE_NOT_SEALED",
          "The workspace has changes that are not part of a completion yet.",
        );
      }

      const toDeleteSet = new Set<string>();
      const toDelete: Array<{ relPosix: string; absPath: string }> = [];
      for (const relPosix of Object.keys(currentFiles)) {
        if (Object.hasOwn(target.files, relPosix)) continue;
        if (isRecoveryExcludedPath(relPosix, excluded)) continue;
        const delRes = await safeResolveNoSymlinkPath(resolvedRoot, relPosix);
        toDeleteSet.add(relPosix);
        toDelete.push({ relPosix, absPath: delRes.absolutePath });
      }

      const targetKeys = new Set(Object.keys(target.files));
      for (const relPosix of targetKeys) {
        if (
          !isSafeSnapshotRelPath(relPosix) ||
          isRecoveryExcludedPath(relPosix, excluded) ||
          isExcludedDirPrefix(relPosix, excluded)
        ) {
          throw new okf.WorkspacePathError(
            `Path resolves outside workspace: ${relPosix}`,
            resolvedRoot,
            relPosix,
          );
        }
      }
      for (const relPosix of targetKeys) {
        let ancestor = path.posix.dirname(relPosix);
        while (ancestor !== "." && ancestor !== "" && ancestor !== "/") {
          if (targetKeys.has(ancestor)) {
            throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
          }
          ancestor = path.posix.dirname(ancestor);
        }
      }

      const hasDeletedFileAncestor = (relPosix: string): boolean => {
        let cur = path.posix.dirname(relPosix);
        while (cur !== "." && cur !== "" && cur !== "/") {
          if (toDeleteSet.has(cur)) return true;
          cur = path.posix.dirname(cur);
        }
        return false;
      };

      // Validate every target path under I1, inspect obstructing dirs, and preload/verify all objects before mutating disk.
      const toWrite: Array<{ relPosix: string; bytes: Buffer }> = [];
      const obstructingDsStores: string[] = [];
      const obstructingDirsBottomUp: string[] = [];

      for (const [relPosix, meta] of Object.entries(target.files)) {
        if (!hasDeletedFileAncestor(relPosix)) {
          const targetRes = await safeResolveNoSymlinkPath(resolvedRoot, relPosix);
          const targetSt = await lstat(targetRes.absolutePath).catch((e) =>
            okf.errorCode(e) === "ENOENT" ? undefined : Promise.reject(e),
          );
          if (targetSt?.isDirectory()) {
            const inspected = await inspectObstructingDirForRestore(
              resolvedRoot,
              relPosix,
              toDeleteSet,
              excluded,
            );
            obstructingDsStores.push(...inspected.dsStorePaths);
            obstructingDirsBottomUp.push(...inspected.dirsBottomUp);
          }
        }
        const curMeta = Object.hasOwn(currentFiles, relPosix) ? currentFiles[relPosix] : undefined;
        if (curMeta && curMeta.sha256 === meta.sha256 && curMeta.size === meta.size) continue;
        const bytes = await readRecoveryObject(resolvedRoot, meta);
        toWrite.push({ relPosix, bytes });
      }

      // Apply deletions, remove obstructing dirs/empty subdirs/.DS_Store, and prune newly empty parents before writing.
      for (const item of toDelete) {
        await rm(item.absPath, { force: true });
        await pruneEmptyParentDirs(resolvedRoot, item.relPosix, excluded);
      }
      for (const dsAbs of obstructingDsStores) {
        await rm(dsAbs, { force: true });
      }
      for (const dirAbs of obstructingDirsBottomUp) {
        await rmdir(dirAbs).catch((e) => {
          if (okf.errorCode(e) !== "ENOENT") throw e;
        });
      }

      await runBatched(toWrite, async (item) => {
        // Re-verify path containment immediately before writing after directory changes.
        const writeRes = await safeResolveNoSymlinkPath(resolvedRoot, item.relPosix);
        await mkdir(path.dirname(writeRes.absolutePath), { recursive: true });
        await writeFile(writeRes.absolutePath, item.bytes);
      });

      const restoreEntry: RecoveryLedgerEntry = {
        id: nextCompletionId(),
        kind: "restore",
        created_at: new Date().toISOString(),
        restored_from: target.id,
        files: Object.assign(createNullMap<RecoverySnapshotFile>(), target.files),
      };
      await appendNativeRecoveryLedger(resolvedRoot, restoreEntry);
      return { id: target.id, judgment: target.judgment ?? "" };
    });
  } catch (e) {
    wrapRecoveryError(e, "write");
  }
}

export async function listCompletions(workspaceRootInput: string): Promise<Completion[]> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  await okf.loadWorkspaceConfig(workspaceRoot);
  try {
    const backend = await detectRecoveryBackend(workspaceRoot);
    if (backend === "none") return [];
    if (backend === "legacy-git") return await listLegacyGitCompletions(workspaceRoot);
    const entries = await readNativeRecoveryLedger(workspaceRoot);
    const completions: Completion[] = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i] as RecoveryLedgerEntry;
      if (entry.kind === "checkpoint") {
        completions.push({ id: entry.id, judgment: entry.judgment ?? "" });
      }
    }
    return completions;
  } catch (e) {
    wrapRecoveryError(e, "read");
  }
}

async function createLegacyGitCheckpoint(
  workspaceRoot: string,
  trimmedJudgment: string,
): Promise<Completion> {
  await runGit(workspaceRoot, ["add", "--all"], "write");
  await runGit(
    workspaceRoot,
    [...COMMIT_BASE, "--allow-empty", "-m", CHECKPOINT_SUBJECT, "-m", trimmedJudgment],
    "write",
  );
  const [completion] = await listLegacyGitCompletions(workspaceRoot);
  if (!completion) throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  return completion;
}

async function restoreLegacyGitCompletion(
  workspaceRoot: string,
  completionId: string,
): Promise<Completion> {
  const completion = (await listLegacyGitCompletions(workspaceRoot)).find(
    (c) => c.id === completionId,
  );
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

async function listLegacyGitCompletions(workspaceRoot: string): Promise<Completion[]> {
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

async function inspectObstructingDirForRestore(
  resolvedRoot: string,
  rootRel: string,
  toDeleteSet: ReadonlySet<string>,
  extraExcluded: ReadonlySet<string>,
): Promise<{ dsStorePaths: string[]; dirsBottomUp: string[] }> {
  const dsStorePaths: string[] = [];
  const dirsBottomUp: string[] = [];

  async function walk(dirRel: string): Promise<void> {
    if (
      isRecoveryExcludedPath(dirRel, extraExcluded) ||
      isExcludedDirPrefix(dirRel, extraExcluded)
    ) {
      throw new okf.WorkspacePathError(
        `Path resolves outside workspace: ${dirRel}`,
        resolvedRoot,
        dirRel,
      );
    }
    const dirRes = await safeResolveNoSymlinkPath(resolvedRoot, dirRel);
    const entries = await readdir(dirRes.absolutePath, { withFileTypes: true });
    for (const entry of entries) {
      const childRel = `${dirRel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        await okf.safeResolveWorkspacePath(resolvedRoot, childRel);
        throw recErr(
          "RECOVERY_WRITE_FAILED",
          "Workspace recovery does not support symbolic links.",
        );
      }
      if (entry.isDirectory()) {
        await walk(childRel);
        continue;
      }
      if (entry.isFile()) {
        const childRes = await safeResolveNoSymlinkPath(resolvedRoot, childRel);
        if (entry.name === ".DS_Store") {
          dsStorePaths.push(childRes.absolutePath);
          continue;
        }
        if (isRecoveryExcludedPath(childRel, extraExcluded)) {
          throw new okf.WorkspacePathError(
            `Path resolves outside workspace: ${childRel}`,
            resolvedRoot,
            childRel,
          );
        }
        if (toDeleteSet.has(childRel)) continue;
      }
      throw recErr("RECOVERY_WRITE_FAILED", "Workspace recovery could not be completed.");
    }
    dirsBottomUp.push(dirRes.absolutePath);
  }

  await walk(rootRel);
  return { dsStorePaths, dirsBottomUp };
}

async function hasReadyLegacyGitRepo(workspaceRoot: string): Promise<boolean> {
  const rootRes = await okf.safeResolveWorkspacePath(workspaceRoot, ".");
  const resolvedRoot = rootRes.workspaceRoot;
  const gitAbs = path.join(resolvedRoot, ".git");
  let st: Stats;
  try {
    st = await lstat(gitAbs);
  } catch (e) {
    const code = okf.errorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (st.isSymbolicLink()) {
    throw new okf.WorkspacePathError("Path resolves outside workspace: .git", resolvedRoot, ".git");
  }
  if (!st.isDirectory()) {
    if (st.isFile()) {
      const raw = (await readFile(gitAbs, "utf8")).trim();
      if (raw.startsWith("gitdir:")) {
        const target = raw.slice(7).trim();
        await okf.safeResolveWorkspacePath(resolvedRoot, target);
      }
    }
    return false;
  }
  if (!(await legacyGitDirMayHaveCommits(resolvedRoot))) return false;
  try {
    const count = await runGit(resolvedRoot, ["rev-list", "--all", "--count"], "read");
    return (Number.parseInt(count.trim(), 10) || 0) > 0;
  } catch (e) {
    if (e instanceof RecoveryError && e.code === "RECOVERY_READ_FAILED") return false;
    throw e;
  }
}

async function legacyGitDirMayHaveCommits(resolvedRoot: string): Promise<boolean> {
  const headRes = await safeResolveNoSymlinkPath(resolvedRoot, ".git/HEAD");
  let headSt: Stats;
  try {
    headSt = await lstat(headRes.absolutePath);
  } catch (e) {
    const code = okf.errorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw recErr("RECOVERY_READ_FAILED", "Workspace recovery could not be read.");
  }
  if (headSt.isSymbolicLink()) {
    throw new okf.WorkspacePathError(
      "Path resolves outside workspace: .git/HEAD",
      resolvedRoot,
      ".git/HEAD",
    );
  }
  if (!headSt.isFile()) return false;
  const head = (await readFile(headRes.absolutePath, "utf8")).trim();
  if (head.length === 0) return false;
  if (!head.startsWith("ref:")) {
    return /^[0-9a-f]{40,64}$/i.test(head);
  }
  const refName = head.slice(4).trim();
  if (!isSafeSnapshotRelPath(refName)) {
    throw new okf.WorkspacePathError(
      `Path resolves outside workspace: .git/${refName}`,
      resolvedRoot,
      `.git/${refName}`,
    );
  }

  const looseRefRes = await safeResolveNoSymlinkPath(resolvedRoot, `.git/${refName}`);
  const looseSt = await lstat(looseRefRes.absolutePath).catch((e) =>
    okf.errorCode(e) === "ENOENT" || okf.errorCode(e) === "ENOTDIR" ? undefined : Promise.reject(e),
  );
  if (looseSt) {
    if (looseSt.isSymbolicLink()) {
      throw new okf.WorkspacePathError(
        `Path resolves outside workspace: .git/${refName}`,
        resolvedRoot,
        `.git/${refName}`,
      );
    }
    if (looseSt.isFile()) return true;
  }

  const packedRes = await safeResolveNoSymlinkPath(resolvedRoot, ".git/packed-refs");
  const packedSt = await lstat(packedRes.absolutePath).catch((e) =>
    okf.errorCode(e) === "ENOENT" || okf.errorCode(e) === "ENOTDIR" ? undefined : Promise.reject(e),
  );
  if (packedSt) {
    if (packedSt.isSymbolicLink()) {
      throw new okf.WorkspacePathError(
        "Path resolves outside workspace: .git/packed-refs",
        resolvedRoot,
        ".git/packed-refs",
      );
    }
    if (packedSt.isFile()) {
      const packed = await readFile(packedRes.absolutePath, "utf8");
      for (const line of packed.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
        const parts = trimmed.split(/\s+/);
        if (parts[1] === refName) return true;
      }
    }
  }

  const reftableRes = await safeResolveNoSymlinkPath(resolvedRoot, ".git/reftable");
  const reftableSt = await lstat(reftableRes.absolutePath).catch((e) =>
    okf.errorCode(e) === "ENOENT" || okf.errorCode(e) === "ENOTDIR" ? undefined : Promise.reject(e),
  );
  if (reftableSt) {
    if (reftableSt.isSymbolicLink()) {
      throw new okf.WorkspacePathError(
        "Path resolves outside workspace: .git/reftable",
        resolvedRoot,
        ".git/reftable",
      );
    }
    if (reftableSt.isDirectory()) return true;
  }

  return false;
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
  const env: NodeJS.ProcessEnv = {};
  let pathValue: string | undefined;
  let hasExactUpperPath = false;
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase().startsWith("GIT_")) continue;
    if (process.platform === "win32" && k.toLowerCase() === "path") {
      if (k === "PATH") {
        pathValue = v;
        hasExactUpperPath = true;
      } else if (!hasExactUpperPath && pathValue === undefined) {
        pathValue = v;
      }
      continue;
    }
    env[k] = v;
  }
  if (process.platform === "win32" && pathValue !== undefined) {
    env.PATH = pathValue;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  if (timestamp !== undefined) {
    env.GIT_AUTHOR_DATE = timestamp;
    env.GIT_COMMITTER_DATE = timestamp;
  }
  return env;
}
