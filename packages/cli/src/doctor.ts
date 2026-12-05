import { access, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  AgentAdapter,
  BootstrapAgent,
  NativeIntegrationVerificationResult,
  ProbeRunner,
  readBootstrapAgentStatus,
  supportedNativeIntegrationProfiles,
} from "@okf-harness/agent-pack";
import * as pack from "@okf-harness/agent-pack";
import * as core from "@okf-harness/core";

export type DoctorCheckStatus = "pass" | "warn" | "fail" | "skip";
export type DoctorCheck = {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  message: string;
  details?: Record<string, unknown>;
};
export type DoctorCheckGroupId =
  | "runtime"
  | "nativeIntegrations"
  | "legacyBootstrapFallback"
  | "workspace";
export type DoctorCheckSummary = { pass: number; warn: number; fail: number; skip: number };
export type DoctorCheckGroup = {
  id: DoctorCheckGroupId;
  label: string;
  ok: boolean;
  checks: DoctorCheck[];
  summary: DoctorCheckSummary;
};
export type DoctorCheckGroups = Record<DoctorCheckGroupId, DoctorCheckGroup>;
export type RunExecutable = ProbeRunner;
export type RunDoctorOptions = {
  workspaceRoot?: string | undefined;
  startDir?: string | undefined;
  dev?: boolean | undefined;
  runtimePlatform?: NodeJS.Platform | string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  runExecutable?: RunExecutable | undefined;
  readBootstrapStatus?: typeof readBootstrapAgentStatus | undefined;
};
export type DoctorResult = Awaited<ReturnType<typeof runDoctor>>;

const chk = (
  id: string,
  label: string,
  status: DoctorCheckStatus,
  message: string,
  details?: Record<string, unknown>,
): DoctorCheck => ({ id, label, status, message, ...(details === undefined ? {} : { details }) });

const summarize = (checks: DoctorCheck[]): DoctorCheckSummary => {
  const s = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) s[c.status] += 1;
  return s;
};
const group = (id: DoctorCheckGroupId, label: string, checks: DoctorCheck[]): DoctorCheckGroup => {
  const summary = summarize(checks);
  return { id, label, ok: summary.fail === 0, checks, summary };
};

