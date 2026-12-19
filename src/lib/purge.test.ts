import { describe, it, expect } from "vitest";
import { hasPurgeRules } from "./purge";

describe("hasPurgeRules", () => {
  it("needs a real exclude pattern or an exclude file", () => {
    expect(hasPurgeRules({ excludes: [], excludeFiles: [] })).toBe(false);
    expect(hasPurgeRules({ excludes: ["  ", "# note"], excludeFiles: [{ path: " ", ignoreCase: false }] })).toBe(false);
    expect(hasPurgeRules({ excludes: ["node_modules"], excludeFiles: [] })).toBe(true);
    expect(hasPurgeRules({ excludes: [], excludeFiles: [{ path: "/x.txt", ignoreCase: true }] })).toBe(true);
  });
});
