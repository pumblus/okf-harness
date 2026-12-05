import { copyFile, mkdir, readFile, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = "okf-harness";
const LEGACY = "okf-harness-bootstrap";
const MARKER = '  okf-harness-managed: "true"';

export default async function OkfHarnessPlugin() {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cfgDir =
    process.env.OPENCODE_CONFIG_DIR ||
    (process.env.XDG_CONFIG_HOME
      ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
      : path.join(homedir(), ".config", "opencode"));
  const source = path.resolve(pkgRoot, "skills", SKILL, "SKILL.md");
  const targetDir = path.join(cfgDir, "skills", SKILL);
  const target = path.join(targetDir, "SKILL.md");
  const sourceContents = await readFile(source, "utf8");

  if ((await ownership(target)) === "user-owned") return {};
  await mkdir(targetDir, { recursive: true });
  await copyFile(source, target);
  if ((await readFile(target, "utf8")) !== sourceContents) {
    throw new Error(`Failed to verify synced ${SKILL} skill contents.`);
  }
  const legacyDir = path.join(cfgDir, "skills", LEGACY);
  const legacySkill = path.join(legacyDir, "SKILL.md");
  if ((await ownership(legacySkill)) === "managed") {
    await rm(legacySkill, { force: true });
    await rmdir(legacyDir).catch((e: { code?: string }) => {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTEMPTY" && e?.code !== "EEXIST") throw e;
    });
  }
  return {};
}

async function ownership(target: string): Promise<"managed" | "user-owned" | "missing"> {
  try {
    const s = await readFile(target, "utf8");
    const end = s.startsWith("---\n") ? s.indexOf("\n---", 4) : -1;
    return end !== -1 && s.slice(4, end).split("\n").includes(MARKER) ? "managed" : "user-owned";
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT") return "missing";
    throw error;
  }
}
