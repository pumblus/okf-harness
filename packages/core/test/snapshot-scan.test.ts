import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkspaceGraphData,
  checkWorkspace,
  lintWorkspace,
  planEvidenceBrief,
  readWorkspaceDocument,
  readWorkspaceStatus,
  searchWorkspace,
} from "../src/index.js";
import { copyValidWorkspace } from "./helpers.js";

vi.mock("../src/okf.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/okf.js")>();
  return { ...actual, scanConcepts: vi.fn(actual.scanConcepts) };
});

import { scanConcepts } from "../src/okf.js";

const mockedScanConcepts = vi.mocked(scanConcepts);

describe("one workspace snapshot per entry point", () => {
  beforeEach(() => {
    mockedScanConcepts.mockClear();
  });

  it("readWorkspaceDocument uses single-file fast path without full scanConcepts", async () => {
    await readWorkspaceDocument({
      workspaceRoot: await copyValidWorkspace(),
      target: "topics/llm-wiki",
    });
    expect(mockedScanConcepts).toHaveBeenCalledTimes(0);
  });

  it.each([
    ["searchWorkspace", (ws: string) => searchWorkspace({ workspaceRoot: ws, query: "LLM Wiki" })],
    ["buildWorkspaceGraphData", (ws: string) => buildWorkspaceGraphData({ workspaceRoot: ws })],
    [
      "planEvidenceBrief",
      (ws: string) => planEvidenceBrief({ workspaceRoot: ws, question: "LLM Wiki" }),
    ],
    ["checkWorkspace", (ws: string) => checkWorkspace(ws)],
    ["readWorkspaceStatus", (ws: string) => readWorkspaceStatus(ws)],
    ["lintWorkspace", (ws: string) => lintWorkspace(ws)],
  ] as const)("%s scans once", async (_name, run) => {
    await run(await copyValidWorkspace());
    expect(mockedScanConcepts).toHaveBeenCalledTimes(1);
  });
});
