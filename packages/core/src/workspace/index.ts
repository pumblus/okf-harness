import { access, lstat, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { type CheckResult, runCheckPipeline } from "../check/index.js";
import type { WorkspaceConfig } from "../config/index.js";
import { readWorkspaceSnapshot } from "../lineage/index.js";
import { type LintResult, lintWorkspace } from "../lint/index.js";
import { errorCode, toPosixRelativePath } from "../paths/index.js";
import { harnessRuntimeVersion } from "../version.js";

export type WorkspaceWarning = { code: string; message: string };
export type InitWorkspaceOptions = {
  workspaceRoot: string;
  name: string;
  now?: Date;
  dryRun?: boolean;
};
export type InitWorkspaceResult = {
  workspaceRoot: string;
  name: string;
  dryRun: boolean;
  files: string[];
  directories: string[];
  lint: LintResult;
  warnings: WorkspaceWarning[];
};
export type WorkspacePlanFile = { path: string; contents: string };
export type WorkspacePlan = {
  name: string;
  createdAt: string;
  directories: string[];
  files: WorkspacePlanFile[];
  warnings: WorkspaceWarning[];
};
export type WorkspaceStatus = {
  workspaceRoot: string;
  initialized: boolean;
  name?: string;
  wikiFiles: number;
  concepts: number;
  lint: LintResult;
  check: CheckResult;
  warnings: WorkspaceWarning[];
};

export const WORKSPACE_NOT_FOUND = "WORKSPACE_NOT_FOUND" as const;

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

const WORKSPACE_DIRS = [
  ".agents/skills",
  ".claude/skills",
  ".codex",
  ".okfh/cache",
  ".okfh/reports",
  "raw/assets",
  "raw/inbox",
  "raw/sources",
  "wiki/decisions",
  "wiki/entities",
  "wiki/projects",
  "wiki/questions",
  "wiki/references",
  "wiki/topics",
];

const WIKI_SECTIONS: ReadonlyArray<[string, string]> = [
  ["decisions", "Decisions"],
  ["entities", "Entities"],
  ["projects", "Projects"],
  ["questions", "Questions"],
  ["references", "References"],
  ["topics", "Topics"],
];

export async function initWorkspace(options: InitWorkspaceOptions): Promise<InitWorkspaceResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const plan = createWorkspacePlan(
    options.now === undefined ? { name: options.name } : { name: options.name, now: options.now },
  );
  await assertInitializable(workspaceRoot);
  if (options.dryRun === true) {
    return {
      workspaceRoot,
      name: plan.name,
      dryRun: true,
      files: plan.files.map((f) => f.path),
      directories: plan.directories,
      lint: { ok: true, issues: [] },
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
    dryRun: false,
    files: plan.files.map((f) => f.path),
    directories: plan.directories,
    lint: await lintWorkspace(workspaceRoot),
    warnings: plan.warnings,
  };
}

export async function readWorkspaceStatus(workspaceRootInput: string): Promise<WorkspaceStatus> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const snapshot = await readWorkspaceSnapshot(workspaceRoot);
  const { lint, check } = await runCheckPipeline(snapshot);
  if (snapshot.config === undefined) {
    let initialized = false;
    try {
      await lstat(path.join(workspaceRoot, "okfh.config.yaml"));
      initialized = true;
    } catch (error) {
      const code = errorCode(error);
      initialized = code !== "ENOENT" && code !== "ENOTDIR";
    }
    return { workspaceRoot, initialized, wikiFiles: 0, concepts: 0, lint, check, warnings: [] };
  }
  return {
    workspaceRoot,
    initialized: true,
    name: snapshot.config.workspace.name,
    wikiFiles: snapshot.files.length,
    concepts: snapshot.conceptCount,
    lint,
    check,
    warnings: [],
  };
}

export async function resolveWorkspaceRoot(options: {
  workspaceRoot?: string | undefined;
  startDir?: string | undefined;
}): Promise<string> {
  if (options.workspaceRoot !== undefined && options.workspaceRoot.trim().length > 0) {
    return path.resolve(options.workspaceRoot);
  }
  const startDir = path.resolve(options.startDir ?? process.cwd());
  const nearest = await findNearestWorkspaceRoot(startDir);
  if (nearest === undefined) {
    throw new WorkspaceResolutionError(
      "Could not find okfh.config.yaml in the current directory or its parents.",
      startDir,
    );
  }
  return nearest;
}

