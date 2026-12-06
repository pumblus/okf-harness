import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { runCli } from "../src/index.js";

export async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(prefix.includes(path.sep) ? prefix : path.join(tmpdir(), prefix));
  onTestFinished(() => rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

export async function removeRuntimePin(workspace: string): Promise<void> {
  const configPath = path.join(workspace, "okfh.config.yaml");
  const config = await readFile(configPath, "utf8");
  const withoutPin = config.replace(/runtime:\n {2}version: .*\n/, "");
  if (withoutPin === config) throw new Error("workspace config carries no runtime pin to remove");
  await writeFile(configPath, withoutPin, "utf8");
}

export async function runTextCli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    writeOut: (chunk) => {
      stdout += chunk;
    },
    writeErr: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode, stdout, stderr };
}

export async function runJsonCli(argv: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON integration tests need loose nested access.
  result: any;
  // biome-ignore lint/suspicious/noExplicitAny: CLI JSON integration tests need loose nested access.
  error: any;
}> {
  const { exitCode, stdout, stderr } = await runTextCli(argv);
  return {
    exitCode,
    stdout,
    stderr,
    result: stdout.length > 0 ? JSON.parse(stdout) : undefined,
    error: stderr.trim().startsWith("{") ? JSON.parse(stderr) : undefined,
  };
}

export const okfh = (...args: string[]) => runJsonCli(["node", "okfh", ...args, "--json"]);
export const okfhText = (...args: string[]) => runTextCli(["node", "okfh", ...args]);

export async function initWs(agents = "none", dirName = "ai-research") {
  const root = await makeTempDir("okfh-cli-");
  const workspace = path.join(root, dirName);
  const res = await okfh("init", workspace, "--name", "AI Research", "--agents", agents);
  if (res.exitCode !== 0) throw new Error(`init failed: ${res.stderr}`);
  return { root, workspace };
}

export const llmWikiV1 =
  "# LLM Wiki\n\nSource: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f\n\nThe LLM incrementally builds and maintains a persistent wiki between the user and raw sources.\n";
export const llmWikiV2 = `${llmWikiV1}\nThe wiki is a persistent, compounding artifact that is kept current instead of re-derived on every query.\n`;
const okfSpec =
  "# Open Knowledge Format\n\nSource: https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md\n\nOKF is an open, human- and agent-friendly format for representing knowledge.\nIt is intentionally minimal: a directory of markdown files with YAML frontmatter.\n";

export function compoundingKnowledgeTopic(overview: string): string {
  return `---\ntype: Topic\ntitle: Compounding Knowledge\ndescription: Persistent synthesis maintained by an agent.\n---\n\n# Overview\n\n${overview}\n\n# Citations\n\n- [LLM Wiki Source](/references/llm-wiki-source.md)\n`;
}

export const NO_SUBSTRATE_WORDS = /\b(?:git|commit|hash|branch)\b|\.git(?:ignore)?\b/i;
export function scrubOpaqueTokens(raw: string): string {
  return raw
    .replace(/\bcompletion_[A-Za-z0-9_-]+\b/g, "completion_<id>")
    .replace(/\bokfh-[a-z-]+-[A-Za-z0-9_-]{6,}\b/g, "okfh-<tmp>");
}
type RegisteredSource = { id: string; path: string; [field: string]: unknown };

export async function addSource(workspace: string, input: string): Promise<RegisteredSource> {
  const added = await okfh("source", "add", input, "--workspace", workspace);
  if (added.exitCode !== 0) throw new Error(`source add failed: ${added.stderr}`);
  return added.result.data.source as RegisteredSource;
}

