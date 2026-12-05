import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  addSource,
  BROKEN_LINK,
  CONFIG_INVALID,
  createIngestPlan,
  danglingReconciliations,
  initWorkspace,
  isSourceId,
  lintWorkspace,
  MANIFEST_INVALID,
  maskFencedCode,
  NON_UTF8_TARGET,
  PATH_OUTSIDE_WORKSPACE,
  parseBareReferenceTargets,
  parseHttpUrl,
  parseMarkdownFrontmatter,
  parseMarkdownLinks,
  parseWorkspaceConfig,
  planEvidenceBrief,
  RECONCILIATION_LEDGER_PATH_UNSAFE,
  RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
  readSourceManifest,
  readWorkspaceDocument,
  reconciliationLedgerPath,
  resolveOkfLinkTarget,
  SOURCE_ADD_BUSY,
  SourceManagementError,
  type SourceManifestEntry,
  safeResolveWorkspacePath,
  safeSlug,
  scanConcepts,
  searchWorkspaceFromSnapshot,
  TARGET_NOT_FOUND,
  tokenizeFast,
  WORKSPACE_READ_FAILED,
} from "../src/index.js";
import { readWorkspaceSnapshot } from "../src/validation.js";

async function makeTempRoot(prefix = "okfh-core-prop-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

const safeIdentArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/);
const safeSegArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,10}$/);

