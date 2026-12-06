import { constants, readFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  AgentAdapter,
  AgentInstallTarget,
  BootstrapAgent,
  BootstrapDistribution,
} from "./profiles.js";
import * as prof from "./profiles.js";

export * from "./profiles.js";

export const packageInfo = { name: "@okf-harness/agent-pack", role: "agent-pack" } as const;
export type PackageInfo = typeof packageInfo;
export const supportedBootstrapAgents: BootstrapAgent[] = [...prof.bootstrapAgents];

export type RenderedAgentFile = { path: string; contents: string };
export type RenderAgentAdapterOptions = { adapter: AgentAdapter; version?: string };
export type ManagedBlockAction = "created" | "inserted" | "replaced" | "unchanged";
export type ManagedBlockResult = { path: string; action: ManagedBlockAction };
export type AgentInstallConflict = { path: string; reason: string };
export type InstallAgentAdaptersOptions = {
  workspaceRoot: string;
  adapter: AgentInstallTarget;
  dryRun?: boolean;
  force?: boolean;
};
export type RenderBootstrapAgentOptions = { agent: BootstrapAgent; version?: string };
export type RenderBootstrapDistributionOptions = {
  distribution: BootstrapDistribution;
  version?: string;
};
export type BootstrapStatusState =
  | "missing"
  | "installed"
  | "version-drifted"
  | "unmanaged-conflict"
  | "unwritable-target";
export type BootstrapVersionDrift = "older" | "newer" | "unknown";
export type BootstrapAgentOptions = { agent: BootstrapAgent; env?: NodeJS.ProcessEnv };
export type BootstrapLifecycleOptions = BootstrapAgentOptions & { dryRun?: boolean };
export type BootstrapAgentDetection = Awaited<ReturnType<typeof detectBootstrapAgent>>;
export type RenderedAgentAdapter = ReturnType<typeof renderAgentAdapter>;
export type RenderedBootstrapDistribution = ReturnType<typeof renderPortableAgent>;
export type InstallAgentAdaptersResult = Awaited<ReturnType<typeof installAgentAdapters>>;
export type BootstrapLifecycleResult = Awaited<ReturnType<typeof installBootstrapAgent>>;
export type BootstrapStatus = {
  agent: BootstrapAgent;
  skillName: string;
  targetDirectory: string;
  skillDirectory: string;
  skillPath: string;
  state: BootstrapStatusState;
  expectedVersion: string;
  managed: boolean;
  detection: BootstrapAgentDetection;
  next: string[];
  actualVersion?: string;
  entrypoint?: string;
  versionDrift?: BootstrapVersionDrift;
  reason?: string;
  conflictPath?: string;
  blockedPath?: string;
};

const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};
const packageVersion = pkgJson.version;
const managedBlockStart = "<!-- OKF Harness: start -->";
const managedBlockEnd = "<!-- OKF Harness: end -->";
const templateCache = new Map<string, string>();
const cachedTemplate = (rel: string): string => {
  let txt = templateCache.get(rel);
  if (txt === undefined) {
    txt = readFileSync(new URL(rel, import.meta.url), "utf8");
    templateCache.set(rel, txt);
  }
  return txt;
};

