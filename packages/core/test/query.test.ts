import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  addSource,
  buildWorkspaceGraph,
  planEvidenceBrief,
  readWorkspaceDocument,
  searchWorkspace,
} from "../src/index.js";
import { copyValidWorkspace, validWorkspaceFixture, writeWsFile } from "./helpers.js";

function permitsWriteBack(guidance: string[]): boolean {
  return guidance.some((line) => /write .*back into the (synthesized )?wiki/i.test(line));
}

describe("OKF deterministic search, bounded read, graph builder, and evidence brief", () => {
  it("searches synthesized concepts with field filters and thin candidate cards", async () => {
    const res = await searchWorkspace({ workspaceRoot: validWorkspaceFixture, query: "LLM Wiki" });
    expect(res).toMatchObject({
      workspaceRoot: validWorkspaceFixture,
      query: "LLM Wiki",
      filtersApplied: {},
      limit: 10,
      totalMatches: 2,
      truncated: false,
      warnings: [],
    });
    expect(res.results[0]).toMatchObject({
      conceptId: "topics/llm-wiki",
      path: "wiki/topics/llm-wiki.md",
      title: "LLM Wiki",
      type: "Topic",
      frontmatterOk: true,
      indexMentioned: true,
      matchedFields: expect.arrayContaining(["title", "path", "body"]),
    });
    expect(res.results[0]).not.toHaveProperty("body");
    expect(res.results[0]).not.toHaveProperty("snippet");

    const filtered = await searchWorkspace({
      workspaceRoot: validWorkspaceFixture,
      query: "LLM type:Reference",
      limit: 1,
    });
    expect(filtered).toMatchObject({
      filtersApplied: { type: "Reference" },
      limit: 1,
      totalMatches: 1,
      results: [expect.objectContaining({ conceptId: "references/karpathy-llm-wiki" })],
    });
  });

  it("reads bounded previews, sections, reserved index links, references, and guards limits/UTF-8", async () => {
    const doc = await readWorkspaceDocument({
      workspaceRoot: validWorkspaceFixture,
      target: "topics/llm-wiki",
    });
    expect(doc).toMatchObject({
      target: { conceptId: "topics/llm-wiki", path: "wiki/topics/llm-wiki.md", reserved: false },
      metadata: { title: "LLM Wiki", type: "Topic", tags: ["llm-wiki", "okf"] },
      citations: [expect.objectContaining({ kind: "reference", exists: true })],
      content: { mode: "preview", startOffset: 0, truncated: false },
    });
    expect(doc).not.toHaveProperty("body");
    expect(doc).not.toHaveProperty("fullText");

    const section = await readWorkspaceDocument({
      workspaceRoot: validWorkspaceFixture,
      target: "wiki/topics/llm-wiki.md",
      section: "Citations",
    });
    expect(section.content.mode).toBe("section");
    expect(section.content.text).toContain("/references/karpathy-llm-wiki.md");

    const index = await readWorkspaceDocument({
      workspaceRoot: validWorkspaceFixture,
      target: "index",
    });
    expect(index.target).toMatchObject({
      conceptId: "index",
      reserved: true,
      path: "wiki/index.md",
    });
    expect(index.indexLinks).toContainEqual(
      expect.objectContaining({ conceptId: "topics/llm-wiki", exists: true }),
    );

    const ref = await readWorkspaceDocument({
      workspaceRoot: validWorkspaceFixture,
      target: "/references/karpathy-llm-wiki.md",
    });
    expect(ref.source).toMatchObject({ id: "src_20260615_0001" });

    const ws = await copyValidWorkspace();
    await writeWsFile(
      ws,
      "wiki/topics/llm-wiki.md",
      "---\ntype: Topic\ntitle: LLM Wiki\nokfh:\n  source_id: src_20260615_0001\n---\n# Overview\n\nBody.\n\n# Citations\n\n- src_20260615_0001\n",
    );
    const nonRef = await readWorkspaceDocument({ workspaceRoot: ws, target: "topics/llm-wiki" });
    expect(nonRef.source).toBeUndefined();
    expect(nonRef.citations).toContainEqual(
      expect.objectContaining({ kind: "source", sourceId: "src_20260615_0001", exists: true }),
    );

    await writeWsFile(
      ws,
      "wiki/topics/llm-wiki.md",
      `---\ntype: Topic\ntitle: LLM Wiki\n---\n# Overview\n\n${"Long body.\n".repeat(12_000)}`,
    );
    await expect(
      readWorkspaceDocument({ workspaceRoot: ws, target: "topics/llm-wiki", full: true }),
    ).rejects.toMatchObject({ code: "READ_LIMIT_EXCEEDED" });

    await writeWsFile(
      ws,
      "wiki/topics/llm-wiki.md",
      Buffer.from([...Buffer.from("---\ntype: Topic\ntitle: X\n---\n"), 0xff, 0xfe]),
    );
    await expect(
      readWorkspaceDocument({ workspaceRoot: ws, target: "topics/llm-wiki" }),
    ).rejects.toMatchObject({ code: "NON_UTF8_TARGET" });
  });

  it("builds self-contained graph HTML and backlinks JSON with citation and relative link edges", async () => {
    const ws = await copyValidWorkspace();
    await writeWsFile(
      ws,
      "wiki/topics/related.md",
      "---\ntype: Topic\ntitle: Related\n---\n# Overview\n\nSee [LLM Wiki](./llm-wiki.md).\n\n# Citations\n\n- /references/karpathy-llm-wiki.md\n",
    );
    const graph = await buildWorkspaceGraph({ workspaceRoot: ws });
    expect(graph).toMatchObject({
      stats: { nodes: 3, conceptEdges: 1, evidenceEdges: 2 },
      issues: [],
      missingTargets: [],
    });
    expect(graph).not.toHaveProperty("nodes");
    const backlinks = JSON.parse(await readFile(graph.report.backlinksPath, "utf8"));
    expect(backlinks.edges).toEqual(
      expect.arrayContaining([
        { from: "topics/llm-wiki", to: "references/karpathy-llm-wiki", kind: "citation" },
        { from: "topics/related", to: "topics/llm-wiki", kind: "link" },
      ]),
    );
    const html = await readFile(graph.report.htmlPath, "utf8");
    expect(html).toContain("<!doctype html>");
    expect(html).not.toContain("https://");
    await expect(stat(graph.report.htmlPath)).resolves.toBeTruthy();
  });

  it("plans section-first evidence briefs, citation provenance, index navigation, and budget cues", async () => {
    const empty = await planEvidenceBrief({
      workspaceRoot: validWorkspaceFixture,
      question: "zqxjv noremote",
    });
    expect(empty).toMatchObject({
      budget: { preset: "standard", maxChars: 400_000, override: false, usedChars: 0 },
      evidence: [],
      candidates: [],
      seals: [],
      limits: [{ code: "NO_MATCHES" }],
    });
    expect(permitsWriteBack(empty.guidance)).toBe(true);
    expect(JSON.stringify(empty)).not.toMatch(/\b(score|confidence|relevance|ranking)\b/i);

    const matched = await planEvidenceBrief({
      workspaceRoot: validWorkspaceFixture,
      question: "LLM Wiki",
    });
    expect(permitsWriteBack(matched.guidance)).toBe(false);
    expect(matched.evidence[0]).toMatchObject({
      item: 1,
      conceptId: "topics/llm-wiki",
      section: { sectionId: "overview", heading: "Overview" },
      range: { mode: "section", truncated: false },
      provenance: {
        sourceIds: ["src_20260615_0001"],
        references: [expect.objectContaining({ conceptId: "references/karpathy-llm-wiki" })],
      },
    });
    expect(JSON.stringify(matched)).not.toContain("Fixture raw source for the LLM Wiki pattern.");

    const descMatch = await planEvidenceBrief({
      workspaceRoot: validWorkspaceFixture,
      question: "Local markdown bundle maintained by an agent",
    });
    expect(descMatch.evidence[0]?.matchedFields).toEqual(["description"]);
    expect(descMatch.evidence[0]?.matchReasons).not.toContain("index link match");

    const ws = await copyValidWorkspace("workspace with space");
    await writeWsFile(ws, "wiki/index.md", "# Wiki\n\n- [Only Index Label](topics/hidden.md)\n");
    await writeWsFile(
      ws,
      "wiki/topics/hidden.md",
      "---\ntype: Topic\ntitle: Hidden Topic\nokfh:\n  sources:\n    - src_20260615_0001\n---\n# Overview\n\nSelected via index.\n",
    );
    const byIndex = await planEvidenceBrief({ workspaceRoot: ws, question: "Only Index Label" });
    expect(byIndex.evidence[0]).toMatchObject({
      conceptId: "topics/hidden",
      matchedFields: expect.arrayContaining(["index"]),
      provenance: { sourceIds: ["src_20260615_0001"] },
    });

    await writeWsFile(
      ws,
      "wiki/topics/space proof.md",
      `---\ntype: Topic\ntitle: Space Proof\n---\n# Space Proof\n\nspace proof ${"large page ".repeat(200)}\n`,
    );
    const bounded = await planEvidenceBrief({
      workspaceRoot: ws,
      question: "Space Proof",
      maxChars: 80,
    });
    expect(permitsWriteBack(bounded.guidance)).toBe(false);
    expect(bounded.limits).toEqual([{ code: "EVIDENCE_TRUNCATED", message: expect.any(String) }]);
    expect(bounded.evidence[0]?.range.returnedChars).toBe(80);
    expect(bounded.evidence[0]?.continuationCues[0]?.command).toBe(
      `okfh read --workspace '${ws}' --offset ${bounded.evidence[0]?.range.endOffset} --limit 80 --json -- 'topics/space proof'`,
    );
  });

  it("enforces two-hop evidence seals across missing/drifted sources, bad configs/manifests, and candidates", async () => {
    const brokenCite = await copyValidWorkspace();
    await writeWsFile(
      brokenCite,
      "wiki/topics/llm-wiki.md",
      "---\ntype: Topic\ntitle: LLM Wiki\n---\n# Overview\n\nBody.\n\n# Citations\n\n- [missing](/references/missing.md)\n",
    );
    const citeRes = await planEvidenceBrief({ workspaceRoot: brokenCite, question: "LLM Wiki" });
    expect(citeRes.seals).toEqual([]);
    expect(citeRes.evidence[0]?.provenance.citationIssues).toEqual([
      expect.objectContaining({ code: "BROKEN_CITATION_REFERENCE" }),
    ]);

    const sealWs = await copyValidWorkspace();
    await writeWsFile(
      sealWs,
      "wiki/topics/direct-src.md",
      "---\ntype: Topic\ntitle: Cand Direct\nokfh:\n  sources:\n    - src_20260615_0001\n---\n# Overview\n\nCand Direct.\n",
    );
    await rm(path.join(sealWs, "raw/sources/2026/06/karpathy-llm-wiki.md"));

    const sealedMissing = await planEvidenceBrief({ workspaceRoot: sealWs, question: "LLM Wiki" });
    expect(sealedMissing.evidence).toEqual([]);
    expect(permitsWriteBack(sealedMissing.guidance)).toBe(false);
    expect(sealedMissing.seals).toEqual([
      {
        code: "SOURCE_MISSING",
        sourceId: "src_20260615_0001",
        sourcePath: "raw/sources/2026/06/karpathy-llm-wiki.md",
        sealed: ["references/karpathy-llm-wiki", "topics/direct-src", "topics/llm-wiki"],
        basis: expect.stringContaining("Registered source is missing"),
      },
    ]);

    for (const s of ["a", "b", "c", "d", "e"]) {
      await writeWsFile(
        sealWs,
        `wiki/topics/cand-${s}.md`,
        `---\ntype: Topic\ntitle: Cand ${s.toUpperCase()}\n---\n# Overview\n\nCand ${s.toUpperCase()} healthy.\n`,
      );
    }
    await writeWsFile(
      sealWs,
      "wiki/topics/hop-three.md",
      "---\ntype: Topic\ntitle: Hop Three\n---\n# Overview\n\nCand Hop Three.\n\n# Citations\n\n- /topics/llm-wiki.md\n",
    );

    const candRes = await planEvidenceBrief({ workspaceRoot: sealWs, question: "Cand" });
    expect(candRes.evidence).toHaveLength(3);
    expect(candRes.candidates).toHaveLength(3);
    expect([...candRes.evidence, ...candRes.candidates].map((x) => x.conceptId)).toContain(
      "topics/hop-three",
    );
    expect([...candRes.evidence, ...candRes.candidates].map((x) => x.conceptId)).not.toContain(
      "topics/direct-src",
    );

    const driftWs = await copyValidWorkspace();
    await writeWsFile(driftWs, "raw/sources/2026/06/karpathy-llm-wiki.md", "# Tampered\n");
    const drifted = await planEvidenceBrief({ workspaceRoot: driftWs, question: "LLM Wiki" });
    expect(drifted.seals[0]?.code).toBe("SOURCE_HASH_DRIFT");
    expect(JSON.stringify(drifted)).not.toContain("# Tampered");

    const unregRefWs = await copyValidWorkspace();
    const refPath = path.join(unregRefWs, "wiki/references/karpathy-llm-wiki.md");
    await writeWsFile(
      unregRefWs,
      "wiki/references/karpathy-llm-wiki.md",
      (await readFile(refPath, "utf8")).replace("src_20260615_0001", "src_20260615_9999"),
    );
    expect(
      (await planEvidenceBrief({ workspaceRoot: unregRefWs, question: "LLM Wiki" })).seals[0]?.code,
    ).toBe("REFERENCE_SOURCE_MISSING");

    const badMfWs = await copyValidWorkspace();
    await writeWsFile(badMfWs, ".okfh/manifest.jsonl", "not-json\n");
    expect(
      (await planEvidenceBrief({ workspaceRoot: badMfWs, question: "LLM Wiki" })).seals,
    ).toEqual([
      {
        code: "MANIFEST_INVALID",
        sealed: ["references/karpathy-llm-wiki", "topics/llm-wiki"],
        basis: expect.any(String),
      },
    ]);

    const badCfgWs = await copyValidWorkspace();
    const container = path.join(badCfgWs, "container");
    await mkdir(container);
    await rename(path.join(badCfgWs, "wiki"), path.join(container, "knowledge"));
    await writeWsFile(badCfgWs, "container/index.md", "# Container\n");
    await writeWsFile(badCfgWs, "okfh.config.yaml", "okf:\n  bundle_root: [unterminated\n");
    expect(
      (await planEvidenceBrief({ workspaceRoot: badCfgWs, question: "LLM Wiki" })).seals,
    ).toEqual([
      {
        code: "CONFIG_INVALID",
        sealed: ["knowledge/references/karpathy-llm-wiki", "knowledge/topics/llm-wiki"],
        basis: expect.any(String),
      },
    ]);

    const unsealedLintWs = await copyValidWorkspace();
    await writeWsFile(unsealedLintWs, "raw/sources/2026/06/unreg.md", "# Unreg\n");
    const revIn = await writeWsFile(unsealedLintWs, "karpathy-llm-wiki.md", "# Revised\n");
    await addSource({ workspaceRoot: unsealedLintWs, input: revIn });
    expect(
      (await planEvidenceBrief({ workspaceRoot: unsealedLintWs, question: "LLM Wiki" })).seals,
    ).toEqual([]);

    const missingWiki = await copyValidWorkspace();
    await rm(path.join(missingWiki, "wiki"), { recursive: true, force: true });
    await expect(
      planEvidenceBrief({ workspaceRoot: missingWiki, question: "LLM Wiki" }),
    ).rejects.toMatchObject({ code: "SCAN_FAILED" });
  });
});
