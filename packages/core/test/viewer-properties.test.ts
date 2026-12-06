import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildWorkspaceGraph, renderGraphHtml, type ViewerPayload } from "../src/index.js";
import { copyValidWorkspace, writeWsFile } from "./helpers.js";

function extractScriptParts(html: string): {
  shellWithoutData: string;
  rawDataJson: string;
  scriptBody: string;
  payload: ViewerPayload;
} {
  const openMatches = [...html.matchAll(/<script>/g)];
  const closeMatches = [...html.matchAll(/<\/script>/g)];
  expect(openMatches).toHaveLength(1);
  expect(closeMatches).toHaveLength(1);
  const start = (openMatches[0]?.index ?? 0) + "<script>".length;
  const end = closeMatches[0]?.index ?? 0;
  const scriptBody = html.slice(start, end);
  const match = /const DATA=(\{[\s\S]*?\});\n/.exec(scriptBody);
  expect(match?.[1]).toBeTruthy();
  const rawDataJson = match?.[1] as string;
  const shellWithoutData = html.replace(rawDataJson, "{}");
  return {
    shellWithoutData,
    rawDataJson,
    scriptBody,
    payload: JSON.parse(rawDataJson) as ViewerPayload,
  };
}

function loadMarkdownSandbox(html: string): {
  renderMarkdown: (md: string, doc: ViewerPayload["docs"][number]) => string;
  isSafeExternalUrl: (raw: string) => string | null;
} {
  const { scriptBody } = extractScriptParts(html);
  const stopIdx = scriptBody.indexOf("function renderHeader()");
  expect(stopIdx).toBeGreaterThan(0);
  const purePrefix = scriptBody.slice(0, stopIdx);
  const context = vm.createContext({ URL });
  vm.runInContext(
    `${purePrefix}\nthis.__exports = { renderMarkdown, isSafeExternalUrl };`,
    context,
  );
  return context.__exports as {
    renderMarkdown: (md: string, doc: ViewerPayload["docs"][number]) => string;
    isSafeExternalUrl: (raw: string) => string | null;
  };
}

const xssFragmentArb = fc.constantFrom(
  "</script><script>alert(1)</script>",
  "<!-- </script> -->",
  "<img src=x onerror=alert(1)>",
  "<svg onload=alert(1)>",
  "javascript:alert(1)",
  "JAVASCRIPT:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "\u2028alert(1)\u2029",
  '"><iframe src="javascript:alert(1)"></iframe>',
  "' onclick='alert(1)",
  "&lt;script&gt;<script>",
);

const xssStringArb = fc
  .tuple(fc.string({ maxLength: 24 }), xssFragmentArb, fc.string({ maxLength: 24 }))
  .map(([a, x, b]) => `${a}${x}${b}`);

const pathSegArb = fc.stringMatching(/^[a-zA-Z0-9_-]{2,12}$/);
const posixAbsPathArb = fc
  .tuple(
    fc.constantFrom("Users", "home", "private", "tmp", "var"),
    pathSegArb,
    pathSegArb,
    fc.constantFrom("notes.md", "paper.pdf", "clip.txt"),
  )
  .map(([root, user, dir, file]) => `/${root}/${user}/${dir}/${file}`);

const windowsAbsPathArb = fc
  .tuple(
    fc.constantFrom("C", "D", "E"),
    pathSegArb,
    pathSegArb,
    fc.constantFrom("notes.md", "report.pdf", "draft.txt"),
  )
  .map(([drive, user, dir, file]) => `${drive}:\\Users\\${user}\\${dir}\\${file}`);

