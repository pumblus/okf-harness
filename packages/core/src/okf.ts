import { readFileSync } from "node:fs";
import {
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import { parseDocument, parse as parseYaml } from "yaml";

const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};
export const harnessRuntimeVersion = pkgJson.version;

export const PATH_OUTSIDE_WORKSPACE = "PATH_OUTSIDE_WORKSPACE" as const;
export const CONFIG_INVALID = "CONFIG_INVALID" as const;
export const SCAN_FAILED = "SCAN_FAILED" as const;

export class WorkspacePathError extends Error {
  readonly code = PATH_OUTSIDE_WORKSPACE;
  constructor(
    message: string,
    readonly workspaceRoot: string,
    readonly input: string,
  ) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

export type WorkspacePathResolution = {
  workspaceRoot: string;
  absolutePath: string;
  relativePath: string;
};

export const toPosixPath = (input: string): string => input.replaceAll("\\", "/");
export const toPosixRelativePath = (from: string, to: string): string =>
  toPosixPath(path.relative(from, to));
export const errorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

export async function safeResolveWorkspacePath(
  workspaceRoot: string,
  input: string,
): Promise<WorkspacePathResolution> {
  if (input.trim().length === 0)
    throw new WorkspacePathError("Workspace path input must not be empty.", workspaceRoot, input);
  const reqRoot = path.resolve(workspaceRoot);
  const resolvedRoot = await realpathPrefix(reqRoot, reqRoot, ".");
  const candidate = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(resolvedRoot, input);
  const resolved = await realpathPrefix(candidate, resolvedRoot, input);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel.length > 0 && (rel.startsWith("..") || path.isAbsolute(rel)))
    throw new WorkspacePathError(`Path resolves outside workspace: ${input}`, resolvedRoot, input);
  return { workspaceRoot: resolvedRoot, absolutePath: resolved, relativePath: toPosixPath(rel) };
}