export function renderAgentAdapter(options: RenderAgentAdapterOptions) {
  const version = options.version ?? packageVersion;
  const p = prof.adapterProfiles[options.adapter];
  const rootContents = `# OKF Harness workspace\n\n${managedBlockStart}\nThis repository is an OKF Harness workspace.\n\n${p.routeLabel}\n\n- \`${p.routePrefix}okf-harness\` for setup, check, ingest, answer, and graph workflows.\n\nRules:\n\n- \`raw/sources/\` is immutable. Never edit source files.\n- \`wiki/\` is the OKF bundle and may be edited by the agent.\n- Use \`okfh --json\` through the local shell for deterministic harness operations.\n- Desktop App and TUI sessions use the same local shell command workflow.\n- If \`okfh\` or shell access fails, run \`okfh doctor --json\` when possible and report the failed checks.\n- Run \`okfh check --workspace <workspace> --json\` after modifying wiki files.\n- Review changed files before final response after any file changes.\n${managedBlockEnd}\n`;
  const skillContents = `---\nname: ${prof.skillName}\ndescription: ${prof.skillDescription}\nlicense: Apache-2.0\ncompatibility: Designed for Claude Code and Codex with local shell command access. Requires the okfh CLI.\nmetadata:\n  okf-harness-version: "${version}"\n  okf-harness-managed: "true"\n  okf-harness-entrypoint: "workspace"\n---\n\n${cachedTemplate("../templates/okf-harness/SKILL.md")}`;
  return {
    adapter: options.adapter,
    files: [
      { path: p.rootGuidancePath, contents: rootContents },
      { path: `${p.skillRoot}/${prof.skillName}/SKILL.md`, contents: skillContents },
      ...prof.referenceTemplatePaths.map((tp) => ({
        path: `${p.skillRoot}/${prof.skillName}/references/${tp}`,
        contents: cachedTemplate(`../templates/okf-harness/references/${tp}`),
      })),
    ] as RenderedAgentFile[],
    rootGuidancePath: p.rootGuidancePath,
    skillRoot: p.skillRoot,
    managedBlockStart,
    managedBlockEnd,
  };
}

export const renderBootstrapAgent = (o: RenderBootstrapAgentOptions) =>
  renderHostDist(o.agent, o.version);
export const renderPortableAgent = (o: { version?: string } = {}) =>
  renderHostDist("portable", o.version);

