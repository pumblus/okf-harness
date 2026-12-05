import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  addSource,
  buildWorkspaceGraphData,
  buildWorkspaceGraphDataFromSnapshot,
  checkCurrencyFromSnapshot,
  checkLintResult,
  checkWorkspace,
  clearReconciliation,
  lintWorkspace,
  lintWorkspaceFromSnapshot,
  planEvidenceBrief,
  readReconciliationLedger,
  readSourceManifest,
  readWorkspaceDocument,
  readWorkspaceDocumentFromSnapshot,
  readWorkspaceSnapshot,
  readWorkspaceStatus,
  reconciliationLedgerPath,
  searchWorkspace,
  searchWorkspaceFromSnapshot,
} from "../src/index.js";
import { copyValidWorkspace, validWorkspaceFixture, writeWsFile } from "./helpers.js";

async function addLocal(ws: string, rel: string, contents: string) {
  const input = await writeWsFile(ws, rel, contents);
  return addSource({ workspaceRoot: ws, input });
}

describe("OKF linter, check verdicts, currency seals, reconciliation, and snapshot parity", () => {
  it("validates fixture readiness and root-vs-snapshot parity across all read/check cores", async () => {
    expect(await lintWorkspace(validWorkspaceFixture)).toEqual({ ok: true, issues: [] });
    expect(await checkWorkspace(validWorkspaceFixture)).toEqual({
      status: "ready",
      okfVersion: "0.1",
      currency: { sealed: true, promotedSources: 1, dangling: [], diagnostics: [] },
      okfConformance: { ok: true, findings: [] },
      harnessLint: { ok: true, findings: { high: [], medium: [], low: [] } },
    });

    const ws = await copyValidWorkspace();
    const snap = await readWorkspaceSnapshot(ws);
    expect(snap.workspaceRoot).toBe(path.resolve(ws));
    expect(snap.referencePathsBySource.size).toBeGreaterThan(0);

    expect(await readWorkspaceDocumentFromSnapshot(snap, { target: "topics/llm-wiki" })).toEqual(
      await readWorkspaceDocument({ workspaceRoot: ws, target: "topics/llm-wiki" }),
    );
    expect(
      await readWorkspaceDocumentFromSnapshot(snap, {
        target: "topics/llm-wiki",
        section: "Overview",
      }),
    ).toEqual(
      await readWorkspaceDocument({
        workspaceRoot: ws,
        target: "topics/llm-wiki",
        section: "Overview",
      }),
    );
    expect(searchWorkspaceFromSnapshot(snap, { query: "LLM Wiki" }, new Set())).toEqual(
      await searchWorkspace({ workspaceRoot: ws, query: "LLM Wiki" }),
    );
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(await buildWorkspaceGraphDataFromSnapshot(snap, { now })).toEqual(
      await buildWorkspaceGraphData({ workspaceRoot: ws, now }),
    );

    const lint = await lintWorkspaceFromSnapshot(snap);
    expect(lint).toEqual(await lintWorkspace(ws));
    const check = checkLintResult(lint, checkCurrencyFromSnapshot(snap, lint));
    expect(check).toEqual(await checkWorkspace(ws));

    const status = await readWorkspaceStatus(ws);
    expect(status).toMatchObject({
      initialized: true,
      name: snap.config?.workspace.name,
      wikiFiles: snap.files.length,
      concepts: snap.conceptCount,
      lint,
      check,
    });
    const brief = await planEvidenceBrief({ workspaceRoot: ws, question: "LLM Wiki" });
    expect(brief.evidence.length).toBeGreaterThan(0);
  });

  it("checks OKF conformance vs Harness lint severities for frontmatter, links, indexes, and sources", async () => {
    const missingFm = await copyValidWorkspace();
    await writeWsFile(missingFm, "wiki/topics/llm-wiki.md", "# Overview\nMissing frontmatter.\n");
    expect(await lintWorkspace(missingFm)).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: "OKF_MISSING_FRONTMATTER",
          path: "wiki/topics/llm-wiki.md",
        }),
      ],
    });
    expect(await checkWorkspace(missingFm)).toMatchObject({
      status: "blocked",
      currency: {
        sealed: false,
        diagnostics: [expect.objectContaining({ code: "OKF_MISSING_FRONTMATTER" })],
      },
      okfConformance: {
        ok: false,
        findings: [expect.objectContaining({ code: "OKF_MISSING_FRONTMATTER" })],
      },
      harnessLint: { ok: true },
    });

    const missingType = await copyValidWorkspace();
    await writeWsFile(
      missingType,
      "wiki/topics/llm-wiki.md",
      "---\ntitle: LLM Wiki\n---\n# Body\n",
    );
    expect((await lintWorkspace(missingType)).issues).toContainEqual(
      expect.objectContaining({ code: "OKF_MISSING_TYPE", path: "wiki/topics/llm-wiki.md" }),
    );

    const reservedConcept = await copyValidWorkspace();
    await writeWsFile(reservedConcept, "wiki/index.md", "---\ntype: Topic\n---\n# Index\n");
    expect((await lintWorkspace(reservedConcept)).issues).toContainEqual(
      expect.objectContaining({
        code: "RESERVED_FILE_HAS_CONCEPT_FRONTMATTER",
        path: "wiki/index.md",
      }),
    );

    const bundleMeta = await copyValidWorkspace();
    await writeWsFile(
      bundleMeta,
      "wiki/index.md",
      '---\nokf_version: "0.1"\ncustom_bundle_field: local\n---\n# AI Research Wiki\n\n- [LLM Wiki](topics/llm-wiki.md)\n- [Karpathy](references/karpathy-llm-wiki.md)\n',
    );
    expect(await checkWorkspace(bundleMeta)).toMatchObject({
      status: "ready",
      okfConformance: { ok: true, findings: [] },
    });

    const noCitations = await copyValidWorkspace();
    await writeWsFile(
      noCitations,
      "wiki/topics/llm-wiki.md",
      "---\ntype: Topic\ntitle: LLM Wiki\n---\n# Overview\n\nNo citations.\n",
    );
    expect(await checkWorkspace(noCitations)).toMatchObject({
      status: "ready",
      harnessLint: { ok: true },
    });

    const brokenLink = await copyValidWorkspace();
    await writeWsFile(
      brokenLink,
      "wiki/topics/llm-wiki.md",
      "---\ntype: Topic\ntitle: LLM Wiki\n---\n# Overview\n\nSee [Missing](/topics/missing.md).\n\n# Citations\n\n- /references/karpathy-llm-wiki.md\n",
    );
    expect(await checkWorkspace(brokenLink)).toMatchObject({
      status: "needs_attention",
      okfConformance: { ok: true },
      harnessLint: {
        ok: false,
        findings: { low: [expect.objectContaining({ code: "BROKEN_LINK" })] },
      },
    });

    const unlisted = await copyValidWorkspace();
    await writeWsFile(
      unlisted,
      "wiki/topics/unlisted.md",
      "---\ntype: Topic\ntitle: Unlisted\n---\n# Overview\n\nBody.\n",
    );
    expect((await lintWorkspace(unlisted)).issues).toEqual([
      expect.objectContaining({
        code: "MISSING_INDEX_ENTRY",
        severity: "warning",
        path: "wiki/topics/unlisted.md",
      }),
    ]);

    const unregRaw = await copyValidWorkspace();
    await writeWsFile(unregRaw, "raw/sources/2026/06/unregistered.md", "# Unregistered\n");
    expect(await lintWorkspace(unregRaw)).toMatchObject({
      ok: true,
      issues: [expect.objectContaining({ code: "UNREGISTERED_RAW_SOURCE", severity: "warning" })],
    });
  });

  it("detects source drift, missing sources, unreadable directories, and manifest/config/scan errors", async () => {
    const drifted = await copyValidWorkspace();
    const added = await addLocal(drifted, "paper.md", "# Paper\nOriginal.\n");
    await writeWsFile(drifted, added.source.path, "# Paper\nChanged.\n");
    expect(await checkWorkspace(drifted)).toMatchObject({
      status: "needs_attention",
      okfConformance: { ok: true },
      harnessLint: {
        ok: false,
        findings: {
          high: [expect.objectContaining({ code: "SOURCE_HASH_DRIFT", path: added.source.path })],
        },
      },
    });

    const missingSrc = await copyValidWorkspace();
    const toDelete = await addLocal(missingSrc, "missing.md", "# Missing\n");
    await rm(path.join(missingSrc, toDelete.source.path));
    expect((await lintWorkspace(missingSrc)).issues).toEqual([
      expect.objectContaining({ code: "SOURCE_MISSING", path: toDelete.source.path }),
    ]);

    const dirAtSource = await copyValidWorkspace();
    const rawRel = "raw/sources/2026/06/karpathy-llm-wiki.md";
    await rm(path.join(dirAtSource, rawRel));
    await mkdir(path.join(dirAtSource, rawRel));
    const dirCheck = await checkWorkspace(dirAtSource);
    expect(dirCheck.harnessLint.findings.high).toContainEqual(
      expect.objectContaining({ code: "WORKSPACE_READ_FAILED", path: rawRel }),
    );

    for (const field of ["id", "path"] as const) {
      const dupWs = await copyValidWorkspace();
      const mfPath = path.join(dupWs, ".okfh/manifest.jsonl");
      const rawMf = await readFile(mfPath, "utf8");
      const orig = JSON.parse(rawMf) as Record<string, unknown>;
      const dup = {
        ...orig,
        ...(field === "id" ? { path: "raw/sources/2026/06/dup.md" } : { id: "src_20260615_0002" }),
      };
      await writeFile(mfPath, `${rawMf.trimEnd()}\n${JSON.stringify(dup)}\n`, "utf8");
      expect((await readSourceManifest(dupWs)).issues).toEqual([
        expect.objectContaining({ code: "MANIFEST_INVALID", line: 2 }),
      ]);
      expect((await checkWorkspace(dupWs)).currency.sealed).toBe(false);
    }

    const noManifest = await copyValidWorkspace();
    await rm(path.join(noManifest, ".okfh/manifest.jsonl"));
    expect((await checkWorkspace(noManifest)).currency).toMatchObject({
      sealed: false,
      promotedSources: 0,
      diagnostics: [expect.objectContaining({ code: "MANIFEST_INVALID" })],
    });

    for (const tc of [
      { rel: "okfh.config.yaml", code: "CONFIG_INVALID", promotedSources: 0 },
      { rel: ".okfh/manifest.jsonl", code: "MANIFEST_INVALID", promotedSources: 0 },
      {
        rel: ".okfh/reconciliation.jsonl",
        code: "RECONCILIATION_LEDGER_INVALID",
        promotedSources: 1,
      },
    ]) {
      const ws = await copyValidWorkspace();
      await rm(path.join(ws, tc.rel), { recursive: true, force: true });
      await mkdir(path.join(ws, tc.rel), { recursive: true });
      expect((await checkWorkspace(ws)).currency).toEqual({
        sealed: false,
        promotedSources: tc.promotedSources,
        dangling: [],
        diagnostics: [expect.objectContaining({ code: tc.code, path: tc.rel })],
      });
    }

    const bothBroken = await copyValidWorkspace();
    await writeWsFile(bothBroken, "wiki/topics/llm-wiki.md", "# Missing frontmatter\n");
    await mkdir(path.join(bothBroken, ".okfh/reconciliation.jsonl"));
    const bothRes = await checkWorkspace(bothBroken);
    expect(bothRes.status).toBe("blocked");
    expect(bothRes.currency.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "OKF_MISSING_FRONTMATTER" }),
        expect.objectContaining({ code: "RECONCILIATION_LEDGER_INVALID" }),
      ]),
    );

    const scanBroken = await copyValidWorkspace();
    await rm(path.join(scanBroken, "wiki"), { recursive: true });
    await writeWsFile(scanBroken, "wiki", "not a directory\n");
    expect((await checkWorkspace(scanBroken)).currency).toMatchObject({
      sealed: false,
      diagnostics: [expect.objectContaining({ code: "SCAN_FAILED", path: "wiki" })],
    });

    const badRefFm = await copyValidWorkspace();
    await writeWsFile(badRefFm, "wiki/references/malformed.md", "---\ntitle: [unterminated\n---\n");
    expect((await checkWorkspace(badRefFm)).currency.diagnostics).toContainEqual(
      expect.objectContaining({ code: "OKF_INVALID_FRONTMATTER" }),
    );

    const unregRef = await copyValidWorkspace();
    await writeWsFile(
      unregRef,
      "wiki/references/unregistered.md",
      "---\ntype: Reference\ntitle: Unreg\nokfh:\n  source_id: src_20260615_9999\n---\n# Unreg\n",
    );
    expect((await checkWorkspace(unregRef)).currency).toMatchObject({
      sealed: false,
      promotedSources: 2,
      diagnostics: [expect.objectContaining({ code: "REFERENCE_SOURCE_MISSING" })],
    });
  });

  it("tracks suspected source lineage, promoted currency, and append-only reconciliation ledgers", async () => {
    const zeroPromoted = await copyValidWorkspace();
    await rm(path.join(zeroPromoted, "wiki/references"), { recursive: true });
    expect((await checkWorkspace(zeroPromoted)).currency).toEqual({
      sealed: true,
      promotedSources: 0,
      dangling: [],
      diagnostics: [],
    });

    const urlWs = await copyValidWorkspace();
    await addSource({ workspaceRoot: urlWs, input: "https://first.example/paper.md" });
    await addSource({ workspaceRoot: urlWs, input: "https://second.example/paper.md" });
    expect((await lintWorkspace(urlWs)).issues).toEqual([]);

    const ws = await copyValidWorkspace();
    await addLocal(ws, "draft.md", "# Draft v1\n");
    const reused = await addLocal(ws, "draft.md", "# Draft v1\n");
    expect(reused.action).toBe("reused");
    await addLocal(ws, "draft.md", "# Draft v2\n");
    expect((await checkWorkspace(ws)).currency.sealed).toBe(true);

    const rev2 = await addLocal(ws, "karpathy-llm-wiki.md", "# Revised v2\n");
    expect((await checkWorkspace(ws)).currency).toEqual({
      sealed: false,
      promotedSources: 1,
      dangling: [
        {
          original: "karpathy-llm-wiki.md",
          priorSourceId: "src_20260615_0001",
          revisionSourceId: rev2.source.id,
          promotedBy: ["wiki/references/karpathy-llm-wiki.md"],
        },
      ],
      diagnostics: [],
    });

    const ack1 = await clearReconciliation({
      workspaceRoot: ws,
      priorSourceId: "src_20260615_0001",
      revisionSourceId: rev2.source.id,
      note: "Reconciled v2.",
    });
    expect(ack1.ledgerPath.startsWith("raw/")).toBe(false);
    expect((await checkWorkspace(ws)).currency.sealed).toBe(true);

    const rev3 = await addLocal(ws, "karpathy-llm-wiki.md", "# Revised v3\n");
    const suspected = (await lintWorkspace(ws)).issues.filter(
      (i) => i.code === "SOURCE_LINEAGE_SUSPECTED" && i.path === rev3.source.path,
    );
    expect(suspected).toHaveLength(2);
    expect((await checkWorkspace(ws)).currency.sealed).toBe(false);

    await clearReconciliation({
      workspaceRoot: ws,
      priorSourceId: rev2.source.id,
      revisionSourceId: rev3.source.id,
      note: "Reconciled v2->v3.",
    });
    const ledger = await readReconciliationLedger(ws);
    expect(ledger.entries.map((e) => e.note)).toEqual(["Reconciled v2.", "Reconciled v2->v3."]);

    for (const [prior, revision] of [
      [rev3.source.id, rev2.source.id],
      ["src_20260615_0001", "src_20260615_0001"],
    ] as const) {
      await expect(
        clearReconciliation({
          workspaceRoot: ws,
          priorSourceId: prior,
          revisionSourceId: revision,
          note: "x",
        }),
      ).rejects.toMatchObject({ code: "RECONCILIATION_EDGE_UNKNOWN" });
    }
    await expect(
      clearReconciliation({
        workspaceRoot: ws,
        priorSourceId: "src_20260101_0001",
        revisionSourceId: rev3.source.id,
        note: "x",
      }),
    ).rejects.toMatchObject({ code: "SOURCE_NOT_REGISTERED" });
    await expect(
      clearReconciliation({
        workspaceRoot: ws,
        priorSourceId: "src_20260615_0001",
        revisionSourceId: rev3.source.id,
        note: "   ",
      }),
    ).rejects.toMatchObject({ code: "RECONCILIATION_NOTE_REQUIRED" });

    expect(() =>
      reconciliationLedgerPath({
        paths: {
          raw_inbox: "raw/inbox",
          raw_sources: "raw/sources",
          wiki_root: "wiki",
          manifest: "raw/sources/manifest.jsonl",
        },
      } as Parameters<typeof reconciliationLedgerPath>[0]),
    ).toThrowError(expect.objectContaining({ code: "RECONCILIATION_LEDGER_PATH_UNSAFE" }));

    await writeWsFile(ws, ack1.ledgerPath, "{not json}\n");
    expect((await checkWorkspace(ws)).harnessLint.findings.high).toContainEqual(
      expect.objectContaining({ code: "RECONCILIATION_LEDGER_INVALID" }),
    );
  });
});
