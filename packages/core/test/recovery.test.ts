import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createCheckpoint,
  createWorkspacePlan,
  initializeRecovery,
  initWorkspace,
  listCompletions,
  PATH_OUTSIDE_WORKSPACE,
  restoreCompletion,
} from "../src/index.js";
import { makeTempDir, writeWsFile } from "./helpers.js";

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(gunzip);

const hasGitBinary = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;
const NO_SUBSTRATE_WORDS = /git|commit|hash|branch/i;
const safeSegArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/);

async function withNoGitPath<T>(fn: () => Promise<T>): Promise<T> {
  const pathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");
  const saved = pathKeys.map((k) => [k, process.env[k]] as const);
  for (const k of pathKeys) delete process.env[k];
  process.env.PATH = "";
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env).filter((key) => key.toLowerCase() === "path")) {
      delete process.env[k];
    }
    for (const [k, v] of saved) {
      if (v !== undefined) process.env[k] = v;
    }
  }
}

async function readAllTrackedFiles(ws: string): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  async function walk(relDir: string): Promise<void> {
    const absDir = relDir === "" ? ws : path.join(ws, relDir);
    const entries = (await readdir(absDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (
        rel === ".git" ||
        rel === ".okfh/recovery" ||
        rel === ".okfh/cache" ||
        rel === ".okfh/reports" ||
        rel === ".okfh/source-add.lock" ||
        rel === ".okfh/backlinks.json" ||
        entry.name === ".DS_Store"
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        result.set(rel, await readFile(path.join(ws, rel)));
      }
    }
  }
  await walk("");
  return result;
}

type LedgerRow = {
  id: string;
  kind: "baseline" | "checkpoint" | "restore";
  created_at: string;
  judgment?: string;
  restored_from?: string;
  files: Record<string, { sha256: string; size: number }>;
};

async function readLedger(ws: string): Promise<LedgerRow[]> {
  const raw = await readFile(path.join(ws, ".okfh/recovery/ledger.jsonl"), "utf8");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LedgerRow);
}

