import { constants, readFileSync } from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export type { ProbeRunner } from "./host-probe.js";
export {
  commandErrorDetails,
  commandExitCode,
  commandStderr,
  commandStdout,
  detectGlobalPackageVersion,
  detectShadowingGlobalInstalls,
  findExecutable,
  nodeErrorCode,
  pathApiFor,
  probeCommands,
  shouldUseWindowsShell,
  windowsShellInvocation,
} from "./host-probe.js";
export type {
  AgentAdapter,
  AgentInstallTarget,
  BootstrapAgent,
  BootstrapDistribution,
  BootstrapRenderProfile,
  DetectedShadowingGlobalInstall,
  NativeInstallCommand,
  NativeIntegrationId,
  NativeIntegrationProbeResult,
  NativeIntegrationProfile,
  NativeIntegrationVerificationDefinition,
  NativeIntegrationVerificationOutcome,
  NativeIntegrationVerificationReason,
  NativeIntegrationVerificationResult,
} from "./profiles.js";
export {
  bootstrapDistributionProfile,
  collectShadowingGlobalInstalls,
  isShadowingOkfhExecutable,
  nativeIntegrationProfile,
  parseGlobalPackageVersion,
  shadowingGlobalInstallCleanupCommand,
  supportedNativeIntegrationProfiles,
  verifyNativeIntegration,
} from "./profiles.js";

import { findExecutable, nodeErrorCode } from "./host-probe.js";
import {
  type AgentAdapter,
  type AgentInstallTarget,
  adapterProfiles,
  agentAdapters,
  type BootstrapAgent,
  type BootstrapDistribution,
  bootstrapAgentProfiles,
  bootstrapAgents,
  bootstrapDistributionProfile,
  bootstrapReferenceTemplatePaths,
  oldWorkflowSkillNames,
  referenceTemplatePaths,
  skillDescription,
  skillName,
} from "./profiles.js";

export const packageInfo = { name: "@okf-harness/agent-pack", role: "agent-pack" } as const;
export type PackageInfo = typeof packageInfo;
export const supportedBootstrapAgents: BootstrapAgent[] = [...bootstrapAgents];

export type RenderedAgentFile = { path: string; contents: string };
export type RenderAgentAdapterOptions = { adapter: AgentAdapter; version?: string };
export type RenderedAgentAdapter = {
  adapter: AgentAdapter;
  files: RenderedAgentFile[];
  rootGuidancePath: string;
  skillRoot: string;
  managedBlockStart: string;
  managedBlockEnd: string;
};
export type ManagedBlockAction = "created" | "inserted" | "replaced" | "unchanged";
export type ManagedBlockResult = { path: string; action: ManagedBlockAction };
export type AgentInstallConflict = { path: string; reason: string };
export type InstallAgentAdaptersOptions = {
  workspaceRoot: string;
  adapter: AgentInstallTarget;
  dryRun?: boolean;
  force?: boolean;
};
export type InstallAgentAdaptersResult = {
  adapter: AgentInstallTarget;
  dryRun: boolean;
  writtenFiles: string[];
  plannedFiles: string[];
  replacedFiles: string[];
  removedFiles: string[];
  backupDirectories: string[];
  skippedFiles: string[];
  conflicts: AgentInstallConflict[];
  managedBlocks: ManagedBlockResult[];
};
export type RenderBootstrapAgentOptions = { agent: BootstrapAgent; version?: string };
export type RenderBootstrapDistributionOptions = {
  distribution: BootstrapDistribution;
  version?: string;
};
export type RenderedBootstrapDistribution = {
  distribution: BootstrapDistribution;
  files: RenderedAgentFile[];
};
export type BootstrapStatusState =
  | "missing"
  | "installed"
  | "version-drifted"
  | "unmanaged-conflict"
  | "unwritable-target";