export async function runDoctor(options: RunDoctorOptions = {}) {
  const platform = options.runtimePlatform ?? process.platform;
  const env = options.env ?? process.env;
  const runExe = options.runExecutable ?? pack.defaultProbeRunner;
  const readBoot = options.readBootstrapStatus ?? pack.readBootstrapAgentStatus;

  const installs = await pack.detectShadowingGlobalInstalls({
    env,
    runCommand: runExe,
    runtimePlatform: platform,
  });
  const clearCmd = [
    pack.shadowingGlobalInstallCleanupCommand.command,
    ...pack.shadowingGlobalInstallCleanupCommand.args,
  ].join(" ");
  const platLabel = { darwin: "macOS", win32: "Windows", linux: "Linux" }[platform] ?? null;
  const nodeVer = process.versions.node;
  const nodeOk = (Number.parseInt(nodeVer.split(".")[0] ?? "", 10) || 0) >= 22;

  const shadowMsg =
    installs.length === 0
      ? "Shadowing global runtime check passed: no shadowing global install was detected."
      : `Shadowing global runtime check warning: ${installs.map((i) => i.label).join(" and ")} can write workspaces outside their runtime pins. Clear with ${clearCmd}.`;
  const platMsg = platLabel
    ? `Runtime check passed: ${platLabel} is supported by OKF Harness.`
    : `Runtime check failed: Node platform ${platform} is not supported by OKF Harness.`;
  const platDet = {
    nodePlatform: platform,
    okfHarnessPlatform: platLabel,
    supported: platLabel !== null,
  };
  const nodeMsg = nodeOk
    ? `Runtime check passed: Node.js ${nodeVer} satisfies the >=22 runtime requirement.`
    : `Runtime check failed: Node.js ${nodeVer} does not satisfy the >=22 runtime requirement.`;
  const nodeDet = nodeOk ? { version: nodeVer } : { version: nodeVer, required: ">=22.0.0" };

  const runtimeChecks: DoctorCheck[] = [
    chk(
      "runtime-okfh",
      "okfh CLI",
      "pass",
      "Runtime check passed: the current okfh CLI entrypoint is running.",
      { argv0: process.argv[1] ?? null, pid: process.pid },
    ),
    chk(
      "runtime-shadowing-global",
      "Shadowing global runtime",
      installs.length === 0 ? "pass" : "warn",
      shadowMsg,
      { installs, clearingCommand: clearCmd },
    ),
    chk("runtime-platform", "Runtime platform", platLabel ? "pass" : "fail", platMsg, platDet),
    chk("runtime-node", "Node.js", nodeOk ? "pass" : "fail", nodeMsg, nodeDet),
    await checkExe(
      platform,
      runExe,
      "git",
      "runtime-recovery",
      "Workspace recovery",
      "workspace recovery dependency is unavailable.",
      "workspace recovery",
    ),
  ];
  if (options.dev === true) {
    runtimeChecks.push(
      await checkExe(
        platform,
        runExe,
        "pnpm",
        "runtime-pnpm",
        "pnpm",
        "pnpm executable was not found.",
        undefined,
        "pnpm ",
      ),
    );
  }

  const [nativeNested, legacyBootstrapFallbackChecks] = await Promise.all([
    Promise.all(
      pack.supportedNativeIntegrationProfiles.map((p) => checkNative(p, env, platform, runExe)),
    ),
    Promise.all(pack.supportedBootstrapAgents.map((a) => checkHostEntrypoint(a, readBoot))),
  ]);
  const nativeIntegrationChecks = nativeNested.flat();

  const workspaceChecks: DoctorCheck[] = [];
  let workspace: string | null = null;
  try {
    workspace = await core.resolveWorkspaceRoot({
      workspaceRoot: options.workspaceRoot,
      startDir: options.startDir,
    });
  } catch (e) {
    if (!(e instanceof core.WorkspaceResolutionError)) throw e;
    const msg =
      options.workspaceRoot === undefined
        ? "Workspace check warning: no okfh.config.yaml was found from the current directory or its parents."
        : "Workspace check failed: the requested workspace could not be resolved.";
    workspaceChecks.push(
      chk(
        "workspace-resolution",
        "Workspace resolution",
        options.workspaceRoot === undefined ? "warn" : "fail",
        msg,
        { startDir: e.startDir },
      ),
    );
  }

  if (workspace === null) {
    for (const [id, label, pfx] of [
      ["workspace-status", "Workspace status", "Workspace check"],
      ["workspace-runtime-pin", "Workspace runtime pin", "Workspace runtime pin check"],
      ["workspace-adapter-claude", "Claude Code adapter", "Workspace adapter check"],
      ["workspace-adapter-codex", "Codex adapter", "Workspace adapter check"],
    ] as const) {
      workspaceChecks.push(chk(id, label, "skip", `${pfx} skipped: no workspace was resolved.`));
    }
  } else {
    workspaceChecks.push(
      ...(await Promise.all([
        checkWsStatus(workspace),
        checkRuntimePin(workspace),
        checkAdapter(workspace, "claude"),
        checkAdapter(workspace, "codex"),
      ])),
    );
  }

  const groups: DoctorCheckGroups = {
    runtime: group("runtime", "Runtime", runtimeChecks),
    nativeIntegrations: group("nativeIntegrations", "Native integrations", nativeIntegrationChecks),
    legacyBootstrapFallback: group(
      "legacyBootstrapFallback",
      "Legacy bootstrap fallback",
      legacyBootstrapFallbackChecks,
    ),
    workspace: group("workspace", "Workspace", workspaceChecks),
  };
  const checks = [
    ...runtimeChecks,
    ...nativeIntegrationChecks,
    ...legacyBootstrapFallbackChecks,
    ...workspaceChecks,
  ];
  const summary = summarize(checks);
  return { ok: summary.fail === 0, workspace, checks, groups, summary };
}

async function checkExe(
  platform: NodeJS.Platform | string,
  runExe: RunExecutable,
  exe: string,
  id: string,
  label: string,
  missingMsg: string,
  publicName?: string,
  prefix = "",
): Promise<DoctorCheck> {
  try {
    const { stdout, stderr } = await runExe(exe, ["--version"], {
      shell: pack.shouldUseWindowsShell(platform, exe),
    });
    const out = `${stdout}${stderr}`.trim();
    const msg = publicName
      ? `Runtime check passed: ${publicName} is available.`
      : out.length > 0
        ? `Runtime check passed: ${prefix}${out}`
        : `Runtime check passed: ${exe} is available.`;
    return chk(id, label, "pass", msg, { executable: publicName ?? exe });
  } catch (e) {
    const msg =
      pack.nodeErrorCode(e) === "ENOENT"
        ? `Runtime check failed: ${missingMsg}`
        : `Runtime check failed: ${publicName ?? exe} check failed.`;
    const det = publicName
      ? { executable: publicName }
      : { executable: exe, error: e instanceof Error ? e.message : String(e) };
    return chk(id, label, "fail", msg, det);
  }
}