function renderHostDist(distribution: BootstrapDistribution, version = packageVersion) {
  const p = prof.bootstrapDistributionProfile(distribution);
  const vars: Record<string, string> = { runtimeVersion: version, ...p };
  const fill = (rel: string) => {
    let out = cachedTemplate(`../templates/okf-harness-bootstrap/${rel}`);
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{{${k}}}`, v);
    return out;
  };
  const distMeta =
    distribution === "portable"
      ? `  okf-harness-distribution: "portable"`
      : `  okf-harness-agent: "${distribution}"`;
  return {
    distribution,
    files: [
      {
        path: `skills/${prof.skillName}/SKILL.md`,
        contents: `---\nname: ${prof.skillName}\ndescription: ${p.description}\nlicense: Apache-2.0\ncompatibility: ${p.compatibility}\nmetadata:\n  okf-harness-version: "${version}"\n  okf-harness-managed: "true"\n  okf-harness-entrypoint: "host"\n${distMeta}\n---\n\n${fill("SKILL.md")}`,
      },
      ...prof.bootstrapReferenceTemplatePaths.map((tp) => ({
        path: `skills/${prof.skillName}/references/${tp}`,
        contents: fill(`references/${tp}`),
      })),
    ] as RenderedAgentFile[],
  };
}

export async function detectBootstrapAgent(options: BootstrapAgentOptions) {
  const env = options.env ?? process.env;
  const p = prof.bootstrapAgentProfiles[options.agent];
  const stateDir = resolveDir(env, p.stateDirectoryEnv, p.stateDirectory);
  const [execPath, stateDetected] = await Promise.all([
    prof.findExecutable(p.command, env),
    isDir(stateDir),
  ]);
  return {
    agent: options.agent,
    label: p.label,
    detected: execPath !== undefined || stateDetected,
    executable: {
      command: p.command,
      detected: execPath !== undefined,
      ...(execPath === undefined ? {} : { path: execPath }),
    },
    userStateDirectory: { path: stateDir, detected: stateDetected },
  };
}

const mkInstallRes = (adapter: AgentInstallTarget, dryRun: boolean) => ({
  adapter,
  dryRun,
  writtenFiles: [] as string[],
  plannedFiles: [] as string[],
  replacedFiles: [] as string[],
  removedFiles: [] as string[],
  backupDirectories: [] as string[],
  skippedFiles: [] as string[],
  conflicts: [] as AgentInstallConflict[],
  managedBlocks: [] as ManagedBlockResult[],
});

export async function installAgentAdapters(options: InstallAgentAdaptersOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const plan = mkInstallRes(options.adapter, dryRun);
  await runAdapterPlan(workspaceRoot, options.adapter, true, force, plan);
  if (dryRun || plan.conflicts.length > 0) return plan;
  const res = mkInstallRes(options.adapter, false);
  await runAdapterPlan(workspaceRoot, options.adapter, false, force, res);
  return res;
}

async function runAdapterPlan(
  workspaceRoot: string,
  target: AgentInstallTarget,
  dryRun: boolean,
  force: boolean,
  res: ReturnType<typeof mkInstallRes>,
): Promise<void> {
  for (const adapter of target === "all" ? [...prof.agentAdapters] : [target]) {
    const before = res.conflicts.length;
    for (const file of renderAgentAdapter({ adapter }).files) {
      const abs = await safeMutationPath(workspaceRoot, file.path);
      const existing = await readOpt(abs);
      if (file.path === "CLAUDE.md" || file.path === "AGENTS.md") {
        const merged = mergeRootGuidance(existing, file.contents);
        if (merged.conflict) {
          res.conflicts.push({ path: file.path, reason: merged.conflict });
          continue;
        }
        res.managedBlocks.push({ path: file.path, action: merged.action });
        if (existing === merged.contents) {
          res.skippedFiles.push(file.path);
          continue;
        }
        res.plannedFiles.push(file.path);
        if (!dryRun) {
          await writeRendered(abs, merged.contents);
          (existing === undefined ? res.writtenFiles : res.replacedFiles).push(file.path);
        }
        continue;
      }
      if (existing === file.contents) {
        res.skippedFiles.push(file.path);
        continue;
      }
      if (
        existing !== undefined &&
        !isManagedSkill(existing) &&
        !(await hasManagedSibling(workspaceRoot, file.path)) &&
        !isPlaceholder(existing) &&
        !force
      ) {
        const reason =
          "Existing file is not marked as OKF Harness managed. Re-run with --force to replace it.";
        res.conflicts.push({ path: file.path, reason });
        continue;
      }
      res.plannedFiles.push(file.path);
      if (!dryRun) {
        await writeRendered(abs, file.contents);
        (existing === undefined ? res.writtenFiles : res.replacedFiles).push(file.path);
      }
    }
    if (res.conflicts.length === before) {
      const { skillRoot } = prof.adapterProfiles[adapter];
      for (const oldName of prof.oldWorkflowSkillNames) {
        const dirRel = `${skillRoot}/${oldName}`;
        const absDir = await safeMutationPath(workspaceRoot, dirRel);
        if (!(await isDir(absDir))) continue;
        const skillRel = `${dirRel}/SKILL.md`;
        const hasSkill =
          (await readOpt(await safeMutationPath(workspaceRoot, skillRel))) !== undefined;
        res.removedFiles.push(hasSkill ? skillRel : dirRel);
        if (!dryRun) {
          const stamp = new Date()
            .toISOString()
            .replace(/\.\d{3}Z$/, "Z")
            .replaceAll(":", "");
          const absBackup = await safeMutationPath(
            workspaceRoot,
            `.okfh/backups/agent-skills/${stamp}/${dirRel}`,
          );
          await fsp.mkdir(path.dirname(absBackup), { recursive: true });
          await fsp.cp(absDir, absBackup, { recursive: true });
          res.backupDirectories.push(
            path.relative(workspaceRoot, absBackup).split(path.sep).join("/"),
          );
          await fsp.rm(absDir, { recursive: true, force: true });
        }
      }
    }
  }
}

function mergeRootGuidance(
  existing: string | undefined,
  renderedRoot: string,
): { contents: string; action: ManagedBlockAction; conflict?: string } {
  const block = renderedRoot.slice(
    renderedRoot.indexOf(managedBlockStart),
    renderedRoot.indexOf(managedBlockEnd) + managedBlockEnd.length,
  );
  if (existing === undefined || isPlaceholder(existing))
    return { contents: renderedRoot, action: existing === undefined ? "created" : "replaced" };
  const s = existing.indexOf(managedBlockStart);
  const e = existing.indexOf(managedBlockEnd);
  if (s !== -1 || e !== -1) {
    if (s === -1 || e === -1 || e <= s) {
      const conflict =
        "Existing root guidance contains a malformed OKF Harness managed block. Fix the markers before reinstalling.";
      return { contents: existing, action: "unchanged", conflict };
    }
    const contents = `${existing.slice(0, s)}${block}${existing.slice(e + managedBlockEnd.length)}`;
    return { contents, action: contents === existing ? "unchanged" : "replaced" };
  }
  const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return { contents: `${existing}${sep}${block}\n`, action: "inserted" };
}

export async function readBootstrapAgentStatus(
  options: BootstrapAgentOptions,
): Promise<BootstrapStatus> {
  const target = resolveBootstrapTarget(options);
  const detection = await detectBootstrapAgent(options);
  const p = prof.bootstrapAgentProfiles[target.agent];
  const mkStatus = (
    state: BootstrapStatusState,
    managed: boolean,
    extra: Partial<BootstrapStatus> = {},
  ): BootstrapStatus => ({
    agent: target.agent,
    skillName: prof.skillName,
    targetDirectory: target.targetDirectory,
    skillDirectory: target.skillDirectory,
    skillPath: target.skillPath,
    state,
    expectedVersion: packageVersion,
    managed,
    detection,
    next: [
      state === "installed"
        ? `Use ${p.routePrefix}${prof.skillName} from ${p.label} for OKF Harness setup and workspace maintenance.`
        : state === "unmanaged-conflict"
          ? `Review the existing ${prof.skillName} host skill before installing or uninstalling.`
          : state === "unwritable-target"
            ? `Make the host skill target writable, then run okfh bootstrap repair --agents ${target.agent} --json.`
            : `Run okfh bootstrap repair --agents ${target.agent} --json to install or repair it.`,
    ],
    ...extra,
  });

  const issue = await checkBootstrapTargetPaths(target);
  if (issue) {
    const pathProp =
      issue.state === "unmanaged-conflict"
        ? { conflictPath: issue.path }
        : { blockedPath: issue.path };
    return mkStatus(issue.state, false, { reason: issue.reason, ...pathProp });
  }

  const contents = await readOpt(target.skillPath);
  if (contents === undefined) {
    const nonEmpty = await fsp
      .readdir(target.skillDirectory)
      .then((xs) => xs.length > 0)
      .catch(() => false);
    return nonEmpty
      ? mkStatus("unmanaged-conflict", false, {
          reason: "Host skill directory exists without a managed SKILL.md.",
        })
      : mkStatus("missing", false);
  }
  const fm = extractFrontmatter(contents);
  if (!fm || fmMeta(fm, "okf-harness-managed") !== "true") {
    return mkStatus("unmanaged-conflict", false, {
      reason: "Existing host skill is not marked as OKF Harness managed.",
    });
  }
  const actualVersion = fmMeta(fm, "okf-harness-version");
  const entrypoint = fmMeta(fm, "okf-harness-entrypoint");
  const skillAgent = fmMeta(fm, "okf-harness-agent");
  const verExtra: Partial<BootstrapStatus> = {
    ...(actualVersion === undefined ? {} : { actualVersion }),
    ...(entrypoint === undefined ? {} : { entrypoint }),
  };

  if (entrypoint !== undefined && entrypoint !== "host") {
    const reason = `Managed skill is marked as ${entrypoint}, not host.`;
    return mkStatus("unmanaged-conflict", true, { ...verExtra, reason });
  }
  if (skillAgent !== undefined && skillAgent !== options.agent) {
    const reason = `Managed skill is marked for ${skillAgent}, not ${options.agent}.`;
    return mkStatus("unmanaged-conflict", true, { ...verExtra, reason });
  }
  if (actualVersion !== packageVersion || entrypoint !== "host" || skillAgent !== target.agent) {
    const reason =
      entrypoint !== "host"
        ? "Managed skill is missing host entrypoint metadata."
        : skillAgent !== target.agent
          ? `Managed skill is missing ${p.label} agent metadata.`
          : undefined;
    return mkStatus("version-drifted", true, {
      ...verExtra,
      versionDrift: computeDrift(actualVersion, packageVersion),
      ...(reason === undefined ? {} : { reason }),
    });
  }
  for (const file of renderBootstrapAgent({ agent: target.agent }).files) {
    const disk = await readOpt(path.join(target.targetDirectory, file.path));
    if (disk !== file.contents) {
      const reason =
        disk === undefined
          ? "Managed bootstrap skill is missing generated files."
          : "Managed bootstrap skill files differ from this package version.";
      return mkStatus("version-drifted", true, { ...verExtra, versionDrift: "unknown", reason });
    }
  }
  return mkStatus("installed", true, verExtra);
}

export const installBootstrapAgent = (o: BootstrapLifecycleOptions) =>
  mutateBootstrapAgent(o, "install");
export const uninstallBootstrapAgent = (o: BootstrapLifecycleOptions) =>
  mutateBootstrapAgent(o, "uninstall");

async function mutateBootstrapAgent(
  options: BootstrapLifecycleOptions,
  mode: "install" | "uninstall",
) {
  const dryRun = options.dryRun === true;
  const status = await readBootstrapAgentStatus(options);
  const res = {
    agent: options.agent,
    dryRun,
    status,
    plannedWrites: [] as string[],
    plannedRemovals: [] as string[],
    writtenFiles: [] as string[],
    replacedFiles: [] as string[],
    removedFiles: [] as string[],
    skippedFiles: [] as string[],
    conflicts: [] as AgentInstallConflict[],
  };
  if (status.state === "unwritable-target") return res;
  if (status.state === "unmanaged-conflict") {
    res.conflicts.push({
      path: status.conflictPath ?? status.skillPath,
      reason: status.reason ?? "Existing bootstrap skill is unmanaged.",
    });
    return res;
  }
  const target = resolveBootstrapTarget(options);
  if (mode === "install") {
    for (const file of renderBootstrapAgent({ agent: options.agent }).files) {
      const abs = path.join(target.targetDirectory, file.path);
      const existing = await readOpt(abs);
      if (existing === file.contents) {
        res.skippedFiles.push(abs);
        continue;
      }
      res.plannedWrites.push(abs);
      if (!dryRun) {
        await writeRendered(abs, file.contents);
        (existing === undefined ? res.writtenFiles : res.replacedFiles).push(abs);
      }
    }
    await cleanLegacyBootstrap(target.skillsDirectory, res, dryRun);
    if (!dryRun) res.status = await readBootstrapAgentStatus(options);
    return res;
  }

  await cleanLegacyBootstrap(target.skillsDirectory, res, dryRun);
  if (status.state === "missing") return res;
  for (const file of renderBootstrapAgent({ agent: options.agent }).files) {
    const abs = path.join(target.targetDirectory, file.path);
    if ((await readOpt(abs)) === undefined) {
      res.skippedFiles.push(abs);
      continue;
    }
    res.plannedRemovals.push(abs);
    if (!dryRun) {
      await fsp.rm(abs, { force: true });
      res.removedFiles.push(abs);
    }
  }
  if (!dryRun) {
    await rmEmpty(path.join(target.skillDirectory, "references"));
    await rmEmpty(target.skillDirectory);
    res.status = await readBootstrapAgentStatus(options);
  }
  return res;
}

async function cleanLegacyBootstrap(
  skillsDir: string,
  res: { plannedRemovals: string[]; removedFiles: string[] },
  dryRun: boolean,
): Promise<void> {
  const legacyDir = path.join(skillsDir, "okf-harness-bootstrap");
  const legacySkill = await readOpt(path.join(legacyDir, "SKILL.md"));
  if (!legacySkill || !isManagedSkill(legacySkill)) return;
  for (const f of [
    path.join(legacyDir, "SKILL.md"),
    ...prof.bootstrapReferenceTemplatePaths.map((tp) => path.join(legacyDir, "references", tp)),
  ]) {
    if ((await readOpt(f)) === undefined) continue;
    res.plannedRemovals.push(f);
    if (!dryRun) {
      await fsp.rm(f, { force: true });
      res.removedFiles.push(f);
    }
  }
  if (!dryRun) {
    await rmEmpty(path.join(legacyDir, "references"));
    await rmEmpty(legacyDir);
  }
}

function resolveBootstrapTarget(options: BootstrapAgentOptions) {
  const env = options.env ?? process.env;
  const p = prof.bootstrapAgentProfiles[options.agent];
  const targetDirectory = resolveDir(env, p.targetDirectoryEnv, p.targetDirectory);
  const skillsDirectory = path.join(targetDirectory, "skills");
  const skillDirectory = path.join(skillsDirectory, prof.skillName);
  return {
    agent: options.agent,
    targetDirectory,
    skillsDirectory,
    skillDirectory,
    skillPath: path.join(skillDirectory, "SKILL.md"),
  };
}

function resolveDir(env: NodeJS.ProcessEnv, envKey: string | undefined, sub: string): string {
  const configured = envKey ? env[envKey]?.trim() : undefined;
  if (configured) return path.resolve(configured);
  const home =
    [env.HOME, env.USERPROFILE].find((v) => v !== undefined && v.trim().length > 0) ?? homedir();
  return path.join(path.resolve(home), sub);
}

async function checkBootstrapTargetPaths(target: ReturnType<typeof resolveBootstrapTarget>) {
  const rwx = constants.R_OK | constants.W_OK | constants.X_OK;
  const unwrit = (p: string, reason: string) => ({
    state: "unwritable-target" as const,
    path: p,
    reason,
  });
  const unmgd = (p: string, reason: string) => ({
    state: "unmanaged-conflict" as const,
    path: p,
    reason,
  });

  for (const dir of [
    target.targetDirectory,
    target.skillsDirectory,
    target.skillDirectory,
    path.join(target.skillDirectory, "references"),
  ]) {
    const st = await lstatKind(dir);
    if (st === "inaccessible") return unwrit(dir, "Bootstrap target path cannot be inspected.");
    if (st === "blocked" || (st !== undefined && !st.isDirectory()))
      return unmgd(dir, "Existing bootstrap path is not a managed skill directory.");
    if (st === undefined) {
      for (let cur = path.dirname(dir); ; ) {
        const pst = await lstatKind(cur);
        if (pst === "inaccessible")
          return unwrit(cur, "Bootstrap target parent directory cannot be inspected.");
        if (pst !== undefined && pst !== "blocked") {
          if (!pst.isDirectory() || !(await canAccess(cur, rwx)))
            return unwrit(cur, "Bootstrap target parent directory is not readable and writable.");
          break;
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    } else if (!(await canAccess(dir, rwx))) {
      return unwrit(dir, "Bootstrap target directory is not readable and writable.");
    }
  }
  for (const file of renderBootstrapAgent({ agent: target.agent }).files) {
    const abs = path.join(target.targetDirectory, file.path);
    const st = await lstatKind(abs);
    if (st === "inaccessible") return unwrit(abs, "Bootstrap target file cannot be inspected.");
    if (st === "blocked" || (st !== undefined && !st.isFile()))
      return unmgd(abs, "Existing bootstrap path is not a regular managed file.");
    if (st !== undefined && !(await canAccess(abs, constants.R_OK | constants.W_OK)))
      return unwrit(abs, "Bootstrap target file is not readable and writable.");
  }
  return undefined;
}

export function computeDrift(actual: string | undefined, expected: string): BootstrapVersionDrift {
  if (!actual || !/^\d+(?:\.\d+)*$/.test(actual) || !/^\d+(?:\.\d+)*$/.test(expected))
    return "unknown";
  const a = actual.split(".").map(Number);
  const b = expected.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0 ? "older" : "newer";
  }
  return "unknown";
}

const extractFrontmatter = (s: string): string | undefined => {
  const end = s.startsWith("---\n") ? s.indexOf("\n---", 4) : -1;
  return end === -1 ? undefined : s.slice(4, end);
};

function fmMeta(frontmatter: string, key: string): string | undefined {
  let inMeta = false;
  const prefix = `  ${key}:`;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^\S/.test(line)) inMeta = line.trim() === "metadata:";
    else if (inMeta && line.startsWith(prefix)) {
      const raw = line.slice(prefix.length).trim();
      return (raw.startsWith('"') && raw.endsWith('"')) ||
        (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    }
  }
  return undefined;
}

const isManagedSkill = (s: string): boolean => {
  const fm = extractFrontmatter(s);
  return fm !== undefined && fmMeta(fm, "okf-harness-managed") === "true";
};

async function hasManagedSibling(workspaceRoot: string, filePath: string): Promise<boolean> {
  const segs = filePath.split("/");
  const idx = segs.indexOf("skills");
  if (idx === -1 || segs[idx + 1] === undefined || segs[idx + 2] !== "references") return false;
  const sib = await readOpt(path.join(workspaceRoot, ...segs.slice(0, idx + 2), "SKILL.md"));
  return sib !== undefined && isManagedSkill(sib);
}

const isPlaceholder = (s: string): boolean =>
  s.trim() === "@AGENTS.md" ||
  s.includes("Placeholder. Install agent guidance with okfh init or okfh agent.");

async function safeMutationPath(workspaceRoot: string, input: string): Promise<string> {
  const reqRoot = path.resolve(workspaceRoot);
  const resolvedRoot = await realpathPrefix(reqRoot, reqRoot, ".");
  const candidate = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(resolvedRoot, input);
  const resolved = await realpathPrefix(candidate, resolvedRoot, input);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw pathOutside(resolvedRoot, input);
  return resolved;
}

const pathOutside = (workspaceRoot: string, input: string) =>
  Object.assign(new Error(`Path resolves outside workspace: ${input}`), {
    code: "PATH_OUTSIDE_WORKSPACE" as const,
    workspaceRoot,
    input,
  });

async function realpathPrefix(candidate: string, root: string, input: string): Promise<string> {
  const tail: string[] = [];
  for (let cur = candidate; ; ) {
    try {
      return path.join(await fsp.realpath(cur), ...tail.reverse());
    } catch (e) {
      const code = prof.nodeErrorCode(e);
      if (code === "ELOOP") throw pathOutside(root, input);
      if (code !== "ENOENT") throw e;
      const sym = await fsp
        .lstat(cur)
        .then((s) => s.isSymbolicLink())
        .catch((err) => (prof.nodeErrorCode(err) === "ENOENT" ? false : Promise.reject(err)));
      if (sym) throw pathOutside(root, input);
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(candidate);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const readOpt = (p: string) =>
  fsp
    .readFile(p, "utf8")
    .catch((e) => (prof.nodeErrorCode(e) === "ENOENT" ? undefined : Promise.reject(e)));
const isDir = (p: string) =>
  fsp
    .lstat(p)
    .then((s) => s.isDirectory())
    .catch((e) => (prof.nodeErrorCode(e) === "ENOENT" ? false : Promise.reject(e)));
const lstatKind = (p: string) =>
  fsp.lstat(p).catch((e) => {
    const c = prof.nodeErrorCode(e);
    if (c === "ENOENT") return undefined;
    if (c === "ENOTDIR") return "blocked" as const;
    if (c === "EACCES" || c === "EPERM") return "inaccessible" as const;
    throw e;
  });
const canAccess = (p: string, mode: number) =>
  fsp
    .access(p, mode)
    .then(() => true)
    .catch((e) => (prof.nodeErrorCode(e) !== undefined ? false : Promise.reject(e)));
const writeRendered = async (p: string, contents: string): Promise<void> => {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, contents, "utf8");
};
const rmEmpty = (p: string) =>
  fsp.rmdir(p).catch((e) => {
    const c = prof.nodeErrorCode(e);
    if (c !== "ENOENT" && c !== "ENOTEMPTY" && c !== "EEXIST") throw e;
  });
