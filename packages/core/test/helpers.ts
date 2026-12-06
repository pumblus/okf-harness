import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

export const validWorkspaceFixture = path.resolve("packages/core/test/fixtures/valid-workspace");

export async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

export async function copyValidWorkspace(dirName?: string): Promise<string> {
  const root = await makeTempDir("okfh-core-");
  const workspaceRoot = dirName ? path.join(root, dirName) : root;
  await cp(validWorkspaceFixture, workspaceRoot, { recursive: true });
  return workspaceRoot;
}

export async function writeWsFile(
  workspaceRoot: string,
  relPath: string,
  contents: string | Buffer,
): Promise<string> {
  const fullPath = path.join(workspaceRoot, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, contents);
  return fullPath;
}
