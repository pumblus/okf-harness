import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { bootstrapAgentProfiles, renderBootstrapAgent, renderPortableAgent } from "../src/index.js";

const repoRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const agentPluginRoot = "plugins/agent-plugins/okf-harness";
const schemaPath = "vendor/agent-plugins/1.0.0/plugin.schema.json";
const schemaUrl = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

const readJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(p, "utf8")) as T;
const readRepoJson = <T>(rel: string) => readJson<T>(path.join(repoRoot, rel));

async function readRepoFiles(relRoot: string): Promise<Array<{ path: string; contents: string }>> {
  const root = path.join(repoRoot, relRoot);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => ({
        path: path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"),
        contents: await readFile(path.join(e.parentPath, e.name), "utf8"),
      })),
  );
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

describe("native marketplace plugins", () => {
  it("publishes Claude Code and Codex marketplaces and conforming Agent Plugin artifacts", async () => {
    const { version } = await readJson<{ version: string }>(pkgPath);
    const claudeMp = await readRepoJson<Record<string, unknown>>(".claude-plugin/marketplace.json");
    const codexMp = await readRepoJson<Record<string, unknown>>(".agents/plugins/marketplace.json");

    expect(claudeMp).toMatchObject({
      name: "okf-harness",
      version,
      plugins: [{ name: "okf-harness", source: "./plugins/claude/okf-harness", version }],
    });
    expect(JSON.stringify(claudeMp)).not.toMatch(/okf-harness-bootstrap|Requires okfh/);
    expect(codexMp).toMatchObject({
      name: "okf-harness",
      plugins: [
        {
          name: "okf-harness",
          source: { source: "local", path: "./plugins/agent-plugins/okf-harness" },
        },
      ],
    });

    // Claude Code plugin directory
    const claudeManifest = await readRepoJson<Record<string, unknown>>(
      "plugins/claude/okf-harness/.claude-plugin/plugin.json",
    );
    expect(claudeManifest).toMatchObject({ name: "okf-harness", version, skills: "./skills/" });
    const claudeActual = await readRepoFiles("plugins/claude/okf-harness");
    const claudeExpected = renderBootstrapAgent({ agent: "claude", version }).files.sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    expect(claudeActual.filter((f) => f.path.startsWith("skills/"))).toEqual(claudeExpected);

    // Standards-conforming Agent Plugin directory
    const manifest = await readRepoJson<{
      $schema: string;
      name: string;
      version: string;
      license: string;
      keywords: string[];
      extensions: Record<string, unknown>;
    }>(path.join(agentPluginRoot, "plugin.json"));
    const schema = await readRepoJson<AnySchema>(schemaPath);
    const validate = new Ajv2020({ strict: true }).compile(schema);
    expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
    expect(manifest).toMatchObject({
      $schema: schemaUrl,
      name: "okf-harness",
      version,
      license: "Apache-2.0",
    });
    expect(manifest).not.toHaveProperty("skills");
    expect(manifest.keywords).not.toContain("codex");
    expect(Object.keys(manifest.extensions)).toEqual(["com.openai"]);

    const expectedPortable = renderPortableAgent({ version }).files.sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    const actualPortable = await readRepoFiles(agentPluginRoot);
    expect(actualPortable.filter((f) => f.path.startsWith("skills/"))).toEqual(expectedPortable);

    const skill =
      actualPortable.find((f) => f.path === "skills/okf-harness/SKILL.md")?.contents ?? "";
    const setup = actualPortable.find((f) => f.path.endsWith("/setup.md"))?.contents ?? "";
    const repair = actualPortable.find((f) => f.path.endsWith("/repair.md"))?.contents ?? "";
    expect(skill).toContain('okf-harness-distribution: "portable"');
    expect(skill).not.toContain("okf-harness-agent");
    const desc = skill.match(/^description: (.+)$/m)?.[1] ?? "";
    expect(desc.slice(desc.indexOf("Use when"))).toBe(
      bootstrapAgentProfiles.codex.description.slice(
        bootstrapAgentProfiles.codex.description.indexOf("Use when"),
      ),
    );
    expect(setup).toContain("Set the agent target from **self-report** alone");
    expect(setup).toContain("Any other client: `--agents none`");
    expect(repair).toContain("agent install <agent-target> --json");

    const pluginDirs = (await readdir(path.join(repoRoot, "plugins")))
      .filter((e) => !e.startsWith("."))
      .sort();
    expect(pluginDirs).toEqual(["agent-plugins", "claude"]);
  });
});