async function checkHostEntrypoint(
  agent: BootstrapAgent,
  readBoot: typeof readBootstrapAgentStatus,
): Promise<DoctorCheck> {
  const id = `global-bootstrap-${agent}`;
  const repairCommand = `okfh bootstrap repair --agents ${agent} --json`;
  let st: Awaited<ReturnType<typeof readBootstrapAgentStatus>>;
  try {
    st = await readBoot({ agent });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const msg = `Host entrypoint check warning: ${agent} status could not be read.`;
    return chk(id, `${agent} host entrypoint`, "warn", msg, { agent, error, repairCommand });
  }
  const label = `${st.detection.label} host entrypoint`;
  const base = {
    agent,
    detected: st.detection.detected,
    state: st.state,
    targetDirectory: st.targetDirectory,
    skillPath: st.skillPath,
    next: st.next,
  };
  if (st.state === "installed") {
    const msg = `Host entrypoint check passed: ${st.detection.label} has the unified skill installed.`;
    return chk(id, label, "pass", msg, base);
  }
  if (!st.detection.detected) {
    const msg = `Host entrypoint check skipped: ${st.detection.label} was not detected.`;
    return chk(id, label, "skip", msg, base);
  }
  const det = {
    ...base,
    reason: st.reason ?? null,
    blockedPath: st.blockedPath ?? null,
    conflictPath: st.conflictPath ?? null,
    repairCommand,
  };
  const msg = `Host entrypoint check warning: ${st.detection.label} status is ${st.state}.`;
  return chk(id, label, "warn", msg, det);
}

async function checkNative(
  p: (typeof supportedNativeIntegrationProfiles)[number],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform | string,
  runExe: RunExecutable,
): Promise<DoctorCheck[]> {
  const executablePath = await pack.findExecutable(p.command, env);
  const hostDet = {
    agent: p.id,
    command: p.command,
    installCommand: `npx @okf-harness/setup@latest --agents ${p.id}`,
    verifiesIntegrationInstall: false,
  };
  const probeCommand = p.verification.commands
    .map((c) => [c.command, ...c.args].join(" "))
    .join(" && ");
  const vDetails = (res: NativeIntegrationVerificationResult) => ({
    agent: p.id,
    probeCommand,
    outcome: res.outcome,
    reason: res.reason,
    expectedIdentity: res.expectedIdentity,
    ...(res.exitCode === undefined ? {} : { exitCode: res.exitCode }),
  });
  const cliId = `native-host-cli-${p.id}`;
  const cliLabel = `${p.label} host CLI`;
  const intId = `native-integration-${p.id}`;
  const intLabel = `${p.label} native integration`;

  if (!executablePath) {
    const unavail: NativeIntegrationVerificationResult = {
      outcome: "unavailable",
      reason: "probe-command-unavailable",
      expectedIdentity: p.verification.expectedIdentity,
    };
    const m1 = `Native host check skipped: ${p.label} CLI was not detected.`;
    const m2 = `Native integration verification skipped: ${p.label} CLI was not detected.`;
    return [
      chk(cliId, cliLabel, "skip", m1, hostDet),
      chk(intId, intLabel, "skip", m2, vDetails(unavail)),
    ];
  }
  const probes = await pack.probeCommands(p.verification.commands, runExe, {
    env,
    invocation: (cmd) => pack.windowsShellInvocation(cmd, executablePath, platform),
  });
  const res = pack.verifyNativeIntegration(p.verification, probes);
  const msg =
    res.outcome === "verified"
      ? `Native integration verification passed: ${p.label} recognizes the expected OKF Harness integration.`
      : res.outcome === "unavailable"
        ? `Native integration verification warning: ${p.label} probe is unavailable (${res.reason}). Update ${p.label} and retry doctor; the listed probe must be supported.`
        : `Native integration verification warning: ${p.label} did not verify the expected integration (${res.reason}). Run npx @okf-harness/setup@latest --agents ${p.id} --yes, then retry doctor.`;
  const passMsg = `Native host check passed: ${p.label} CLI was detected.`;
  return [
    chk(cliId, cliLabel, "pass", passMsg, { ...hostDet, executablePath }),
    chk(intId, intLabel, res.outcome === "verified" ? "pass" : "warn", msg, vDetails(res)),
  ];
}