async function realpathPrefix(candidate: string, root: string, input: string): Promise<string> {
  const tail: string[] = [];
  for (let cur = candidate; ; ) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch (error) {
      const code = errorCode(error);
      const isSym =
        code === "ELOOP" ||
        (await lstat(cur).then(
          (s) => s.isSymbolicLink(),
          (e) => (errorCode(e) === "ENOENT" ? false : Promise.reject(e)),
        ));
      if (isSym)
        throw new WorkspacePathError(`Path resolves outside workspace: ${input}`, root, input);
      if (code !== "ENOENT") throw error;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(candidate);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const EXACT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export type WorkspaceConfig = {
  version: "0.1";
  workspace: { name: string; created_at: string };
  runtime?: { version: string } | undefined;
  okf: { bundle_root: string; profile: string };
  agents?:
    | { tier1: { claude: boolean; codex: boolean }; tier2: { pi: boolean; opencode: boolean } }
    | undefined;
  paths: { raw_inbox: string; raw_sources: string; wiki_root: string; manifest: string };
  safety: {
    raw_sources_immutable?: boolean | undefined;
    require_git_checkpoint_before_agent_write?: boolean | undefined;
    max_files_changed_per_ingest: number;
  };
};
export type ConfigIssue = { code: typeof CONFIG_INVALID; path: string; message: string };
export type WorkspaceConfigParseResult =
  | { ok: true; config: WorkspaceConfig }
  | { ok: false; issues: ConfigIssue[]; bundleRoot?: string };
export type RuntimePinRecord = {
  version: string;
  state: "recorded" | "already-pinned" | "would-record";
};

export class WorkspaceConfigError extends Error {
  readonly code = CONFIG_INVALID;
  constructor(readonly issues: ConfigIssue[]) {
    super(issues.map((i) => i.message).join("; "));
    this.name = "WorkspaceConfigError";
  }
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isSafeRelPath = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  !v.startsWith("/") &&
  !v.includes("\\") &&
  v.split("/").every((s) => s.length > 0 && s !== "..");
const cfgIssue = (p: string, message: string): ConfigIssue => ({
  code: CONFIG_INVALID,
  path: p,
  message,
});

export function parseWorkspaceConfig(source: string): WorkspaceConfigParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Invalid YAML.";
    return { ok: false, issues: [cfgIssue("<yaml>", msg)] };
  }
  const issues: ConfigIssue[] = [];
  const fail = (p: string, message: string) => issues.push(cfgIssue(p, message));
  const obj = (v: unknown, p: string, keys: readonly string[]) => {
    if (!isRec(v)) {
      fail(p, `${p} must be an object.`);
      return undefined;
    }
    if (Object.keys(v).some((k) => !keys.includes(k))) fail(p, `Unrecognized keys in ${p}.`);
    return v;
  };
  const str = (o: Record<string, unknown> | undefined, k: string, p: string) => {
    const v = o?.[k];
    if (o && (typeof v !== "string" || v.length === 0))
      fail(`${p}.${k}`, `${p}.${k} must be a non-empty string.`);
    return typeof v === "string" ? v : "";
  };
  const rel = (o: Record<string, unknown> | undefined, k: string, p: string) => {
    const v = o?.[k];
    if (o && !isSafeRelPath(v))
      fail(
        `${p}.${k}`,
        "Path must be a non-empty workspace-relative POSIX path without traversal.",
      );
    return isSafeRelPath(v) ? v : "";
  };

  const root = obj(raw, "<root>", "version workspace runtime okf agents paths safety".split(" "));
  const rawBundle =
    isRec(raw) && isRec(raw.okf) && isSafeRelPath(raw.okf.bundle_root)
      ? raw.okf.bundle_root
      : undefined;
  const bad = () => ({
    ok: false as const,
    issues,
    ...(rawBundle === undefined ? {} : { bundleRoot: rawBundle }),
  });
  if (!root) return bad();

  if (root.version !== 0.1 && root.version !== "0.1") fail("version", 'version must be "0.1".');
  const ws = obj(root.workspace, "workspace", ["name", "created_at"]);
  const name = str(ws, "name", "workspace");
  const created_at = str(ws, "created_at", "workspace");

  let runtime: { version: string } | undefined;
  if (root.runtime !== undefined) {
    const rt = obj(root.runtime, "runtime", ["version"]);
    if (rt) {
      if (typeof rt.version !== "string" || !EXACT_SEMVER_RE.test(rt.version)) {
        fail(
          "runtime.version",
          "Runtime pin must be an exact version such as 0.6.0, not a range or a dist-tag.",
        );
      } else runtime = { version: rt.version };
    }
  }

  const okf = obj(root.okf, "okf", ["bundle_root", "profile"]);
  const bundle_root = rel(okf, "bundle_root", "okf");
  const profile = str(okf, "profile", "okf");

  let agents: WorkspaceConfig["agents"];
  if (root.agents !== undefined) {
    const ag = obj(root.agents, "agents", ["tier1", "tier2"]);
    const t1 = ag ? obj(ag.tier1, "agents.tier1", ["claude", "codex"]) : undefined;
    const t2 = ag ? obj(ag.tier2, "agents.tier2", ["pi", "opencode"]) : undefined;
    if (t1 && (typeof t1.claude !== "boolean" || typeof t1.codex !== "boolean"))
      fail("agents.tier1", "Invalid tier1 booleans.");
    if (t2 && (typeof t2.pi !== "boolean" || typeof t2.opencode !== "boolean"))
      fail("agents.tier2", "Invalid tier2 booleans.");
    if (t1 && t2 && issues.length === 0) {
      agents = {
        tier1: { claude: t1.claude as boolean, codex: t1.codex as boolean },
        tier2: { pi: t2.pi as boolean, opencode: t2.opencode as boolean },
      };
    }
  }

  const paths = obj(root.paths, "paths", "raw_inbox raw_sources wiki_root manifest".split(" "));
  const raw_inbox = rel(paths, "raw_inbox", "paths");
  const raw_sources = rel(paths, "raw_sources", "paths");
  const wiki_root = rel(paths, "wiki_root", "paths");
  const manifest = rel(paths, "manifest", "paths");

  const safetyKeys =
    "raw_sources_immutable require_git_checkpoint_before_agent_write max_files_changed_per_ingest".split(
      " ",
    );
  const safety = obj(root.safety, "safety", safetyKeys);
  let maxFiles = 0;
  if (safety) {
    for (const bk of safetyKeys.slice(0, 2)) {
      if (safety[bk] !== undefined && typeof safety[bk] !== "boolean")
        fail(`safety.${bk}`, "Expected boolean.");
    }
    const m = safety.max_files_changed_per_ingest;
    if (typeof m !== "number" || !Number.isInteger(m) || m <= 0)
      fail("safety.max_files_changed_per_ingest", "Expected positive integer.");
    else maxFiles = m;
  }

  if (issues.length === 0 && bundle_root !== wiki_root)
    fail("paths.wiki_root", "paths.wiki_root must match okf.bundle_root.");
  if (issues.length > 0) return bad();

  const rawImm = safety?.raw_sources_immutable;
  const reqGit = safety?.require_git_checkpoint_before_agent_write;
  return {
    ok: true,
    config: {
      version: "0.1",
      workspace: { name, created_at },
      ...(runtime === undefined ? {} : { runtime }),
      okf: { bundle_root, profile },
      ...(agents === undefined ? {} : { agents }),
      paths: { raw_inbox, raw_sources, wiki_root, manifest },
      safety: {
        ...(typeof rawImm === "boolean" ? { raw_sources_immutable: rawImm } : {}),
        ...(typeof reqGit === "boolean"
          ? { require_git_checkpoint_before_agent_write: reqGit }
          : {}),
        max_files_changed_per_ingest: maxFiles,
      },
    },
  };
}

async function readConfigText(
  workspaceRoot: string,
): Promise<{ configPath: string; contents: string }> {
  const { absolutePath } = await safeResolveWorkspacePath(workspaceRoot, "okfh.config.yaml");
  return { configPath: absolutePath, contents: await readFile(absolutePath, "utf8") };
}

export async function readWorkspaceConfig(
  workspaceRoot: string,
): Promise<WorkspaceConfigParseResult> {
  try {
    return parseWorkspaceConfig((await readConfigText(workspaceRoot)).contents);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not read workspace config.";
    return { ok: false, issues: [cfgIssue("okfh.config.yaml", msg)] };
  }
}

export async function loadWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const res = await readWorkspaceConfig(workspaceRoot);
  if (!res.ok) throw new WorkspaceConfigError(res.issues);
  return res.config;
}

