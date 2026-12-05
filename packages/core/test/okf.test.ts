import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  conceptIdFromPath,
  createWorkspacePlan,
  loadWorkspaceConfig,
  okfDocumentView,
  packageInfo,
  parseBareReferenceTargets,
  parseMarkdownFrontmatter,
  parseWorkspaceConfig,
  safeResolveWorkspacePath,
  scanConcepts,
} from "../src/index.js";
import { copyValidWorkspace, makeTempDir, validWorkspaceFixture, writeWsFile } from "./helpers.js";

describe("@okf-harness/core foundation, paths, config, and OKF parsing", () => {
  it("exposes package metadata and creates workspace plans", () => {
    expect(packageInfo).toEqual({ name: "@okf-harness/core", role: "core" });
    const plan = createWorkspacePlan({
      name: "AI Research",
      now: new Date("2026-06-15T12:00:00.000Z"),
    });
    expect(plan).toMatchObject({
      name: "AI Research",
      createdAt: "2026-06-15T12:00:00.000Z",
      directories: expect.arrayContaining([".agents/skills", "raw/sources", "wiki/topics"]),
      files: expect.arrayContaining([
        expect.objectContaining({ path: "okfh.config.yaml" }),
        expect.objectContaining({ path: "AGENTS.md" }),
        expect.objectContaining({ path: "CLAUDE.md" }),
        expect.objectContaining({
          path: ".gitignore",
          contents: expect.stringContaining(".okfh/reports/graph.html"),
        }),
        expect.objectContaining({ path: "wiki/index.md" }),
      ]),
      warnings: [],
    });
  });

  it("enforces workspace path safety against traversal and external symlinks", async () => {
    const root = await makeTempDir("okfh-paths-");
    await mkdir(path.join(root, "wiki"), { recursive: true });
    await writeFile(path.join(root, "wiki", "index.md"), "# Index\n");
    const resolved = await safeResolveWorkspacePath(root, "wiki/index.md");
    expect(resolved.relativePath).toBe("wiki/index.md");
    await expect(realpath(path.join(root, "wiki", "index.md"))).resolves.toBe(
      resolved.absolutePath,
    );

    await expect(safeResolveWorkspacePath(root, "../outside.md")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });

    const outside = await makeTempDir("okfh-paths-");
    await symlink(outside, path.join(root, "outside-link"));
    await expect(safeResolveWorkspacePath(root, "outside-link/file.md")).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
  });

  it("parses valid configs, exact runtime pins, and rejects legacy/invalid config shapes", async () => {
    const config = await loadWorkspaceConfig(validWorkspaceFixture);
    expect(config).toMatchObject({
      version: "0.1",
      workspace: { name: "AI Research" },
      okf: { bundle_root: "wiki" },
      paths: { wiki_root: "wiki" },
    });
    expect(config.workspace).not.toHaveProperty("platform");
    expect(config.runtime).toBeUndefined();

    const source = await readFile(`${validWorkspaceFixture}/okfh.config.yaml`, "utf8");
    const legacyPlatform = parseWorkspaceConfig(
      source.replace("workspace:\n  name:", "workspace:\n  platform: macos\n  name:"),
    );
    expect(legacyPlatform).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "CONFIG_INVALID", path: "workspace" }),
      ]),
    });

    for (const pin of ["0.6.0", "0.6.0-rc.1+build.5"]) {
      expect(parseWorkspaceConfig(`${source}runtime:\n  version: ${pin}\n`)).toMatchObject({
        ok: true,
        config: { version: "0.1", runtime: { version: pin } },
      });
    }
    for (const badPin of [
      "^0.6.0",
      "latest",
      "0.6",
      "01.2.3",
      "1.2.3-01",
      "1.2.3-..",
      "1.2.3+..",
      "",
    ]) {
      expect(parseWorkspaceConfig(`${source}runtime:\n  version: "${badPin}"\n`)).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([
          expect.objectContaining({ code: "CONFIG_INVALID", path: "runtime.version" }),
        ]),
      });
    }
    expect(parseWorkspaceConfig(`${source}runtime:\n  channel: nightly\n`).ok).toBe(false);
    expect(parseWorkspaceConfig(source.replace("raw/sources", "../raw/sources"))).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "CONFIG_INVALID", path: "paths.raw_sources" }),
      ]),
    });
  });

  it("parses frontmatter edge cases, YAML 1.2 core schema, document views, and bare refs", () => {
    const parsed = parseMarkdownFrontmatter("---\ntype: Topic\ntags: [okf]\n---\n# Body\n");
    expect(parsed).toMatchObject({
      ok: true,
      data: { type: "Topic", tags: ["okf"] },
      body: "# Body\n",
    });
    expect(parseMarkdownFrontmatter("# Body\n")).toMatchObject({ ok: false, error: "missing" });
    expect(parseMarkdownFrontmatter("---\ntype: [\n---\n")).toMatchObject({
      ok: false,
      error: "invalid",
    });
    expect(parseMarkdownFrontmatter("---\ntype: Topic")).toMatchObject({
      ok: true,
      data: { type: "Topic" },
      body: "",
    });
    expect(parseMarkdownFrontmatter("---\ntype: Topic\n---- extra\nbody")).toMatchObject({
      ok: true,
      body: "- extra\nbody",
    });
    expect(parseMarkdownFrontmatter("---\n42\n")).toMatchObject({ ok: true, data: {} });
    expect(parseMarkdownFrontmatter("---\r\ntype: Topic\r\n---\r\n# Body\r\n")).toMatchObject({
      ok: true,
      data: { type: "Topic" },
      body: "# Body\r\n",
    });
    expect(
      parseMarkdownFrontmatter("---\nenabled: true\nlegacy: yes\nstamp: 2024-01-01\n---\n# Body\n"),
    ).toMatchObject({
      ok: true,
      data: { enabled: true, legacy: "yes", stamp: "2024-01-01" },
      body: "# Body\n",
    });

    const md =
      '---\ntype: Topic\ntitle: Example\ndescription: Test page\ntags: [okf]\ntimestamp: "2026-06-15T12:00:00Z"\n---\n# Body\n';
    expect(
      okfDocumentView({
        absolutePath: "/workspace/wiki/topics/example.md",
        workspacePath: "wiki/topics/example.md",
        bundlePath: "topics/example.md",
        conceptId: "topics/example",
        isReserved: false,
        markdown: md,
        frontmatter: parseMarkdownFrontmatter(md),
      }),
    ).toMatchObject({
      title: "Example",
      type: "Topic",
      description: "Test page",
      tags: ["okf"],
      timestamp: "2026-06-15T12:00:00Z",
      body: "# Body\n",
      frontmatterOk: true,
    });

    expect(conceptIdFromPath("topics/llm-wiki.md")).toBe("topics/llm-wiki");
    expect(conceptIdFromPath("wiki/references/source.md")).toBe("references/source");
    expect(
      parseBareReferenceTargets(
        "See /references/source.md\nand wiki/references/other.md\nskip topics/not-reference.md\nthen references/local.md\n",
      ),
    ).toEqual([
      { target: "/references/source.md", line: 1 },
      { target: "wiki/references/other.md", line: 2 },
      { target: "references/local.md", line: 4 },
    ]);
  });

  it("scans non-reserved concepts and excludes display fallback titles from concept metadata", async () => {
    const config = await loadWorkspaceConfig(validWorkspaceFixture);
    const scanned = await scanConcepts(validWorkspaceFixture, config);
    expect(scanned.files.map((f) => f.bundlePath)).toEqual([
      "index.md",
      "references/index.md",
      "references/karpathy-llm-wiki.md",
      "topics/llm-wiki.md",
    ]);
    expect(scanned.concepts.map((c) => c.id)).toEqual([
      "references/karpathy-llm-wiki",
      "topics/llm-wiki",
    ]);

    const ws = await copyValidWorkspace();
    await writeWsFile(ws, "wiki/topics/heading-only.md", "---\ntype: Topic\n---\n# Heading Only\n");
    const nextScan = await scanConcepts(ws, await loadWorkspaceConfig(ws));
    const headingOnly = nextScan.concepts.find((c) => c.id === "topics/heading-only");
    expect(headingOnly).toMatchObject({ type: "Topic", tags: [], body: "# Heading Only\n" });
    expect(headingOnly?.title).toBeUndefined();
  });
});