async function checkWsStatus(workspaceRoot: string): Promise<DoctorCheck> {
  const s = await core.readWorkspaceStatus(workspaceRoot);
  if (!s.initialized) {
    const msg =
      "Workspace check failed: workspace is not initialized or okfh.config.yaml is invalid.";
    return chk("workspace-status", "Workspace status", "fail", msg, {
      workspace: s.workspaceRoot,
      lintIssues: s.lint.issues.length,
    });
  }
  const name = s.name ?? workspaceRoot;
  const msg = s.lint.ok
    ? `Workspace check passed: ${name} is initialized and lint passes.`
    : `Workspace check warning: ${name} is initialized but lint has issues.`;
  return chk("workspace-status", "Workspace status", s.lint.ok ? "pass" : "warn", msg, {
    workspace: s.workspaceRoot,
    name: s.name ?? null,
    wikiFiles: s.wikiFiles,
    concepts: s.concepts,
    lintOk: s.lint.ok,
    lintIssues: s.lint.issues.length,
  });
}

async function checkRuntimePin(workspaceRoot: string): Promise<DoctorCheck> {
  const cfg = await core.readWorkspaceConfig(workspaceRoot);
  if (!cfg.ok) {
    const msg = "Workspace runtime pin check warning: okfh.config.yaml could not be read.";
    return chk("workspace-runtime-pin", "Workspace runtime pin", "warn", msg, {
      workspace: workspaceRoot,
      issues: cfg.issues,
    });
  }
  const pin = cfg.config.runtime?.version;
  if (pin !== undefined) {
    const msg = `Workspace runtime pin check passed: this workspace is pinned to Harness runtime ${pin}.`;
    return chk("workspace-runtime-pin", "Workspace runtime pin", "pass", msg, {
      workspace: workspaceRoot,
      pinnedVersion: pin,
    });
  }
  const adoptArgs = [
    "--yes",
    "--package",
    `@okf-harness/cli@${core.harnessRuntimeVersion}`,
    "okfh",
    "adopt-runtime",
    "--workspace",
    workspaceRoot,
    "--json",
  ];
  const msg = "Workspace runtime pin check warning: this workspace records no runtime pin.";
  return chk("workspace-runtime-pin", "Workspace runtime pin", "warn", msg, {
    workspace: workspaceRoot,
    pinnedVersion: null,
    adoptCommand: { command: "npx", args: adoptArgs },
  });
}

async function checkAdapter(workspaceRoot: string, adapter: AgentAdapter): Promise<DoctorCheck> {
  const r = pack.renderAgentAdapter({ adapter });
  const label = adapter === "claude" ? "Claude Code" : "Codex";
  const [rootTxt, ...exists] = await Promise.all([
    readFile(path.join(workspaceRoot, r.rootGuidancePath), "utf8").catch((e) =>
      pack.nodeErrorCode(e) === "ENOENT" ? undefined : Promise.reject(e),
    ),
    ...r.files.map((f) =>
      access(path.join(workspaceRoot, f.path)).then(
        () => true,
        (e) => (pack.nodeErrorCode(e) === "ENOENT" ? false : Promise.reject(e)),
      ),
    ),
  ]);
  const missingFiles = r.files.filter((_, i) => !exists[i]).map((f) => f.path);
  const hasManagedBlock =
    rootTxt?.includes(r.managedBlockStart) === true && rootTxt.includes(r.managedBlockEnd);
  const id = `workspace-adapter-${adapter}`;
  const chkLabel = `${label} adapter`;
  const base = { rootGuidance: r.rootGuidancePath, skillRoot: r.skillRoot };
  if (missingFiles.length === 0 && hasManagedBlock) {
    const msg = `Workspace adapter check passed: ${label} adapter files are installed.`;
    return chk(id, chkLabel, "pass", msg, base);
  }
  const repairCommand = `okfh agent install ${adapter} --workspace <workspace> --json`;
  const msg = `Workspace adapter check warning: ${label} adapter support is incomplete.`;
  return chk(id, chkLabel, "warn", msg, { ...base, hasManagedBlock, missingFiles, repairCommand });
}
