import { readFile, writeFile } from "node:fs/promises";
import { parseDocument, parse as parseYaml } from "yaml";
import { safeResolveWorkspacePath } from "../paths/index.js";
import { harnessRuntimeVersion } from "../version.js";

export const CONFIG_INVALID = "CONFIG_INVALID" as const;

const EXACT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export type WorkspaceConfig = {
  version: "0.1";
  workspace: { name: string; created_at: string };
  runtime?: { version: string } | undefined;
  okf: { bundle_root: string; profile: string };
  agents?:
    | {
        tier1: { claude: boolean; codex: boolean };
        tier2: { pi: boolean; opencode: boolean };
      }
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

export class WorkspaceConfigError extends Error {
  readonly code = CONFIG_INVALID;
  constructor(readonly issues: ConfigIssue[]) {
    super(issues.map((issue) => issue.message).join("; "));
    this.name = "WorkspaceConfigError";
  }
}

export type RuntimePinRecord = {
  version: string;
  state: "recorded" | "already-pinned" | "would-record";
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isSafeRelPath = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  !v.startsWith("/") &&
  !v.includes("\\") &&
  v.split("/").every((s) => s.length > 0 && s !== "..");

export function parseWorkspaceConfig(source: string): WorkspaceConfigParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          code: CONFIG_INVALID,
          path: "<yaml>",
          message: error instanceof Error ? error.message : "Invalid YAML.",
        },
      ],
    };
  }
  const issues: ConfigIssue[] = [];
  const fail = (p: string, message: string) =>
    issues.push({ code: CONFIG_INVALID, path: p, message });
  const strictObj = (
    val: unknown,
    p: string,
    allowed: readonly string[],
  ): Record<string, unknown> | undefined => {
    if (!isRec(val)) {
      fail(p, `${p} must be an object.`);
      return undefined;
    }
    if (Object.keys(val).some((k) => !allowed.includes(k))) {
      fail(p, `Unrecognized keys in ${p}.`);
    }
    return val;
  };
  const nonEmptyStr = (obj: Record<string, unknown>, key: string, p: string): string => {
    const val = obj[key];
    if (typeof val !== "string" || val.length === 0) {
      fail(`${p}.${key}`, `${p}.${key} must be a non-empty string.`);
      return "";
    }
    return val;
  };
  const relPathField = (obj: Record<string, unknown>, key: string, p: string): string => {
    const val = obj[key];
    if (!isSafeRelPath(val)) {
      fail(
        `${p}.${key}`,
        "Path must be a non-empty workspace-relative POSIX path without traversal.",
      );
      return "";
    }
    return val;
  };

  const root = strictObj(raw, "<root>", [
    "version",
    "workspace",
    "runtime",
    "okf",
    "agents",
    "paths",
    "safety",
  ]);
  const rawBundleRoot =
    isRec(raw) && isRec(raw.okf) && isSafeRelPath(raw.okf.bundle_root)
      ? raw.okf.bundle_root
      : undefined;
  if (!root)
    return {
      ok: false,
      issues,
      ...(rawBundleRoot === undefined ? {} : { bundleRoot: rawBundleRoot }),
    };

  if (root.version !== 0.1 && root.version !== "0.1") fail("version", 'version must be "0.1".');

  const ws = strictObj(root.workspace, "workspace", ["name", "created_at"]);
  const wsName = ws ? nonEmptyStr(ws, "name", "workspace") : "";
  const wsCreated = ws ? nonEmptyStr(ws, "created_at", "workspace") : "";

  let runtime: { version: string } | undefined;
  if (root.runtime !== undefined) {
    const rt = strictObj(root.runtime, "runtime", ["version"]);
    if (rt) {
      if (typeof rt.version !== "string" || !EXACT_SEMVER_RE.test(rt.version)) {
        fail(
          "runtime.version",
          "Runtime pin must be an exact version such as 0.6.0, not a range or a dist-tag.",
        );
      } else {
        runtime = { version: rt.version };
      }
    }
  }

  const okf = strictObj(root.okf, "okf", ["bundle_root", "profile"]);
  const bundleRoot = okf ? relPathField(okf, "bundle_root", "okf") : "";
  const profile = okf ? nonEmptyStr(okf, "profile", "okf") : "";

  let agents: WorkspaceConfig["agents"];
  if (root.agents !== undefined) {
    const ag = strictObj(root.agents, "agents", ["tier1", "tier2"]);
    const t1 = ag ? strictObj(ag.tier1, "agents.tier1", ["claude", "codex"]) : undefined;
    const t2 = ag ? strictObj(ag.tier2, "agents.tier2", ["pi", "opencode"]) : undefined;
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

  const paths = strictObj(root.paths, "paths", [
    "raw_inbox",
    "raw_sources",
    "wiki_root",
    "manifest",
  ]);
  const raw_inbox = paths ? relPathField(paths, "raw_inbox", "paths") : "";
  const raw_sources = paths ? relPathField(paths, "raw_sources", "paths") : "";
  const wiki_root = paths ? relPathField(paths, "wiki_root", "paths") : "";
  const manifest = paths ? relPathField(paths, "manifest", "paths") : "";

  const safety = strictObj(root.safety, "safety", [
    "raw_sources_immutable",
    "require_git_checkpoint_before_agent_write",
    "max_files_changed_per_ingest",
  ]);
  let maxFiles = 0;
  if (safety) {
    if (
      safety.raw_sources_immutable !== undefined &&
      typeof safety.raw_sources_immutable !== "boolean"
    ) {
      fail("safety.raw_sources_immutable", "Expected boolean.");
    }
    if (
      safety.require_git_checkpoint_before_agent_write !== undefined &&
      typeof safety.require_git_checkpoint_before_agent_write !== "boolean"
    ) {
      fail("safety.require_git_checkpoint_before_agent_write", "Expected boolean.");
    }
    const max = safety.max_files_changed_per_ingest;
    if (typeof max !== "number" || !Number.isInteger(max) || max <= 0) {
      fail("safety.max_files_changed_per_ingest", "Expected positive integer.");
    } else {
      maxFiles = max;
    }
  }

  if (issues.length === 0 && bundleRoot !== wiki_root) {
    fail("paths.wiki_root", "paths.wiki_root must match okf.bundle_root.");
  }
  if (issues.length > 0) {
    return {
      ok: false,
      issues,
      ...(rawBundleRoot === undefined ? {} : { bundleRoot: rawBundleRoot }),
    };
  }

  return {
    ok: true,
    config: {
      version: "0.1",
      workspace: { name: wsName, created_at: wsCreated },
      ...(runtime === undefined ? {} : { runtime }),
      okf: { bundle_root: bundleRoot, profile },
      ...(agents === undefined ? {} : { agents }),
      paths: { raw_inbox, raw_sources, wiki_root, manifest },
      safety: {
        ...(safety?.raw_sources_immutable === undefined
          ? {}
          : { raw_sources_immutable: safety.raw_sources_immutable as boolean }),
        ...(safety?.require_git_checkpoint_before_agent_write === undefined
          ? {}
          : {
              require_git_checkpoint_before_agent_write:
                safety.require_git_checkpoint_before_agent_write as boolean,
            }),
        max_files_changed_per_ingest: maxFiles,
      },
    },
  };
}

