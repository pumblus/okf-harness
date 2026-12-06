import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  addSource,
  BROKEN_LINK,
  buildWorkspaceGraph,
  CONFIG_INVALID,
  checkCurrencyFromSnapshot,
  checkLintResult,
  checkWorkspace,
  createIngestPlan,
  danglingReconciliations,
  harnessRuntimeVersion,
  initWorkspace,
  isSourceId,
  type LintIssue,
  type LintResult,
  lintWorkspace,
  listInboxFiles,
  MANIFEST_INVALID,
  MISSING_INDEX_ENTRY,
  maskFencedCode,
  NON_UTF8_TARGET,
  OKF_INVALID_FRONTMATTER,
  OKF_MISSING_FRONTMATTER,
  OKF_MISSING_TYPE,
  PATH_OUTSIDE_WORKSPACE,
  parseBareReferenceTargets,
  parseHttpUrl,
  parseMarkdownFrontmatter,
  parseMarkdownLinks,
  parseWorkspaceConfig,
  planEvidenceBrief,
  RECONCILIATION_LEDGER_INVALID,
  RECONCILIATION_LEDGER_PATH_UNSAFE,
  REFERENCE_SOURCE_MISSING,
  RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
  readSourceManifest,
  readWorkspaceDocument,
  readWorkspaceStatus,
  reconciliationLedgerPath,
  recordRuntimePin,
  resolveOkfLinkTarget,
  SCAN_FAILED,
  SOURCE_ADD_BUSY,
  SOURCE_HASH_DRIFT,
  SOURCE_MISSING,
  SOURCE_URL_INVALID,
  SourceManagementError,
  type SourceManifestEntry,
  safeResolveWorkspacePath,
  safeSlug,
  sanitizeOriginalFilename,
  scanConcepts,
  searchWorkspaceFromSnapshot,
  TARGET_NOT_FOUND,
  tokenizeFast,
  WORKSPACE_READ_FAILED,
} from "../src/index.js";
import { readWorkspaceSnapshot, type WorkspaceSnapshot } from "../src/validation.js";

async function makeTempRoot(prefix = "okfh-core-prop-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

const safeIdentArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/);
const safeSegArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,10}$/);
const sha256Hex = (buf: Buffer | string): string => createHash("sha256").update(buf).digest("hex");
const permitsWriteBack = (guidance: string[]): boolean =>
  guidance.some((line) => /write .*back into the (synthesized )?wiki/i.test(line));

function baseConfigYaml(overrides?: {
  raw_inbox?: string;
  raw_sources?: string;
  manifest?: string;
  runtimeVersion?: string;
  commentLines?: string[];
}): string {
  const comments = (overrides?.commentLines ?? []).map((c) => `# ${c}`).join("\n");
  const runtimeBlock =
    overrides?.runtimeVersion === undefined
      ? ""
      : `runtime:\n  version: ${JSON.stringify(overrides.runtimeVersion)}\n`;
  return `${comments ? `${comments}\n` : ""}version: "0.1"
workspace:
  name: Prop WS
  created_at: "2026-04-01T00:00:00.000Z"
${runtimeBlock}okf:
  bundle_root: wiki
  profile: okf-harness-default
paths:
  raw_inbox: ${JSON.stringify(overrides?.raw_inbox ?? "raw/inbox")}
  raw_sources: ${JSON.stringify(overrides?.raw_sources ?? "raw/sources")}
  wiki_root: wiki
  manifest: ${JSON.stringify(overrides?.manifest ?? ".okfh/manifest.jsonl")}
safety:
  max_files_changed_per_ingest: 20
`;
}

