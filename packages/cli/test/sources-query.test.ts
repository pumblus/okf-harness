import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { resolveWorkspaceRoot } from "@okf-harness/core";
import { describe, expect, it } from "vitest";
import {
  addSource,
  initWs,
  listRawSourceFiles,
  llmWikiV1,
  llmWikiV2,
  makeTempDir,
  okfh,
  okfhText,
  runJsonCli,
  seedPublicEvolutionWorkspace,
} from "./helpers.js";

describe("@okf-harness/cli sources, ingest plans, answer queries, and closed maintenance loop", () => {
  it("registers, deduplicates, suffixes, locks, dry-runs, and rolls back local and URL sources", async () => {
    const [{ root, workspace }, { workspace: raceWs }, { workspace: rbWs }, { workspace: symWs }] =
      await Promise.all([initWs(), initWs(), initWs(), initWs()]);
    const priv = path.join(root, "private-client/llm-wiki.md");
    const body = "# LLM Wiki\n\nSource notes.\n";
    await mkdir(path.dirname(priv), { recursive: true });
    await writeFile(priv, body);
    const sha256 = createHash("sha256").update(body).digest("hex");

    const reg = await okfh("source", "add", priv, "--workspace", workspace);
    expect(reg.result.data).toMatchObject({
      action: "registered",
      dryRun: false,
      source: { kind: "file", original: "llm-wiki.md", sha256 },
    });
    const mf = await readFile(path.join(workspace, ".okfh/manifest.jsonl"), "utf8");
    expect(mf).not.toContain("private-client");

    const dup = path.join(root, "renamed.md");
    await writeFile(dup, body);
    expect((await okfh("source", "add", dup, "--workspace", workspace)).result.data).toMatchObject({
      action: "reused",
      source: { id: reg.result.data.source.id, original: "llm-wiki.md" },
    });

    const otherSameName = path.join(root, "other/llm-wiki.md");
    await mkdir(path.dirname(otherSameName), { recursive: true });
    await writeFile(otherSameName, "# Different\n");
    const suffixed = await okfh("source", "add", otherSameName, "--workspace", workspace);
    expect(suffixed.result.data.source.path).toMatch(/llm-wiki-2\.md$/);

    const dryIn = path.join(root, "draft.md");
    await writeFile(dryIn, "# Draft\n");
    const dry = await okfh("source", "add", dryIn, "--workspace", workspace, "--dry-run");
    expect(dry.result.data.action).toBe("planned");
    await expect(stat(path.join(workspace, dry.result.data.source.path))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const url1 = await okfh(
      "source",
      "add",
      "https://example.com/research/article",
      "--workspace",
      workspace,
    );
    expect(url1.result.data).toMatchObject({ action: "registered", source: { kind: "url" } });
    expect(
      (
        await okfh(
          "source",
          "add",
          "https://example.com/research/article",
          "--workspace",
          workspace,
        )
      ).result.data.action,
    ).toBe("reused");

    const listed = await okfh("source", "list", "--workspace", workspace);
    expect(listed.result.data.sources.length).toBe(3);

    const p1 = path.join(root, "r1/paper.md");
    const p2 = path.join(root, "r2/paper.md");
    await mkdir(path.dirname(p1), { recursive: true });
    await mkdir(path.dirname(p2), { recursive: true });
    await writeFile(p1, "# R1\n");
    await writeFile(p2, "# R2\n");
    const raced = await Promise.all([
      okfh("source", "add", p1, "--workspace", raceWs),
      okfh("source", "add", p2, "--workspace", raceWs),
    ]);
    expect(raced.map((r) => r.exitCode).sort()).toEqual([0, 5]);
    expect(raced.find((r) => r.exitCode === 5)?.error.error.code).toBe("SOURCE_ADD_BUSY");

    await writeFile(
      path.join(raceWs, ".okfh/source-add.lock"),
      `${JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() })}\n`,
    );
    expect((await okfh("source", "add", p2, "--workspace", raceWs)).exitCode).toBe(5);
    await rm(path.join(raceWs, ".okfh/source-add.lock"));

    await chmod(path.join(rbWs, ".okfh/manifest.jsonl"), 0o444);
    const rb = await okfh("source", "add", dryIn, "--workspace", rbWs);
    expect(rb.exitCode).toBe(5);
    expect(rb.error.error.code).toBe("SOURCE_REGISTRATION_FAILED");
    expect(await listRawSourceFiles(rbWs)).toEqual(["raw/sources/README.md"]);

    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "sentinel.txt"), "unchanged\n");
    await rm(path.join(symWs, "raw/sources"), { recursive: true });
    await symlink(
      outside,
      path.join(symWs, "raw/sources"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const symRes = await okfh("source", "add", dryIn, "--workspace", symWs);
    expect(symRes.exitCode).toBe(1);
    expect(symRes.error).toMatchObject({
      workspace: await realpath(symWs),
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });
    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
  });

  it("registers immutable text and file snapshots with --source-url while rejecting invalid flag combinations", async () => {
    const { root, workspace } = await initWs();
    const snapBody = "# Web Capture\n\nCaptured paragraph.\n";
    const snapSha = createHash("sha256").update(snapBody).digest("hex");

    const planned = await okfh(
      "source",
      "add",
      "--text",
      snapBody,
      "--title",
      "Web Capture",
      "--source-url",
      "https://example.com/posts/web-capture",
      "--original-filename",
      "/Users/private-user/web-capture.md",
      "--dry-run",
      "--workspace",
      workspace,
    );
    expect(planned.exitCode).toBe(0);
    expect(planned.result.data).toMatchObject({
      action: "planned",
      dryRun: true,
      source: {
        kind: "file",
        original: "web-capture.md",
        original_filename: "web-capture.md",
        source_url: "https://example.com/posts/web-capture",
        title: "Web Capture",
        sha256: snapSha,
      },
    });
    await expect(stat(path.join(workspace, planned.result.data.source.path))).rejects.toMatchObject(
      { code: "ENOENT" },
    );

    const reg = await okfh(
      "source",
      "add",
      "--text",
      snapBody,
      "--title",
      "Web Capture",
      "--source-url",
      "https://example.com/posts/web-capture",
      "--original-filename",
      "/Users/private-user/web-capture.md",
      "--workspace",
      workspace,
    );
    expect(reg.exitCode).toBe(0);
    expect(reg.result.data).toMatchObject({
      action: "registered",
      dryRun: false,
      source: {
        kind: "file",
        original: "web-capture.md",
        original_filename: "web-capture.md",
        source_url: "https://example.com/posts/web-capture",
        title: "Web Capture",
        sha256: snapSha,
      },
    });
    expect(await readFile(path.join(workspace, reg.result.data.source.path), "utf8")).toBe(
      snapBody,
    );
    const mf = await readFile(path.join(workspace, ".okfh/manifest.jsonl"), "utf8");
    expect(mf).not.toContain("private-user");

    // Deduplicates identical text snapshot.
    const dup = await okfh(
      "source",
      "add",
      "--text",
      snapBody,
      "--source-url",
      "https://example.com/posts/web-capture",
      "--workspace",
      workspace,
    );
    expect(dup.exitCode).toBe(0);
    expect(dup.result.data.action).toBe("reused");
    expect(dup.result.data.source.id).toBe(reg.result.data.source.id);

    // Local file + --source-url works cleanly.
    const savedFile = path.join(root, "saved-article.md");
    await writeFile(savedFile, "# Saved Locally\n\nBody.\n");
    const fileWithUrl = await okfh(
      "source",
      "add",
      savedFile,
      "--source-url",
      "https://example.com/saved-article",
      "--workspace",
      workspace,
    );
    expect(fileWithUrl.exitCode).toBe(0);
    expect(fileWithUrl.result.data.source).toMatchObject({
      kind: "file",
      original: "saved-article.md",
      source_url: "https://example.com/saved-article",
    });

    // Rejects invalid --source-url schemes cleanly (exit 1).
    const badScheme = await okfh(
      "source",
      "add",
      "--text",
      "# Bad URL\n",
      "--source-url",
      "javascript:alert(1)",
      "--workspace",
      workspace,
    );
    expect(badScheme.exitCode).toBe(1);
    expect(badScheme.error.error.code).toBe("SOURCE_URL_INVALID");

    // Rejects --source-url combined with URL-only pointer.
    const conflictUrl = await okfh(
      "source",
      "add",
      "https://example.com/pointer",
      "--source-url",
      "https://example.com/other",
      "--workspace",
      workspace,
    );
    expect(conflictUrl.exitCode).toBe(1);
    expect(conflictUrl.error.error.code).toBe("SOURCE_INPUT_UNSUPPORTED");

    // Rejects both positional input and --text.
    const bothInputs = await okfh(
      "source",
      "add",
      savedFile,
      "--text",
      "# Inline\n",
      "--workspace",
      workspace,
    );
    expect(bothInputs.exitCode).toBe(1);
    expect(bothInputs.error.error.code).toBe("SOURCE_INPUT_UNSUPPORTED");

    // Workspace check remains ready.
    expect((await okfh("check", "--workspace", workspace)).result.data.status).toBe("ready");
  });

  it("reconciles source revisions, validates ledger safety, and generates deterministic ingest plans", async () => {
    const [{ root, workspace }, { workspace: planWs }, { workspace: qWs }] = await Promise.all([
      initWs(),
      initWs(),
      initWs(),
    ]);
    const paper = path.join(root, "paper.md");
    await writeFile(paper, "# Paper v1\n");
    const v1 = await addSource(workspace, paper);
    await mkdir(path.join(workspace, "wiki/references"), { recursive: true });
    await writeFile(
      path.join(workspace, "wiki/references/paper.md"),
      `---\ntype: Reference\ntitle: Paper\nokfh:\n  source_id: ${v1.id}\n---\n# Paper\n`,
    );
    await writeFile(paper, "# Paper v2\n");
    const v2 = await addSource(workspace, paper);

    expect(
      (await okfh("source", "reconcile", v1.id, v2.id, "--workspace", workspace)).error.error.code,
    ).toBe("RECONCILIATION_NOTE_REQUIRED");
    expect(
      (await okfh("source", "reconcile", v2.id, v1.id, "--note", "wrong", "--workspace", workspace))
        .error.error.code,
    ).toBe("RECONCILIATION_EDGE_UNKNOWN");

    const rec = await okfh(
      "source",
      "reconcile",
      v1.id,
      v2.id,
      "--note",
      "Updated v2.",
      "--workspace",
      workspace,
    );
    expect(rec.exitCode).toBe(0);
    expect((await okfh("check", "--workspace", workspace)).result.data.currency.sealed).toBe(true);

    await writeFile(paper, "# Paper v3\n");
    const v3 = await addSource(workspace, paper);
    expect((await okfh("check", "--workspace", workspace)).result.data.currency.sealed).toBe(false);

    await writeFile(path.join(workspace, ".okfh/reconciliation.jsonl"), "{bad}\n");
    expect(
      (await okfh("source", "reconcile", v1.id, v3.id, "--note", "v3", "--workspace", workspace))
        .error.error.code,
    ).toBe("RECONCILIATION_LEDGER_INVALID");

    const cfgPath = path.join(workspace, "okfh.config.yaml");
    await writeFile(
      path.join(workspace, "raw/sources/manifest.jsonl"),
      await readFile(path.join(workspace, ".okfh/manifest.jsonl"), "utf8"),
    );
    await writeFile(
      cfgPath,
      (await readFile(cfgPath, "utf8")).replace(
        "manifest: .okfh/manifest.jsonl",
        "manifest: raw/sources/manifest.jsonl",
      ),
    );
    expect(
      (await okfh("source", "reconcile", v1.id, v3.id, "--note", "v3", "--workspace", workspace))
        .error.error.code,
    ).toBe("RECONCILIATION_LEDGER_PATH_UNSAFE");

    await writeFile(
      path.join(planWs, "wiki/references/alpha-priority.md"),
      "---\ntype: Reference\ntitle: Alpha Priority\ntags: [alpha]\n---\n",
    );
    await writeFile(
      path.join(planWs, "wiki/topics/alpha-ref.md"),
      "---\ntype: Reference\ntitle: Alpha Priority\ntags: [alpha, priority]\n---\n",
    );
    for (let i = 1; i <= 6; i += 1) {
      await writeFile(
        path.join(planWs, `wiki/topics/alpha-${i}.md`),
        `---\ntype: Topic\ntitle: Alpha ${i}\ntags: [alpha]\n---\n`,
      );
    }
    const alphaIn = path.join(root, "alpha-priority.md");
    await writeFile(alphaIn, "# Body\n");
    const alphaSrc = await addSource(planWs, alphaIn);
    const capped = await okfh("ingest", "plan", alphaSrc.id, "--workspace", planWs);
    expect(capped.result.data.candidateConcepts).toHaveLength(5);
    expect(
      capped.result.data.candidateConcepts.every((c: { type: string }) => c.type !== "Reference"),
    ).toBe(true);
    expect(capped.result.data).not.toHaveProperty("suggestedNewConcept");

    const qIn = path.join(root, "quantum-notes.md");
    await writeFile(qIn, "# Body\n");
    const qSrc = await addSource(qWs, qIn);
    expect(
      (await okfh("ingest", "plan", qSrc.id, "--workspace", qWs)).result.data.suggestedNewConcept,
    ).toMatchObject({ path: "wiki/topics/quantum-notes.md" });

    await writeFile(
      path.join(qWs, "wiki/topics/quantum-notes.md"),
      "---\ntype: Topic\ntitle: Quantum Notes\n---\n",
    );
    const existingCand = await okfh("ingest", "plan", qSrc.id, "--workspace", qWs);
    expect(existingCand.result.data.candidateConcepts).toHaveLength(1);
    expect(existingCand.result.data).not.toHaveProperty("suggestedNewConcept");

    await writeFile(path.join(qWs, "wiki/topics/quantum-notes.md"), "# Invalid fm\n");
    const invalidExisting = await okfh("ingest", "plan", qSrc.id, "--workspace", qWs);
    expect(invalidExisting.result.data.candidateConcepts).toEqual([]);
    expect(invalidExisting.result.data).not.toHaveProperty("suggestedNewConcept");

    await writeFile(
      path.join(qWs, ".okfh/manifest.jsonl"),
      `${JSON.stringify({ ...qSrc, reference_concept: "../../AGENTS.md" })}\n`,
    );
    const unsafePlan = await okfh("ingest", "plan", qSrc.id, "--workspace", qWs);
    expect(unsafePlan.exitCode).toBe(5);
    expect(unsafePlan.error.error.code).toBe("MANIFEST_INVALID");
    expect(unsafePlan.stderr).not.toContain("../../AGENTS.md");
  });

  it("executes query workflows, dash targets, symlink guards, scan/conformance errors, and maintenance loops", async () => {
    const root = await makeTempDir("okfh-query-");
    const ws = path.join(root, "ai-research");
    await cp(path.resolve("packages/core/test/fixtures/valid-workspace"), ws, { recursive: true });
    expect(await resolveWorkspaceRoot({ startDir: path.join(ws, "wiki/topics") })).toBe(
      path.resolve(ws),
    );
    const st = await okfh("status", "--workspace", ws);
    expect(st.result.data.capabilities).toEqual({
      evidence: "available",
      search: "available",
      read: "available",
      graph: "available",
    });
    expect((await okfh("search", "LLM Wiki", "--workspace", ws)).result.data.totalMatches).toBe(2);
    expect(
      (await okfh("evidence", "zqxjv noremote", "--workspace", ws)).result.data.limits,
    ).toEqual([{ code: "NO_MATCHES", message: expect.any(String) }]);
    const bounded = await okfh(
      "evidence",
      "LLM Wiki",
      "--budget",
      "large",
      "--max-chars",
      "12",
      "--workspace",
      ws,
    );
    expect(bounded.result.data.budget).toMatchObject({
      preset: "large",
      maxChars: 12,
      override: true,
    });
    expect(
      (await okfh("read", "topics/llm-wiki", "--workspace", ws)).result.data.content.mode,
    ).toBe("preview");
    expect((await okfh("graph", "--workspace", ws)).result.data.stats.nodes).toBe(2);

    await writeFile(path.join(ws, "wiki/-dash.md"), "---\ntype: Topic\ntitle: Dash\n---\n# Body\n");
    const dash = await runJsonCli([
      "node",
      "okfh",
      "read",
      "--workspace",
      ws,
      "--offset",
      "0",
      "--limit",
      "12",
      "--json",
      "--",
      "-dash",
    ]);
    expect(dash.result.data.target.conceptId).toBe("-dash");

    const humanMiss = await okfhText("read", "missing", "--workspace", ws);
    expect(humanMiss.exitCode).toBe(1);
    expect(humanMiss.stderr).toContain("No OKF concept document matched the read target.");
    expect(humanMiss.stderr.trim()).not.toMatch(/^\{/);

    await rm(path.join(ws, "raw/sources/2026/06/karpathy-llm-wiki.md"));
    const humanSeal = await okfhText("evidence", "LLM Wiki", "--workspace", ws);
    expect(humanSeal.exitCode).toBe(0);
    expect(humanSeal.stdout).toContain("SOURCE_MISSING");
    expect(humanSeal.stdout).toContain("references/karpathy-llm-wiki, topics/llm-wiki");

    const outside = path.join(root, "outside-reports");
    await mkdir(outside);
    await rm(path.join(ws, ".okfh/reports"), { recursive: true, force: true });
    await symlink(
      outside,
      path.join(ws, ".okfh/reports"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect((await okfh("graph", "--workspace", ws)).error.error.code).toBe(
      "PATH_OUTSIDE_WORKSPACE",
    );

    await writeFile(path.join(ws, "wiki/topics/llm-wiki.md"), "---\ntitle: Missing Type\n---\n");
    expect((await okfh("evidence", "LLM Wiki", "--workspace", ws)).error.error).toMatchObject({
      code: "EVIDENCE_WORKSPACE_BLOCKED",
    });

    await rm(path.join(ws, "wiki"), { recursive: true, force: true });
    for (const args of [
      ["search", "LLM Wiki"],
      ["read", "topics/llm-wiki"],
      ["evidence", "LLM Wiki"],
      ["graph"],
    ]) {
      expect((await okfh(...args, "--workspace", ws)).error.error.code).toBe("SCAN_FAILED");
    }

    const loopRoot = await makeTempDir("okfh-maint-");
    const { workspace: mWs, llmWikiInput, llmWiki } = await seedPublicEvolutionWorkspace(loopRoot);
    const ids = async (q: string) =>
      (await okfh("evidence", q, "--workspace", mWs)).result.data.evidence.map(
        (e: { conceptId: string }) => e.conceptId,
      );
    expect(await ids("Compounding Knowledge")).toContain("topics/compounding-knowledge");
    await rm(path.join(mWs, llmWiki.path));
    expect(await ids("Compounding Knowledge")).not.toContain("topics/compounding-knowledge");
    expect(await ids("Portable Knowledge")).toContain("topics/portable-knowledge");
    await writeFile(path.join(mWs, llmWiki.path), llmWikiV1);
    expect(await ids("Compounding Knowledge")).toContain("topics/compounding-knowledge");
    await writeFile(llmWikiInput, llmWikiV2);
    const rev = await addSource(mWs, llmWikiInput);
    expect((await okfh("check", "--workspace", mWs)).result.data.currency.sealed).toBe(false);
    expect(await ids("Compounding Knowledge")).toContain("topics/compounding-knowledge");
    await okfh("source", "reconcile", llmWiki.id, rev.id, "--note", "Done.", "--workspace", mWs);
    expect((await okfh("check", "--workspace", mWs)).result.data.currency.sealed).toBe(true);
  });
});