export async function seedPublicEvolutionWorkspace(root: string) {
  const workspace = path.join(root, "workspace");
  const inputs = path.join(root, "public-sources");
  const llmWikiInput = path.join(inputs, "llm-wiki.md");
  const okfInput = path.join(inputs, "okf-spec.md");
  const init = await okfh("init", workspace, "--name", "Public Knowledge", "--agents", "none");
  if (init.exitCode !== 0) throw new Error(`init failed: ${init.stderr}`);
  await mkdir(inputs, { recursive: true });
  await writeFile(llmWikiInput, llmWikiV1, "utf8");
  await writeFile(okfInput, okfSpec, "utf8");
  const llmWiki = await addSource(workspace, llmWikiInput);
  const okf = await addSource(workspace, okfInput);
  await writeFile(
    path.join(workspace, "wiki/references/llm-wiki-source.md"),
    `---\ntype: Reference\ntitle: LLM Wiki Source\ndescription: Public source for the agent-maintained wiki pattern.\nresource: ${llmWiki.path}\nokfh:\n  source_id: ${llmWiki.id}\n---\n\n# Summary\n\nThe source describes an LLM-maintained wiki between users and raw source material.\n`,
  );
  await writeFile(
    path.join(workspace, "wiki/topics/compounding-knowledge.md"),
    compoundingKnowledgeTopic(
      "Compounding Knowledge is built once in a persistent wiki and maintained as sources evolve.",
    ),
  );
  await writeFile(
    path.join(workspace, "wiki/references/okf-source.md"),
    `---\ntype: Reference\ntitle: OKF Specification Source\ndescription: Public source for the Open Knowledge Format.\nresource: ${okf.path}\nokfh:\n  source_id: ${okf.id}\n---\n\n# Summary\n\nThe source specifies a portable markdown knowledge format.\n`,
  );
  await writeFile(
    path.join(workspace, "wiki/topics/portable-knowledge.md"),
    "---\ntype: Topic\ntitle: Portable Knowledge\ndescription: Knowledge represented in portable files.\n---\n\n# Overview\n\nPortable Knowledge uses markdown files with YAML frontmatter.\n\n# Citations\n\n- [OKF Specification Source](/references/okf-source.md)\n",
  );
  return { workspace, llmWikiInput, llmWiki, okf };
}

export async function listRawSourceFiles(workspace: string): Promise<string[]> {
  const root = path.join(workspace, "raw/sources");
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) =>
      path
        .join("raw/sources", path.relative(root, path.join(e.parentPath, e.name)))
        .split(path.sep)
        .join(path.posix.sep),
    )
    .sort();
}

export async function useFakeDoctorEnv() {
  const root = await mkdtemp(path.join(tmpdir(), "okfh-doctor-env-"));
  const home = path.join(root, "home");
  const codexStateDirectory = path.join(root, ".codex");
  const claudeHome = path.join(root, ".claude");
  const bin = path.join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  for (const name of ["npm", "pnpm"]) {
    if (process.platform !== "win32") {
      await writeFakeExecutable(bin, name);
    }
    await writeFile(path.join(bin, `${name}.cmd`), "@exit /b 0\r\n", "utf8");
    await chmod(path.join(bin, `${name}.cmd`), 0o755);
  }
  const pathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");
  const runtimePath = process.env.PATH ?? process.env.Path ?? process.env.path;
  const keys = [
    ...new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "PATH", "USERPROFILE", ...pathKeys]),
  ];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of pathKeys) delete process.env[k];
  const fakePath =
    process.platform === "win32"
      ? [bin, path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(";")
      : bin;
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  process.env.CODEX_HOME = codexStateDirectory;
  process.env.HOME = home;
  process.env.PATH = fakePath;
  delete process.env.USERPROFILE;
  return {
    paths: { claudeHome, codexStateDirectory, runtimePath },
    restore: async () => {
      for (const k of keys) {
        if (previous[k] === undefined) delete process.env[k];
        else process.env[k] = previous[k];
      }
      await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

export async function writeFakeExecutable(bin: string, name: string): Promise<void> {
  await mkdir(bin, { recursive: true });
  const executable = path.join(bin, name);
  await writeFile(executable, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(executable, 0o755);
}