export async function readWorkspaceConfig(
  workspaceRoot: string,
): Promise<WorkspaceConfigParseResult> {
  try {
    const { absolutePath } = await safeResolveWorkspacePath(workspaceRoot, "okfh.config.yaml");
    return parseWorkspaceConfig(await readFile(absolutePath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          code: CONFIG_INVALID,
          path: "okfh.config.yaml",
          message: error instanceof Error ? error.message : "Could not read workspace config.",
        },
      ],
    };
  }
}

export async function loadWorkspaceConfig(workspaceRoot: string): Promise<WorkspaceConfig> {
  const result = await readWorkspaceConfig(workspaceRoot);
  if (!result.ok) throw new WorkspaceConfigError(result.issues);
  return result.config;
}

export async function recordRuntimePin(
  workspaceRoot: string,
  options: { dryRun?: boolean | undefined } = {},
): Promise<RuntimePinRecord> {
  let configPath: string;
  let contents: string;
  try {
    configPath = (await safeResolveWorkspacePath(workspaceRoot, "okfh.config.yaml")).absolutePath;
    contents = await readFile(configPath, "utf8");
  } catch (error) {
    throw new WorkspaceConfigError([
      {
        code: CONFIG_INVALID,
        path: "okfh.config.yaml",
        message: error instanceof Error ? error.message : "Could not read workspace config.",
      },
    ]);
  }
  const parsed = parseWorkspaceConfig(contents);
  if (!parsed.ok) throw new WorkspaceConfigError(parsed.issues);
  if (parsed.config.runtime?.version !== undefined) {
    return { version: parsed.config.runtime.version, state: "already-pinned" };
  }
  if (options.dryRun === true) return { version: harnessRuntimeVersion, state: "would-record" };
  const doc = parseDocument(contents);
  doc.setIn(["runtime", "version"], harnessRuntimeVersion);
  await writeFile(configPath, String(doc), "utf8");
  return { version: harnessRuntimeVersion, state: "recorded" };
}