export type BootstrapVersionDrift = "older" | "newer" | "unknown";
export type BootstrapAgentDetection = {
  agent: BootstrapAgent;
  label: string;
  detected: boolean;
  executable: { command: string; detected: boolean; path?: string };
  userStateDirectory: { path: string; detected: boolean };
};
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
export type BootstrapAgentOptions = { agent: BootstrapAgent; env?: NodeJS.ProcessEnv };
export type BootstrapLifecycleOptions = BootstrapAgentOptions & { dryRun?: boolean };
export type BootstrapLifecycleResult = {
  agent: BootstrapAgent;
  dryRun: boolean;
  status: BootstrapStatus;
  plannedWrites: string[];
  plannedRemovals: string[];
  writtenFiles: string[];
  replacedFiles: string[];
  removedFiles: string[];
  skippedFiles: string[];
  conflicts: AgentInstallConflict[];
};

const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
const managedBlockStart = "<!-- OKF Harness: start -->";
const managedBlockEnd = "<!-- OKF Harness: end -->";
const legacyBootstrapSkillName = "okf-harness-bootstrap";
const templateCache = new Map<string, string>();

function cachedTemplate(relUrl: string): string {
  let text = templateCache.get(relUrl);
  if (text === undefined) {
    text = readFileSync(new URL(relUrl, import.meta.url), "utf8");
    templateCache.set(relUrl, text);
  }
  return text;
}

export function renderAgentAdapter(options: RenderAgentAdapterOptions): RenderedAgentAdapter {
  const version = options.version ?? packageVersion;
  const profile = adapterProfiles[options.adapter];
  const rootContents = `# OKF Harness workspace\n\n${managedBlockStart}\nThis repository is an OKF Harness workspace.\n\n${profile.routeLabel}\n\n- \`${profile.routePrefix}okf-harness\` for setup, check, ingest, answer, and graph workflows.\n\nRules:\n\n- \`raw/sources/\` is immutable. Never edit source files.\n- \`wiki/\` is the OKF bundle and may be edited by the agent.\n- Use \`okfh --json\` through the local shell for deterministic harness operations.\n- Desktop App and TUI sessions use the same local shell command workflow.\n- If \`okfh\` or shell access fails, run \`okfh doctor --json\` when possible and report the failed checks.\n- Run \`okfh check --workspace <workspace> --json\` after modifying wiki files.\n- Review changed files before final response after any file changes.\n${managedBlockEnd}\n`;
  const skillContents = `---\nname: ${skillName}\ndescription: ${skillDescription}\nlicense: Apache-2.0\ncompatibility: Designed for Claude Code and Codex with local shell command access. Requires the okfh CLI.\nmetadata:\n  okf-harness-version: "${version}"\n  okf-harness-managed: "true"\n  okf-harness-entrypoint: "workspace"\n---\n\n${cachedTemplate("../templates/okf-harness/SKILL.md")}`;

  return {
    adapter: options.adapter,
    files: [
      { path: profile.rootGuidancePath, contents: rootContents },
      { path: `${profile.skillRoot}/${skillName}/SKILL.md`, contents: skillContents },
      ...referenceTemplatePaths.map((tp) => ({
        path: `${profile.skillRoot}/${skillName}/references/${tp}`,
        contents: cachedTemplate(`../templates/okf-harness/references/${tp}`),
      })),
    ],
    rootGuidancePath: profile.rootGuidancePath,
    skillRoot: profile.skillRoot,
    managedBlockStart,
    managedBlockEnd,
  };
}

export const renderBootstrapAgent = (
  options: RenderBootstrapAgentOptions,
): RenderedBootstrapDistribution => renderHostDist(options.agent, options.version);
export const renderPortableAgent = (
  options: { version?: string } = {},
): RenderedBootstrapDistribution => renderHostDist("portable", options.version);

