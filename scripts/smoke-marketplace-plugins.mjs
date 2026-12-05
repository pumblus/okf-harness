import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const pluginId = "okf-harness@okf-harness";
const hostSkill = "skills/okf-harness/SKILL.md";
const expectedRefs = "discovery.md repair.md setup.md"
  .split(" ")
  .map((f) => `skills/okf-harness/references/${f}`);

await withTemp("codex", "CODEX_HOME", async (env) => {
  jRun("codex", ["plugin", "marketplace", "add", repoRoot, "--json"], env);
  const avail = jRun(
    "codex",
    ["plugin", "list", "--marketplace", "okf-harness", "--available", "--json"],
    env,
  );
  assert.equal(avail.available?.[0]?.pluginId, pluginId);
  const inst = jRun("codex", ["plugin", "add", pluginId, "--json"], env);
  assert.equal(inst.pluginId, pluginId);
  assert.deepEqual(await listFiles(inst.installedPath), [
    "README.md",
    "plugin.json",
    hostSkill,
    ...expectedRefs,
  ]);
  await assertHostSkill(inst.installedPath);
  const [installed, repoManifest] = await Promise.all([
    readJson(path.join(inst.installedPath, "plugin.json")),
    readJson(path.join(repoRoot, "plugins/agent-plugins/okf-harness/plugin.json")),
  ]);
  assert.deepEqual(
    installed.extensions["com.openai"].interface,
    repoManifest.extensions["com.openai"].interface,
  );
});

await withTemp("claude", "HOME", async (env) => {
  for (const target of [".claude-plugin/marketplace.json", "plugins/claude/okf-harness"]) {
    run("claude", ["plugin", "validate", "--strict", target], env);
  }
  run("claude", ["plugin", "marketplace", "add", repoRoot, "--scope", "user"], env);
  assert.equal(
    jRun("claude", ["plugin", "list", "--available", "--json"], env).available?.[0]?.pluginId,
    pluginId,
  );
  run("claude", ["plugin", "install", pluginId, "--scope", "user"], env);
  const [inst] = jRun("claude", ["plugin", "list", "--json"], env);
  assert.equal(inst.id, pluginId);
  assert.match(
    run("claude", ["plugin", "details", "okf-harness"], env),
    /Skills \(1\)\s+okf-harness/,
  );
  assert.deepEqual(await listFiles(inst.installPath), [
    ".claude-plugin/plugin.json",
    hostSkill,
    ...expectedRefs,
  ]);
  await assertHostSkill(inst.installPath);
});

console.log("marketplace plugin smoke passed");

async function withTemp(label, envKey, fn) {
  const temp = await mkdtemp(path.join(tmpdir(), `okfh-${label}-marketplace-`));
  const sub = path.join(temp, label);
  await mkdir(sub);
  try {
    await fn({ ...process.env, [envKey]: sub });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function run(command, args, env) {
  const res = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${res.status})\n${res.stdout}\n${res.stderr}`,
    );
  return res.stdout;
}
function jRun(cmd, args, env) {
  return JSON.parse(run(cmd, args, env));
}
async function readJson(p) {
  return JSON.parse(await readFile(p, "utf8"));
}

async function listFiles(root) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
}

async function assertHostSkill(root) {
  const skill = await readFile(path.join(root, hostSkill), "utf8");
  for (const re of [
    /^name: okf-harness$/m,
    /^ {2}okf-harness-entrypoint: "host"$/m,
    /npx @okf-harness\/setup@latest launch/,
    /check --json/,
  ]) {
    assert.match(skill, re);
  }
  assert.doesNotMatch(skill, /npm install -g @okf-harness\/cli/);
  assert.doesNotMatch(skill, /^name: okf-harness-bootstrap$/m);
}