export async function recordRuntimePin(
  workspaceRoot: string,
  options: { dryRun?: boolean | undefined } = {},
): Promise<RuntimePinRecord> {
  const file = await readConfigText(workspaceRoot).catch((e) => {
    const msg = e instanceof Error ? e.message : "Could not read workspace config.";
    throw new WorkspaceConfigError([cfgIssue("okfh.config.yaml", msg)]);
  });
  const parsed = parseWorkspaceConfig(file.contents);
  if (!parsed.ok) throw new WorkspaceConfigError(parsed.issues);
  if (parsed.config.runtime?.version !== undefined)
    return { version: parsed.config.runtime.version, state: "already-pinned" };
  if (options.dryRun === true) return { version: harnessRuntimeVersion, state: "would-record" };
  const doc = parseDocument(file.contents);
  doc.setIn(["runtime", "version"], harnessRuntimeVersion);
  await writeFile(file.configPath, String(doc), "utf8");
  return { version: harnessRuntimeVersion, state: "recorded" };
}

export type MarkdownFrontmatter =
  | { ok: true; hasFrontmatter: true; data: Record<string, unknown>; body: string }
  | { ok: false; hasFrontmatter: false; error: "missing"; message: string }
  | { ok: false; hasFrontmatter: true; error: "invalid"; message: string };

const CLOSING_FENCE_RE = /^---/m;
const DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const SIMPLE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const RESERVED_YAML_KEY_RE = /^(?:true|false|null)$/i;
const YAML_CORE_SPECIAL_NUM_RE =
  /^(?:[+-]?0\d|[+-]?0[xXoO]|-0(?:\.0*)?$|\+\d|[+-]?\.|[+-]?\d+\.(?:$|[eE][+-]?\d+$)|[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$)/;

export function parseMarkdownFrontmatter(markdown: string): MarkdownFrontmatter {
  if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) {
    return {
      ok: false,
      hasFrontmatter: false,
      error: "missing",
      message: "Markdown file is missing YAML frontmatter.",
    };
  }
  const rest = markdown.slice(markdown.indexOf("\n") + 1);
  const close = CLOSING_FENCE_RE.exec(rest);
  const block = close === null ? rest : rest.slice(0, close.index);
  const body = close === null ? "" : rest.slice(close.index + 3).replace(/^\r?\n/, "");
  const fast = fastParseSimpleYaml(block);
  if (fast !== undefined) return { ok: true, hasFrontmatter: true, data: fast, body };
  try {
    const data = parseYaml(block) as unknown;
    return { ok: true, hasFrontmatter: true, data: isRec(data) ? data : {}, body };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Invalid YAML frontmatter.";
    return { ok: false, hasFrontmatter: true, error: "invalid", message };
  }
}

function fastParseSimpleYaml(block: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  let secKey: string | undefined;
  let secMap: Record<string, unknown> | undefined;
  let secList: unknown[] | undefined;
  let nestedKey: string | undefined;
  let nestedList: unknown[] | undefined;

  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.trim().length === 0) continue;
    if (rawLine.includes("\t")) return undefined;
    if (rawLine.startsWith("    ")) {
      if (secMap === undefined || nestedKey === undefined || !rawLine.startsWith("    - "))
        return undefined;
      const val = parseSimpleScalar(rawLine.slice(6).trim());
      if (val === undefined) return undefined;
      if (!nestedList) {
        nestedList = [];
        secMap[nestedKey] = nestedList;
      }
      nestedList.push(val);
      continue;
    }
    if (rawLine.startsWith("  ")) {
      if (secKey === undefined || rawLine.startsWith("   ")) return undefined;
      nestedKey = undefined;
      nestedList = undefined;
      const trimmed = rawLine.slice(2);
      if (trimmed.startsWith("- ")) {
        if (secMap !== undefined) return undefined;
        if (!secList) {
          secList = [];
          out[secKey] = secList;
        }
        const val = parseSimpleScalar(trimmed.slice(2).trim());
        if (val === undefined) return undefined;
        secList.push(val);
        continue;
      }
      if (secList !== undefined) return undefined;
      const kv = splitKv(trimmed);
      if (!kv || kv.key in (secMap ?? {})) return undefined;
      if (!secMap) {
        secMap = {};
        out[secKey] = secMap;
      }
      if (kv.raw === "") {
        nestedKey = kv.key;
        secMap[kv.key] = null;
        continue;
      }
      const val = parseSimpleValue(kv.raw);
      if (val === undefined) return undefined;
      secMap[kv.key] = val;
      continue;
    }
    if (rawLine.startsWith(" ")) return undefined;
    secKey = undefined;
    secMap = undefined;
    secList = undefined;
    nestedKey = undefined;
    nestedList = undefined;
    const top = splitKv(rawLine);
    if (!top || top.key in out) return undefined;
    if (top.raw === "") {
      secKey = top.key;
      out[top.key] = null;
      continue;
    }
    const val = parseSimpleValue(top.raw);
    if (val === undefined) return undefined;
    out[top.key] = val;
  }
  return out;
}