function renderHostDist(
  distribution: BootstrapDistribution,
  version = packageVersion,
): RenderedBootstrapDistribution {
  const profile = bootstrapDistributionProfile(distribution);
  const vars: Record<string, string> = {
    runtimeVersion: version,
    intentAgent: profile.intentAgent,
    inferSubjects: profile.inferSubjects,
    agentTargetClause: profile.agentTargetClause,
    agentsTarget: profile.agentsTarget,
    guidanceWrite: profile.guidanceWrite,
    workspaceInvocation: profile.workspaceInvocation,
    freshSession: profile.freshSession,
    repairIntent: profile.repairIntent,
    repairAgentTargetClause: profile.repairAgentTargetClause,
    repairInvokedGuidance: profile.repairInvokedGuidance,
    currentGuidanceState: profile.currentGuidanceState,
    managedGuidance: profile.managedGuidance,
    guidanceMissingState: profile.guidanceMissingState,
  };
  const fill = (rel: string) => {
    let out = cachedTemplate(`../templates/okf-harness-bootstrap/${rel}`);
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{{${k}}}`, v);
    return out;
  };
  const distMeta =
    distribution === "portable"
      ? `  okf-harness-distribution: "portable"`
      : `  okf-harness-agent: "${distribution}"`;
  const skillMd = `---\nname: ${skillName}\ndescription: ${profile.description}\nlicense: Apache-2.0\ncompatibility: ${profile.compatibility}\nmetadata:\n  okf-harness-version: "${version}"\n  okf-harness-managed: "true"\n  okf-harness-entrypoint: "host"\n${distMeta}\n---\n\n${fill("SKILL.md")}`;

  return {
    distribution,
    files: [
      { path: `skills/${skillName}/SKILL.md`, contents: skillMd },
      ...bootstrapReferenceTemplatePaths.map((tp) => ({
        path: `skills/${skillName}/references/${tp}`,
        contents: fill(`references/${tp}`),
      })),
    ],
  };
}

export async function detectBootstrapAgent(
  options: BootstrapAgentOptions,
): Promise<BootstrapAgentDetection> {
  const env = options.env ?? process.env;
  const profile = bootstrapAgentProfiles[options.agent];
  const stateDir = resolveDir(env, profile.stateDirectoryEnv, profile.stateDirectory);
  const [execPath, stateDetected] = await Promise.all([
    findExecutable(profile.command, env),
    isDir(stateDir),
  ]);
  return {
    agent: options.agent,
    label: profile.label,
    detected: execPath !== undefined || stateDetected,
    executable: {
      command: profile.command,
      detected: execPath !== undefined,
      ...(execPath === undefined ? {} : { path: execPath }),
    },
    userStateDirectory: { path: stateDir, detected: stateDetected },
  };
}

export async function installAgentAdapters(
  options: InstallAgentAdaptersOptions,
): Promise<InstallAgentAdaptersResult> {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const plan = emptyInstallResult(options.adapter, dryRun);
  await runAdapterPlan(workspaceRoot, options.adapter, { dryRun: true, force, result: plan });
  if (dryRun || plan.conflicts.length > 0) return plan;
  const result = emptyInstallResult(options.adapter, false);
  await runAdapterPlan(workspaceRoot, options.adapter, { dryRun: false, force, result });
  return result;
}

function emptyInstallResult(
  adapter: AgentInstallTarget,
  dryRun: boolean,
): InstallAgentAdaptersResult {
  return {
    adapter,
    dryRun,
    writtenFiles: [],
    plannedFiles: [],
    replacedFiles: [],
    removedFiles: [],
    backupDirectories: [],
    skippedFiles: [],
    conflicts: [],
    managedBlocks: [],
  };
}

async function runAdapterPlan(
  workspaceRoot: string,
  target: AgentInstallTarget,
  ctx: { dryRun: boolean; force: boolean; result: InstallAgentAdaptersResult },
): Promise<void> {
  const adapters = target === "all" ? [...agentAdapters] : [target];
  for (const adapter of adapters) {
    const beforeConflicts = ctx.result.conflicts.length;
    for (const file of renderAgentAdapter({ adapter }).files) {
      const absPath = await safeMutationPath(workspaceRoot, file.path);
      const existing = await readOpt(absPath);
      if (file.path === "CLAUDE.md" || file.path === "AGENTS.md") {
        const merged = mergeRootGuidance(existing, file.contents);
        if (merged.conflict !== undefined) {
          ctx.result.conflicts.push({ path: file.path, reason: merged.conflict });
          continue;
        }
        ctx.result.managedBlocks.push({ path: file.path, action: merged.action });
        if (existing === merged.contents) {
          ctx.result.skippedFiles.push(file.path);
          continue;
        }
        ctx.result.plannedFiles.push(file.path);
        if (!ctx.dryRun) {
          await writeRendered(absPath, merged.contents);
          (existing === undefined ? ctx.result.writtenFiles : ctx.result.replacedFiles).push(
            file.path,
          );
        }
      } else {
        if (existing === file.contents) {
          ctx.result.skippedFiles.push(file.path);
          continue;
        }
        if (
          existing !== undefined &&
          !isManagedSkill(existing) &&
          !(await hasManagedSibling(workspaceRoot, file.path)) &&
          !isPlaceholder(existing) &&
          !ctx.force
        ) {
          ctx.result.conflicts.push({
            path: file.path,
            reason:
              "Existing file is not marked as OKF Harness managed. Re-run with --force to replace it.",
          });
          continue;
        }
        ctx.result.plannedFiles.push(file.path);
        if (!ctx.dryRun) {
          await writeRendered(absPath, file.contents);
          (existing === undefined ? ctx.result.writtenFiles : ctx.result.replacedFiles).push(
            file.path,
          );
        }
      }
    }

    if (ctx.result.conflicts.length === beforeConflicts) {
      const { skillRoot } = adapterProfiles[adapter];
      for (const oldName of oldWorkflowSkillNames) {
        const dirRel = `${skillRoot}/${oldName}`;
        const absDir = await safeMutationPath(workspaceRoot, dirRel);
        if (!(await isDir(absDir))) continue;
        const skillRel = `${dirRel}/SKILL.md`;
        const hasSkill =
          (await readOpt(await safeMutationPath(workspaceRoot, skillRel))) !== undefined;
        ctx.result.removedFiles.push(hasSkill ? skillRel : dirRel);
        if (!ctx.dryRun) {
          const stamp = new Date()
            .toISOString()
            .replace(/\.\d{3}Z$/, "Z")
            .replaceAll(":", "");
          const backupRel = `.okfh/backups/agent-skills/${stamp}/${dirRel}`;
          const absBackup = await safeMutationPath(workspaceRoot, backupRel);
          await mkdir(path.dirname(absBackup), { recursive: true });
          await cp(absDir, absBackup, { recursive: true });
          ctx.result.backupDirectories.push(
            path.relative(workspaceRoot, absBackup).split(path.sep).join("/"),
          );
          await rm(absDir, { recursive: true, force: true });
        }
      }
    }
  }
}

function mergeRootGuidance(
  existing: string | undefined,
  renderedRoot: string,
): { contents: string; action: ManagedBlockAction; conflict?: string } {
  const sIdx = renderedRoot.indexOf(managedBlockStart);
  const eIdx = renderedRoot.indexOf(managedBlockEnd);
  const block = renderedRoot.slice(sIdx, eIdx + managedBlockEnd.length);
  if (existing === undefined || isPlaceholder(existing)) {
    return { contents: renderedRoot, action: existing === undefined ? "created" : "replaced" };
  }
  const exStart = existing.indexOf(managedBlockStart);
  const exEnd = existing.indexOf(managedBlockEnd);
  if (exStart !== -1 || exEnd !== -1) {
    if (exStart === -1 || exEnd === -1 || exEnd <= exStart) {
      return {
        contents: existing,
        action: "unchanged",
        conflict:
          "Existing root guidance contains a malformed OKF Harness managed block. Fix the markers before reinstalling.",
      };
    }
    const contents = `${existing.slice(0, exStart)}${block}${existing.slice(exEnd + managedBlockEnd.length)}`;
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
  const mkStatus = (
    state: BootstrapStatusState,
    managed: boolean,
    extra: Partial<BootstrapStatus> = {},
  ): BootstrapStatus => {
    const p = bootstrapAgentProfiles[target.agent];
    const next =
      state === "installed"
        ? [
            `Use ${p.routePrefix}${skillName} from ${p.label} for OKF Harness setup and workspace maintenance.`,
          ]
        : state === "unmanaged-conflict"
          ? [`Review the existing ${skillName} host skill before installing or uninstalling.`]
          : state === "unwritable-target"
            ? [
                `Make the host skill target writable, then run okfh bootstrap repair --agents ${target.agent} --json.`,
              ]
            : [
                `Run okfh bootstrap repair --agents ${target.agent} --json to install or repair it.`,
              ];
    return {
      agent: target.agent,
      skillName,
      targetDirectory: target.targetDirectory,
      skillDirectory: target.skillDirectory,
      skillPath: target.skillPath,
      state,
      expectedVersion: packageVersion,
      managed,
      detection,
      next,
      ...extra,
    };
  };

  const issue = await checkBootstrapTargetPaths(target);
  if (issue !== undefined) {
    return mkStatus(issue.state, false, {
      reason: issue.reason,
      ...(issue.state === "unmanaged-conflict"
        ? { conflictPath: issue.path }
        : { blockedPath: issue.path }),
    });
  }

  const contents = await readOpt(target.skillPath);
  if (contents === undefined) {
    try {
      if ((await readdir(target.skillDirectory)).length > 0) {
        return mkStatus("unmanaged-conflict", false, {
          reason: "Host skill directory exists without a managed SKILL.md.",
        });
      }
    } catch {
      // missing directory is normal
    }
    return mkStatus("missing", false);
  }

  const fm = extractFrontmatter(contents);
  if (fm === undefined || fmMeta(fm, "okf-harness-managed") !== "true") {
    return mkStatus("unmanaged-conflict", false, {
      reason: "Existing host skill is not marked as OKF Harness managed.",
    });
  }

  const actualVersion = fmMeta(fm, "okf-harness-version");
  const entrypoint = fmMeta(fm, "okf-harness-entrypoint");
  const skillAgent = fmMeta(fm, "okf-harness-agent");
  const verExtra = {
    ...(actualVersion === undefined ? {} : { actualVersion }),
    ...(entrypoint === undefined ? {} : { entrypoint }),
  };

  if (entrypoint !== undefined && entrypoint !== "host") {
    return mkStatus("unmanaged-conflict", true, {
      ...verExtra,
      reason: `Managed skill is marked as ${entrypoint}, not host.`,
    });
  }
  if (skillAgent !== undefined && skillAgent !== options.agent) {
    return mkStatus("unmanaged-conflict", true, {
      ...verExtra,
      reason: `Managed skill is marked for ${skillAgent}, not ${options.agent}.`,
    });
  }
  if (actualVersion !== packageVersion || entrypoint !== "host" || skillAgent !== target.agent) {
    const reason =
      entrypoint !== "host"
        ? "Managed skill is missing host entrypoint metadata."
        : skillAgent !== target.agent
          ? `Managed skill is missing ${bootstrapAgentProfiles[target.agent].label} agent metadata.`
          : undefined;
    return mkStatus("version-drifted", true, {
      ...verExtra,
      versionDrift: computeDrift(actualVersion, packageVersion),
      ...(reason === undefined ? {} : { reason }),
    });
  }

  for (const file of renderBootstrapAgent({ agent: target.agent }).files) {
    const disk = await readOpt(path.join(target.targetDirectory, file.path));
    if (disk === undefined || disk !== file.contents) {
      return mkStatus("version-drifted", true, {
        ...verExtra,
        versionDrift: "unknown",
        reason:
          disk === undefined
            ? "Managed bootstrap skill is missing generated files."
            : "Managed bootstrap skill files differ from this package version.",
      });
    }
  }
  return mkStatus("installed", true, verExtra);
}

export async function installBootstrapAgent(
  options: BootstrapLifecycleOptions,
): Promise<BootstrapLifecycleResult> {
  const dryRun = options.dryRun === true;
  const status = await readBootstrapAgentStatus(options);
  const res = emptyLifecycle(options.agent, dryRun, status);
  if (status.state === "unwritable-target") return res;
  if (status.state === "unmanaged-conflict") {
    res.conflicts.push({
      path: status.conflictPath ?? status.skillPath,
      reason: status.reason ?? "Existing bootstrap skill is unmanaged.",
    });
    return res;
  }
  const target = resolveBootstrapTarget(options);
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

export async function uninstallBootstrapAgent(
  options: BootstrapLifecycleOptions,
): Promise<BootstrapLifecycleResult> {
  const dryRun = options.dryRun === true;
  const status = await readBootstrapAgentStatus(options);
  const res = emptyLifecycle(options.agent, dryRun, status);
  if (status.state === "unwritable-target") return res;
  if (status.state === "unmanaged-conflict") {
    res.conflicts.push({
      path: status.conflictPath ?? status.skillPath,
      reason: status.reason ?? "Existing bootstrap skill is unmanaged.",
    });
    return res;
  }
  const target = resolveBootstrapTarget(options);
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
      await rm(abs, { force: true });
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

function emptyLifecycle(
  agent: BootstrapAgent,
  dryRun: boolean,
  status: BootstrapStatus,
): BootstrapLifecycleResult {
  return {
    agent,
    dryRun,
    status,
    plannedWrites: [],
    plannedRemovals: [],
    writtenFiles: [],
    replacedFiles: [],
    removedFiles: [],
    skippedFiles: [],
    conflicts: [],
  };
}

async function cleanLegacyBootstrap(
  skillsDir: string,
  res: BootstrapLifecycleResult,
  dryRun: boolean,
): Promise<void> {
  const legacyDir = path.join(skillsDir, legacyBootstrapSkillName);
  const legacySkill = await readOpt(path.join(legacyDir, "SKILL.md"));
  if (legacySkill === undefined || !isManagedSkill(legacySkill)) return;
  for (const f of [
    path.join(legacyDir, "SKILL.md"),
    ...bootstrapReferenceTemplatePaths.map((tp) => path.join(legacyDir, "references", tp)),
  ]) {
    if ((await readOpt(f)) === undefined) continue;
    res.plannedRemovals.push(f);
    if (!dryRun) {
      await rm(f, { force: true });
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
  const p = bootstrapAgentProfiles[options.agent];
  const targetDirectory = resolveDir(env, p.targetDirectoryEnv, p.targetDirectory);
  const skillsDirectory = path.join(targetDirectory, "skills");
  const skillDirectory = path.join(skillsDirectory, skillName);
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

async function checkBootstrapTargetPaths(
  target: ReturnType<typeof resolveBootstrapTarget>,
): Promise<
  { state: "unmanaged-conflict" | "unwritable-target"; path: string; reason: string } | undefined
> {
  for (const dir of [
    target.targetDirectory,
    target.skillsDirectory,
    target.skillDirectory,
    path.join(target.skillDirectory, "references"),
  ]) {
    const st = await lstatKind(dir);
    if (st === "inaccessible")
      return {
        state: "unwritable-target",
        path: dir,
        reason: "Bootstrap target path cannot be inspected.",
      };
    if (st === "blocked" || (st !== undefined && !st.isDirectory())) {
      return {
        state: "unmanaged-conflict",
        path: dir,
        reason: "Existing bootstrap path is not a managed skill directory.",
      };
    }
    if (st === undefined) {
      let cur = path.dirname(dir);
      while (true) {
        const pst = await lstatKind(cur);
        if (pst === "inaccessible")
          return {
            state: "unwritable-target",
            path: cur,
            reason: "Bootstrap target parent directory cannot be inspected.",
          };
        if (pst !== undefined && pst !== "blocked") {
          if (
            !pst.isDirectory() ||
            !(await canAccess(cur, constants.R_OK | constants.W_OK | constants.X_OK))
          ) {
            return {
              state: "unwritable-target",
              path: cur,
              reason: "Bootstrap target parent directory is not readable and writable.",
            };
          }
          break;
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      continue;
    }
    if (!(await canAccess(dir, constants.R_OK | constants.W_OK | constants.X_OK))) {
      return {
        state: "unwritable-target",
        path: dir,
        reason: "Bootstrap target directory is not readable and writable.",
      };
    }
  }
  for (const file of renderBootstrapAgent({ agent: target.agent }).files) {
    const abs = path.join(target.targetDirectory, file.path);
    const st = await lstatKind(abs);
    if (st === "inaccessible")
      return {
        state: "unwritable-target",
        path: abs,
        reason: "Bootstrap target file cannot be inspected.",
      };
    if (st === "blocked" || (st !== undefined && !st.isFile())) {
      return {
        state: "unmanaged-conflict",
        path: abs,
        reason: "Existing bootstrap path is not a regular managed file.",
      };
    }
    if (st !== undefined && !(await canAccess(abs, constants.R_OK | constants.W_OK))) {
      return {
        state: "unwritable-target",
        path: abs,
        reason: "Bootstrap target file is not readable and writable.",
      };
    }
  }
  return undefined;
}

function computeDrift(actual: string | undefined, expected: string): BootstrapVersionDrift {
  if (!actual || !/^\d+(?:\.\d+)*$/.test(actual) || !/^\d+(?:\.\d+)*$/.test(expected))
    return "unknown";
  const a = actual.split(".").map(Number);
  const b = expected.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff < 0 ? "older" : "newer";
  }
  return "unknown";
}

function extractFrontmatter(contents: string): string | undefined {
  if (!contents.startsWith("---\n")) return undefined;
  const end = contents.indexOf("\n---", 4);
  return end === -1 ? undefined : contents.slice(4, end);
}

function fmMeta(frontmatter: string, key: string): string | undefined {
  let inMeta = false;
  const prefix = `  ${key}:`;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inMeta = line.trim() === "metadata:";
      continue;
    }
    if (inMeta && line.startsWith(prefix)) {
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
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw Object.assign(new Error(`Path resolves outside workspace: ${input}`), {
      code: "PATH_OUTSIDE_WORKSPACE" as const,
      workspaceRoot: resolvedRoot,
      input,
    });
  }
  return resolved;
}

async function realpathPrefix(
  candidate: string,
  workspaceRoot: string,
  input: string,
): Promise<string> {
  const tail: string[] = [];
  let cur = candidate;
  const fail = () =>
    Object.assign(new Error(`Path resolves outside workspace: ${input}`), {
      code: "PATH_OUTSIDE_WORKSPACE" as const,
      workspaceRoot,
      input,
    });
  while (true) {
    try {
      return path.join(await realpath(cur), ...tail.reverse());
    } catch (error) {
      const code = nodeErrorCode(error);
      if (code === "ELOOP") throw fail();
      if (code !== "ENOENT") throw error;
      try {
        if ((await lstat(cur)).isSymbolicLink()) throw fail();
      } catch (e) {
        if (nodeErrorCode(e) !== "ENOENT") throw e;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(candidate);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function readOpt(p: string): Promise<string | undefined> {
  try {
    return await readFile(p, "utf8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isDirectory();
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function lstatKind(p: string) {
  try {
    return await lstat(p);
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR") return "blocked" as const;
    if (code === "EACCES" || code === "EPERM") return "inaccessible" as const;
    throw error;
  }
}

async function canAccess(p: string, mode: number): Promise<boolean> {
  try {
    await access(p, mode);
    return true;
  } catch (error) {
    if (nodeErrorCode(error) !== undefined) return false;
    throw error;
  }
}

async function writeRendered(p: string, contents: string): Promise<void> {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, contents, "utf8");
}

async function rmEmpty(p: string): Promise<void> {
  try {
    await rmdir(p);
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}
