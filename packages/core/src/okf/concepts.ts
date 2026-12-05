import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import type { WorkspaceConfig } from "../config/index.js";
import {
  safeResolveWorkspacePath,
  toPosixPath,
  toPosixRelativePath,
  type WorkspacePathResolution,
} from "../paths/index.js";
import { analyzeOkfFile } from "./document.js";
import { type MarkdownFrontmatter, parseMarkdownFrontmatter } from "./frontmatter.js";

const RESERVED_OKF_FILENAMES = new Set(["index.md", "log.md"]);
const RACY_NS = 25_000_000n;
const fatalUtf8 = new TextDecoder("utf-8", { fatal: true });
const lenientUtf8 = new TextDecoder("utf-8");

export const SCAN_FAILED = "SCAN_FAILED" as const;

export class ConceptScanError extends Error {
  readonly code = SCAN_FAILED;
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ConceptScanError";
  }
}

export type OkfMarkdownFile = {
  absolutePath: string;
  workspacePath: string;
  bundlePath: string;
  conceptId: string;
  isReserved: boolean;
  markdown: string;
  frontmatter: MarkdownFrontmatter;
  validUtf8?: boolean;
};

export type OkfConcept = {
  id: string;
  absolutePath: string;
  workspacePath: string;
  bundlePath: string;
  type: string;
  title?: string;
  description?: string;
  tags: string[];
  timestamp?: string;
  frontmatter: Record<string, unknown>;
  body: string;
};

export type ConceptScanResult = {
  workspaceRoot: string;
  wikiRoot: string;
  files: OkfMarkdownFile[];
  concepts: OkfConcept[];
};

type CachedScanEntry = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  workspaceRoot: string;
  wikiRoot: string;
  file: OkfMarkdownFile;
  concept: OkfConcept | undefined;
};

const fileScanCache = new Map<string, CachedScanEntry>();

export async function scanConcepts(
  workspaceRoot: string,
  config: { okf: Pick<WorkspaceConfig["okf"], "bundle_root"> },
): Promise<ConceptScanResult> {
  let wikiRoot: WorkspacePathResolution;
  let items: Array<{ file: OkfMarkdownFile; concept: OkfConcept | undefined }>;

  try {
    wikiRoot = await safeResolveWorkspacePath(workspaceRoot, config.okf.bundle_root);
    const dirEntries = await readdir(wikiRoot.absolutePath, {
      recursive: true,
      withFileTypes: true,
    });
    const mdPaths: string[] = [];
    for (const entry of dirEntries) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        mdPaths.push(path.join(entry.parentPath, entry.name));
      }
    }
    mdPaths.sort((a, b) => a.localeCompare(b));
    const nowNs = BigInt(Date.now()) * 1_000_000n;

    items = await Promise.all(
      mdPaths.map(async (absolutePath) => {
        const st = await stat(absolutePath, { bigint: true });
        const cached = fileScanCache.get(absolutePath);
        if (
          cached !== undefined &&
          cached.workspaceRoot === wikiRoot.workspaceRoot &&
          cached.wikiRoot === wikiRoot.absolutePath &&
          cached.dev === st.dev &&
          cached.ino === st.ino &&
          cached.size === st.size &&
          cached.mtimeNs === st.mtimeNs &&
          cached.ctimeNs === st.ctimeNs &&
          nowNs - st.mtimeNs > RACY_NS &&
          nowNs - st.ctimeNs > RACY_NS
        ) {
          return { file: cached.file, concept: cached.concept };
        }

        const bytes = await readFile(absolutePath);
        let markdown: string;
        let validUtf8 = true;
        try {
          markdown = fatalUtf8.decode(bytes);
        } catch {
          validUtf8 = false;
          markdown = lenientUtf8.decode(bytes);
        }

        const bundlePath = toPosixRelativePath(wikiRoot.absolutePath, absolutePath);
        const workspacePath = toPosixRelativePath(wikiRoot.workspaceRoot, absolutePath);
        const conceptId = bundlePath.slice(0, -3);
        const isReserved = RESERVED_OKF_FILENAMES.has(path.posix.basename(bundlePath));
        const frontmatter = parseMarkdownFrontmatter(markdown);
        const file: OkfMarkdownFile = {
          absolutePath,
          workspacePath,
          bundlePath,
          conceptId,
          isReserved,
          markdown,
          frontmatter,
          validUtf8,
        };
        const analyzed = analyzeOkfFile(file);
        let concept: OkfConcept | undefined;
        if (!isReserved && frontmatter.ok && analyzed.view.type !== undefined) {
          concept = {
            id: conceptId,
            absolutePath,
            workspacePath,
            bundlePath,
            type: analyzed.view.type,
            tags: analyzed.view.tags,
            frontmatter: frontmatter.data,
            body: analyzed.view.body,
          };
          const rawTitle = frontmatter.data.title;
          if (typeof rawTitle === "string" && rawTitle.trim().length > 0) concept.title = rawTitle;
          if (analyzed.view.description !== undefined)
            concept.description = analyzed.view.description;
          if (analyzed.view.timestamp !== undefined) concept.timestamp = analyzed.view.timestamp;
        }

        if (fileScanCache.size > 8192) fileScanCache.clear();
        fileScanCache.set(absolutePath, {
          dev: st.dev,
          ino: st.ino,
          size: st.size,
          mtimeNs: st.mtimeNs,
          ctimeNs: st.ctimeNs,
          workspaceRoot: wikiRoot.workspaceRoot,
          wikiRoot: wikiRoot.absolutePath,
          file,
          concept,
        });
        return { file, concept };
      }),
    );
  } catch (error) {
    throw new ConceptScanError(
      error instanceof Error ? error.message : "Could not scan OKF wiki.",
      { wikiRoot: config.okf.bundle_root },
    );
  }

  return {
    workspaceRoot: wikiRoot.workspaceRoot,
    wikiRoot: wikiRoot.absolutePath,
    files: items.map((i) => i.file).sort((a, b) => a.bundlePath.localeCompare(b.bundlePath)),
    concepts: items
      .flatMap((i) => (i.concept === undefined ? [] : [i.concept]))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

export function conceptIdFromPath(markdownPath: string): string {
  const normalized = toPosixPath(markdownPath);
  if (!normalized.endsWith(".md")) {
    throw new Error(`Concept path must end with .md: ${markdownPath}`);
  }
  const withoutWiki = normalized.startsWith("wiki/") ? normalized.slice(5) : normalized;
  return withoutWiki.slice(0, -3);
}
