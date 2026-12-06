import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  addSource,
  buildWorkspaceGraph,
  planEvidenceBrief,
  readWorkspaceDocument,
  searchWorkspace,
  type ViewerPayload,
} from "../src/index.js";
import { copyValidWorkspace, validWorkspaceFixture, writeWsFile } from "./helpers.js";

function extractViewerScriptAndPayload(html: string): { script: string; payload: ViewerPayload } {
  const openMatches = [...html.matchAll(/<script>/g)];
  const closeMatches = [...html.matchAll(/<\/script>/g)];
  expect(openMatches).toHaveLength(1);
  expect(closeMatches).toHaveLength(1);
  const start = (openMatches[0]?.index ?? 0) + "<script>".length;
  const end = closeMatches[0]?.index ?? 0;
  const script = html.slice(start, end);
  const dataMatch = /const DATA=(\{[\s\S]*?\});\n/.exec(script);
  expect(dataMatch?.[1]).toBeTruthy();
  const payload = JSON.parse(dataMatch?.[1] as string) as ViewerPayload;
  return { script, payload };
}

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

    const { script, payload } = extractViewerScriptAndPayload(html);
    expect(() => new Function(script)).not.toThrow();
    expect(html).toContain("阅读视图");
    expect(html).toContain("关系图谱视图");
    expect(html).toContain("引用与来源出处");
    expect(html).not.toContain("OKF conformance");
    expect(html).not.toContain("Currency: not sealed");
    expect(html).not.toContain(ws);

    expect(payload.workspace).toMatchObject({
      name: "AI Research",
      healthStatus: "attention",
      healthLabel: "有待处理项",
      verifiedSourceCount: 1,
      registeredSourceCount: 1,
      conceptCount: 3,
      currencyUpToDate: true,
    });
    expect(payload.docs.map((d) => d.id)).toEqual([
      "references/karpathy-llm-wiki",
      "topics/llm-wiki",
      "topics/related",
    ]);
    const relatedDoc = payload.docs.find((d) => d.id === "topics/related");
    expect(relatedDoc).toMatchObject({
      id: "topics/related",
      title: "Related",
      type: "Topic",
      path: "wiki/topics/related.md",
      sourceIds: ["src_20260615_0001"],
      outgoing: ["references/karpathy-llm-wiki", "topics/llm-wiki"],
      backlinks: [],
    });
    expect(payload.sources).toEqual([
      {
        id: "src_20260615_0001",
        title: "karpathy-llm-wiki",
        kind: "file",
        originalFilename: "karpathy-llm-wiki.md",
        registeredAt: "2026-06-15T12:00:00.000Z",
      },
    ]);
    expect(payload.graph.nodes).toHaveLength(3);
    expect(payload.graph.edges).toHaveLength(3);
  });

  it("renders plain-language health states, sanitized source URLs/filenames, and XSS-safe markdown links in viewer", async () => {
    const healthyWs = await copyValidWorkspace();
    const healthyGraph = await buildWorkspaceGraph({ workspaceRoot: healthyWs });
    const healthyHtml = await readFile(healthyGraph.report.htmlPath, "utf8");
    const { script: healthyScript, payload: healthyPayload } =
      extractViewerScriptAndPayload(healthyHtml);
    expect(healthyPayload.workspace).toMatchObject({
      healthStatus: "healthy",
      healthLabel: "健康",
      verifiedSourceCount: 1,
      currencyUpToDate: true,
      revisionNotices: [],
      actionItems: [],
    });

    // Verify markdown renderer & internal link / protocol safety in a sandboxed VM.
    const stopIdx = healthyScript.indexOf("function renderHeader()");
    const ctx = vm.createContext({ URL });
    vm.runInContext(
      `${healthyScript.slice(0, stopIdx)}\nthis.__api = { renderMarkdown, resolveInternalDocId, resolveWikilink, isSafeExternalUrl };`,
      ctx,
    );
    const api = ctx.__api as {
      renderMarkdown: (md: string, doc: ViewerPayload["docs"][number]) => string;
      resolveInternalDocId: (target: string, doc: ViewerPayload["docs"][number]) => string | null;
      resolveWikilink: (target: string) => string | null;
      isSafeExternalUrl: (raw: string) => string | null;
    };
    const topicDoc = healthyPayload.docs.find(
      (d) => d.id === "topics/llm-wiki",
    ) as ViewerPayload["docs"][number];
    expect(api.resolveInternalDocId("/references/karpathy-llm-wiki.md", topicDoc)).toBe(
      "references/karpathy-llm-wiki",
    );
    expect(api.resolveWikilink("LLM Wiki")).toBe("topics/llm-wiki");
    expect(api.isSafeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(api.isSafeExternalUrl("https://example.com/a?x=1&amp;y=2")).toBe(
      "https://example.com/a?x=1&y=2",
    );
    const rendered = api.renderMarkdown(
      [
        "# Heading",
        "",
        "Text with **bold**, *italic*, `code <tag>`, and [Ref](/references/karpathy-llm-wiki.md).",
        "",
        "[External](https://example.com/docs) [BadJS](javascript:alert(1)) [BadData](data:text/html,hi) [[karpathy-llm-wiki|Gist]]",
        "",
        "> Quote <img src=x onerror=alert(1)>",
        "",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "",
        "```js",
        "<script>alert(1)</script>",
        "```",
      ].join("\n"),
      topicDoc,
    );
    expect(rendered).toContain("<h1>Heading</h1>");
    expect(rendered).toContain("<strong>bold</strong>");
    expect(rendered).toContain("<em>italic</em>");
    expect(rendered).toContain("<code>code &lt;tag&gt;</code>");
    expect(rendered).toContain('data-doc-id="references/karpathy-llm-wiki"');
    expect(rendered).toContain(
      'href="https://example.com/docs" class="ext-link" target="_blank" rel="noopener noreferrer"',
    );
    expect(rendered).toContain("<table>");
    expect(rendered).toContain("<blockquote>");
    expect(rendered).toContain("<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>");
    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("javascript:");
    expect(rendered).not.toContain("data:text/html");

    // Verify revision notices ("有待处理项") + URL/text-snapshot source provenance sanitization.
    const revWs = await copyValidWorkspace();
    const revFile = await writeWsFile(revWs, "karpathy-llm-wiki.md", "# Revised v2\n");
    await addSource({ workspaceRoot: revWs, input: revFile });
    await addSource({ workspaceRoot: revWs, input: "https://example.com/research/note" });
    await addSource({
      workspaceRoot: revWs,
      text: "# Snapshot body\n\nCaptured web content.\n",
      title: "Captured Web Snapshot",
      sourceUrl: "https://example.com/research/snapshot",
      originalFilename: "captured-note.md",
    });
    const revGraph = await buildWorkspaceGraph({ workspaceRoot: revWs });
    const revHtml = await readFile(revGraph.report.htmlPath, "utf8");
    const { payload: revPayload } = extractViewerScriptAndPayload(revHtml);
    expect(revPayload.workspace.healthStatus).toBe("attention");
    expect(revPayload.workspace.healthLabel).toBe("有待处理项");
    expect(revPayload.workspace.currencyUpToDate).toBe(false);
    expect(revPayload.workspace.revisionNotices).toHaveLength(1);
    expect(revPayload.workspace.revisionNotices[0]?.originalFilename).toBe("karpathy-llm-wiki.md");
    expect(revPayload.sources).toContainEqual(
      expect.objectContaining({
        kind: "url",
        sourceUrl: "https://example.com/research/note",
      }),
    );
    expect(revPayload.sources).toContainEqual(
      expect.objectContaining({
        kind: "file",
        title: "Captured Web Snapshot",
        sourceUrl: "https://example.com/research/snapshot",
        originalFilename: "captured-note.md",
      }),
    );

    // Verify blocked workspace maps to "需要修复" without internal jargon.
    const blockedWs = await copyValidWorkspace();
    await writeWsFile(blockedWs, "wiki/topics/llm-wiki.md", "---\ntitle: No Type\n---\n# Body\n");
    const blockedGraph = await buildWorkspaceGraph({ workspaceRoot: blockedWs });
    const blockedHtml = await readFile(blockedGraph.report.htmlPath, "utf8");
    const { payload: blockedPayload } = extractViewerScriptAndPayload(blockedHtml);
    expect(blockedPayload.workspace.healthStatus).toBe("needs_fix");
    expect(blockedPayload.workspace.healthLabel).toBe("需要修复");
    expect(blockedPayload.workspace.actionItems.some((a) => a.severity === "error")).toBe(true);
    expect(blockedHtml).not.toContain("OKF conformance");

    // E2E regression: buildWorkspaceGraph -> payload.docs -> renderMarkdown preserves https/http
    // links & regex backslashes, sanitizes backticked/table/file://localhost/UNC local paths,
    // and expands nested inline code / formatting inside link labels without placeholder leaks.
    const e2eWs = await copyValidWorkspace();
    await writeWsFile(
      e2eWs,
      "wiki/topics/llm-wiki.md",
      [
        "---",
        "type: Topic",
        "title: LLM Wiki",
        "tags: [okf]",
        "---",
        "# Overview",
        "",
        "Links: [Docs](https://example.com/docs) [`okfh check`](https://example.com/check) [[karpathy-llm-wiki|`probe`]] [**bold** link](http://example.org/bold).",
        "",
        "Local paths: `/Users/alice/secret/notes.md` `C:\\Users\\alice\\secret\\win.txt` `\\\\fileserver\\share\\doc.pdf` file://localhost/Users/alice/secret/local.md",
        "",
        "| Col | Path |",
        "| --- | --- |",
        "| posix |/Users/alice/secret/table.md|",
        "| win |C:\\Users\\alice\\secret\\table-win.md|",
        "",
        "```js",
        "const re = /\\\\d+/;",
        "```",
        "",
        "# Citations",
        "",
        "- /references/karpathy-llm-wiki.md",
      ].join("\n"),
    );
    const e2eGraph = await buildWorkspaceGraph({ workspaceRoot: e2eWs });
    const e2eHtml = await readFile(e2eGraph.report.htmlPath, "utf8");
    const { script: e2eScript, payload: e2ePayload } = extractViewerScriptAndPayload(e2eHtml);
    expect(e2eHtml).not.toContain("/Users/alice");
    expect(e2eHtml).not.toContain("C:\\\\Users\\\\alice");
    expect(e2eHtml).not.toContain("fileserver");
    expect(e2eHtml).not.toContain("file://localhost");

    const e2eDoc = e2ePayload.docs.find(
      (d) => d.id === "topics/llm-wiki",
    ) as ViewerPayload["docs"][number];
    expect(e2eDoc.bodyMarkdown).toContain("[Docs](https://example.com/docs)");
    expect(e2eDoc.bodyMarkdown).toContain("const re = /\\\\d+/;");

    const e2eStop = e2eScript.indexOf("function renderHeader()");
    const e2eCtx = vm.createContext({ URL });
    vm.runInContext(`${e2eScript.slice(0, e2eStop)}\nthis.__render = renderMarkdown;`, e2eCtx);
    const e2eRendered = (
      e2eCtx.__render as (md: string, doc: ViewerPayload["docs"][number]) => string
    )(e2eDoc.bodyMarkdown, e2eDoc);

    expect(e2eRendered).toContain(
      '<a href="https://example.com/docs" class="ext-link" target="_blank" rel="noopener noreferrer">Docs</a>',
    );
    expect(e2eRendered).toContain(
      '<a href="https://example.com/check" class="ext-link" target="_blank" rel="noopener noreferrer"><code>okfh check</code></a>',
    );
    expect(e2eRendered).toContain(
      '<a href="#" class="doc-link" data-doc-id="references/karpathy-llm-wiki"><code>probe</code></a>',
    );
    expect(e2eRendered).toContain(
      '<a href="http://example.org/bold" class="ext-link" target="_blank" rel="noopener noreferrer"><strong>bold</strong> link</a>',
    );
    expect(e2eRendered).toContain("<pre><code>const re = /\\\\d+/;</code></pre>");
    expect(e2eRendered).toContain("<code>notes.md</code>");
    expect(e2eRendered).toContain("<td>table.md</td>");
    expect(e2eRendered).toContain("<td>table-win.md</td>");
    expect(e2eRendered).not.toContain("\u0000");
    expect(e2eRendered).not.toContain("T0");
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