describe("offline wiki viewer security & isolation properties", () => {
  it("[ADR-0056 XSS] strictly escapes arbitrary XSS payloads in embedded script JSON and markdown rendering", () => {
    fc.assert(
      fc.property(
        xssStringArb,
        xssStringArb,
        xssStringArb,
        xssStringArb,
        xssStringArb,
        xssStringArb,
        (wsName, docTitle, tag, bodyMd, srcTitle, rawFile) => {
          const payload: ViewerPayload = {
            workspace: {
              name: wsName,
              generatedAt: "2026-12-06T00:00:00.000Z",
              healthStatus: "healthy",
              healthLabel: "健康",
              healthSummary: "格式检查与资料核对通过。",
              verifiedSourceCount: 1,
              registeredSourceCount: 1,
              conceptCount: 1,
              currencyUpToDate: true,
              revisionNotices: [],
              actionItems: [],
            },
            docs: [
              {
                id: "topics/xss",
                title: docTitle,
                type: "Topic",
                tags: [tag],
                path: "wiki/topics/xss.md",
                bodyMarkdown: `${bodyMd}\n\n[evil](javascript:alert(1))\n[data](data:text/html,<script>alert(1)</script>)\n[vb](vbscript:msgbox(1))`,
                sourceIds: ["src_20261206_0001"],
                outgoing: [],
                backlinks: [],
              },
            ],
            sources: [
              {
                id: "src_20261206_0001",
                title: srcTitle,
                kind: "file",
                originalFilename: rawFile,
                sourceUrl: "javascript:alert(1)",
                registeredAt: "2026-12-06T00:00:00.000Z",
              },
            ],
            graph: {
              nodes: [
                {
                  id: "topics/xss",
                  path: "wiki/topics/xss.md",
                  title: docTitle,
                  type: "Topic",
                  tags: [tag],
                },
              ],
              edges: [],
              issues: [],
              missingTargets: [],
            },
          };

          const html = renderGraphHtml(payload);
          const { rawDataJson, scriptBody, payload: parsed } = extractScriptParts(html);

          expect(rawDataJson).not.toMatch(/[<>&\u2028\u2029]/);
          expect(html.toLowerCase()).not.toContain("</script><script>");
          expect(() => new Function(scriptBody)).not.toThrow();
          expect(parsed.workspace.name).toBe(wsName);
          expect(parsed.docs[0]?.title).toBe(docTitle);

          const { renderMarkdown, isSafeExternalUrl } = loadMarkdownSandbox(html);
          const rendered = renderMarkdown(
            parsed.docs[0]?.bodyMarkdown ?? "",
            parsed.docs[0] as ViewerPayload["docs"][number],
          );
          const lowerRendered = rendered.toLowerCase();
          expect(lowerRendered).not.toContain("<script");
          expect(lowerRendered).not.toContain("<img");
          expect(lowerRendered).not.toContain("<svg");
          expect(lowerRendered).not.toContain("<iframe");
          expect(lowerRendered).not.toMatch(
            /href\s*=\s*["']\s*(?:javascript|data|vbscript|file):/i,
          );
          expect(isSafeExternalUrl("javascript:alert(1)")).toBeNull();
          expect(isSafeExternalUrl("data:text/html,hi")).toBeNull();
          expect(isSafeExternalUrl("vbscript:msgbox(1)")).toBeNull();
          expect(isSafeExternalUrl("file:///etc/passwd")).toBeNull();
          expect(isSafeExternalUrl("https://example.com/ok")).toBe("https://example.com/ok");
        },
      ),
      { numRuns: 35 },
    );
  });

  it("[ADR-0056 E2E XSS] escapes XSS payloads flowing from workspace config, markdown docs, and manifest into graph.html", async () => {
    await fc.assert(
      fc.asyncProperty(xssFragmentArb, xssFragmentArb, async (payloadA, payloadB) => {
        const ws = await copyValidWorkspace();
        const cfgPath = path.join(ws, "okfh.config.yaml");
        const cfg = await readFile(cfgPath, "utf8");
        await writeWsFile(
          ws,
          "okfh.config.yaml",
          cfg.replace("name: AI Research", `name: ${JSON.stringify(`WS ${payloadA}`)}`),
        );
        await writeWsFile(
          ws,
          "wiki/topics/llm-wiki.md",
          `---\ntype: Topic\ntitle: ${JSON.stringify(`Title ${payloadB}`)}\ntags:\n  - ${JSON.stringify(payloadA)}\n---\n# Body\n\n${payloadA}\n\n[x](javascript:alert(1))\n`,
        );
        const mfLine = JSON.stringify({
          id: "src_20260615_0001",
          kind: "file",
          original: "karpathy-llm-wiki.md",
          path: "raw/sources/2026/06/karpathy-llm-wiki.md",
          sha256: "09ff0b6de0a595bec1b6b28686f23ee399853cbe05cf46a8818d2e9b1df59626",
          added_at: "2026-06-15T12:00:00.000Z",
          mime: "text/markdown",
          title: `Src ${payloadB}`,
        });
        await writeWsFile(ws, ".okfh/manifest.jsonl", `${mfLine}\n`);

        const graph = await buildWorkspaceGraph({ workspaceRoot: ws });
        const html = await readFile(graph.report.htmlPath, "utf8");
        const { rawDataJson, scriptBody, payload } = extractScriptParts(html);
        expect(rawDataJson).not.toMatch(/[<>&\u2028\u2029]/);
        expect(() => new Function(scriptBody)).not.toThrow();
        expect(payload.workspace.name).toContain("WS ");
      }),
      { numRuns: 10 },
    );
  });

  it("[ADR-0004] never leaks workspace root, temp paths, or POSIX/Windows absolute paths into graph.html", async () => {
    await fc.assert(
      fc.asyncProperty(posixAbsPathArb, windowsAbsPathArb, async (posixPath, winPath) => {
        const ws = await copyValidWorkspace();
        const manifestLine = JSON.stringify({
          id: "src_20260615_0001",
          kind: "file",
          original: winPath,
          path: "raw/sources/2026/06/karpathy-llm-wiki.md",
          sha256: "09ff0b6de0a595bec1b6b28686f23ee399853cbe05cf46a8818d2e9b1df59626",
          added_at: "2026-06-15T12:00:00.000Z",
          mime: "text/markdown",
          title: posixPath,
        });
        await writeWsFile(ws, ".okfh/manifest.jsonl", `${manifestLine}\n`);
        await writeWsFile(
          ws,
          "wiki/topics/llm-wiki.md",
          [
            "---",
            "type: Topic",
            `title: "Topic ${posixPath}"`,
            "tags: [okf]",
            "---",
            "# Overview",
            "",
            `See [missing](${posixPath}), \`${posixPath}\`, \`${winPath}\`, file://localhost${posixPath}, \\\\fileserver\\share\\${path.posix.basename(posixPath)}, and [Docs](https://example.com/docs) [\`okfh\`](https://example.com/cli).`,
            "",
            "| Kind | Value |",
            "| --- | --- |",
            `| posix |${posixPath}|`,
            `| win |${winPath}|`,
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

        const graph = await buildWorkspaceGraph({ workspaceRoot: ws });
        const html = await readFile(graph.report.htmlPath, "utf8");
        const { payload } = extractScriptParts(html);

        expect(html).not.toContain(ws);
        expect(html).not.toContain(path.resolve(ws));
        expect(html).not.toContain(tmpdir());
        expect(html).not.toContain(posixPath);
        expect(html).not.toContain(winPath);
        expect(html).not.toContain(winPath.replaceAll("\\", "\\\\"));
        expect(html).not.toContain(winPath.replaceAll("\\", "/"));
        expect(html).not.toContain("file://localhost");
        expect(html).not.toContain("fileserver");
        expect(html).not.toMatch(
          /\/(?:Users|home|private|tmp|var)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+/,
        );
        expect(html).not.toMatch(/[A-Za-z]:\\{1,2}Users\\{1,2}/);

        const topic = payload.docs.find(
          (d) => d.id === "topics/llm-wiki",
        ) as ViewerPayload["docs"][number];
        expect(topic.bodyMarkdown).toContain("[Docs](https://example.com/docs)");
        expect(topic.bodyMarkdown).toContain("const re = /\\\\d+/;");
        const { renderMarkdown } = loadMarkdownSandbox(html);
        const rendered = renderMarkdown(topic.bodyMarkdown, topic);
        expect(rendered).toContain('href="https://example.com/docs"');
        expect(rendered).toContain('href="https://example.com/cli"');
        expect(rendered).toContain("<code>okfh</code>");
        expect(rendered).toContain("const re = /\\\\d+/;");
        expect(rendered).not.toContain("\u0000");

        for (const doc of payload.docs) {
          expect(doc.path.startsWith("/")).toBe(false);
          expect(doc.path).not.toContain("\\");
          expect(doc.path).not.toMatch(/^[A-Za-z]:/);
        }
        for (const src of payload.sources) {
          if (src.originalFilename !== undefined) {
            expect(src.originalFilename).not.toContain("/");
            expect(src.originalFilename).not.toContain("\\");
            expect(src.originalFilename).not.toContain(":");
            expect(src.originalFilename).not.toContain("..");
          }
        }
      }),
      { numRuns: 12 },
    );
  });

  it("[ADR-0056 Offline] embeds zero external asset URLs, scripts, stylesheets, or network calls in HTML shell", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 40 }),
        fc.array(fc.string({ minLength: 1, maxLength: 30 }), { maxLength: 4 }),
        (title, tags) => {
          const html = renderGraphHtml({
            workspace: {
              name: title,
              generatedAt: "2026-12-06T00:00:00.000Z",
              healthStatus: "healthy",
              healthLabel: "健康",
              healthSummary: "格式检查与资料核对通过。",
              verifiedSourceCount: 0,
              registeredSourceCount: 0,
              conceptCount: 1,
              currencyUpToDate: true,
              revisionNotices: [],
              actionItems: [],
            },
            docs: [
              {
                id: "topics/sample",
                title,
                type: "Topic",
                tags,
                path: "wiki/topics/sample.md",
                bodyMarkdown: "# Hello\n\nOffline content.",
                sourceIds: [],
                outgoing: [],
                backlinks: [],
              },
            ],
            sources: [],
            graph: {
              nodes: [
                { id: "topics/sample", path: "wiki/topics/sample.md", title, type: "Topic", tags },
              ],
              edges: [],
              issues: [],
              missingTargets: [],
            },
          });

          const { shellWithoutData, scriptBody } = extractScriptParts(html);
          expect(shellWithoutData).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
          expect(shellWithoutData).not.toMatch(/<link\b[^>]*\bhref\s*=/i);
          expect(shellWithoutData).not.toMatch(/@import\b/i);
          expect(shellWithoutData).not.toMatch(/\bfetch\s*\(/i);
          expect(shellWithoutData).not.toMatch(/\bXMLHttpRequest\b/i);
          expect(shellWithoutData).not.toMatch(/\bsendBeacon\b/i);
          expect(shellWithoutData).not.toContain("https://");
          expect(() => new Function(scriptBody)).not.toThrow();
        },
      ),
      { numRuns: 20 },
    );
  });
});