describe("@okf-harness/core formal invariants & historical bug properties", () => {
  it("[I1, edccce8, CE-1b, P6] enforces realpath containment, blocks raw source symlinks, addSource orphans, and graph symlink escapes", async () => {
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

    // P6 / CE-1b: fuzz intra-workspace raw source symlinks (both file symlink and symlinked parent dir)
    let caseIdx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("file-symlink", "parent-dir-symlink"),
        safeSegArb,
        fc.string({ minLength: 4, maxLength: 40 }),
        async (mode, seg, body) => {
          const subWs = path.join(root, `sym-${++caseIdx}`);
          await initWorkspace({ workspaceRoot: subWs, name: "Sym WS" });
          const srcInput = path.join(root, `src-${caseIdx}-${seg}.md`);
          await writeFile(srcInput, body, "utf8");
          const added = await addSource({ workspaceRoot: subWs, input: srcInput });
          const rawAbs = path.join(subWs, added.source.path);
          const decoyDir = path.join(subWs, "raw/inbox", `decoy-${seg}`);
          await mkdir(decoyDir, { recursive: true });
          const decoyFile = path.join(decoyDir, path.basename(rawAbs));
          await writeFile(decoyFile, body, "utf8");

          if (mode === "file-symlink") {
            await rm(rawAbs);
            await symlink(decoyFile, rawAbs);
          } else {
            const parentDir = path.dirname(rawAbs);
            await rm(parentDir, { recursive: true, force: true });
            await symlink(decoyDir, parentDir);
          }

          const lint = await lintWorkspace(subWs);
          expect(lint.ok).toBe(false);
          expect(lint.issues).toContainEqual(
            expect.objectContaining({ code: WORKSPACE_READ_FAILED, path: added.source.path }),
          );
        },
      ),
      { numRuns: 10 },
    );

    // P6 / edccce8: failed manifest write in addSource rolls back raw file (0 orphans in raw/sources/)
    let orphanIdx = 0;
    await fc.assert(
      fc.asyncProperty(
        safeSegArb,
        fc.string({ minLength: 2, maxLength: 30 }),
        async (name, body) => {
          const subWs = path.join(root, `orphan-${++orphanIdx}`);
          await initWorkspace({ workspaceRoot: subWs, name: "Orphan WS" });
          const srcInput = path.join(root, `in-orphan-${orphanIdx}-${name}.md`);
          await writeFile(srcInput, body, "utf8");
          // Point manifest at a symlink escaping workspace after read? Instead replace manifest with a directory
          // Wait: readSourceManifest fails before commitSource if manifest is a directory; to trigger commitSource failure,
          // use a read-only manifest file or symlink on a fresh manifest path? Wait: commitSource calls safeResolveWorkspacePath on config.paths.manifest.
          // Make manifest readable as empty valid JSONL? No, chmod 0o444 makes appendFile fail with EACCES (unless root),
          // OR point manifest at a symlink to an existing outside file -> readSourceManifest reads it (uses path.join),
          // then commitSource calls safeResolveWorkspacePath(ws, config.paths.manifest) -> throws WorkspacePathError and rolls back raw file!
          const outsideMf = path.join(outside, `mf-${orphanIdx}.jsonl`);
          await writeFile(outsideMf, "", "utf8");
          const mfPath = path.join(subWs, ".okfh/manifest.jsonl");
          await rm(mfPath, { force: true });
          await symlink(outsideMf, mfPath);

          await expect(addSource({ workspaceRoot: subWs, input: srcInput })).rejects.toMatchObject({
            code: PATH_OUTSIDE_WORKSPACE,
          });
          const rawFiles = (
            await readdir(path.join(subWs, "raw/sources"), { recursive: true, withFileTypes: true })
          ).filter((e) => e.isFile() && e.name !== "README.md");
          expect(rawFiles).toEqual([]);
        },
      ),
      { numRuns: 8 },
    );

    // P6 / edccce8: buildWorkspaceGraph blocks symlink escapes on .okfh/reports and .okfh/backlinks.json
    let graphIdx = 0;
    await fc.assert(
      fc.asyncProperty(fc.constantFrom("reports-dir", "backlinks-file"), async (escapeKind) => {
        const subWs = path.join(root, `graph-${++graphIdx}`);
        const escapeOut = path.join(outside, `graph-out-${graphIdx}`);
        await initWorkspace({ workspaceRoot: subWs, name: "Graph Sym WS" });
        await mkdir(escapeOut, { recursive: true });
        if (escapeKind === "reports-dir") {
          await rm(path.join(subWs, ".okfh/reports"), { recursive: true, force: true });
          await symlink(escapeOut, path.join(subWs, ".okfh/reports"));
        } else {
          await symlink(
            path.join(escapeOut, "escaped-backlinks.json"),
            path.join(subWs, ".okfh/backlinks.json"),
          );
        }
        await expect(buildWorkspaceGraph({ workspaceRoot: subWs })).rejects.toMatchObject({
          code: PATH_OUTSIDE_WORKSPACE,
        });
        expect(await readdir(escapeOut)).toEqual([]);
      }),
      { numRuns: 6 },
    );
  });

  it("[I4, CE-3] keeps resolveOkfLinkTarget closed over bundle paths and rejects all ../ escapes", () => {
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

  it("[I5, b35a2f4] keeps fast-path YAML frontmatter parsing (including 4-space nested lists & YAML 1.2 keys/numerics) strictly equivalent to yaml.parse", () => {
    const keyArb = fc.oneof(
      safeIdentArb,
      fc.constantFrom(
        "07",
        "null",
        "Null",
        "NULL",
        "True",
        "TRUE",
        "False",
        "FALSE",
        "_meta",
        "okfh",
      ),
    );
    const scalarArb = fc.oneof(
      fc.boolean().map(String),
      fc.integer({ min: -10000, max: 10000 }).map(String),
      fc.constantFrom(
        "null",
        "~",
        "True",
        "TRUE",
        "False",
        "FALSE",
        "Null",
        "NULL",
        "0x10",
        "0o10",
        "1e5",
        "1.e5",
        "1.",
        "-1.",
        "0.",
        ".5",
        "-.5",
        "-0",
        "-0.0",
        "-07",
        "-00",
        "+1",
        "+07",
        "00.5",
        "-00.5",
        ",bad",
        "2026-04-01",
        "0.1.0",
        '""',
        "''",
        '"0123"',
        "'hello: world'",
        "0123",
        "Topic",
        "v1.2",
        "src_20260401_0001",
      ),
      safeIdentArb,
      fc.string({ maxLength: 25 }).map((s) => JSON.stringify(s)),
    );
    const blockArb = fc.oneof(
      fc.tuple(keyArb, scalarArb).map(([k, v]) => `${k}: ${v}`),
      fc
        .tuple(keyArb, fc.array(scalarArb, { maxLength: 4 }))
        .map(([k, vs]) => `${k}: [${vs.join(", ")}]`),
      fc
        .tuple(keyArb, fc.array(scalarArb, { minLength: 1, maxLength: 3 }))
        .map(([k, items]) => `${k}:\n${items.map((it) => `  - ${it}`).join("\n")}`),
      fc.tuple(keyArb, keyArb, scalarArb).map(([k, sk, sv]) => `${k}:\n  ${sk}: ${sv}`),
      // 4-space indented scalar lists under 2-space mapping keys (e.g. okfh:\n  sources:\n    - src_...)
      fc
        .tuple(
          keyArb,
          fc.uniqueArray(keyArb, { minLength: 2, maxLength: 3 }),
          fc.array(scalarArb, { minLength: 1, maxLength: 4 }),
          scalarArb,
          fc.boolean(),
        )
        .map(([topKey, subKeys, listItems, siblingVal, includeEmptySub]) => {
          const [listKey, sibKey, emptyKey] = subKeys;
          const lines = [
            `${topKey}:`,
            `  ${listKey}:`,
            ...listItems.map((it) => `    - ${it}`),
            `  ${sibKey}: ${siblingVal}`,
          ];
          if (includeEmptySub && emptyKey) lines.push(`  ${emptyKey}:`);
          return lines.join("\n");
        }),
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(blockArb, {
          selector: (l) => l.split(":")[0],
          minLength: 1,
          maxLength: 6,
        }),
        fc.constantFrom("\n", "\r\n"),
        fc.string({ maxLength: 60 }),
        (blocks, eol, body) => {
          const block = blocks.join(eol);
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
      { numRuns: 300 },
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

    // Unreadable target markdown (EACCES) on readWorkspaceDocument fast path wraps as ConceptScanError (SCAN_FAILED)
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const secretAbs = path.join(ws, "wiki/topics/unreadable.md");
      await writeFile(secretAbs, "---\ntype: Topic\ntitle: Secret\n---\n# Secret\n", "utf8");
      await chmod(secretAbs, 0o000);
      try {
        await expect(
          readWorkspaceDocument({ workspaceRoot: ws, target: "topics/unreadable" }),
        ).rejects.toMatchObject({ name: "ConceptScanError", code: SCAN_FAILED });
      } finally {
        await chmod(secretAbs, 0o644);
      }
    }
  });

  it("[I7, CE-6, P6] keeps nested index.md/log.md out of concepts, blocks log.md reads, resolves nested index links, and validates EXACT_SEMVER_RE + recordRuntimePin", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Reserved WS" });

    // P6 / CE-6 / I7: arbitrary category depths
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          safeSegArb.filter((s) => s !== "index" && s !== "log"),
          { minLength: 1, maxLength: 3 },
        ),
        fc.boolean(),
        async (dirSegs, poisonReserved) => {
          const dirRel = dirSegs.join("/");
          const nestedIndexRel = `${dirRel}/index.md`;
          const nestedLogRel = `${dirRel}/log.md`;
          await rm(path.join(ws, "wiki"), { recursive: true, force: true });
          await mkdir(path.join(ws, "wiki", dirRel), { recursive: true });
          await writeFile(
            path.join(ws, "wiki/index.md"),
            `# Root Index\n\n- [Nested](/${nestedIndexRel})\n- [Log](/${nestedLogRel})\n`,
            "utf8",
          );
          await writeFile(
            path.join(ws, "wiki", nestedIndexRel),
            poisonReserved ? "---\ntype: Topic\n---\n# Bad Nested\n" : "# Nested Index\n",
            "utf8",
          );
          await writeFile(path.join(ws, "wiki/log.md"), "# Root Log\n", "utf8");
          await writeFile(path.join(ws, "wiki", nestedLogRel), "# Nested Log\n", "utf8");

          const scan = await scanConcepts(ws, { okf: { bundle_root: "wiki" } });
          expect(scan.concepts).toEqual([]);

          const rootRead = await readWorkspaceDocument({ workspaceRoot: ws, target: "index" });
          expect(rootRead.indexLinks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ target: `/${nestedIndexRel}`, exists: true }),
              expect.objectContaining({ target: `/${nestedLogRel}`, exists: false }),
            ]),
          );
          await expect(
            readWorkspaceDocument({ workspaceRoot: ws, target: "log" }),
          ).rejects.toMatchObject({ code: TARGET_NOT_FOUND });
          await expect(
            readWorkspaceDocument({ workspaceRoot: ws, target: `${dirRel}/log` }),
          ).rejects.toMatchObject({ code: TARGET_NOT_FOUND });

          const lint = await lintWorkspace(ws);
          const reservedIssues = lint.issues.filter(
            (i) => i.code === RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
          );
          expect(reservedIssues.length > 0).toBe(poisonReserved);
        },
      ),
      { numRuns: 15 },
    );

    // P6 / 1f5f4b7: EXACT_SEMVER_RE valid vs invalid pins + recordRuntimePin comment preservation & idempotence
    const numPart = fc.integer({ min: 0, max: 99 }).map(String);
    const prePart = fc.oneof(
      fc.integer({ min: 0, max: 20 }).map(String),
      fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/),
    );
    const validSemverArb = fc
      .tuple(
        numPart,
        numPart,
        numPart,
        fc.option(fc.array(prePart, { minLength: 1, maxLength: 2 }).map((a) => `-${a.join(".")}`)),
        fc.option(
          fc
            .array(fc.stringMatching(/^[a-z0-9]{1,5}$/), { minLength: 1, maxLength: 2 })
            .map((a) => `+${a.join(".")}`),
        ),
      )
      .map(([ma, mi, pa, pre, bld]) => `${ma}.${mi}.${pa}${pre ?? ""}${bld ?? ""}`);

    const invalidSemverArb = fc.oneof(
      fc.tuple(numPart, numPart, numPart).map(([a, b, c]) => `^${a}.${b}.${c}`),
      fc.tuple(numPart, numPart, numPart).map(([a, b, c]) => `~${a}.${b}.${c}`),
      fc.tuple(numPart, numPart, numPart).map(([a, b, c]) => `>=${a}.${b}.${c}`),
      fc.tuple(numPart, numPart).map(([a, b]) => `0${a}.${b}.0`),
      fc.tuple(numPart, numPart, numPart).map(([a, b, c]) => `${a}.${b}.${c}-01`),
      fc.tuple(numPart, numPart).map(([a, b]) => `${a}.${b}`),
      fc.constantFrom("latest", "next", "", "v1.2.3", "1.2.3-", "1.2.3+", "1.2.3-.."),
    );

    fc.assert(
      fc.property(validSemverArb, invalidSemverArb, (goodPin, badPin) => {
        const okRes = parseWorkspaceConfig(baseConfigYaml({ runtimeVersion: goodPin }));
        expect(okRes.ok).toBe(true);
        if (okRes.ok) expect(okRes.config.runtime?.version).toBe(goodPin);

        const badRes = parseWorkspaceConfig(baseConfigYaml({ runtimeVersion: badPin }));
        expect(badRes.ok).toBe(false);
        if (!badRes.ok) {
          expect(badRes.issues).toContainEqual(
            expect.objectContaining({ code: CONFIG_INVALID, path: "runtime.version" }),
          );
        }
      }),
      { numRuns: 80 },
    );

    const pinWs = path.join(root, "pin-ws");
    await initWorkspace({ workspaceRoot: pinWs, name: "Pin WS" });
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-zA-Z0-9 _.-]{1,30}$/), { minLength: 1, maxLength: 3 }),
        async (commentTexts) => {
          const initial = baseConfigYaml({ commentLines: commentTexts });
          const cfgPath = path.join(pinWs, "okfh.config.yaml");
          await writeFile(cfgPath, initial, "utf8");

          const dry = await recordRuntimePin(pinWs, { dryRun: true });
          expect(dry).toEqual({ version: harnessRuntimeVersion, state: "would-record" });
          expect(await readFile(cfgPath, "utf8")).toBe(initial);

          const first = await recordRuntimePin(pinWs);
          expect(first).toEqual({ version: harnessRuntimeVersion, state: "recorded" });
          const afterFirst = await readFile(cfgPath, "utf8");
          for (const comment of commentTexts) {
            expect(afterFirst).toContain(`# ${comment}`);
          }
          const parsed = parseWorkspaceConfig(afterFirst);
          expect(parsed.ok && parsed.config.runtime?.version).toBe(harnessRuntimeVersion);

          const second = await recordRuntimePin(pinWs);
          expect(second).toEqual({ version: harnessRuntimeVersion, state: "already-pinned" });
          expect(await readFile(cfgPath, "utf8")).toBe(afterFirst);
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[I8, I9, f021eac, 5a09a3d, b826e70, CE-7, CE-8, P5] validates randomized manifests and enforces createIngestPlan candidate & suggestion invariants", async () => {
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
    const mfPath = path.join(ws, ".okfh/manifest.jsonl");

    // P5a: randomized multi-row manifest validation (both valid and fault-injected)
    const validRowArb = fc.record({
      seq: fc.integer({ min: 1, max: 150000 }),
      kind: fc.constantFrom<"file" | "url">("file", "url"),
      slug: safeSegArb,
      hasRef: fc.boolean(),
      refSlug: safeSegArb,
      shaChar: fc.constantFrom("a", "b", "c", "d", "0", "9"),
    });
    const badUrlArb = fc.oneof(
      safeSegArb,
      safeSegArb.map((s) => `file:///${s}`),
      safeSegArb.map((s) => `ftp://example.com/${s}`),
      safeSegArb.map((s) => `javascript:${s}`),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validRowArb, { selector: (r) => r.seq, minLength: 2, maxLength: 5 }),
        fc.constantFrom(
          "valid",
          "dup-id",
          "dup-path",
          "bad-path-traversal",
          "bad-ref-dir",
          "bad-ref-traversal",
          "bad-ref-ext",
          "bad-url",
        ),
        badUrlArb,
        async (specs, mode, badUrl) => {
          const rows: Record<string, unknown>[] = specs.map((s, idx) => ({
            id: `src_20260401_${String(s.seq).padStart(4, "0")}`,
            kind: s.kind,
            original: s.kind === "url" ? `https://example.com/${s.slug}` : `${s.slug}-${idx}.md`,
            path: `raw/sources/2026/04/${s.slug}-${idx}.md`,
            sha256: s.shaChar.repeat(64),
            added_at: "2026-04-01T00:00:00.000Z",
            ...(s.hasRef ? { reference_concept: `wiki/references/${s.refSlug}-${idx}.md` } : {}),
          }));
          const first = rows[0] as Record<string, unknown>;
          const second = rows[1] as Record<string, unknown>;

          if (mode === "dup-id") second.id = first.id;
          else if (mode === "dup-path") second.path = first.path;
          else if (mode === "bad-path-traversal") first.path = "raw/sources/../../escape.md";
          else if (mode === "bad-ref-dir") first.reference_concept = "wiki/topics/wrong.md";
          else if (mode === "bad-ref-traversal")
            first.reference_concept = "wiki/references/../topics/escape.md";
          else if (mode === "bad-ref-ext") first.reference_concept = "wiki/references/no-ext.txt";
          else if (mode === "bad-url") {
            first.kind = "url";
            first.original = badUrl;
          }

          await writeFile(mfPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
          const manifest = await readSourceManifest(ws);
          if (mode === "valid") {
            expect(manifest.issues).toEqual([]);
            expect(manifest.entries).toHaveLength(rows.length);
          } else {
            expect(manifest.issues.length).toBeGreaterThan(0);
            expect(manifest.issues.every((i) => i.code === MANIFEST_INVALID)).toBe(true);
            await expect(
              createIngestPlan({ workspaceRoot: ws, source: String(first.id) }),
            ).rejects.toMatchObject({ code: MANIFEST_INVALID });
          }
        },
      ),
      { numRuns: 30 },
    );

    // P5b / f021eac: createIngestPlan candidate limit <= 5, zero Reference candidates, suggestedNewConcept suppression
    const planWs = path.join(root, "plan-ws");
    await initWorkspace({ workspaceRoot: planWs, name: "Plan WS" });
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z]{4,8}$/),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom("none", "valid-at-suggested", "broken-fm-at-suggested"),
        async (topicWord, matchingTopicCount, refCount, suggestedCollision) => {
          await rm(path.join(planWs, "wiki"), { recursive: true, force: true });
          await mkdir(path.join(planWs, "wiki/topics"), { recursive: true });
          await mkdir(path.join(planWs, "wiki/references"), { recursive: true });

          const srcRow: SourceManifestEntry = {
            id: "src_20260401_0001",
            kind: "file",
            original: `${topicWord}.md`,
            path: `raw/sources/2026/04/${topicWord}.md`,
            sha256: "a".repeat(64),
            added_at: "2026-04-01T00:00:00.000Z",
            title: topicWord,
          };
          await writeFile(
            path.join(planWs, ".okfh/manifest.jsonl"),
            `${JSON.stringify(srcRow)}\n`,
            "utf8",
          );

          for (let i = 0; i < matchingTopicCount; i += 1) {
            await writeFile(
              path.join(planWs, `wiki/topics/note-${i}.md`),
              `---\ntype: Topic\ntitle: ${topicWord} Note ${i}\n---\n# Overview\nBody.\n`,
              "utf8",
            );
          }
          for (let i = 0; i < refCount; i += 1) {
            await writeFile(
              path.join(planWs, `wiki/references/ref-${i}.md`),
              `---\ntype: Reference\ntitle: ${topicWord} Ref ${i}\n---\n# Ref\n`,
              "utf8",
            );
            // Also a Reference-typed concept living under wiki/topics/
            await writeFile(
              path.join(planWs, `wiki/topics/typed-ref-${i}.md`),
              `---\ntype: Reference\ntitle: ${topicWord} Typed Ref ${i}\n---\n# Ref\n`,
              "utf8",
            );
          }

          const suggestedPath = `wiki/topics/${safeSlug(topicWord) || srcRow.id}.md`;
          if (suggestedCollision === "valid-at-suggested") {
            await writeFile(
              path.join(planWs, suggestedPath),
              `---\ntype: Topic\ntitle: Unrelated Title\n---\n# Body\n`,
              "utf8",
            );
          } else if (suggestedCollision === "broken-fm-at-suggested") {
            await writeFile(
              path.join(planWs, suggestedPath),
              "---\ntitle: [broken\n---\n# Body\n",
              "utf8",
            );
          }

          const plan = await createIngestPlan({ workspaceRoot: planWs, source: srcRow.id });
          expect(plan.candidateConcepts.length).toBeLessThanOrEqual(5);
          for (const cand of plan.candidateConcepts) {
            expect(cand.id.startsWith("references/")).toBe(false);
            expect(cand.type.trim().toLowerCase()).not.toBe("reference");
          }
          const expectNoSuggestion =
            plan.candidateConcepts.length > 0 || suggestedCollision !== "none";
          if (expectNoSuggestion) {
            expect(plan.suggestedNewConcept).toBeUndefined();
          } else {
            expect(plan.suggestedNewConcept).toMatchObject({
              type: "Topic",
              path: suggestedPath,
            });
          }
        },
      ),
      { numRuns: 20 },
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

  it("[I11, I12, I13, eb56752, dc36143, fd328b0, P3] enforces tri-state check partition, currency seal soundness, corrupt config/missing manifest status, and raw/ ledger guard", async () => {
    // Pure P3a: I11 danglingReconciliations + I12 checkLintResult + I13 checkCurrencyFromSnapshot
    const okfCodeArb = fc.constantFrom(
      OKF_MISSING_FRONTMATTER,
      OKF_INVALID_FRONTMATTER,
      OKF_MISSING_TYPE,
      RESERVED_FILE_HAS_CONCEPT_FRONTMATTER,
    );
    const harnessErrCodeArb = fc.constantFrom(
      SOURCE_HASH_DRIFT,
      SOURCE_MISSING,
      WORKSPACE_READ_FAILED,
      REFERENCE_SOURCE_MISSING,
      MANIFEST_INVALID,
      RECONCILIATION_LEDGER_INVALID,
      CONFIG_INVALID,
    );
    const harnessWarnCodeArb = fc.constantFrom(
      BROKEN_LINK,
      MISSING_INDEX_ENTRY,
      "UNREGISTERED_RAW_SOURCE",
    );

    fc.assert(
      fc.property(
        fc.array(okfCodeArb, { maxLength: 3 }),
        fc.array(harnessErrCodeArb, { maxLength: 3 }),
        fc.array(harnessWarnCodeArb, { maxLength: 3 }),
        fc.array(
          fc.record({
            original: fc.constantFrom("a.md", "b.md", "c.md"),
            hashChar: fc.constantFrom("1", "2", "3", "4"),
            promoted: fc.boolean(),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        fc.constantFrom("none", "all", "half"),
        (okfCodes, errCodes, warnCodes, specs, ackMode) => {
          const entries: SourceManifestEntry[] = specs.map((s, idx) => ({
            id: `src_20260401_${String(idx + 1).padStart(4, "0")}`,
            kind: "file",
            original: s.original,
            path: `raw/sources/2026/04/f-${idx}.md`,
            sha256: s.hashChar.repeat(64),
            added_at: "2026-04-01T00:00:00.000Z",
          }));
          const rawEdges = danglingReconciliations(entries, []);
          const acks =
            ackMode === "none"
              ? []
              : (ackMode === "all"
                  ? rawEdges
                  : rawEdges.slice(0, Math.floor(rawEdges.length / 2))
                ).map((e) => ({
                  prior_source_id: e.priorSourceId,
                  revision_source_id: e.revisionSourceId,
                  note: "reviewed",
                }));
          const dangling = danglingReconciliations(entries, acks);

          const refMap = new Map<string, string[]>();
          specs.forEach((s, idx) => {
            if (s.promoted) {
              const id = (entries[idx] as SourceManifestEntry).id;
              refMap.set(id, [`wiki/references/r-${idx}.md`]);
            }
          });

          const issues: LintIssue[] = [
            ...okfCodes.map((code): LintIssue => ({ code, severity: "error", message: code })),
            ...errCodes.map((code): LintIssue => ({ code, severity: "error", message: code })),
            ...warnCodes.map((code): LintIssue => ({ code, severity: "warning", message: code })),
          ];
          const lint: LintResult = {
            ok: issues.every((i) => i.severity !== "error"),
            issues,
          };
          const snapshot = {
            workspaceRoot: "/tmp/synth",
            config: undefined,
            bundleRoot: "wiki",
            files: [],
            concepts: [],
            conceptCount: 0,
            referencePathsBySource: refMap,
            referenceLinks: [],
            referenceIssues: [],
            manifestEntries: entries,
            manifestIssues: [],
            ledgerIssues: [],
            issues: [],
            dangling,
          } as unknown as WorkspaceSnapshot;

          const currency = checkCurrencyFromSnapshot(snapshot, lint);
          const check = checkLintResult(lint, currency);

          // I12 tri-state partition
          const expectedStatus =
            okfCodes.length > 0
              ? "blocked"
              : errCodes.length === 0 && warnCodes.length === 0
                ? "ready"
                : "needs_attention";
          expect(check.status).toBe(expectedStatus);
          expect(check.okfConformance.ok).toBe(okfCodes.length === 0);
          expect(check.harnessLint.ok).toBe(errCodes.length === 0 && warnCodes.length === 0);

          // I13 currency seal soundness
          const allErrors = okfCodes.length + errCodes.length;
          const promotedDangling = dangling.filter(
            (e) => refMap.has(e.priorSourceId) || refMap.has(e.revisionSourceId),
          );
          expect(currency.promotedSources).toBe(refMap.size);
          expect(currency.diagnostics).toHaveLength(allErrors);
          expect(currency.sealed).toBe(allErrors === 0 && promotedDangling.length === 0);
          if (allErrors > 0) {
            expect(currency.dangling).toEqual([]);
          } else {
            expect(currency.dangling).toHaveLength(promotedDangling.length);
          }
        },
      ),
      { numRuns: 150 },
    );

    // Pure P3b / dc36143: randomized paths.{raw_sources, raw_inbox, manifest} ledger guard
    const pathArb = fc.array(safeSegArb, { minLength: 1, maxLength: 3 }).map((s) => s.join("/"));
    fc.assert(
      fc.property(
        pathArb,
        pathArb,
        fc.oneof(
          pathArb.map((p) => `${p}/manifest.jsonl`),
          fc.constant("manifest.jsonl"),
        ),
        fc.constantFrom("free", "under-sources", "under-inbox"),
        (rawSources, rawInbox, baseManifest, placement) => {
          const manifest =
            placement === "under-sources"
              ? `${rawSources}/sub/manifest.jsonl`
              : placement === "under-inbox"
                ? `${rawInbox}/manifest.jsonl`
                : baseManifest;
          const parsed = parseWorkspaceConfig(
            baseConfigYaml({ raw_sources: rawSources, raw_inbox: rawInbox, manifest }),
          );
          expect(parsed.ok).toBe(true);
          if (!parsed.ok) return;
          const dir = path.posix.dirname(manifest);
          const ledger = dir === "." ? "reconciliation.jsonl" : `${dir}/reconciliation.jsonl`;
          const isUnsafe =
            ledger === rawSources ||
            ledger.startsWith(`${rawSources}/`) ||
            ledger === rawInbox ||
            ledger.startsWith(`${rawInbox}/`);
          if (isUnsafe) {
            expect(() => reconciliationLedgerPath(parsed.config)).toThrowError(
              expect.objectContaining({ code: RECONCILIATION_LEDGER_PATH_UNSAFE }),
            );
          } else {
            expect(reconciliationLedgerPath(parsed.config)).toBe(ledger);
          }
        },
      ),
      { numRuns: 100 },
    );

    // FS P3c / eb56752: corrupt config keeps initialized:true & currency.sealed:false; missing manifest fails currency
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Status WS" });
    const origCfg = await readFile(path.join(ws, "okfh.config.yaml"), "utf8");
    const origMf = await readFile(path.join(ws, ".okfh/manifest.jsonl"), "utf8");

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom("version: 999\n", "okf:\n  bundle_root: [unterminated\n", "{}\n"),
          fc.string({ maxLength: 40 }).map((s) => `bad: ${JSON.stringify(s)}\n`),
        ),
        async (corruptCfg) => {
          await writeFile(path.join(ws, "okfh.config.yaml"), corruptCfg, "utf8");
          const status = await readWorkspaceStatus(ws);
          expect(status.initialized).toBe(true);
          expect(status.check.currency.sealed).toBe(false);
          expect(status.check.currency.diagnostics).toContainEqual(
            expect.objectContaining({ code: CONFIG_INVALID }),
          );
        },
      ),
      { numRuns: 12 },
    );

    await writeFile(path.join(ws, "okfh.config.yaml"), origCfg, "utf8");
    await rm(path.join(ws, ".okfh/manifest.jsonl"), { force: true });
    const missingMfCheck = await checkWorkspace(ws);
    expect(missingMfCheck.currency.sealed).toBe(false);
    expect(missingMfCheck.currency.diagnostics).toContainEqual(
      expect.objectContaining({ code: MANIFEST_INVALID }),
    );
    await writeFile(path.join(ws, ".okfh/manifest.jsonl"), origMf, "utf8");
  });

  it("[I14, 0f89da4, 409c77c, 56006e1, 8e5a484, CE-9, P4] seals randomized 0/1/2-hop DAG consumers before top-3 slicing and discovers nested bundles under corrupt config", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "DAG Seal WS" });

    const goodFile = path.join(root, "good.md");
    const badFile = path.join(root, "bad.md");
    await writeFile(goodFile, "# Good Anchor\n", "utf8");
    await writeFile(badFile, "# Bad Anchor\n", "utf8");
    const goodSrc = (await addSource({ workspaceRoot: ws, input: goodFile })).source;
    const badSrc = (await addSource({ workspaceRoot: ws, input: badFile })).source;
    const badSrcAbs = path.join(ws, badSrc.path);
    const origBadBytes = await readFile(badSrcAbs);

    // P4a: randomized DAG sealing (0/1/2-hop sealed, 3-hop & healthy survive, pre-top-3 filtering)
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("drift", "missing"),
        fc.integer({ min: 0, max: 5 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (
          damageMode,
          healthyCount,
          includeTwoHop,
          includeFmBlockList,
          includeBodyDirect,
          includeThreeHop,
        ) => {
          if (damageMode === "drift") {
            await writeFile(badSrcAbs, "# Tampered Bytes!\n", "utf8");
          } else {
            await rm(badSrcAbs, { force: true });
          }

          await rm(path.join(ws, "wiki"), { recursive: true, force: true });
          await mkdir(path.join(ws, "wiki/references"), { recursive: true });
          await mkdir(path.join(ws, "wiki/topics"), { recursive: true });
          await writeFile(path.join(ws, "wiki/index.md"), "# Index\n", "utf8");

          const expectedSealed: string[] = ["references/bad-ref"];
          // 0-hop reference
          await writeFile(
            path.join(ws, "wiki/references/bad-ref.md"),
            `---\ntype: Reference\ntitle: Zorbex Exact\nokfh:\n  source_id: ${badSrc.id}\n---\n# Summary\nZorbex exact.\n`,
            "utf8",
          );
          // 1-hop frontmatter okfh.sources (flow array or 4-space block list)
          expectedSealed.push("topics/fm-direct");
          const fmSources = includeFmBlockList
            ? `okfh:\n  sources:\n    - ${badSrc.id}`
            : `okfh:\n  sources: [${badSrc.id}]`;
          await writeFile(
            path.join(ws, "wiki/topics/fm-direct.md"),
            `---\ntype: Topic\ntitle: Zorbex FM Direct\n${fmSources}\n---\n# Summary\nZorbex.\n`,
            "utf8",
          );
          // 1-hop # Citations body direct src_id (CE-9)
          if (includeBodyDirect) {
            expectedSealed.push("topics/body-direct");
            await writeFile(
              path.join(ws, "wiki/topics/body-direct.md"),
              `---\ntype: Topic\ntitle: Zorbex Body Direct\n---\n# Summary\nZorbex.\n\n# Citations\n- ${badSrc.id}\n`,
              "utf8",
            );
          }
          // 2-hop topic citing 0-hop reference
          if (includeTwoHop) {
            expectedSealed.push("topics/two-hop");
            await writeFile(
              path.join(ws, "wiki/topics/two-hop.md"),
              `---\ntype: Topic\ntitle: Zorbex Two Hop\n---\n# Summary\nZorbex.\n\n# Citations\n- [Bad Ref](/references/bad-ref.md)\n`,
              "utf8",
            );
          }

          const expectedHealthy: string[] = [];
          // 3-hop topic citing 2-hop topic (must NOT be sealed!)
          if (includeTwoHop && includeThreeHop) {
            expectedHealthy.push("topics/three-hop");
            await writeFile(
              path.join(ws, "wiki/topics/three-hop.md"),
              `---\ntype: Topic\ntitle: Healthy Three Hop\n---\n# Overview\nMentions zorbex indirectly.\n\n# Citations\n- /topics/two-hop.md\n`,
              "utf8",
            );
          }
          // Lower-scoring healthy concepts
          for (let i = 1; i <= healthyCount; i += 1) {
            expectedHealthy.push(`topics/healthy-${i}`);
            await writeFile(
              path.join(ws, `wiki/topics/healthy-${i}.md`),
              `---\ntype: Topic\ntitle: Healthy Note ${i}\nokfh:\n  sources:\n    - ${goodSrc.id}\n---\n# Overview\nMentions zorbex safely ${i}.\n`,
              "utf8",
            );
          }

          const brief = await planEvidenceBrief({ workspaceRoot: ws, question: "zorbex" });
          const sealSet = new Set(brief.seals.flatMap((s) => s.sealed));
          const returnedIds = new Set([
            ...brief.evidence.map((e) => e.conceptId),
            ...brief.candidates.map((c) => c.conceptId),
          ]);

          for (const id of expectedSealed) {
            expect(sealSet.has(id)).toBe(true);
            expect(returnedIds.has(id)).toBe(false);
          }
          for (const id of expectedHealthy) {
            expect(sealSet.has(id)).toBe(false);
          }
          expect(brief.evidence.length).toBe(Math.min(3, expectedHealthy.length));
          expect(returnedIds.size).toBe(expectedHealthy.length);
        },
      ),
      { numRuns: 15 },
    );
    await writeFile(badSrcAbs, origBadBytes);

    // P4b / 56006e1 + 8e5a484: corrupt config hiding bundle_root with arbitrary nested container/bundle dirs
    let nestedIdx = 0;
    await fc.assert(
      fc.asyncProperty(
        safeSegArb.filter((s) => s !== "raw" && s !== "node_modules"),
        safeSegArb.filter((s) => s !== "raw" && s !== "node_modules"),
        fc.integer({ min: 1, max: 4 }),
        async (container, bundle, conceptCount) => {
          const nWs = path.join(root, `corrupt-nested-${++nestedIdx}`);
          await mkdir(path.join(nWs, container, bundle, "topics"), { recursive: true });
          await mkdir(path.join(nWs, container, bundle, "references"), { recursive: true });
          await writeFile(
            path.join(nWs, "okfh.config.yaml"),
            "okf:\n  bundle_root: [bad\n",
            "utf8",
          );
          await writeFile(path.join(nWs, container, "index.md"), "# Outer\n", "utf8");
          await writeFile(path.join(nWs, container, bundle, "index.md"), "# Bundle\n", "utf8");
          await writeFile(
            path.join(nWs, container, bundle, "topics/index.md"),
            "# Topics\n",
            "utf8",
          );
          await writeFile(
            path.join(nWs, container, bundle, "references/index.md"),
            "# Refs\n",
            "utf8",
          );
          for (let i = 0; i < conceptCount; i += 1) {
            await writeFile(
              path.join(nWs, container, bundle, `topics/c-${i}.md`),
              `---\ntype: Topic\ntitle: Concept ${i}\n---\n# Body\nAlpha.\n`,
              "utf8",
            );
          }

          const brief = await planEvidenceBrief({ workspaceRoot: nWs, question: "alpha" });
          expect(brief.evidence).toEqual([]);
          expect(brief.seals[0]?.code).toBe(CONFIG_INVALID);
          expect(brief.seals[0]?.sealed).toHaveLength(conceptCount);
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[I15, 3ce080a, afe9839, P2] enforces the write-back gate across matched/sealed/truncated/unanchored briefs and keeps 0-anchor concepts clean", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "WriteBack WS" });
    const srcIn = path.join(root, "src.md");
    await writeFile(srcIn, "# Source\n", "utf8");
    const added = await addSource({ workspaceRoot: ws, input: srcIn });
    const rawAbs = path.join(ws, added.source.path);
    const origRaw = await readFile(rawAbs);
    const origCfg = await readFile(path.join(ws, "okfh.config.yaml"), "utf8");
    const origMf = await readFile(path.join(ws, ".okfh/manifest.jsonl"), "utf8");

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("none", "config", "manifest"),
        fc.boolean(),
        fc.stringMatching(/^[a-z]{5,9}$/),
        async (hasMatch, isSealed, maxCharsTruncated, unanchoredMode, hasCitations, token) => {
          await writeFile(path.join(ws, "okfh.config.yaml"), origCfg, "utf8");
          await writeFile(path.join(ws, ".okfh/manifest.jsonl"), origMf, "utf8");
          await writeFile(rawAbs, isSealed ? "# Tampered!\n" : origRaw);

          const topicBody = `---\ntype: Topic\ntitle: ${hasMatch ? `Topic ${token}` : "Unrelated Page"}${hasCitations ? `\nokfh:\n  sources:\n    - ${added.source.id}` : ""}\n---\n# Overview\n\n${hasMatch ? `${token} `.repeat(30) : "Nothing relevant here."}\n`;
          await writeFile(path.join(ws, "wiki/topics/page.md"), topicBody, "utf8");
          await writeFile(
            path.join(ws, "wiki/index.md"),
            "# Index\n\n- [Page](/topics/page.md)\n",
            "utf8",
          );

          if (unanchoredMode === "config") {
            await writeFile(path.join(ws, "okfh.config.yaml"), "version: 999\n", "utf8");
          } else if (unanchoredMode === "manifest") {
            await writeFile(path.join(ws, ".okfh/manifest.jsonl"), "not-json\n", "utf8");
          }

          const brief = await planEvidenceBrief({
            workspaceRoot: ws,
            question: token,
            ...(maxCharsTruncated ? { maxChars: 24 } : {}),
          });

          let preSealTotalMatches = 0;
          if (unanchoredMode === "none") {
            const snap = await readWorkspaceSnapshot(ws);
            preSealTotalMatches = searchWorkspaceFromSnapshot(
              snap,
              { query: token },
              new Set(),
            ).totalMatches;
          }

          expect(permitsWriteBack(brief.guidance)).toBe(
            unanchoredMode === "none" && preSealTotalMatches === 0,
          );

          // afe9839: 0-anchor valid concept has zero harness lint findings and zero seals
          if (unanchoredMode === "none" && !isSealed && !hasCitations) {
            const check = await checkWorkspace(ws);
            expect(check.harnessLint.ok).toBe(true);
            expect(brief.seals).toEqual([]);
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("[I16, d0fadfd, CE-11] clamps arbitrary search limits, enforces evidence char budgets, and single-quotes continuation cues", async () => {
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
            expect(cue.command).toContain(
              `--workspace '${snapshot.workspaceRoot.replaceAll("'", "'\\''")}'`,
            );
            expect(cue.command).toContain(`${path.sep}sub '\\''dir'`);
          }
        }
      }),
      { numRuns: 15 },
    );
  });

  it("[I17, c1ded36, P1] guarantees racy-safe stat cache coherence (in-memory & disk) under sub-25ms same-size overwrites and corrupt/absent cache dirs", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Racy Cache WS" });

    const srcIn = path.join(root, "racy-src.md");
    await writeFile(srcIn, "aaaa1111bbbb2222", "utf8");
    const added = await addSource({ workspaceRoot: ws, input: srcIn });
    const rawAbs = path.join(ws, added.source.path);
    const topicAbs = path.join(ws, "wiki/topics/racy.md");
    const cacheFile = path.join(ws, ".okfh/cache/scan-v1.json");
    const cfg = { okf: { bundle_root: "wiki" } };

    // P1a: equal-length distinct overwrites within <25ms (plus preserved mtime) never return stale AST or SHA-256
    const equalLenPairArb = fc
      .tuple(fc.stringMatching(/^[a-z0-9]{12}$/), fc.stringMatching(/^[a-z0-9]{12}$/), fc.boolean())
      .filter(([a, b]) => a !== b);

    await fc.assert(
      fc.asyncProperty(equalLenPairArb, async ([tok1, tok2, preserveMtime]) => {
        const doc1 = `---\ntype: Topic\ntitle: T-${tok1}\n---\n# Body\n${tok1}\n`;
        const doc2 = `---\ntype: Topic\ntitle: T-${tok2}\n---\n# Body\n${tok2}\n`;
        expect(Buffer.byteLength(doc1)).toBe(Buffer.byteLength(doc2));

        await writeFile(topicAbs, doc1, "utf8");
        const st1 = await stat(topicAbs);
        const scan1 = await scanConcepts(ws, cfg);
        expect(scan1.concepts.find((c) => c.id === "topics/racy")?.title).toBe(`T-${tok1}`);

        await writeFile(topicAbs, doc2, "utf8");
        if (preserveMtime) await utimes(topicAbs, st1.atime, st1.mtime);
        const scan2 = await scanConcepts(ws, cfg);
        expect(scan2.concepts.find((c) => c.id === "topics/racy")?.title).toBe(`T-${tok2}`);

        // Raw source equal-size overwrite within <25ms -> SOURCE_HASH_DRIFT iff sha256(disk) !== entry.sha256
        const raw1 = `raw-${tok1}`;
        const raw2 = `raw-${tok2}`;
        expect(Buffer.byteLength(raw1)).toBe(Buffer.byteLength(raw2));
        await writeFile(rawAbs, raw1, "utf8");
        const rSt1 = await stat(rawAbs);
        const lint1 = await lintWorkspace(ws);
        expect(lint1.issues.some((i) => i.code === SOURCE_HASH_DRIFT)).toBe(
          sha256Hex(raw1) !== added.source.sha256,
        );

        // Restore exact registered bytes (same length as raw1/raw2 = 16 bytes) and verify drift clears immediately
        await writeFile(rawAbs, "aaaa1111bbbb2222", "utf8");
        if (preserveMtime) await utimes(rawAbs, rSt1.atime, rSt1.mtime);
        const lintClean = await lintWorkspace(ws);
        expect(lintClean.issues.some((i) => i.code === SOURCE_HASH_DRIFT)).toBe(false);

        await writeFile(rawAbs, raw2, "utf8");
        if (preserveMtime) await utimes(rawAbs, rSt1.atime, rSt1.mtime);
        const lint2 = await lintWorkspace(ws);
        expect(lint2.issues.some((i) => i.code === SOURCE_HASH_DRIFT)).toBe(
          sha256Hex(raw2) !== added.source.sha256,
        );
      }),
      { numRuns: 15 },
    );

    // P1b: persistent disk cache populates only after >25ms settle, falls back on corrupt JSON, and never creates .okfh/cache when absent
    await writeFile(topicAbs, "---\ntype: Topic\ntitle: Settled\n---\n# Body\nsettled\n", "utf8");
    await writeFile(rawAbs, "aaaa1111bbbb2222", "utf8");
    await new Promise((r) => setTimeout(r, 40));

    await scanConcepts(ws, cfg);
    await lintWorkspace(ws);
    const diskRaw = JSON.parse(await readFile(cacheFile, "utf8")) as {
      v: number;
      files: Record<string, unknown>;
      rawHashes: Record<string, unknown>;
    };
    expect(diskRaw.v).toBe(1);
    expect(diskRaw.files["wiki/topics/racy.md"]).toBeDefined();
    expect(diskRaw.rawHashes[added.source.path]).toBeDefined();

    // Corrupt disk cache fallback across arbitrary strings
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 80 }), async (corruptJson) => {
        await writeFile(cacheFile, corruptJson, "utf8");
        const scan = await scanConcepts(ws, cfg);
        expect(scan.concepts.find((c) => c.id === "topics/racy")?.title).toBe("Settled");
        const lint = await lintWorkspace(ws);
        expect(lint.issues.some((i) => i.code === SOURCE_HASH_DRIFT)).toBe(false);
      }),
      { numRuns: 12 },
    );

    // Absent .okfh/cache directory must NEVER be created by scanConcepts or lintWorkspace
    await rm(path.join(ws, ".okfh/cache"), { recursive: true, force: true });
    await scanConcepts(ws, cfg);
    await lintWorkspace(ws);
    await expect(access(path.join(ws, ".okfh/cache"))).rejects.toThrow();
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

  it("[I1, ADR-0058] enforces listInboxFiles symlink escape isolation, hidden-file filtering, and zero absolute path leakage", async () => {
    const root = await makeTempRoot();
    const outside = path.join(root, "outside-secret");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "secret.txt"), "do-not-expose", "utf8");

    let idx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc
            .tuple(
              fc.option(safeSegArb),
              safeSegArb.filter((s) => s !== "README"),
              fc.constantFrom(".md", ".pdf", ".txt"),
            )
            .map(([dir, name, ext]) => (dir ? `${dir}/${name}${ext}` : `${name}${ext}`)),
          { minLength: 0, maxLength: 5 },
        ),
        fc.uniqueArray(
          fc
            .tuple(
              fc.constantFrom(".DS_Store", ".gitkeep", ".secret.md", ".hidden/nested.md"),
              safeSegArb,
            )
            .map(([h, s]) => (h.includes("/") ? `.${s}/nested.md` : `${h}`)),
          { maxLength: 3 },
        ),
        fc.constantFrom("clean", "outside-file-symlink", "outside-dir-symlink", "dangling-symlink"),
        safeSegArb,
        async (visibleFiles, hiddenFiles, escapeMode, linkName) => {
          const ws = path.join(root, `inbox-prop-${++idx}`);
          await initWorkspace({ workspaceRoot: ws, name: "Inbox Prop WS" });
          const inboxAbs = path.join(ws, "raw/inbox");

          for (const rel of visibleFiles) {
            const abs = path.join(inboxAbs, rel);
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, `content:${rel}`, "utf8");
          }
          for (const rel of hiddenFiles) {
            const abs = path.join(inboxAbs, rel);
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, "hidden", "utf8");
          }

          if (escapeMode === "outside-file-symlink") {
            await symlink(
              path.join(outside, "secret.txt"),
              path.join(inboxAbs, `link-${linkName}.txt`),
            );
          } else if (escapeMode === "outside-dir-symlink") {
            await symlink(
              outside,
              path.join(inboxAbs, `dir-${linkName}`),
              process.platform === "win32" ? "junction" : "dir",
            );
          } else if (escapeMode === "dangling-symlink") {
            await symlink(
              path.join(outside, `missing-${linkName}.txt`),
              path.join(inboxAbs, `dangling-${linkName}.txt`),
            );
          }

          if (escapeMode === "clean") {
            const items = await listInboxFiles(ws);
            const expectedNames = [...visibleFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            expect(items.map((it) => it.name)).toEqual(expectedNames);
            for (const it of items) {
              expect(it.path).toBe(`raw/inbox/${it.name}`);
              expect(it.name.startsWith("/")).toBe(false);
              expect(it.path.startsWith("/")).toBe(false);
              expect(it.path).not.toContain(root);
              expect(it.path).not.toContain("\\");
              expect(it.name.split("/").every((seg) => !seg.startsWith("."))).toBe(true);
              expect(it.size).toBe(Buffer.byteLength(`content:${it.name}`));
            }
          } else {
            await expect(listInboxFiles(ws)).rejects.toMatchObject({
              code: PATH_OUTSIDE_WORKSPACE,
            });
            const status = await readWorkspaceStatus(ws);
            expect(status.inbox).toEqual([]);
            expect(status.warnings).toContainEqual(
              expect.objectContaining({ code: PATH_OUTSIDE_WORKSPACE }),
            );
            expect(JSON.stringify(status.inbox)).not.toContain("secret.txt");
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("[I9, I10, ADR-0004, ADR-0058] enforces scheme validation, deduplication, no absolute path leakage, and URL pointer compatibility for addSource snapshots", async () => {
    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Snapshot Prop WS" });

    // Pure sanitizeOriginalFilename invariants
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 80 }),
          fc
            .tuple(
              fc.constantFrom("/Users/secret/", "C:\\Users\\secret\\", "../../private/"),
              safeSegArb,
              fc.constantFrom(".md", ".pdf", ""),
            )
            .map(([prefix, name, ext]) => `${prefix}${name}${ext}`),
          fc.constantFrom("..", ".", "/", "\\", "C:", "C:\\", "a/b/..", "   "),
        ),
        (raw) => {
          const sanitized = sanitizeOriginalFilename(raw);
          if (sanitized !== undefined) {
            expect(sanitized.length).toBeGreaterThan(0);
            expect(sanitized.length).toBeLessThanOrEqual(200);
            expect(sanitized.includes("/")).toBe(false);
            expect(sanitized.includes("\\")).toBe(false);
            expect(sanitized.includes("\0")).toBe(false);
            expect(sanitized).not.toBe(".");
            expect(sanitized).not.toBe("..");
            expect(/^[A-Za-z]:/.test(sanitized)).toBe(false);
          }
        },
      ),
      { numRuns: 200 },
    );

    const badSchemeUrlArb = fc.oneof(
      safeSegArb.map((s) => `javascript:${s}`),
      safeSegArb.map((s) => `file:///etc/${s}`),
      safeSegArb.map((s) => `data:text/plain,${s}`),
      safeSegArb.map((s) => `ftp://example.com/${s}`),
      safeSegArb.map((s) => `vbscript:${s}`),
      fc.constantFrom("", "   ", "not a url", "://missing-scheme"),
    );

    let seq = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 .,_-]{3,40}$/),
        safeSegArb,
        safeSegArb,
        fc.constantFrom("/Users/private-home/docs/", "C:\\PrivateVault\\files\\", "../../escape/"),
        badSchemeUrlArb,
        fc.boolean(),
        async (bodyCore, slug, secretFolder, absPrefix, badUrl, useHttp) => {
          const uniqueBody = `# Note ${++seq}\n\n${bodyCore}\n`;
          const goodUrl = `${useHttp ? "http" : "https"}://example.com/${slug}/${seq}`;
          const leakyOriginal = `${absPrefix}${secretFolder}/${slug}.md`;

          // I9: reject invalid sourceUrl schemes cleanly without writing anything.
          await expect(
            addSource({
              workspaceRoot: ws,
              text: uniqueBody,
              sourceUrl: badUrl,
              originalFilename: leakyOriginal,
            }),
          ).rejects.toMatchObject({ code: SOURCE_URL_INVALID });

          // I10: dry-run writes nothing.
          const planned = await addSource({
            workspaceRoot: ws,
            text: uniqueBody,
            sourceUrl: goodUrl,
            originalFilename: leakyOriginal,
            dryRun: true,
          });
          expect(planned.action).toBe("planned");
          await expect(access(path.join(ws, planned.source.path))).rejects.toThrow();

          // Real registration writes immutable snapshot, sanitizes filename, preserves source_url.
          const reg = await addSource({
            workspaceRoot: ws,
            text: uniqueBody,
            sourceUrl: goodUrl,
            originalFilename: leakyOriginal,
          });
          expect(reg.action).toBe("registered");
          expect(reg.source.kind).toBe("file");
          expect(reg.source.source_url).toBe(goodUrl);
          expect(reg.source.original_filename).toBe(`${slug}.md`);
          expect(reg.source.original).toBe(`${slug}.md`);
          expect(reg.source.sha256).toBe(sha256Hex(uniqueBody));
          expect(await readFile(path.join(ws, reg.source.path), "utf8")).toBe(uniqueBody);

          // ADR-0004: manifest never leaks private absolute prefixes or secret folder segments.
          const manifestText = await readFile(path.join(ws, ".okfh/manifest.jsonl"), "utf8");
          expect(manifestText).not.toContain("private-home");
          expect(manifestText).not.toContain("PrivateVault");
          expect(manifestText).not.toContain("../../escape");

          // I10: identical text reuses existing entry.
          const reused = await addSource({
            workspaceRoot: ws,
            text: uniqueBody,
            sourceUrl: goodUrl,
            originalFilename: `other-${slug}.md`,
          });
          expect(reused.action).toBe("reused");
          expect(reused.source.id).toBe(reg.source.id);

          // Backward compatibility: URL-only pointer keeps .url.md behavior.
          const ptrUrl = `https://pointer.example/${slug}/${seq}`;
          const ptr = await addSource({ workspaceRoot: ws, input: ptrUrl });
          expect(ptr.action).toBe("registered");
          expect(ptr.source.kind).toBe("url");
          expect(ptr.source.original).toBe(ptrUrl);
          expect(ptr.source.path).toMatch(/\.url\.md$/);
          expect(ptr.source.source_url).toBeUndefined();
          expect(ptr.source.original_filename).toBeUndefined();
        },
      ),
      { numRuns: 12 },
    );

    const manifest = await readSourceManifest(ws);
    expect(manifest.issues).toEqual([]);
  });
});