function splitKv(line: string): { key: string; raw: string } | undefined {
  const idx = line.indexOf(":");
  if (idx <= 0) return undefined;
  const key = line.slice(0, idx);
  const after = line.slice(idx + 1);
  return SIMPLE_KEY_RE.test(key) &&
    !RESERVED_YAML_KEY_RE.test(key) &&
    (after.length === 0 || after[0] === " ")
    ? { key, raw: after.trim() }
    : undefined;
}

function parseSimpleValue(raw: string): unknown {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return parseSimpleScalar(raw);
  const inner = raw.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const items: unknown[] = [];
  for (const part of inner.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) return undefined;
    const val = parseSimpleScalar(trimmed);
    if (val === undefined) return undefined;
    items.push(val);
  }
  return items;
}

function parseSimpleScalar(val: string): unknown {
  if (val.length === 0) return null;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    const s = val.slice(1, -1);
    return s.includes("\\") || s.includes('"') ? undefined : s;
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    const s = val.slice(1, -1);
    return s.includes("'") ? undefined : s;
  }
  if (
    /[:[\]{}#&*!|>%@`"']/.test(val) ||
    /^(?:[-?](?:\s|$)|,)/.test(val) ||
    YAML_CORE_SPECIAL_NUM_RE.test(val)
  )
    return undefined;
  if (val === "true" || val === "True" || val === "TRUE") return true;
  if (val === "false" || val === "False" || val === "FALSE") return false;
  if (val === "null" || val === "Null" || val === "NULL" || val === "~") return null;
  return DECIMAL_RE.test(val) ? Number(val) : val;
}

export type MarkdownLink = { text: string; target: string; line: number };
export type BareReferenceTarget = { target: string; line: number };
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;
const BARE_REF_RE = /(^|\s)(\/?(?:wiki\/)?references\/[^\s)]+\.md)\b/g;

