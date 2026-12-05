import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

export const PATH_OUTSIDE_WORKSPACE = "PATH_OUTSIDE_WORKSPACE" as const;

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

export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export async function safeResolveWorkspacePath(
  workspaceRoot: string,
  input: string,
): Promise<WorkspacePathResolution> {
  if (input.trim().length === 0) {
    throw new WorkspacePathError("Workspace path input must not be empty.", workspaceRoot, input);
  }
  const reqRoot = path.resolve(workspaceRoot);
  const resolvedRoot = await realpathPrefix(reqRoot, reqRoot, ".");
  const candidate = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(resolvedRoot, input);
  const resolvedCandidate = await realpathPrefix(candidate, resolvedRoot, input);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel.length > 0 && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new WorkspacePathError(`Path resolves outside workspace: ${input}`, resolvedRoot, input);
  }
  return {
    workspaceRoot: resolvedRoot,
    absolutePath: resolvedCandidate,
    relativePath: toPosixPath(rel),
  };
}

async function realpathPrefix(candidate: string, root: string, input: string): Promise<string> {
  const tail: string[] = [];
  let cur = candidate;
  while (true) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch (error) {
      const code = errorCode(error);
      if (code === "ELOOP" || (await isSymlink(cur))) {
        throw new WorkspacePathError(`Path resolves outside workspace: ${input}`, root, input);
      }
      if (code !== "ENOENT") throw error;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(candidate);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function isSymlink(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isSymbolicLink();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}
