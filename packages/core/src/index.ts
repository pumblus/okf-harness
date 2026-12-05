export const packageInfo = {
  name: "@okf-harness/core",
  role: "core",
} as const;

export type PackageInfo = typeof packageInfo;

export * from "./okf.js";
export * from "./query.js";
export * from "./sources.js";
export * from "./validation.js";