async function findNearestWorkspaceRoot(startDir: string): Promise<string | undefined> {
  let cur = startDir;
  while (true) {
    try {
      await access(path.join(cur, "okfh.config.yaml"));
      return cur;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

async function assertInitializable(workspaceRoot: string): Promise<void> {
  const parentWs = await findNearestWorkspaceRoot(path.dirname(workspaceRoot));
  if (parentWs !== undefined) {
    throw new WorkspaceInitError(
      `Cannot initialize a workspace inside existing OKF Harness workspace: ${parentWs}.`,
      "INIT_NESTED_WORKSPACE",
    );
  }
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory()) {
      throw new WorkspaceInitError(
        "Workspace path exists and is not a directory.",
        "INIT_NOT_DIRECTORY",
      );
    }
    if ((await readdir(workspaceRoot)).length > 0) {
      throw new WorkspaceInitError("Workspace path exists and is not empty.", "INIT_NOT_EMPTY");
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
}

export function createWorkspacePlan(options: { name: string; now?: Date }): WorkspacePlan {
  const createdAt = (options.now ?? new Date()).toISOString();
  const config: WorkspaceConfig = {
    version: "0.1",
    workspace: { name: options.name, created_at: createdAt },
    runtime: { version: harnessRuntimeVersion },
    okf: { bundle_root: "wiki", profile: "okf-harness-default" },
    paths: {
      raw_inbox: "raw/inbox",
      raw_sources: "raw/sources",
      wiki_root: "wiki",
      manifest: ".okfh/manifest.jsonl",
    },
    safety: { max_files_changed_per_ingest: 20 },
  };
  const files: WorkspacePlanFile[] = [
    { path: "README.md", contents: `# ${options.name}\n\nThis is an OKF Harness workspace.\n` },
    {
      path: "AGENTS.md",
      contents:
        "# OKF Harness workspace\n\nPlaceholder. Install agent guidance with okfh init or okfh agent.\n",
    },
    { path: "CLAUDE.md", contents: "@AGENTS.md\n" },
    { path: ".agents/skills/.gitkeep", contents: "" },
    { path: ".claude/skills/.gitkeep", contents: "" },
    { path: ".codex/.gitkeep", contents: "" },
    {
      path: ".gitignore",
      contents:
        "# OKF Harness generated caches\n.okfh/cache/\n.okfh/*.sqlite\n.okfh/backlinks.json\n.okfh/reports/graph.html\n.okfh/reports/*.tmp\n\n# OS\n.DS_Store\n\n# Secrets\n.env\n.env.*\n!.env.example\n",
    },
    { path: ".okfh/cache/.gitkeep", contents: "" },
    { path: ".okfh/manifest.jsonl", contents: "" },
    { path: ".okfh/reports/.gitkeep", contents: "" },
    { path: "okfh.config.yaml", contents: stringifyYaml(config) },
    {
      path: "raw/assets/README.md",
      contents: "# Assets\n\nStore local assets referenced by wiki pages here.\n",
    },
    {
      path: "raw/inbox/README.md",
      contents:
        "# Inbox\n\nDrop unregistered source material here before adding it to OKF Harness.\n",
    },
    {
      path: "raw/sources/README.md",
      contents:
        "# Sources\n\nRegistered raw sources live here and should not be edited in place.\n",
    },
    {
      path: "wiki/index.md",
      contents: `# ${options.name} Wiki\n\n## Concepts\n\n- [Topics](/topics/index.md)\n- [References](/references/index.md)\n`,
    },
    ...WIKI_SECTIONS.map(([dir, label]) => ({
      path: `wiki/${dir}/index.md`,
      contents: `# ${label}\n\nNo entries yet.\n`,
    })),
  ].map((f) => ({ path: toPosixRelativePath(".", f.path), contents: f.contents }));

  return { name: options.name, createdAt, directories: [...WORKSPACE_DIRS], files, warnings: [] };
}