describe("@okf-harness/core formal invariants & historical bug properties", () => {
  it("[I1, edccce8, CE-1] enforces strict realpath containment and blocks symlink escapes & raw source symlinks", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    const outside = path.join(root, "outside");
    await initWorkspace({ workspaceRoot: ws, name: "Prop WS" });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.md"), "# Secret\n", "utf8");
    await symlink(outside, path.join(ws, "escape-dir"));
    await symlink(path.join(ws, "loop-b"), path.join(ws, "loop-a"));
    await symlink(path.join(ws, "loop-a"), path.join(ws, "loop-b"));

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.tuple(fc.constant(".."), safeSegArb).map(([a, b]) => `${a}/${b}`),
          safeSegArb.map((s) => `escape-dir/${s}/file.md`),
          safeSegArb.map((s) => `loop-a/${s}.md`),
          safeSegArb.map((s) => path.join(outside, `${s}.md`)),
        ),
        async (maliciousInput) => {
          await expect(safeResolveWorkspacePath(ws, maliciousInput)).rejects.toMatchObject({
            name: "WorkspacePathError",
            code: PATH_OUTSIDE_WORKSPACE,
          });
        },
      ),
      { numRuns: 30 },
    );

    await fc.assert(
      fc.asyncProperty(fc.array(safeSegArb, { minLength: 1, maxLength: 4 }), async (segs) => {
        const rel = segs.join("/");
        const res = await safeResolveWorkspacePath(ws, rel);
        expect(res.relativePath).toBe(rel);
        expect(res.absolutePath.startsWith(res.workspaceRoot)).toBe(true);
      }),
      { numRuns: 30 },
    );

    // CE-1: registered raw source replaced with an intra-workspace symlink must fail lint
    const srcInput = path.join(root, "note.md");
    await writeFile(srcInput, "# Original\n", "utf8");
    const added = await addSource({ workspaceRoot: ws, input: srcInput });
    const rawAbs = path.join(ws, added.source.path);
    const decoy = path.join(ws, "raw/inbox/decoy.md");
    await writeFile(decoy, "# Original\n", "utf8");
    await rm(rawAbs);
    await symlink(decoy, rawAbs);
    const lint = await lintWorkspace(ws);
    expect(lint.ok).toBe(false);
    expect(lint.issues).toContainEqual(
      expect.objectContaining({ code: WORKSPACE_READ_FAILED, path: added.source.path }),
    );
  });

  it("[I2, CE-3] keeps resolveOkfLinkTarget closed over bundle paths and rejects all ../ escapes", () => {
    fc.assert(
      fc.property(
        fc.array(safeSegArb, { minLength: 1, maxLength: 4 }),
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc
            .tuple(
              fc.constantFrom("", "/", "wiki/", "../", "../../", "/../../", "topics/../"),
              safeSegArb,
              fc.constantFrom(".md", ".md#sec", ".png", ""),
            )
            .map(([p, s, ext]) => `${p}${s}${ext}`),
          fc.constantFrom(
            "https://example.com/a.md",
            "mailto:a@b.com",
            "#heading",
            "/.md",
            "../.md",
          ),
        ),
        (fromParts, target) => {
          const fromBundlePath = `${fromParts.join("/")}.md`;
          const resolved = resolveOkfLinkTarget(target, fromBundlePath);
          if (resolved !== undefined) {
            expect(resolved.length).toBeGreaterThan(0);
            expect(resolved).not.toBe(".");
            expect(resolved).not.toBe("..");
            expect(resolved.startsWith("../")).toBe(false);
            expect(resolved.startsWith("/")).toBe(false);
            expect(resolved.endsWith(".md")).toBe(false);
            expect(resolved.includes("\\")).toBe(false);
          }
          if (target.startsWith("/../") || target === "/.md") {
            expect(resolved).toBeUndefined();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("[I3, CE-2] guarantees bijective bundle-relative concept IDs even under wiki/wiki/... nesting", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Bijective WS" });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc
            .tuple(
              fc.constantFrom("topics", "wiki", "wiki/wiki", "entities/sub"),
              safeSegArb.filter((s) => s !== "index" && s !== "log"),
            )
            .map(([dir, name]) => `${dir}/${name}.md`),
          { minLength: 2, maxLength: 8 },
        ),
        async (bundlePaths) => {
          await rm(path.join(ws, "wiki"), { recursive: true, force: true });
          await mkdir(path.join(ws, "wiki"), { recursive: true });
          await Promise.all(
            bundlePaths.map(async (bp) => {
              const abs = path.join(ws, "wiki", bp);
              await mkdir(path.dirname(abs), { recursive: true });
              await writeFile(abs, `---\ntype: Topic\ntitle: ${bp}\n---\n# Body\n`, "utf8");
            }),
          );
          const scan = await scanConcepts(ws, { okf: { bundle_root: "wiki" } });
          const ids = scan.concepts.map((c) => c.id);
          expect(new Set(ids).size).toBe(bundlePaths.length);
          for (const c of scan.concepts) {
            expect(`${c.id}.md`).toBe(c.bundlePath);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("[I4] keeps fast-path YAML frontmatter parsing strictly equivalent to yaml.parse", () => {
    const scalarArb = fc.oneof(
      fc.boolean().map(String),
      fc.integer({ min: -10000, max: 10000 }).map(String),
      fc.constantFrom("null", "~", '""', "''", '"0123"', "'hello: world'", "0123", "Topic", "v1.2"),
      safeIdentArb,
      fc.string({ maxLength: 25 }).map((s) => JSON.stringify(s)),
    );
    const lineArb = fc.oneof(
      fc.tuple(safeIdentArb, scalarArb).map(([k, v]) => `${k}: ${v}`),
      fc
        .tuple(safeIdentArb, fc.array(scalarArb, { maxLength: 4 }))
        .map(([k, vs]) => `${k}: [${vs.join(", ")}]`),
      fc
        .tuple(safeIdentArb, fc.array(safeIdentArb, { minLength: 1, maxLength: 3 }))
        .map(([k, items]) => `${k}:\n${items.map((it) => `  - ${it}`).join("\n")}`),
      fc.tuple(safeIdentArb, safeIdentArb, scalarArb).map(([k, sk, sv]) => `${k}:\n  ${sk}: ${sv}`),
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(lineArb, {
          selector: (l) => l.split(":")[0],
          minLength: 1,
          maxLength: 6,
        }),
        fc.constantFrom("\n", "\r\n"),
        fc.string({ maxLength: 60 }),
        (lines, eol, body) => {
          const block = lines.join(eol);
          const md = `---${eol}${block}${eol}---${eol}${body}`;
          const actual = parseMarkdownFrontmatter(md);
          let expectedOk = true;
          let expectedData: Record<string, unknown> = {};
          try {
            const parsed = parseYaml(block) as unknown;
            expectedData =
              typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>)
                : {};
          } catch {
            expectedOk = false;
          }
          expect(actual.ok).toBe(expectedOk);
          if (actual.ok) {
            expect(actual.data).toEqual(expectedData);
            expect(actual.body).toBe(body);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("[I5, CE-4] preserves exact offsets and line numbers under maskFencedCode and ignores fenced links/citations", async () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constantFrom(
              "# Real Heading",
              "Normal text with [valid](/topics/real.md)",
              "```markdown",
              "~~~yaml",
              "# Citations",
              "- [Fake](/references/ghost.md)",
              "- src_20260401_0001",
              "```",
              "~~~",
              "Inline `code` with [real](/topics/inline.md)",
            ),
            fc.string({ maxLength: 30 }).map((s) => s.replace(/[\r\n]/g, "")),
          ),
          { minLength: 1, maxLength: 20 },
        ),
        fc.constantFrom("\n", "\r\n"),
        (lines, eol) => {
          const md = lines.join(eol);
          const masked = maskFencedCode(md);
          expect(masked.length).toBe(md.length);
          for (let i = 0; i < md.length; i += 1) {
            if (md[i] === "\n" || md[i] === "\r") {
              expect(masked[i]).toBe(md[i]);
            }
          }
        },
      ),
      { numRuns: 200 },
    );

    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Fence Prop WS" });
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("```", "````", "~~~"),
        safeSegArb,
        async (fence, ghostSlug) => {
          const doc = `---\ntype: Topic\ntitle: Fence Safe\n---\n\n# Overview\n\n${fence}markdown\n# Citations\n- [Ghost](/references/${ghostSlug}.md)\nwiki/references/${ghostSlug}.md\n- src_20260401_9999\n${fence}\n`;
          await writeFile(path.join(ws, "wiki/topics/fence.md"), doc, "utf8");
          await writeFile(
            path.join(ws, "wiki/index.md"),
            "# Index\n\n- [Fence](/topics/fence.md)\n",
            "utf8",
          );
          expect(parseMarkdownLinks(doc)).toEqual([]);
          expect(parseBareReferenceTargets(doc)).toEqual([]);
          const lint = await lintWorkspace(ws);
          expect(lint.issues.filter((i) => i.code === BROKEN_LINK)).toEqual([]);
          const read = await readWorkspaceDocument({ workspaceRoot: ws, target: "topics/fence" });
          expect(read.citations).toEqual([]);
          expect(read.citationIssues).toEqual([]);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("[I6, CE-5] accepts valid UTF-8 containing literal U+FFFD while rejecting invalid UTF-8 byte sequences", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "UTF8 WS" });

    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 80 }), async (text) => {
        const clean = text.replace(/[\r\n\0]/g, " ");
        await writeFile(
          path.join(ws, "wiki/topics/fffd.md"),
          `---\ntype: Topic\ntitle: Unicode\n---\n\nLiteral replacement: \uFFFD ${clean}\n`,
          "utf8",
        );
        const read = await readWorkspaceDocument({ workspaceRoot: ws, target: "topics/fffd" });
        expect(read.content.text).toContain("\uFFFD");
      }),
      { numRuns: 20 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          Buffer.from([0xff, 0xfe]),
          Buffer.from([0x80, 0x81]),
          Buffer.from([0xc3, 0x28]),
          Buffer.from([0xe2, 0x28, 0xa1]),
        ),
        async (badBytes) => {
          const prefix = Buffer.from("---\ntype: Topic\ntitle: Bad\n---\n\n", "utf8");
          await writeFile(path.join(ws, "wiki/topics/bad.md"), Buffer.concat([prefix, badBytes]));
          await expect(
            readWorkspaceDocument({ workspaceRoot: ws, target: "topics/bad" }),
          ).rejects.toMatchObject({
            name: "ReadWorkspaceError",
            code: NON_UTF8_TARGET,
          });
        },
      ),
      { numRuns: 8 },
    );
  });

  it("[I7, CE-6] keeps reserved index.md/log.md out of concepts, blocks reading log.md, and resolves subdirectory index links", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Reserved WS" });
    await writeFile(path.join(ws, "wiki/log.md"), "# Log\n", "utf8");

    const rootRead = await readWorkspaceDocument({ workspaceRoot: ws, target: "index" });
    expect(rootRead.indexLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "/topics/index.md", exists: true }),
        expect.objectContaining({ target: "/references/index.md", exists: true }),
      ]),
    );
    await expect(readWorkspaceDocument({ workspaceRoot: ws, target: "log" })).rejects.toMatchObject(
      { code: TARGET_NOT_FOUND },
    );

    await writeFile(
      path.join(ws, "wiki/topics/index.md"),
      "---\ntype: Topic\n---\n# Bad\n",
      "utf8",
    );
    const lint = await lintWorkspace(ws);
    expect(lint.issues).toContainEqual(
      expect.objectContaining({
        code: RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
        path: "wiki/topics/index.md",
      }),
    );
  });

  it("[I8, I9, 5a09a3d, b826e70, CE-7, CE-8] validates source IDs (>9999), URLs, unique manifest keys, and safe subpaths", async () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1000, max: 9999 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: 1, max: 250000 }),
        (y, m, d, seq) => {
          const ymd = `${String(y)}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}`;
          const id = `src_${ymd}_${String(seq).padStart(4, "0")}`;
          expect(isSourceId(id)).toBe(true);
          expect(isSourceId(`src_${ymd}_0000`)).toBe(false);
          expect(isSourceId(`src_${ymd}_00000`)).toBe(false);
        },
      ),
      { numRuns: 150 },
    );

    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Manifest WS" });
    const validSha = "a".repeat(64);
    const baseRow = {
      id: "src_20260401_10000",
      kind: "file",
      original: "doc.md",
      path: "raw/sources/2026/04/doc.md",
      sha256: validSha,
      added_at: "2026-04-01T00:00:00.000Z",
    };

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          // duplicate ID
          [baseRow, { ...baseRow, path: "raw/sources/2026/04/doc-2.md" }],
          // duplicate path
          [baseRow, { ...baseRow, id: "src_20260401_10001" }],
          // unsafe path traversal
          [{ ...baseRow, path: "raw/sources/../../etc/passwd" }],
          // unsafe reference_concept
          [{ ...baseRow, reference_concept: "wiki/topics/not-a-ref.md" }],
          [{ ...baseRow, reference_concept: "wiki/references/../topics/escape.md" }],
          // CE-8: invalid URL on kind: "url"
          [{ ...baseRow, kind: "url", original: "not-a-valid-url" }],
          [{ ...baseRow, kind: "url", original: "file:///etc/passwd" }],
        ),
        async (rows) => {
          await writeFile(
            path.join(ws, ".okfh/manifest.jsonl"),
            `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
            "utf8",
          );
          const manifest = await readSourceManifest(ws);
          expect(manifest.issues.length).toBeGreaterThan(0);
          expect(manifest.issues[0]?.code).toBe(MANIFEST_INVALID);
          await expect(
            createIngestPlan({ workspaceRoot: ws, source: baseRow.id }),
          ).rejects.toMatchObject({ code: MANIFEST_INVALID });
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[I10, 93cc192] deduplicates identical content, disambiguates collisions, and serializes/locks concurrent source adds", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Lock WS" });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 2, maxLength: 5 }),
        async (payloads) => {
          const files = await Promise.all(
            payloads.map(async (body, idx) => {
              const p = path.join(root, `in-${idx}`, "same-name.md");
              await mkdir(path.dirname(p), { recursive: true });
              await writeFile(p, body, "utf8");
              return p;
            }),
          );
          const outcomes = await Promise.allSettled(
            files.map((input) => addSource({ workspaceRoot: ws, input })),
          );
          const succeeded = outcomes.filter(
            (o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof addSource>>> =>
              o.status === "fulfilled",
          );
          const rejected = outcomes.filter(
            (o): o is PromiseRejectedResult => o.status === "rejected",
          );
          expect(succeeded.length).toBeGreaterThanOrEqual(1);
          for (const r of rejected) {
            expect(r.reason).toBeInstanceOf(SourceManagementError);
            expect((r.reason as SourceManagementError).code).toBe(SOURCE_ADD_BUSY);
          }
          const manifest = await readSourceManifest(ws);
          expect(manifest.issues).toEqual([]);
          // Re-adding first payload from a different filename must reuse
          const dupPath = path.join(root, "dup-copy.md");
          await writeFile(dupPath, payloads[0] as string, "utf8");
          const firstSuccessIdx = outcomes.findIndex((o) => o.status === "fulfilled");
          if (firstSuccessIdx === 0) {
            const reused = await addSource({ workspaceRoot: ws, input: dupPath });
            expect(reused.action).toBe("reused");
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[I11, I12, eb56752, dc36143] computes suspected revision edges accurately and never falsely seals currency on errors", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            original: fc.constantFrom("a.md", "b.md", "c.md"),
            hashChar: fc.constantFrom("1", "2", "3", "4"),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.boolean(),
        (specs, ackAll) => {
          const entries: SourceManifestEntry[] = specs.map((s, idx) => ({
            id: `src_20260401_${String(idx + 1).padStart(4, "0")}`,
            kind: "file",
            original: s.original,
            path: `raw/sources/2026/04/f-${idx}.md`,
            sha256: s.hashChar.repeat(64),
            added_at: "2026-04-01T00:00:00.000Z",
          }));
          const rawDangling = danglingReconciliations(entries, []);
          for (const edge of rawDangling) {
            const prior = entries.find((e) => e.id === edge.priorSourceId);
            const rev = entries.find((e) => e.id === edge.revisionSourceId);
            expect(prior?.original).toBe(rev?.original);
            expect(prior?.sha256).not.toBe(rev?.sha256);
            expect(entries.filter((e) => e.original === edge.original).at(-1)?.id).toBe(
              edge.revisionSourceId,
            );
          }
          if (ackAll) {
            const acks = rawDangling.map((e) => ({
              prior_source_id: e.priorSourceId,
              revision_source_id: e.revisionSourceId,
              note: "reviewed",
            }));
            expect(danglingReconciliations(entries, acks)).toEqual([]);
          }
        },
      ),
      { numRuns: 150 },
    );

    // Unsafe ledger path inside immutable raw_sources or raw_inbox must throw
    for (const badManifest of ["raw/sources/manifest.jsonl", "raw/inbox/sub/manifest.jsonl"]) {
      const parsed = parseWorkspaceConfig(
        `version: "0.1"\nworkspace:\n  name: T\n  created_at: "2026-01-01T00:00:00Z"\nokf:\n  bundle_root: wiki\n  profile: p\npaths:\n  raw_inbox: raw/inbox\n  raw_sources: raw/sources\n  wiki_root: wiki\n  manifest: ${badManifest}\nsafety:\n  max_files_changed_per_ingest: 20\n`,
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(() => reconciliationLedgerPath(parsed.config)).toThrowError(
          expect.objectContaining({ code: RECONCILIATION_LEDGER_PATH_UNSAFE }),
        );
      }
    }
  });

  it("[I13, I14, 0f89da4, 409c77c, 56006e1, 8e5a484, CE-9] seals all 1-hop, 2-hop, and # Citations direct consumers before slicing top-3 evidence", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Seal Prop WS" });

    const goodFile = path.join(root, "good.md");
    const badFile = path.join(root, "bad.md");
    await writeFile(goodFile, "# Good Alpha\n", "utf8");
    await writeFile(badFile, "# Bad Alpha\n", "utf8");
    const goodSrc = (await addSource({ workspaceRoot: ws, input: goodFile })).source;
    const badSrc = (await addSource({ workspaceRoot: ws, input: badFile })).source;

    // Tamper with badSrc bytes on disk -> SOURCE_HASH_DRIFT
    await writeFile(path.join(ws, badSrc.path), "# Tampered Alpha!\n", "utf8");

    // 4 sealed high-scoring pages (reference, 2-hop topic, okfh.sources topic, CE-9 # Citations body src_id topic)
    await writeFile(
      path.join(ws, "wiki/references/bad-ref.md"),
      `---\ntype: Reference\ntitle: Alpha Exact\nokfh:\n  source_id: ${badSrc.id}\n---\n# Summary\nAlpha exact.\n`,
      "utf8",
    );
    await writeFile(
      path.join(ws, "wiki/topics/two-hop.md"),
      `---\ntype: Topic\ntitle: Alpha Two Hop\n---\n# Summary\nAlpha.\n\n# Citations\n- [Bad Ref](/references/bad-ref.md)\n`,
      "utf8",
    );
    await writeFile(
      path.join(ws, "wiki/topics/fm-direct.md"),
      `---\ntype: Topic\ntitle: Alpha Frontmatter Direct\nokfh:\n  sources: [${badSrc.id}]\n---\n# Summary\nAlpha.\n`,
      "utf8",
    );
    await writeFile(
      path.join(ws, "wiki/topics/body-direct.md"),
      `---\ntype: Topic\ntitle: Alpha Body Direct\n---\n# Summary\nAlpha.\n\n# Citations\n- ${badSrc.id}\n`,
      "utf8",
    );

    // 3 healthy lower-scoring pages that MUST survive after the 4 higher-scoring pages are sealed (409c77c)
    for (let i = 1; i <= 3; i += 1) {
      await writeFile(
        path.join(ws, `wiki/topics/healthy-${i}.md`),
        `---\ntype: Topic\ntitle: Healthy Note ${i}\nokfh:\n  sources: [${goodSrc.id}]\n---\n# Overview\nMentions alpha safely ${i}.\n`,
        "utf8",
      );
    }

    const brief = await planEvidenceBrief({ workspaceRoot: ws, question: "alpha" });
    const returnedIds = [
      ...brief.evidence.map((e) => e.conceptId),
      ...brief.candidates.map((c) => c.conceptId),
    ];
    for (const forbidden of [
      "references/bad-ref",
      "topics/two-hop",
      "topics/fm-direct",
      "topics/body-direct",
    ]) {
      expect(returnedIds).not.toContain(forbidden);
      expect(brief.seals.flatMap((s) => s.sealed)).toContain(forbidden);
    }
    expect(brief.evidence.map((e) => e.conceptId)).toEqual([
      "topics/healthy-1",
      "topics/healthy-2",
      "topics/healthy-3",
    ]);

    // 56006e1 + 8e5a484: corrupt okfh.config.yaml hiding bundle_root -> must still discover wiki/ and seal ALL concepts
    const origCfg = await readFile(path.join(ws, "okfh.config.yaml"), "utf8");
    await writeFile(path.join(ws, "okfh.config.yaml"), "version: 999\n", "utf8");
    const unanchoredBrief = await planEvidenceBrief({ workspaceRoot: ws, question: "alpha" });
    expect(unanchoredBrief.evidence).toEqual([]);
    expect(unanchoredBrief.seals[0]?.code).toBe(CONFIG_INVALID);
    expect(unanchoredBrief.seals[0]?.sealed.length).toBe(7);
    await writeFile(path.join(ws, "okfh.config.yaml"), origCfg, "utf8");
  });

  it("[I15, I16, I17, d0fadfd, CE-11] clamps arbitrary search limits, enforces evidence char budgets, and single-quotes continuation cues", async () => {
    const root = await makeTempRoot("okfh quote' $`ws-");
    const ws = path.join(root, "sub 'dir");
    await initWorkspace({ workspaceRoot: ws, name: "Budget WS" });
    await writeFile(
      path.join(ws, "wiki/-dash'concept.md"),
      `---\ntype: Topic\ntitle: Quantum Memory\n---\n\n# Details\n\n${"Quantum memory architecture details. ".repeat(40)}\n`,
      "utf8",
    );
    const snapshot = await readWorkspaceSnapshot(ws);

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            undefined,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
          ),
          fc.double({ min: -100, max: 500, noNaN: false }),
          fc.integer({ min: -50, max: 200 }),
        ),
        (rawLimit) => {
          const res = searchWorkspaceFromSnapshot(
            snapshot,
            { query: "quantum", limit: rawLimit },
            new Set(),
          );
          expect(Number.isInteger(res.limit)).toBe(true);
          expect(res.limit).toBeGreaterThanOrEqual(1);
          expect(res.limit).toBeLessThanOrEqual(50);
          expect(res.results.length).toBeLessThanOrEqual(res.limit);
        },
      ),
      { numRuns: 100 },
    );

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 15, max: 300 }), async (maxChars) => {
        const brief = await planEvidenceBrief({
          workspaceRoot: ws,
          question: "quantum memory",
          maxChars,
        });
        expect(brief.budget.usedChars).toBeLessThanOrEqual(maxChars);
        expect(brief.evidence.length).toBeLessThanOrEqual(3);
        for (const item of brief.evidence) {
          for (const cue of item.continuationCues) {
            expect(cue.command).toContain("-- '-dash'\\''concept'");
            expect(cue.command).toContain("/sub '\\''dir'");
          }
        }
      }),
      { numRuns: 15 },
    );
  });

  it("satisfies algebraic properties on tokenizeFast, safeSlug, and parseHttpUrl", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (raw) => {
        const slug = safeSlug(raw);
        expect(slug.length).toBeLessThanOrEqual(80);
        expect(slug.startsWith("-")).toBe(false);
        expect(slug.endsWith("-")).toBe(false);
        expect(slug.includes("--")).toBe(false);
        expect(safeSlug(slug)).toBe(slug);

        const toks = tokenizeFast(`${raw.toLowerCase()} 知识库检索`);
        expect(toks.has("知")).toBe(true);
        expect(toks.has("知识")).toBe(true);
        expect(toks.has("知识库检索")).toBe(true);

        const parsedUrl = parseHttpUrl(raw);
        if (parsedUrl !== undefined) {
          expect(["http:", "https:"]).toContain(parsedUrl.protocol);
        }
      }),
      { numRuns: 150 },
    );
  });
});
