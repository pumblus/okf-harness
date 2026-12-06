import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildNativeHostSmokeEnv,
  resolveLocalBinPath,
  shouldRunWithShell,
} from "../../../scripts/smoke-npm-tarballs.mjs";

const ALLOWED_HOST_KEYS = new Set([
  "PATH",
  "Path",
  "SystemRoot",
  "ComSpec",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NPM_CONFIG_REGISTRY",
]);

describe("npm tarball smoke helpers", () => {
  it("uses Windows command shims for local package bins", () => {
    const installDir = path.win32.join("C:\\Users\\Eric", "OKF Harness", "install");
    const okfhShim = path.win32.join(installDir, "node_modules", ".bin", "okfh.cmd");

    expect(resolveLocalBinPath(installDir, "okfh", "win32")).toBe(okfhShim);
    expect(shouldRunWithShell("pnpm", "win32")).toBe(true);
    expect(shouldRunWithShell("npm", "win32")).toBe(true);
    expect(shouldRunWithShell(okfhShim, "win32")).toBe(true);
    expect(shouldRunWithShell("pnpm", "darwin")).toBe(false);
  });

  it("isolates native host smoke config paths", () => {
    const env = buildNativeHostSmokeEnv(
      {
        PATH: "/usr/bin",
        OPENCODE_CONFIG_DIR: "/real/opencode",
        XDG_CONFIG_HOME: "/real/xdg",
        NPM_CONFIG_USERCONFIG: "/real/npmrc",
        HTTPS_PROXY: "http://proxy.example",
      },
      {
        home: "/tmp/home",
        xdgCacheHome: "/tmp/cache",
        xdgConfigHome: "/tmp/config",
        xdgDataHome: "/tmp/data",
        opencodeConfigDir: "/tmp/opencode",
      },
    );

    expect(env).toMatchObject({
      HOME: "/tmp/home",
      USERPROFILE: "/tmp/home",
      XDG_CACHE_HOME: "/tmp/cache",
      XDG_CONFIG_HOME: "/tmp/config",
      XDG_DATA_HOME: "/tmp/data",
      OPENCODE_CONFIG_DIR: "/tmp/opencode",
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://proxy.example",
    });
    expect(env.NPM_CONFIG_USERCONFIG).toBeUndefined();
  });

  it("[P9, f503959, ef55238, 69fa28f] resolves local bin shims and shell rules across OSes and paths with spaces", () => {
    const segArb = fc.stringMatching(/^[A-Za-z0-9 _.-]{1,14}$/).filter((s) => {
      const t = s.trim();
      return t.length > 0 && t !== "." && t !== "..";
    });
    const binArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,16}$/);

    fc.assert(
      fc.property(
        fc.array(segArb, { minLength: 1, maxLength: 4 }),
        binArb,
        fc.constantFrom("win32", "darwin", "linux"),
        (segs, binName, platform) => {
          const installDir = platform === "win32" ? `C:\\${segs.join("\\")}` : `/${segs.join("/")}`;
          const resolved = resolveLocalBinPath(installDir, binName, platform);
          if (platform === "win32") {
            expect(resolved).toBe(
              path.win32.join(installDir, "node_modules", ".bin", `${binName}.cmd`),
            );
            expect(shouldRunWithShell(resolved, "win32")).toBe(true);
            expect(shouldRunWithShell(resolved, "linux")).toBe(false);
          } else {
            expect(resolved).toBe(path.join(installDir, "node_modules", ".bin", binName));
            expect(shouldRunWithShell(resolved, platform)).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(
          "npm",
          "NPM",
          "pnpm",
          "PNPM",
          "node",
          "git",
          "okfh",
          "okfh.cmd",
          "tool.CMD",
          "tool.exe",
        ),
        fc.constantFrom("win32", "darwin", "linux"),
        (cmd, platform) => {
          const expected =
            platform === "win32" &&
            (cmd.toLowerCase() === "npm" ||
              cmd.toLowerCase() === "pnpm" ||
              cmd.toLowerCase().endsWith(".cmd"));
          expect(shouldRunWithShell(cmd, platform)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("[P9, ef55238] isolates native host smoke env without leaking non-allowlisted host variables", () => {
    const allowedKeyArb = fc.constantFrom(...ALLOWED_HOST_KEYS);
    const forbiddenKeyArb = fc.constantFrom(
      "NPM_CONFIG_USERCONFIG",
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "OPENAI_API_KEY",
      "HOME",
      "USERPROFILE",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "OPENCODE_CONFIG_DIR",
    );
    const valArb = fc.stringMatching(/^[A-Za-z0-9_/:.\\ -]{1,24}$/);

    fc.assert(
      fc.property(
        fc.dictionary(fc.oneof(allowedKeyArb, forbiddenKeyArb), valArb, { maxKeys: 10 }),
        fc.option(valArb, { nil: undefined }),
        (baseEnv, opencodeConfigDir) => {
          const paths = {
            home: "/isolated/home",
            xdgCacheHome: "/isolated/cache",
            xdgConfigHome: "/isolated/config",
            xdgDataHome: "/isolated/data",
            ...(opencodeConfigDir === undefined ? {} : { opencodeConfigDir }),
          };
          const out = buildNativeHostSmokeEnv(baseEnv, paths);
          expect(out.HOME).toBe(paths.home);
          expect(out.USERPROFILE).toBe(paths.home);
          expect(out.XDG_CACHE_HOME).toBe(paths.xdgCacheHome);
          expect(out.XDG_CONFIG_HOME).toBe(paths.xdgConfigHome);
          expect(out.XDG_DATA_HOME).toBe(paths.xdgDataHome);
          if (opencodeConfigDir === undefined) {
            expect("OPENCODE_CONFIG_DIR" in out).toBe(false);
          } else {
            expect(out.OPENCODE_CONFIG_DIR).toBe(opencodeConfigDir);
          }
          for (const [k, v] of Object.entries(baseEnv)) {
            if (ALLOWED_HOST_KEYS.has(k)) expect(out[k]).toBe(v);
            else if (
              ![
                "HOME",
                "USERPROFILE",
                "XDG_CACHE_HOME",
                "XDG_CONFIG_HOME",
                "XDG_DATA_HOME",
                "OPENCODE_CONFIG_DIR",
              ].includes(k)
            ) {
              expect(k in out).toBe(false);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