export function maskFencedCode(markdown: string): string {
  if (!markdown.includes("```") && !markdown.includes("~~~")) return markdown;
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (let start = 0; start <= markdown.length; ) {
    const nl = markdown.indexOf("\n", start);
    const end = nl === -1 ? markdown.length : nl;
    const hasCr = end > start && markdown.charCodeAt(end - 1) === 13;
    const line = markdown.slice(start, hasCr ? end - 1 : end);
    const suffix = nl === -1 ? "" : hasCr ? "\r\n" : "\n";
    if (fenceLen === 0) {
      const m = FENCE_OPEN_RE.exec(line);
      const marker = m?.[1];
      if (
        m !== null &&
        marker !== undefined &&
        (marker[0] !== "`" || !line.slice(m.index + marker.length).includes("`"))
      ) {
        fenceChar = marker[0] as string;
        fenceLen = marker.length;
        out.push(" ".repeat(line.length) + suffix);
      } else out.push(line + suffix);
    } else {
      const t = line.replace(/^[ \t]{0,3}/, "").replace(/[ \t]+$/, "");
      if (t.length >= fenceLen && [...t].every((ch) => ch === fenceChar)) {
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(" ".repeat(line.length) + suffix);
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return out.join("");
}

function scanMasked<T>(
  masked: string,
  hint: string,
  re: RegExp,
  pick: (m: RegExpExecArray, line: number) => T | undefined,
): T[] {
  const out: T[] = [];
  const lines = masked.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!line.includes(hint)) continue;
    for (const m of line.matchAll(re)) {
      const item = pick(m, i + 1);
      if (item !== undefined) out.push(item);
    }
  }
  return out;
}

const linksFromMasked = (masked: string): MarkdownLink[] =>
  scanMasked(masked, "](", LINK_RE, (m, line) =>
    m[1] !== undefined && m[2] !== undefined ? { text: m[1], target: m[2], line } : undefined,
  );
const bareRefsFromMasked = (masked: string): BareReferenceTarget[] =>
  scanMasked(masked, "references/", BARE_REF_RE, (m, line) =>
    m[2] !== undefined ? { target: m[2], line } : undefined,
  );

export const parseMarkdownLinks = (md: string): MarkdownLink[] =>
  linksFromMasked(maskFencedCode(md));
export const parseBareReferenceTargets = (md: string): BareReferenceTarget[] =>
  bareRefsFromMasked(maskFencedCode(md));

export function resolveOkfLinkTarget(target: string, fromBundlePath: string): string | undefined {
  if (/^(?:https?:\/\/|mailto:|#)/.test(target)) return undefined;
  const clean = toPosixPath(target.split("#", 1)[0] ?? "");
  if (!clean.endsWith(".md")) return undefined;
  const raw = clean.startsWith("/")
    ? clean.slice(1)
    : clean.startsWith("wiki/")
      ? clean.slice(5)
      : path.posix.join(path.posix.dirname(toPosixPath(fromBundlePath)), clean);
  const norm = path.posix.normalize(raw);
  return norm === "." ||
    norm === ".md" ||
    norm === ".." ||
    norm.startsWith("../") ||
    norm.startsWith("/")
    ? undefined
    : norm.slice(0, -3);
}

export type OkfMarkdownFile = {
  absolutePath: string;
  workspacePath: string;
  bundlePath: string;
  conceptId: string;
  isReserved: boolean;
  markdown: string;
  frontmatter: MarkdownFrontmatter;
  validUtf8?: boolean;
};
export type OkfConcept = {
  id: string;
  absolutePath: string;
  workspacePath: string;
  bundlePath: string;
  type: string;
  title?: string;
  description?: string;
  tags: string[];
  timestamp?: string;
  frontmatter: Record<string, unknown>;
  body: string;
};
export type ConceptScanResult = {
  workspaceRoot: string;
  wikiRoot: string;
  files: OkfMarkdownFile[];
  concepts: OkfConcept[];
};
export class ConceptScanError extends Error {
  readonly code = SCAN_FAILED;
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ConceptScanError";
  }
}

export type OkfDocumentView = {
  title: string;
  type?: string;
  description?: string;
  tags: string[];
  timestamp?: string;
  sourceIds: string[];
  body: string;
  frontmatterOk: boolean;
};
export type ParsedSection = {
  sectionId: string;
  headingPath: string[];
  heading: string;
  level: number;
  startOffset: number;
  endOffset: number;
};
type ParsedCitationRange = {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
};

const SEARCH_STOP_WORDS = new Set("a an and are for in is of or the to".split(" "));
const MAX_SEARCH_BODY_CHARS = 200_000;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/gm;
const CITATIONS_HEADING_HINT_RE = /^#\s+citations[ \t]*$/im;
const SOURCE_ID_BODY_RE = /\b(src_\d{8}_(?!0+$)\d{4,})\b/g;
const strVal = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;
const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
export const frontmatterSingleSourceId = (fm: Record<string, unknown>): string | undefined =>
  isRec(fm.okfh) ? strVal(fm.okfh.source_id) : undefined;

const lazy = <T>(fn: () => T): (() => T) => {
  let set = false;
  let val: T;
  return () => {
    if (!set) {
      val = fn();
      set = true;
    }
    return val;
  };
};

function buildAnalyzedOkfFile(file: OkfMarkdownFile) {
  const endFence = file.markdown.startsWith("---") ? file.markdown.indexOf("\n---", 3) : -1;
  const body = file.frontmatter.ok
    ? file.frontmatter.body
    : endFence === -1
      ? file.markdown
      : file.markdown.slice(endFence + 4);
  const fm = file.frontmatter.ok ? file.frontmatter.data : undefined;
  const getMaskedBody = lazy(() => maskFencedCode(body));
  const h1 = (s: string) => /^#\s+(.+?)\s*$/m.exec(s)?.[1];
  const fmTitle = fm ? strVal(fm.title) : undefined;
  const type = fm ? strVal(fm.type) : undefined;
  const description = fm ? strVal(fm.description) : undefined;
  const timestamp = fm ? strVal(fm.timestamp) : undefined;
  const view: OkfDocumentView = {
    title: fmTitle ?? h1(getMaskedBody()) ?? h1(file.markdown) ?? file.conceptId,
    ...(type === undefined ? {} : { type }),
    ...(description === undefined ? {} : { description }),
    ...(timestamp === undefined ? {} : { timestamp }),
    tags: fm ? strArr(fm.tags) : [],
    sourceIds: fm && isRec(fm.okfh) ? [...new Set(strArr(fm.okfh.sources))].filter(Boolean) : [],
    body,
    frontmatterOk: file.frontmatter.ok,
  };

  const getBodyStartLine = lazy(() =>
    countLinesBefore(
      file.markdown,
      body.length === 0 ? file.markdown.length : Math.max(0, file.markdown.length - body.length),
    ),
  );
  const getSections = lazy(() => parseSectionsFromMasked(getMaskedBody(), body));
  const getCitationRange = lazy((): ParsedCitationRange | undefined => {
    if (!CITATIONS_HEADING_HINT_RE.test(body)) return undefined;
    const citSec = getSections().find(
      (s) => s.level === 1 && s.heading.trim().toLowerCase() === "citations",
    );
    return citSec
      ? {
          startOffset: citSec.startOffset,
          endOffset: citSec.endOffset,
          startLine: countLinesBefore(body, citSec.startOffset),
          endLine: countLinesBefore(body, citSec.endOffset),
        }
      : undefined;
  });
  const getBodyLinks = lazy(() => linksFromMasked(getMaskedBody()));
  const getBareRefs = lazy(() => bareRefsFromMasked(getMaskedBody()));
  const getCitationData = lazy(() => {
    const range = getCitationRange();
    if (range === undefined) {
      return {
        links: [] as MarkdownLink[],
        bareRefs: [] as BareReferenceTarget[],
        bodySourceIds: [] as Array<{ sourceId: string; line: number }>,
      };
    }
    const citSlice = getMaskedBody().slice(range.startOffset, range.endOffset);
    const bodySourceIds: Array<{ sourceId: string; line: number }> = [];
    for (const m of citSlice.matchAll(SOURCE_ID_BODY_RE)) {
      if (m[1] !== undefined) {
        bodySourceIds.push({
          sourceId: m[1],
          line: range.startLine + countLinesBefore(citSlice, m.index ?? 0) - 1,
        });
      }
    }
    return {
      links: linksFromMasked(citSlice),
      bareRefs: bareRefsFromMasked(citSlice),
      bodySourceIds,
    };
  });
  const getDirectSourceIds = lazy(() => {
    const directSet = new Set<string>(view.sourceIds);
    const singleSrc = fm ? frontmatterSingleSourceId(fm) : undefined;
    if (singleSrc !== undefined) directSet.add(singleSrc);
    for (const item of getCitationData().bodySourceIds) directSet.add(item.sourceId);
    return [...directSet];
  });
  const getTokens = lazy(() => {
    const titleLower = view.title.toLowerCase();
    const conceptIdLower = file.conceptId.toLowerCase();
    const pathLower = file.workspacePath.toLowerCase();
    const typeLower = (view.type ?? "Unknown").toLowerCase();
    const descriptionLower = (view.description ?? "").toLowerCase();
    const tagsLower = view.tags.map((t) => t.toLowerCase());
    const bodyLower = body.length > MAX_SEARCH_BODY_CHARS ? "" : body.toLowerCase();
    return {
      title: tokenizeFast(titleLower),
      path: tokenizeFast(`${conceptIdLower} ${pathLower}`),
      tags: tokenizeFast(tagsLower.join(" ")),
      description: tokenizeFast(descriptionLower),
      body: bodyLower.length === 0 ? new Set<string>() : tokenizeFast(bodyLower),
      titleLower,
      conceptIdLower,
      pathLower,
      typeLower,
      descriptionLower,
      tagsLower,
      bodyLower,
    };
  });

  return {
    view,
    get bodyStartLine() {
      return getBodyStartLine();
    },
    get sections() {
      return getSections();
    },
    get citationRange() {
      return getCitationRange();
    },
    get bodyLinks() {
      return getBodyLinks();
    },
    get bareRefs() {
      return getBareRefs();
    },
    get citationLinks() {
      return getCitationData().links;
    },
    get citationBareRefs() {
      return getCitationData().bareRefs;
    },
    get citationBodySourceIds() {
      return getCitationData().bodySourceIds;
    },
    get allDirectSourceIds() {
      return getDirectSourceIds();
    },
    get tokens() {
      return getTokens();
    },
  };
}

type AnalyzedOkfFile = ReturnType<typeof buildAnalyzedOkfFile>;
const analysisCache = new WeakMap<OkfMarkdownFile, AnalyzedOkfFile>();

export function analyzeOkfFile(file: OkfMarkdownFile): AnalyzedOkfFile {
  const cached = analysisCache.get(file);
  if (cached !== undefined) return cached;
  const analyzed = buildAnalyzedOkfFile(file);
  analysisCache.set(file, analyzed);
  return analyzed;
}
export const okfDocumentView = (file: OkfMarkdownFile): OkfDocumentView =>
  analyzeOkfFile(file).view;

export function tokenizeFast(
  lowerInput: string,
  stopWords: ReadonlySet<string> = SEARCH_STOP_WORDS,
): Set<string> {
  const tokens = new Set<string>();
  const len = lowerInput.length;
  let wordStart = -1;
  let prevHan = "";
  let hasOtherNonAscii = false;
  const isHan = (c: number) => (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf);

  for (let i = 0; i < len; i += 1) {
    const code = lowerInput.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (wordStart === -1) wordStart = i;
      continue;
    }
    if (wordStart !== -1) {
      const tok = lowerInput.slice(wordStart, i);
      if (!stopWords.has(tok)) tokens.add(tok);
      wordStart = -1;
    }
    if (code >= 128) {
      if (isHan(code)) {
        let end = i;
        while (end < len && isHan(lowerInput.charCodeAt(end))) {
          const ch = lowerInput[end] as string;
          tokens.add(ch);
          if (prevHan.length > 0) tokens.add(prevHan + ch);
          prevHan = ch;
          end += 1;
        }
        if (end - i > 2) tokens.add(lowerInput.slice(i, end));
        i = end - 1;
      } else hasOtherNonAscii = true;
    }
  }
  if (wordStart !== -1) {
    const tok = lowerInput.slice(wordStart);
    if (!stopWords.has(tok)) tokens.add(tok);
  }
  if (hasOtherNonAscii) {
    for (const part of lowerInput.split(/[^\p{L}\p{N}]+/u)) {
      if (part.length > 0 && !stopWords.has(part)) tokens.add(part);
    }
  }
  return tokens;
}

export function countLinesBefore(input: string, offset: number): number {
  let lines = 1;
  for (let i = 0, end = Math.min(offset, input.length); i < end; i += 1) {
    if (input.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function parseSectionsFromMasked(maskedBody: string, rawBody: string): ParsedSection[] {
  const headings: ParsedSection[] = [];
  const slugCounts = new Map<string, number>();
  const stack: Array<{ level: number; heading: string }> = [];
  HEADING_RE.lastIndex = 0;
  for (let m = HEADING_RE.exec(maskedBody); m !== null; m = HEADING_RE.exec(maskedBody)) {
    const marker = m[1];
    const heading =
      /^(#{1,6})\s+(.+?)\s*$/.exec(rawBody.slice(m.index, m.index + m[0].length))?.[2] ?? m[2];
    if (marker === undefined || heading === undefined) continue;
    const level = marker.length;
    while (stack.length > 0 && (stack.at(-1)?.level ?? 0) >= level) stack.pop();
    stack.push({ level, heading });
    const baseSlug =
      stack
        .map((s) => s.heading)
        .join(" ")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
        .replace(/^-+|-+$/g, "") || "section";
    const count = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, count + 1);
    headings.push({
      sectionId: count === 0 ? baseSlug : `${baseSlug}-${count + 1}`,
      headingPath: stack.map((s) => s.heading),
      heading,
      level,
      startOffset: m.index,
      endOffset: rawBody.length,
    });
  }
  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i] as ParsedSection;
    const next = headings.slice(i + 1).find((h) => h.level <= cur.level);
    if (next) cur.endOffset = next.startOffset;
  }
  return headings;
}

const RESERVED_OKF_FILENAMES = new Set(["index.md", "log.md"]);
const RACY_NS = 25_000_000n;
const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
const lenientUtf8 = new TextDecoder("utf-8");
const fileScanCache = new Map<
  string,
  { key: string; file: OkfMarkdownFile; concept: OkfConcept | undefined }
>();

type DiskFileEntry = {
  key: string;
  validUtf8: boolean;
  markdown: string;
  frontmatter: MarkdownFrontmatter;
};
type DiskHashEntry = { key: string; sha256: string };
type DiskCachePayload = {
  v: 1;
  files: Record<string, DiskFileEntry>;
  rawHashes: Record<string, DiskHashEntry>;
};

const isValidDiskFileEntry = (v: unknown): v is DiskFileEntry =>
  isRec(v) &&
  typeof v.key === "string" &&
  typeof v.validUtf8 === "boolean" &&
  typeof v.markdown === "string" &&
  isRec(v.frontmatter) &&
  typeof v.frontmatter.ok === "boolean" &&
  typeof v.frontmatter.hasFrontmatter === "boolean" &&
  (v.frontmatter.ok
    ? isRec(v.frontmatter.data) && typeof v.frontmatter.body === "string"
    : typeof v.frontmatter.error === "string" && typeof v.frontmatter.message === "string");

export const workspaceDiskCache = {
  isRacySafe: (nowNs: bigint, st: { mtimeNs: bigint; ctimeNs: bigint }): boolean =>
    nowNs - st.mtimeNs > RACY_NS && nowNs - st.ctimeNs > RACY_NS,
  async load(
    workspaceRoot: string,
  ): Promise<{ cachePath: string; data: DiskCachePayload } | undefined> {
    let cachePath: string;
    try {
      const res = await safeResolveWorkspacePath(workspaceRoot, ".okfh/cache");
      if (res.absolutePath !== path.join(res.workspaceRoot, ".okfh", "cache")) return undefined;
      const st = await lstat(res.absolutePath);
      if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
      cachePath = path.join(res.absolutePath, "scan-v1.json");
    } catch {
      return undefined;
    }
    try {
      const parsed = JSON.parse(await readFile(cachePath, "utf8")) as unknown;
      if (isRec(parsed) && parsed.v === 1 && isRec(parsed.files) && isRec(parsed.rawHashes)) {
        return {
          cachePath,
          data: {
            v: 1,
            files: parsed.files as Record<string, DiskFileEntry>,
            rawHashes: parsed.rawHashes as Record<string, DiskHashEntry>,
          },
        };
      }
    } catch {
      // Missing, unreadable, or corrupt JSON -> silent fallback
    }
    return { cachePath, data: { v: 1, files: {}, rawHashes: {} } };
  },
  async save(cachePath: string, data: DiskCachePayload): Promise<void> {
    const tmp = `${cachePath}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(data), { encoding: "utf8", flag: "wx" });
      await rename(tmp, cachePath);
    } catch {
      await unlink(tmp).catch(() => {});
    }
  },
};

function buildScannedItem(
  wikiRoot: WorkspacePathResolution,
  absolutePath: string,
  validUtf8: boolean,
  markdown: string,
  frontmatter: MarkdownFrontmatter,
): { file: OkfMarkdownFile; concept: OkfConcept | undefined } {
  const bundlePath = toPosixRelativePath(wikiRoot.absolutePath, absolutePath);
  const workspacePath = toPosixRelativePath(wikiRoot.workspaceRoot, absolutePath);
  const conceptId = bundlePath.slice(0, -3);
  const isReserved = RESERVED_OKF_FILENAMES.has(path.posix.basename(bundlePath));
  const file: OkfMarkdownFile = {
    absolutePath,
    workspacePath,
    bundlePath,
    conceptId,
    isReserved,
    markdown,
    frontmatter,
    validUtf8,
  };
  const { view } = analyzeOkfFile(file);
  const rawTitle = frontmatter.ok ? strVal(frontmatter.data.title) : undefined;
  const concept: OkfConcept | undefined =
    !isReserved && frontmatter.ok && view.type !== undefined
      ? {
          id: conceptId,
          absolutePath,
          workspacePath,
          bundlePath,
          type: view.type,
          ...(rawTitle === undefined ? {} : { title: rawTitle }),
          ...(view.description === undefined ? {} : { description: view.description }),
          ...(view.timestamp === undefined ? {} : { timestamp: view.timestamp }),
          tags: view.tags,
          frontmatter: frontmatter.data,
          body: view.body,
        }
      : undefined;
  return { file, concept };
}

export async function scanConcepts(
  workspaceRoot: string,
  config: { okf: Pick<WorkspaceConfig["okf"], "bundle_root"> },
): Promise<ConceptScanResult> {
  try {
    const wikiRoot = await safeResolveWorkspacePath(workspaceRoot, config.okf.bundle_root);
    const entries = await readdir(wikiRoot.absolutePath, { recursive: true, withFileTypes: true });
    const mdPaths = entries
      .filter((e) => e.isFile() && e.name.endsWith(".md"))
      .map((e) => path.join(e.parentPath, e.name))
      .sort((a, b) => a.localeCompare(b));
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    let diskCachePromise: ReturnType<typeof workspaceDiskCache.load> | undefined;
    const getDiskCache = () => {
      if (diskCachePromise === undefined)
        diskCachePromise = workspaceDiskCache.load(wikiRoot.workspaceRoot);
      return diskCachePromise;
    };
    let diskDirty = false;
    const seenWorkspacePaths = new Set<string>();

    const items = await Promise.all(
      mdPaths.map(async (absolutePath) => {
        const st = await stat(absolutePath, { bigint: true });
        const statKey = `${wikiRoot.workspaceRoot}\0${wikiRoot.absolutePath}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        const racySafe = workspaceDiskCache.isRacySafe(nowNs, st);
        const workspacePath = toPosixRelativePath(wikiRoot.workspaceRoot, absolutePath);
        seenWorkspacePaths.add(workspacePath);

        if (racySafe) {
          const cached = fileScanCache.get(absolutePath);
          if (cached?.key === statKey) return { file: cached.file, concept: cached.concept };
          const disk = await getDiskCache();
          const diskEntry = disk?.data.files[workspacePath];
          if (isValidDiskFileEntry(diskEntry) && diskEntry.key === statKey) {
            const item = buildScannedItem(
              wikiRoot,
              absolutePath,
              diskEntry.validUtf8,
              diskEntry.markdown,
              diskEntry.frontmatter,
            );
            if (fileScanCache.size > 8192) fileScanCache.clear();
            fileScanCache.set(absolutePath, { key: statKey, ...item });
            return item;
          }
        }

        const bytes = await readFile(absolutePath);
        let validUtf8 = true;
        let markdown: string;
        try {
          markdown = fatalUtf8.decode(bytes);
        } catch {
          validUtf8 = false;
          markdown = lenientUtf8.decode(bytes);
        }
        const frontmatter = parseMarkdownFrontmatter(markdown);
        const item = buildScannedItem(wikiRoot, absolutePath, validUtf8, markdown, frontmatter);
        const disk = await getDiskCache();
        if (racySafe) {
          if (fileScanCache.size > 8192) fileScanCache.clear();
          fileScanCache.set(absolutePath, { key: statKey, ...item });
          if (disk) {
            if (Object.keys(disk.data.files).length > 8192) disk.data.files = {};
            disk.data.files[workspacePath] = { key: statKey, validUtf8, markdown, frontmatter };
            diskDirty = true;
          }
        } else {
          fileScanCache.delete(absolutePath);
          if (disk && workspacePath in disk.data.files) {
            delete disk.data.files[workspacePath];
            diskDirty = true;
          }
        }
        return item;
      }),
    );

    if (diskCachePromise !== undefined) {
      const disk = await diskCachePromise;
      if (disk) {
        const bundlePrefix = `${toPosixRelativePath(wikiRoot.workspaceRoot, wikiRoot.absolutePath)}/`;
        for (const k of Object.keys(disk.data.files)) {
          if ((bundlePrefix === "/" || k.startsWith(bundlePrefix)) && !seenWorkspacePaths.has(k)) {
            delete disk.data.files[k];
            diskDirty = true;
          }
        }
        if (diskDirty) await workspaceDiskCache.save(disk.cachePath, disk.data);
      }
    }

    return {
      workspaceRoot: wikiRoot.workspaceRoot,
      wikiRoot: wikiRoot.absolutePath,
      files: items.map((i) => i.file).sort((a, b) => a.bundlePath.localeCompare(b.bundlePath)),
      concepts: items
        .flatMap((i) => (i.concept ? [i.concept] : []))
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Could not scan OKF wiki.";
    throw new ConceptScanError(msg, { wikiRoot: config.okf.bundle_root });
  }
}

export function conceptIdFromPath(markdownPath: string): string {
  const norm = toPosixPath(markdownPath);
  if (!norm.endsWith(".md")) throw new Error(`Concept path must end with .md: ${markdownPath}`);
  return (norm.startsWith("wiki/") ? norm.slice(5) : norm).slice(0, -3);
}