describe("@okf-harness/core pure-Node workspace recovery (ADR-0057)", () => {
  it("runs full lifecycle with git removed from PATH, creates no .git, deduplicates objects, and adopts bare workspaces", async () => {
    const plan = createWorkspacePlan({ name: "Gitignore Check" });
    expect(plan.files.find((f) => f.path === ".gitignore")?.contents).toContain(".okfh/recovery/");

    await withNoGitPath(async () => {
      const root = await makeTempDir("okfh-rec-nogit-");
      const ws = path.join(root, "ws");
      await initWorkspace({ workspaceRoot: ws, name: "No Git WS" });
      await initializeRecovery(ws);

      // Pure-Node storage exists and .git is never created
      await expect(access(path.join(ws, ".okfh/recovery/ledger.jsonl"))).resolves.toBeUndefined();
      await expect(access(path.join(ws, ".git"))).rejects.toMatchObject({ code: "ENOENT" });

      // Idempotent initializeRecovery
      await initializeRecovery(ws);
      const afterInitLedger = await readLedger(ws);
      expect(afterInitLedger).toHaveLength(1);
      expect(afterInitLedger[0]?.kind).toBe("baseline");

      // Baseline is not a completion and cannot be restored directly
      expect(await listCompletions(ws)).toEqual([]);
      await expect(restoreCompletion(ws, afterInitLedger[0]?.id as string)).rejects.toMatchObject({
        name: "RecoveryError",
        code: "COMPLETION_NOT_FOUND",
      });
      await expect(createCheckpoint(ws, "   ")).rejects.toMatchObject({
        name: "RecoveryError",
        code: "JUDGMENT_REQUIRED",
      });

      // Checkpoint 1 with text + binary content
      const binPayload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42, 0x99]);
      await writeWsFile(ws, "wiki/topics/alpha.md", "---\ntype: Topic\ntitle: Alpha\n---\n# v1\n");
      await writeWsFile(ws, "raw/assets/sample.bin", binPayload);
      const c1 = await createCheckpoint(ws, "Added alpha and binary asset");
      expect(Object.keys(c1).sort()).toEqual(["id", "judgment"]);
      expect(c1.id).toMatch(/^completion_[A-Za-z0-9_-]+$/);
      expect(c1.id).not.toMatch(NO_SUBSTRATE_WORDS);
      expect(c1.judgment).toBe("Added alpha and binary asset");

      // Verify content-addressed gzipped object exists and matches sha256
      const binSha = createHash("sha256").update(binPayload).digest("hex");
      const binObjPath = path.join(
        ws,
        ".okfh/recovery/objects",
        binSha.slice(0, 2),
        `${binSha}.gz`,
      );
      const decompressed = await gunzipAsync(await readFile(binObjPath));
      expect(decompressed.equals(binPayload)).toBe(true);

      // Checkpoint 2: modify alpha, add nested dir file, switch file<->dir transition
      await writeWsFile(ws, "wiki/topics/alpha.md", "---\ntype: Topic\ntitle: Alpha\n---\n# v2\n");
      await writeWsFile(ws, "wiki/topics/nested/deep/extra.md", "---\ntype: Topic\n---\n# Deep\n");
      await writeWsFile(ws, "wiki/topics/morph", "plain-file-state\n");
      const c2 = await createCheckpoint(ws, "Expanded nested files");

      // Checkpoint 3: turn file "wiki/topics/morph" into directory "wiki/topics/morph/child.md"
      await rm(path.join(ws, "wiki/topics/morph"));
      await writeWsFile(ws, "wiki/topics/morph/child.md", "---\ntype: Topic\n---\n# Child\n");
      const c3 = await createCheckpoint(ws, "Morphed file to directory");

      expect(await listCompletions(ws)).toEqual([c3, c2, c1]);

      // Restore backward to c1
      const r1 = await restoreCompletion(ws, c1.id);
      expect(r1).toEqual(c1);
      expect(await readFile(path.join(ws, "wiki/topics/alpha.md"), "utf8")).toContain("# v1");
      expect((await readFile(path.join(ws, "raw/assets/sample.bin"))).equals(binPayload)).toBe(
        true,
      );
      await expect(access(path.join(ws, "wiki/topics/nested/deep/extra.md"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );
      await expect(access(path.join(ws, "wiki/topics/nested"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(access(path.join(ws, "wiki/topics/morph"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Forward restore to c2 (file state of morph) then c3 (dir state of morph)
      expect(await restoreCompletion(ws, c2.id)).toEqual(c2);
      expect(await readFile(path.join(ws, "wiki/topics/morph"), "utf8")).toBe("plain-file-state\n");

      expect(await restoreCompletion(ws, c3.id)).toEqual(c3);
      expect(await readFile(path.join(ws, "wiki/topics/morph/child.md"), "utf8")).toContain(
        "# Child",
      );

      // Restoring back from dir state to file state of morph
      expect(await restoreCompletion(ws, c2.id)).toEqual(c2);
      expect((await lstat(path.join(ws, "wiki/topics/morph"))).isFile()).toBe(true);

      // History still has all 3 checkpoints newest-first, and ledger records restore entries
      expect(await listCompletions(ws)).toEqual([c3, c2, c1]);
      const finalLedger = await readLedger(ws);
      expect(finalLedger.filter((e) => e.kind === "restore")).toHaveLength(4);
      expect(finalLedger.at(-1)?.restored_from).toBe(c2.id);

      // Bare legacy workspace adoption without .git and without git on PATH
      const bareWs = path.join(root, "bare-legacy");
      await initWorkspace({ workspaceRoot: bareWs, name: "Bare Legacy" });
      expect(await listCompletions(bareWs)).toEqual([]);
      const adopted = await createCheckpoint(bareWs, "Adopted without git");
      expect(await listCompletions(bareWs)).toEqual([adopted]);
      await expect(access(path.join(bareWs, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("[fast-check] rejects restoreCompletion with WORKSPACE_NOT_SEALED on any add, modify, or delete without mutating disk", {
    timeout: 30_000,
  }, async () => {
    const root = await makeTempDir("okfh-rec-dirty-prop-");
    let idx = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(safeSegArb, fc.string({ minLength: 1, maxLength: 50 })), {
          selector: ([name]) => name,
          minLength: 2,
          maxLength: 5,
        }),
        fc.constantFrom("add", "modify", "same-size-modify", "delete"),
        safeSegArb,
        fc.string({ minLength: 1, maxLength: 40 }),
        async (initialFiles, mutationKind, extraName, extraContent) => {
          const ws = path.join(root, `ws-${++idx}`);
          await initWorkspace({ workspaceRoot: ws, name: `Dirty ${idx}` });
          await initializeRecovery(ws);

          for (const [name, content] of initialFiles) {
            await writeWsFile(ws, `wiki/topics/${name}.md`, `---\ntype: Topic\n---\n${content}\n`);
          }
          const c1 = await createCheckpoint(ws, "First sealed state");

          const targetRel = `wiki/topics/${initialFiles[0]?.[0]}.md`;
          if (mutationKind === "add") {
            await writeWsFile(ws, `wiki/topics/added-extra-${idx}-${extraName}.md`, extraContent);
          } else if (mutationKind === "modify") {
            await writeWsFile(ws, targetRel, `MUTATED:${extraContent}:extra-bytes`);
          } else if (mutationKind === "same-size-modify") {
            const orig = await readFile(path.join(ws, targetRel));
            const flipped = Buffer.from(orig);
            flipped[0] = (flipped[0] as number) ^ 0x01;
            await writeFile(path.join(ws, targetRel), flipped);
          } else {
            await rm(path.join(ws, targetRel));
          }

          const beforeFiles = await readAllTrackedFiles(ws);
          const beforeLedgerCount = (await readLedger(ws)).length;

          await expect(restoreCompletion(ws, c1.id)).rejects.toMatchObject({
            name: "RecoveryError",
            code: "WORKSPACE_NOT_SEALED",
            message: "The workspace has changes that are not part of a completion yet.",
          });

          // Disk state and ledger are completely untouched after refusal
          const afterFiles = await readAllTrackedFiles(ws);
          expect([...afterFiles.keys()]).toEqual([...beforeFiles.keys()]);
          for (const [k, buf] of beforeFiles) {
            expect(afterFiles.get(k)?.equals(buf)).toBe(true);
          }
          expect((await readLedger(ws)).length).toBe(beforeLedgerCount);
        },
      ),
      { numRuns: 16 },
    );
  });

  it("[fast-check] preserves newest-first history and exact byte-for-byte state across arbitrary checkpoint and bidirectional restore sequences", {
    timeout: 30_000,
  }, async () => {
    const root = await makeTempDir("okfh-rec-seq-prop-");
    let runIdx = 0;

    const treeStateArb = fc.array(
      fc.record({
        dir: fc.constantFrom("wiki/topics", "wiki/entities", "wiki/topics/sub", "raw/assets"),
        name: fc.constantFrom("a", "b", "c", "d"),
        bytes: fc.uint8Array({ minLength: 0, maxLength: 64 }),
      }),
      { minLength: 1, maxLength: 6 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(treeStateArb, { minLength: 3, maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 4, maxLength: 7 }),
        async (stateSpecs, rawRestoreIndices) => {
          const ws = path.join(root, `seq-${++runIdx}`);
          await initWorkspace({ workspaceRoot: ws, name: `Seq ${runIdx}` });
          await initializeRecovery(ws);

          // Seed excluded transient files that must stay invisible and untouched
          await writeWsFile(ws, ".okfh/cache/scan-v1.json", '{"v":1}');
          await writeWsFile(ws, ".okfh/reports/graph.html", "<html>report</html>");
          await writeWsFile(ws, ".okfh/backlinks.json", "{}");
          await writeWsFile(ws, ".okfh/source-add.lock", "lock");
          await writeWsFile(ws, ".DS_Store", "finder-root");
          await writeWsFile(ws, "wiki/topics/.DS_Store", "finder-nested");

          const managedPaths = new Set<string>();
          const checkpoints: Array<{
            id: string;
            judgment: string;
            expected: Map<string, Buffer>;
          }> = [];

          for (let i = 0; i < stateSpecs.length; i += 1) {
            // Clear previously written dynamic files so each state spec defines exact additions/removals
            for (const prev of managedPaths) {
              await rm(path.join(ws, prev), { force: true });
            }
            managedPaths.clear();

            const spec = stateSpecs[i] as (typeof stateSpecs)[number];
            for (const file of spec) {
              const rel = `${file.dir}/${file.name}.dat`;
              managedPaths.add(rel);
              await writeWsFile(ws, rel, Buffer.from(file.bytes));
            }

            // Mutate excluded files between checkpoints to prove they never affect cleanliness
            await writeWsFile(ws, ".okfh/cache/scan-v1.json", `{"v":1,"step":${i}}`);

            const judgment = `State step ${i}`;
            const cp = await createCheckpoint(ws, judgment);
            const expected = await readAllTrackedFiles(ws);
            checkpoints.push({ id: cp.id, judgment, expected });
          }

          const expectedOrder = [...checkpoints]
            .reverse()
            .map(({ id, judgment }) => ({ id, judgment }));

          for (const rawIdx of rawRestoreIndices) {
            const targetIdx = rawIdx % checkpoints.length;
            const target = checkpoints[targetIdx] as (typeof checkpoints)[number];

            // Mutate excluded paths right before restore: must NOT trigger WORKSPACE_NOT_SEALED
            await writeWsFile(ws, ".okfh/reports/graph.html", `<html>jump-${rawIdx}</html>`);
            await writeWsFile(ws, ".DS_Store", `finder-${rawIdx}`);

            const restored = await restoreCompletion(ws, target.id);
            expect(restored).toEqual({ id: target.id, judgment: target.judgment });

            // History always preserves every checkpoint newest-first
            expect(await listCompletions(ws)).toEqual(expectedOrder);

            // Workspace tracked files match target snapshot byte-for-byte
            const actual = await readAllTrackedFiles(ws);
            expect([...actual.keys()]).toEqual([...target.expected.keys()]);
            for (const [rel, expectedBytes] of target.expected) {
              expect(actual.get(rel)?.equals(expectedBytes)).toBe(true);
            }

            // Excluded paths remain intact and never deleted by restore
            expect(await readFile(path.join(ws, ".okfh/reports/graph.html"), "utf8")).toBe(
              `<html>jump-${rawIdx}</html>`,
            );
            expect(await readFile(path.join(ws, ".DS_Store"), "utf8")).toBe(`finder-${rawIdx}`);
            expect(await readFile(path.join(ws, "wiki/topics/.DS_Store"), "utf8")).toBe(
              "finder-nested",
            );
          }

          // Verify no excluded path ever appeared in any ledger entry
          for (const row of await readLedger(ws)) {
            for (const rel of Object.keys(row.files)) {
              expect(rel === ".git" || rel.startsWith(".git/")).toBe(false);
              expect(rel === ".okfh/recovery" || rel.startsWith(".okfh/recovery/")).toBe(false);
              expect(rel === ".okfh/cache" || rel.startsWith(".okfh/cache/")).toBe(false);
              expect(rel === ".okfh/reports" || rel.startsWith(".okfh/reports/")).toBe(false);
              expect(rel).not.toBe(".okfh/source-add.lock");
              expect(rel).not.toBe(".okfh/backlinks.json");
              expect(path.posix.basename(rel)).not.toBe(".DS_Store");
            }
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[I1] blocks symlink escapes during snapshot/restore, blocks tampered ledger paths, and refuses corrupt objects before mutating disk", {
    timeout: 30_000,
  }, async () => {
    const root = await makeTempDir("okfh-rec-sec-");
    const outside = path.join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "top-secret\n", "utf8");

    // 1. Symlink escape inside workspace blocks initializeRecovery and createCheckpoint
    let symIdx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("file-escape", "dir-escape", "broken-symlink", "symlink-loop"),
        safeSegArb,
        async (mode, name) => {
          const ws = path.join(root, `sym-${++symIdx}-${mode}-${name}`);
          await initWorkspace({ workspaceRoot: ws, name: "Sym Sec" });
          const linkPath = path.join(ws, "wiki/topics", name);
          if (mode === "file-escape") {
            await symlink(path.join(outside, "secret.txt"), linkPath);
          } else if (mode === "dir-escape") {
            await symlink(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
          } else if (mode === "broken-symlink") {
            await symlink(path.join(outside, "nonexistent.txt"), linkPath);
          } else {
            await symlink(path.join(ws, "wiki/topics", `${name}-b`), linkPath);
            await symlink(linkPath, path.join(ws, "wiki/topics", `${name}-b`));
          }

          await expect(initializeRecovery(ws)).rejects.toMatchObject({
            name: "WorkspacePathError",
            code: PATH_OUTSIDE_WORKSPACE,
          });
          await expect(createCheckpoint(ws, "Should fail")).rejects.toMatchObject({
            name: "WorkspacePathError",
            code: PATH_OUTSIDE_WORKSPACE,
          });
          expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("top-secret\n");
        },
      ),
      { numRuns: 8 },
    );

    // 2. .okfh/recovery symlink escaping outside workspace is rejected
    const recEscapeWs = path.join(root, "rec-escape");
    const recOutside = path.join(outside, "rec-out");
    await mkdir(recOutside, { recursive: true });
    await initWorkspace({ workspaceRoot: recEscapeWs, name: "Rec Escape" });
    await symlink(
      recOutside,
      path.join(recEscapeWs, ".okfh/recovery"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(initializeRecovery(recEscapeWs)).rejects.toMatchObject({
      name: "WorkspacePathError",
      code: PATH_OUTSIDE_WORKSPACE,
    });
    expect(await readdir(recOutside)).toEqual([]);

    // 3. Tampered ledger entry with ../ traversal or excluded path fails restoreCompletion with PATH_OUTSIDE_WORKSPACE
    const tamperWs = path.join(root, "tamper-ws");
    await initWorkspace({ workspaceRoot: tamperWs, name: "Tamper WS" });
    await initializeRecovery(tamperWs);
    await writeWsFile(tamperWs, "wiki/topics/safe.md", "---\ntype: Topic\n---\n# Safe\n");
    const cSafe = await createCheckpoint(tamperWs, "Safe checkpoint");
    const ledgerPath = path.join(tamperWs, ".okfh/recovery/ledger.jsonl");
    const ledgerRows = await readLedger(tamperWs);
    const cpRow = ledgerRows.find((r) => r.id === cSafe.id) as LedgerRow;
    const sampleMeta = cpRow.files["wiki/topics/safe.md"] as { sha256: string; size: number };

    const evilCp: LedgerRow = {
      ...cpRow,
      id: "completion_evil_escape_test",
      files: { ...cpRow.files, "../outside/pwned.txt": sampleMeta },
    };
    await writeFile(
      ledgerPath,
      `${[...ledgerRows.slice(0, -1), evilCp, ledgerRows.at(-1)].map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );
    await expect(restoreCompletion(tamperWs, evilCp.id)).rejects.toMatchObject({
      name: "WorkspacePathError",
      code: PATH_OUTSIDE_WORKSPACE,
    });
    await expect(access(path.join(outside, "pwned.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    // 4. Corrupt gzip object aborts restoreCompletion BEFORE mutating workspace files
    const corruptWs = path.join(root, "corrupt-obj-ws");
    await initWorkspace({ workspaceRoot: corruptWs, name: "Corrupt Obj WS" });
    await initializeRecovery(corruptWs);
    const v1Content = "---\ntype: Topic\n---\n# Original V1\n";
    await writeWsFile(corruptWs, "wiki/topics/note.md", v1Content);
    const cpV1 = await createCheckpoint(corruptWs, "V1");
    await writeWsFile(corruptWs, "wiki/topics/note.md", "---\ntype: Topic\n---\n# V2\n");
    await writeWsFile(corruptWs, "wiki/topics/extra.md", "---\ntype: Topic\n---\n# Extra\n");
    await createCheckpoint(corruptWs, "V2");

    const v1Sha = createHash("sha256").update(v1Content).digest("hex");
    await writeFile(
      path.join(corruptWs, ".okfh/recovery/objects", v1Sha.slice(0, 2), `${v1Sha}.gz`),
      "corrupted-not-gzip",
      "utf8",
    );
    await expect(restoreCompletion(corruptWs, cpV1.id)).rejects.toMatchObject({
      name: "RecoveryError",
      code: "RECOVERY_READ_FAILED",
    });
    // Workspace must remain in V2 state (extra.md NOT deleted!)
    expect(await readFile(path.join(corruptWs, "wiki/topics/note.md"), "utf8")).toContain("# V2");
    await expect(stat(path.join(corruptWs, "wiki/topics/extra.md"))).resolves.toBeDefined();
  });

  it("serializes concurrent createCheckpoint calls safely under lock contention and recovers stale locks", async () => {
    const root = await makeTempDir("okfh-rec-lock-");
    const ws = path.join(root, "concurrent-ws");
    await initWorkspace({ workspaceRoot: ws, name: "Concurrent WS" });
    await writeWsFile(ws, "wiki/topics/shared.md", "---\ntype: Topic\n---\n# Shared\n");

    // 6 concurrent checkpoints starting from an uninitialized recovery store
    const judgments = Array.from({ length: 6 }, (_, i) => `Concurrent checkpoint ${i + 1}`);
    const results = await Promise.all(judgments.map((j) => createCheckpoint(ws, j)));

    expect(new Set(results.map((r) => r.id)).size).toBe(6);
    const listed = await listCompletions(ws);
    expect(listed).toHaveLength(6);
    expect(new Set(listed.map((c) => c.judgment))).toEqual(new Set(judgments));

    const ledger = await readLedger(ws);
    expect(ledger.filter((e) => e.kind === "baseline")).toHaveLength(1);
    expect(ledger.filter((e) => e.kind === "checkpoint")).toHaveLength(6);

    // Every referenced object exists and verifies cleanly
    for (const row of ledger) {
      for (const meta of Object.values(row.files)) {
        const objPath = path.join(
          ws,
          ".okfh/recovery/objects",
          meta.sha256.slice(0, 2),
          `${meta.sha256}.gz`,
        );
        const raw = await gunzipAsync(await readFile(objPath));
        expect(raw.byteLength).toBe(meta.size);
        expect(createHash("sha256").update(raw).digest("hex")).toBe(meta.sha256);
      }
    }

    // Lock file is cleaned up
    await expect(access(path.join(ws, ".okfh/recovery/lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Stale lock recovery (old mtime > 30s)
    const lockPath = path.join(ws, ".okfh/recovery/lock");
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 99999999, token: "stale", created_at: "2020-01-01T00:00:00.000Z" })}\n`,
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldTime, oldTime);

    const afterStale = await createCheckpoint(ws, "Recovered stale lock");
    expect((await listCompletions(ws))[0]).toEqual(afterStale);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(ws, ".okfh/recovery/lock.evict"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Concurrent waiters racing to evict a stale lock must all succeed cleanly without losing live locks
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: 99999998, token: "stale-race", created_at: "2020-01-01T00:00:00.000Z" })}\n`,
      "utf8",
    );
    await utimes(lockPath, oldTime, oldTime);
    const raceJudgments = ["Stale race 1", "Stale race 2", "Stale race 3", "Stale race 4"];
    const raceResults = await Promise.all(raceJudgments.map((j) => createCheckpoint(ws, j)));
    expect(new Set(raceResults.map((r) => r.id)).size).toBe(4);
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path.join(ws, ".okfh/recovery/lock.evict"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("handles obstructing empty/.DS_Store dirs on restore, __proto__ filenames, and no-git empty .git adoption + .git symlink guard", async () => {
    const root = await makeTempDir("okfh-rec-edge-");

    // 1A: Obstructing empty directory -> file restore
    const emptyDirWs = path.join(root, "empty-dir-morph");
    await initWorkspace({ workspaceRoot: emptyDirWs, name: "Empty Dir Morph" });
    await initializeRecovery(emptyDirWs);
    await writeWsFile(emptyDirWs, "wiki/topics/morph", "file-state-v1\n");
    const cEmpty1 = await createCheckpoint(emptyDirWs, "Morph is a file");
    await rm(path.join(emptyDirWs, "wiki/topics/morph"));
    await mkdir(path.join(emptyDirWs, "wiki/topics/morph/nested"), { recursive: true });
    await createCheckpoint(emptyDirWs, "Morph replaced by empty dirs");
    await restoreCompletion(emptyDirWs, cEmpty1.id);
    expect(await readFile(path.join(emptyDirWs, "wiki/topics/morph"), "utf8")).toBe(
      "file-state-v1\n",
    );

    // 1B: Obstructing directory containing tracked child + .DS_Store -> file restore (no EISDIR / no half-mutation)
    const dsDirWs = path.join(root, "ds-dir-morph");
    await initWorkspace({ workspaceRoot: dsDirWs, name: "DS Dir Morph" });
    await initializeRecovery(dsDirWs);
    await writeWsFile(dsDirWs, "wiki/topics/morph", "file-state-ds\n");
    const cDs1 = await createCheckpoint(dsDirWs, "File before dir+DS_Store");
    await rm(path.join(dsDirWs, "wiki/topics/morph"));
    await writeWsFile(dsDirWs, "wiki/topics/morph/child.md", "---\ntype: Topic\n---\n# Child\n");
    await writeWsFile(dsDirWs, "wiki/topics/morph/.DS_Store", "finder-junk");
    await writeWsFile(dsDirWs, "wiki/topics/morph/sub/.DS_Store", "nested-finder-junk");
    await createCheckpoint(dsDirWs, "Dir with child and DS_Store");
    await restoreCompletion(dsDirWs, cDs1.id);
    expect(await readFile(path.join(dsDirWs, "wiki/topics/morph"), "utf8")).toBe("file-state-ds\n");

    // 1C: Tampered ledger with ".okfh" key or file/dir prefix collision aborts before mutating disk
    const collisionWs = path.join(root, "collision-ws");
    await initWorkspace({ workspaceRoot: collisionWs, name: "Collision WS" });
    await initializeRecovery(collisionWs);
    await writeWsFile(collisionWs, "wiki/topics/keep.md", "---\ntype: Topic\n---\n# Keep\n");
    const cKeep = await createCheckpoint(collisionWs, "Keep state");
    const colLedgerPath = path.join(collisionWs, ".okfh/recovery/ledger.jsonl");
    const colRows = await readLedger(collisionWs);
    const keepRow = colRows.find((r) => r.id === cKeep.id) as LedgerRow;
    const keepMeta = keepRow.files["wiki/topics/keep.md"] as { sha256: string; size: number };

    const okfhKeyCp: LedgerRow = {
      ...keepRow,
      id: "completion_evil_okfh_dir",
      files: { ...keepRow.files, ".okfh": keepMeta },
    };
    const prefixCollideCp: LedgerRow = {
      ...keepRow,
      id: "completion_evil_prefix_collide",
      files: {
        ...keepRow.files,
        "wiki/topics/dup": keepMeta,
        "wiki/topics/dup/child.md": keepMeta,
      },
    };
    await writeFile(
      colLedgerPath,
      `${[...colRows.slice(0, -1), okfhKeyCp, prefixCollideCp, colRows.at(-1)]
        .map((r) => JSON.stringify(r))
        .join("\n")}\n`,
      "utf8",
    );
    await expect(restoreCompletion(collisionWs, okfhKeyCp.id)).rejects.toMatchObject({
      name: "WorkspacePathError",
      code: PATH_OUTSIDE_WORKSPACE,
    });
    await expect(restoreCompletion(collisionWs, prefixCollideCp.id)).rejects.toMatchObject({
      name: "RecoveryError",
      code: "RECOVERY_READ_FAILED",
    });
    expect(await readFile(path.join(collisionWs, "wiki/topics/keep.md"), "utf8")).toContain(
      "# Keep",
    );

    // 2: Pure-Node no-git empty/0-commit .git adoption + .git symlink guard (PATH="")
    await withNoGitPath(async () => {
      const bareDotGitWs = path.join(root, "bare-dotgit-nogit");
      await initWorkspace({ workspaceRoot: bareDotGitWs, name: "Bare DotGit" });
      await mkdir(path.join(bareDotGitWs, ".git"));
      expect(await listCompletions(bareDotGitWs)).toEqual([]);
      const cBare = await createCheckpoint(bareDotGitWs, "Adopted empty .git without git binary");
      expect(await listCompletions(bareDotGitWs)).toEqual([cBare]);
      await expect(
        access(path.join(bareDotGitWs, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeUndefined();

      const unbornGitWs = path.join(root, "unborn-dotgit-nogit");
      await initWorkspace({ workspaceRoot: unbornGitWs, name: "Unborn DotGit" });
      await writeWsFile(unbornGitWs, ".git/HEAD", "ref: refs/heads/main\n");
      await mkdir(path.join(unbornGitWs, ".git/refs/heads"), { recursive: true });
      expect(await listCompletions(unbornGitWs)).toEqual([]);
      const cUnborn = await createCheckpoint(unbornGitWs, "Adopted unborn .git without git binary");
      expect(await listCompletions(unbornGitWs)).toEqual([cUnborn]);

      // .git symlink pointing outside workspace is rejected under I1
      const outsideGit = path.join(root, "outside-git");
      await mkdir(outsideGit, { recursive: true });
      await writeFile(path.join(outsideGit, "HEAD"), "ref: refs/heads/main\n", "utf8");
      const symGitWs = path.join(root, "sym-dotgit");
      await initWorkspace({ workspaceRoot: symGitWs, name: "Sym DotGit" });
      await symlink(
        outsideGit,
        path.join(symGitWs, ".git"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(listCompletions(symGitWs)).rejects.toMatchObject({
        name: "WorkspacePathError",
        code: PATH_OUTSIDE_WORKSPACE,
      });
      await expect(createCheckpoint(symGitWs, "Should reject symlink .git")).rejects.toMatchObject({
        name: "WorkspacePathError",
        code: PATH_OUTSIDE_WORKSPACE,
      });

      // .git/HEAD symlink pointing outside workspace is also rejected under I1
      const symHeadWs = path.join(root, "sym-dotgit-head");
      await initWorkspace({ workspaceRoot: symHeadWs, name: "Sym Head" });
      await mkdir(path.join(symHeadWs, ".git"), { recursive: true });
      await symlink(path.join(outsideGit, "HEAD"), path.join(symHeadWs, ".git/HEAD"));
      await expect(listCompletions(symHeadWs)).rejects.toMatchObject({
        name: "WorkspacePathError",
        code: PATH_OUTSIDE_WORKSPACE,
      });
    });

    // 3: Literal "__proto__" filename is tracked in ledger, triggers dirty check, and restores cleanly
    const protoWs = path.join(root, "proto-ws");
    await initWorkspace({ workspaceRoot: protoWs, name: "Proto WS" });
    await initializeRecovery(protoWs);
    await writeWsFile(protoWs, "__proto__", "proto-v1\n");
    const cProto1 = await createCheckpoint(protoWs, "Tracked __proto__ v1");
    const protoLedger = await readLedger(protoWs);
    const protoEntry = protoLedger.find((r) => r.id === cProto1.id) as LedgerRow;
    expect(Object.hasOwn(protoEntry.files, "__proto__")).toBe(true);

    // Mutating __proto__ must be caught by WORKSPACE_NOT_SEALED
    await writeWsFile(protoWs, "__proto__", "proto-dirty\n");
    await expect(restoreCompletion(protoWs, cProto1.id)).rejects.toMatchObject({
      name: "RecoveryError",
      code: "WORKSPACE_NOT_SEALED",
    });

    const cProto2 = await createCheckpoint(protoWs, "Tracked __proto__ v2");
    await restoreCompletion(protoWs, cProto1.id);
    expect(await readFile(path.join(protoWs, "__proto__"), "utf8")).toBe("proto-v1\n");
    await restoreCompletion(protoWs, cProto2.id);
    expect(await readFile(path.join(protoWs, "__proto__"), "utf8")).toBe("proto-dirty\n");
  });

  it.runIf(hasGitBinary)(
    "preserves legacy .git workspace fallback, empty .git adoption, and native precedence",
    { timeout: 30_000 },
    async () => {
      const root = await makeTempDir("okfh-rec-legacy-git-");
      const legacyWs = path.join(root, "legacy-git-ws");
      await initWorkspace({ workspaceRoot: legacyWs, name: "Legacy Git WS" });

      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      };
      const git = (...args: string[]) => execFileAsync("git", args, { cwd: legacyWs, env: gitEnv });
      const commitArgs = [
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

      await git("init", "--quiet");
      await git("add", "--all");
      await git(...commitArgs, "-m", "OKF Harness workspace initialized");

      await writeWsFile(legacyWs, "wiki/topics/legacy.md", "---\ntype: Topic\n---\n# Legacy v1\n");
      await git("add", "--all");
      await git(...commitArgs, "-m", "OKF Harness workspace checkpoint", "-m", "Legacy v1");

      // Legacy workspace has no .okfh/recovery/ledger.jsonl -> falls back to .git
      const initialList = await listCompletions(legacyWs);
      expect(initialList).toHaveLength(1);
      expect(initialList[0]?.judgment).toBe("Legacy v1");

      // createCheckpoint and restoreCompletion continue working on legacy .git workspace
      await writeWsFile(legacyWs, "wiki/topics/legacy.md", "---\ntype: Topic\n---\n# Legacy v2\n");
      const c2 = await createCheckpoint(legacyWs, "Legacy v2");
      expect((await listCompletions(legacyWs)).map((c) => c.judgment)).toEqual([
        "Legacy v2",
        "Legacy v1",
      ]);

      // Dirty check rejects on legacy .git
      await writeWsFile(legacyWs, "wiki/topics/legacy.md", "---\ntype: Topic\n---\n# Dirty\n");
      await expect(restoreCompletion(legacyWs, initialList[0]?.id as string)).rejects.toMatchObject(
        { code: "WORKSPACE_NOT_SEALED" },
      );

      // Clean restore backward & forward on legacy .git
      await writeWsFile(legacyWs, "wiki/topics/legacy.md", "---\ntype: Topic\n---\n# Legacy v2\n");
      await restoreCompletion(legacyWs, initialList[0]?.id as string);
      expect(await readFile(path.join(legacyWs, "wiki/topics/legacy.md"), "utf8")).toContain(
        "# Legacy v1",
      );
      await restoreCompletion(legacyWs, c2.id);
      expect(await readFile(path.join(legacyWs, "wiki/topics/legacy.md"), "utf8")).toContain(
        "# Legacy v2",
      );

      // Missing git on PATH throws RECOVERY_UNAVAILABLE for a legacy .git workspace
      await withNoGitPath(async () => {
        await expect(listCompletions(legacyWs)).rejects.toMatchObject({
          name: "RecoveryError",
          code: "RECOVERY_UNAVAILABLE",
        });
      });

      // Empty .git repo (0 commits) is adopted into native .okfh/recovery/
      const emptyGitWs = path.join(root, "empty-git-ws");
      await initWorkspace({ workspaceRoot: emptyGitWs, name: "Empty Git WS" });
      await execFileAsync("git", ["init", "--quiet"], { cwd: emptyGitWs, env: gitEnv });
      expect(await listCompletions(emptyGitWs)).toEqual([]);
      const adopted = await createCheckpoint(emptyGitWs, "Adopted empty git");
      await expect(
        access(path.join(emptyGitWs, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeUndefined();

      // Once native ledger exists, it takes precedence over .git even with PATH=""
      await withNoGitPath(async () => {
        expect(await listCompletions(emptyGitWs)).toEqual([adopted]);
      });
    },
  );
});
