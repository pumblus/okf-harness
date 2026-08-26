import { parse as parseYaml } from "yaml";

export type MarkdownFrontmatter =
  | {
      ok: true;
      hasFrontmatter: true;
      data: Record<string, unknown>;
      body: string;
    }
  | {
      ok: false;
      hasFrontmatter: false;
      error: "missing";
      message: string;
    }
  | {
      ok: false;
      hasFrontmatter: true;
      error: "invalid";
      message: string;
    };

// A closing fence is any line starting with `---`, and whatever follows it on
// that line belongs to the body. An unterminated fence parses the remainder as
// the block with an empty body.
const closingFence = /^---/m;

export function parseMarkdownFrontmatter(markdown: string): MarkdownFrontmatter {
  if (!markdown.startsWith("---\n") && !markdown.startsWith("---\r\n")) {
    return {
      ok: false,
      hasFrontmatter: false,
      error: "missing",
      message: "Markdown file is missing YAML frontmatter.",
    };
  }

  const afterOpen = markdown.indexOf("\n") + 1;
  const close = closingFence.exec(markdown.slice(afterOpen));
  const block =
    close === null ? markdown.slice(afterOpen) : markdown.slice(afterOpen, afterOpen + close.index);
  const body =
    close === null
      ? ""
      : markdown.slice(afterOpen + close.index + close[0].length).replace(/^\r?\n/, "");

  try {
    const data = parseYaml(block) as unknown;
    return {
      ok: true,
      hasFrontmatter: true,
      data: typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {},
      body,
    };
  } catch (error) {
    return {
      ok: false,
      hasFrontmatter: true,
      error: "invalid",
      message: error instanceof Error ? error.message : "Invalid YAML frontmatter.",
    };
  }
}
