import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { loadWorkspaceConfig } from "../config/index.js";
import { errorCode } from "../paths/index.js";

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

const INITIAL_SUBJECT = "OKF Harness workspace initialized";
const CHECKPOINT_SUBJECT = "OKF Harness workspace checkpoint";
const RESTORE_SUBJECT = "OKF Harness workspace restore";
const COMPLETION_PREFIX = "completion_";
const AUTHOR_FLAGS = [
  "-c",
  "user.name=OKF Harness",
  "-c",
  "user.email=workspace@okf-harness.local",
  "-c",
  "commit.gpgSign=false",
];
const execFileAsync = promisify(execFile);

type RecoveryAction = "initialize" | "read" | "write";
const FAILURES: Record<RecoveryAction, { message: string; code: string }> = {
  initialize: {
    message: "Workspace recovery could not be initialized.",
    code: "RECOVERY_INIT_FAILED",
  },
  read: { message: "Workspace recovery could not be read.", code: "RECOVERY_READ_FAILED" },
  write: { message: "Workspace recovery could not be completed.", code: "RECOVERY_WRITE_FAILED" },
};

export async function initializeRecovery(workspaceRootInput: string): Promise<void> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  const config = await loadWorkspaceConfig(workspaceRoot);
  const env = recoveryEnv(config.workspace.created_at);
  await runGit(workspaceRoot, ["init", "--quiet"], "initialize", env);
  await runGit(workspaceRoot, ["add", "--all"], "initialize", env);
  await runGit(
    workspaceRoot,
    [...AUTHOR_FLAGS, "commit", "--quiet", "--no-verify", "-m", INITIAL_SUBJECT],
    "initialize",
    env,
  );
}

export async function createCheckpoint(
  workspaceRootInput: string,
  judgment: string,
): Promise<Completion> {
  const trimmed = judgment.trim();
  if (trimmed.length === 0) {
    throw new RecoveryError("A judgment is required to create a checkpoint.", "JUDGMENT_REQUIRED");
  }
  const workspaceRoot = path.resolve(workspaceRootInput);
  await loadWorkspaceConfig(workspaceRoot);
  if (!(await hasGitDir(workspaceRoot)) || !(await hasHead(workspaceRoot))) {
    await initializeRecovery(workspaceRoot);
  }
  await runGit(workspaceRoot, ["add", "--all"], "write");
  await runGit(
    workspaceRoot,
    [
      ...AUTHOR_FLAGS,
      "commit",
      "--quiet",
      "--no-verify",
      "--allow-empty",
      "-m",
      CHECKPOINT_SUBJECT,
      "-m",
      trimmed,
    ],
    "write",
  );
  const [completion] = await listCompletions(workspaceRoot);
  if (completion === undefined) {
    throw new RecoveryError("Workspace recovery could not be read.", "RECOVERY_READ_FAILED");
  }
  return completion;
}

export async function restoreCompletion(
  workspaceRootInput: string,
  completionId: string,
): Promise<Completion> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  await loadWorkspaceConfig(workspaceRoot);
  const completion = (await listCompletions(workspaceRoot)).find((c) => c.id === completionId);
  if (completion === undefined) {
    throw new RecoveryError("The completion could not be found.", "COMPLETION_NOT_FOUND");
  }
  const pending = await runGit(workspaceRoot, ["status", "--porcelain"], "read");
  if (pending.trim().length > 0) {
    throw new RecoveryError(
      "The workspace has changes that are not part of a completion yet.",
      "WORKSPACE_NOT_SEALED",
    );
  }
  const rev = Buffer.from(completion.id.slice(COMPLETION_PREFIX.length), "base64url").toString(
    "hex",
  );
  await runGit(workspaceRoot, ["read-tree", "--reset", "-u", rev], "write");
  await runGit(
    workspaceRoot,
    [...AUTHOR_FLAGS, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", RESTORE_SUBJECT],
    "write",
  );
  return completion;
}

export async function listCompletions(workspaceRootInput: string): Promise<Completion[]> {
  const workspaceRoot = path.resolve(workspaceRootInput);
  await loadWorkspaceConfig(workspaceRoot);
  if (!(await hasGitDir(workspaceRoot)) || !(await hasHead(workspaceRoot))) return [];
  const stdout = await runGit(workspaceRoot, ["log", "-z", "--format=%H%x00%s%x00%b"], "read");
  const fields = stdout.split("\0");
  const revs: Array<Completion & { subject: string }> = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const hash = fields[i];
    if (!hash) continue;
    revs.push({
      id: `${COMPLETION_PREFIX}${Buffer.from(hash, "hex").toString("base64url")}`,
      subject: fields[i + 1] ?? "",
      judgment: fields[i + 2]?.trim() ?? "",
    });
  }
  const baseline = revs.findIndex((r) => r.subject === INITIAL_SUBJECT);
  return baseline === -1
    ? []
    : revs
        .slice(0, baseline)
        .filter((r) => r.subject !== RESTORE_SUBJECT)
        .map(({ id, judgment }) => ({ id, judgment }));
}

async function hasHead(workspaceRoot: string): Promise<boolean> {
  const count = await runGit(workspaceRoot, ["rev-list", "--all", "--count"], "read");
  return (Number.parseInt(count.trim(), 10) || 0) > 0;
}

async function hasGitDir(workspaceRoot: string): Promise<boolean> {
  try {
    await lstat(path.join(workspaceRoot, ".git"));
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new RecoveryError("Workspace recovery could not be read.", "RECOVERY_READ_FAILED");
  }
}

async function runGit(
  workspaceRoot: string,
  args: string[],
  action: RecoveryAction,
  env: NodeJS.ProcessEnv = recoveryEnv(),
): Promise<string> {
  try {
    return (await execFileAsync("git", args, { cwd: workspaceRoot, env })).stdout;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new RecoveryError(
        "Workspace recovery is unavailable on this machine.",
        "RECOVERY_UNAVAILABLE",
      );
    }
    throw new RecoveryError(FAILURES[action].message, FAILURES[action].code);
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
