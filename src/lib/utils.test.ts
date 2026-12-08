import { describe, it, expect } from "vitest";
import { isPermissionWarning, mergeTags, withKeepTags, isWindowsUserAgent, localPathError, needsFullDiskAccess, parsePackSize, parseRetention, planMatchesFilter, planReadPaths, retentionToFields, sortPaths, uniqueCopyName } from "./utils";

describe("needsFullDiskAccess", () => {
  describe("~/Library paths", () => {
    it("matches /Library at the root", () => {
      expect(needsFullDiskAccess("/Library")).toBe(true);
    });

    it("matches /Library/ with trailing slash", () => {
      expect(needsFullDiskAccess("/Library/")).toBe(true);
    });

    it("matches /Library subdirectories", () => {
      expect(needsFullDiskAccess("/Library/Keychains")).toBe(true);
      expect(needsFullDiskAccess("/Users/alice/Library")).toBe(true);
      expect(needsFullDiskAccess("/Users/alice/Library/Mail")).toBe(true);
    });

    it("does not match paths where Library is not a standalone segment", () => {
      expect(needsFullDiskAccess("/Users/alice/MyLibrary")).toBe(false);
      expect(needsFullDiskAccess("/Users/alice/MyLibraryFiles")).toBe(false);
    });
  });

  describe("/System paths", () => {
    it("matches /System exactly", () => {
      expect(needsFullDiskAccess("/System")).toBe(true);
    });

    it("matches /System/ with trailing slash", () => {
      expect(needsFullDiskAccess("/System/")).toBe(true);
    });

    it("matches /System subdirectories", () => {
      expect(needsFullDiskAccess("/System/Library")).toBe(true);
      expect(needsFullDiskAccess("/System/Volumes")).toBe(true);
    });

    it("does not match paths that merely start with System", () => {
      expect(needsFullDiskAccess("/Systems")).toBe(false);
      expect(needsFullDiskAccess("/System2")).toBe(false);
    });
  });

  describe("/private paths", () => {
    it("matches /private exactly", () => {
      expect(needsFullDiskAccess("/private")).toBe(true);
    });

    it("matches /private subdirectories", () => {
      expect(needsFullDiskAccess("/private/var")).toBe(true);
      expect(needsFullDiskAccess("/private/etc")).toBe(true);
    });

    it("does not match paths that merely contain private", () => {
      expect(needsFullDiskAccess("/not-private")).toBe(false);
      expect(needsFullDiskAccess("/Users/alice/private-files")).toBe(false);
    });
  });

  describe("/var paths", () => {
    it("matches /var exactly", () => {
      expect(needsFullDiskAccess("/var")).toBe(true);
    });

    it("matches /var subdirectories", () => {
      expect(needsFullDiskAccess("/var/log")).toBe(true);
      expect(needsFullDiskAccess("/var/db")).toBe(true);
    });

    it("does not match paths that merely contain var", () => {
      expect(needsFullDiskAccess("/vars")).toBe(false);
      expect(needsFullDiskAccess("/Users/alice/var-backup")).toBe(false);
    });
  });

  describe("normal user paths", () => {
    it("returns false for common home directory paths", () => {
      expect(needsFullDiskAccess("/Users/alice/Documents")).toBe(false);
      expect(needsFullDiskAccess("/Users/alice/Desktop")).toBe(false);
      expect(needsFullDiskAccess("/Users/alice/Downloads")).toBe(false);
      expect(needsFullDiskAccess("/home/alice")).toBe(false);
    });

    it("returns false for other system paths", () => {
      expect(needsFullDiskAccess("/usr/local")).toBe(false);
      expect(needsFullDiskAccess("/opt")).toBe(false);
      expect(needsFullDiskAccess("/Applications")).toBe(false);
    });

    it("returns false for empty string", () => {
      expect(needsFullDiskAccess("")).toBe(false);
    });
  });
});

describe("isWindowsUserAgent", () => {
  it("matches WebView2 on Windows", () => {
    expect(isWindowsUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0")).toBe(true);
  });
  it("does not match WKWebView on macOS", () => {
    expect(isWindowsUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(false);
  });
  it("does not match WebKitGTK on Linux", () => {
    expect(isWindowsUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)")).toBe(false);
  });
});

describe("localPathError", () => {
  it.each(["/", "/home/me/backups", "/Volumes/My Disk/repo"])("accepts %s on macOS/Linux", (p) => {
    expect(localPathError(p, false)).toBeNull();
  });
  it.each(["C:\\Backups", "d:/backups", "\\\\server\\share\\repo"])("accepts %s on Windows", (p) => {
    expect(localPathError(p, true)).toBeNull();
  });
  it.each(["", "~/backups", "backups/repo", "./repo", '"/home/me"', "'/home/me'", "s3:bucket", "C:\\Backups"])(
    "rejects %s on macOS/Linux",
    (p) => {
      expect(localPathError(p, false)).toMatch(/full path/);
    },
  );
  it.each(["", "~\\backups", "backups", '"C:\\Backups"', "C:", "C:repo", "\\repo", "/home/me", "s3:bucket"])(
    "rejects %s on Windows",
    (p) => {
      expect(localPathError(p, true)).toMatch(/full path/);
    },
  );
});

describe("parsePackSize", () => {
  it("treats blank as restic's default", () => {
    expect(parsePackSize("")).toEqual({ value: undefined });
    expect(parsePackSize("   ")).toEqual({ value: undefined });
  });
  it("accepts whole numbers in 4–128, trimming whitespace", () => {
    expect(parsePackSize("4")).toEqual({ value: 4 });
    expect(parsePackSize("64")).toEqual({ value: 64 });
    expect(parsePackSize("128")).toEqual({ value: 128 });
    expect(parsePackSize(" 64 ")).toEqual({ value: 64 });
  });
  it("rejects out-of-range values", () => {
    expect(parsePackSize("3")).toHaveProperty("error");
    expect(parsePackSize("0")).toHaveProperty("error");
    expect(parsePackSize("129")).toHaveProperty("error");
  });
  it("rejects non-integers instead of truncating them", () => {
    for (const bad of ["12.5", "-4", "1e2", "abc", "6 4"]) {
      expect(parsePackSize(bad)).toHaveProperty("error");
    }
  });
});

describe("planReadPaths", () => {
  it("includes source paths, path-list files and exclude-file paths", () => {
    expect(
      planReadPaths({
        paths: ["/a"],
        filesFrom: ["/l"],
        excludeFiles: [{ path: "/x", ignoreCase: false }, { path: "/y", ignoreCase: true }],
      }),
    ).toEqual(["/a", "/l", "/x", "/y"]);
  });

  it("lets a protected list file trigger the Full Disk Access check", () => {
    const plan = {
      paths: ["/Users/alice/Documents"],
      filesFrom: [],
      excludeFiles: [{ path: "/Users/alice/Library/ex.txt", ignoreCase: false }],
    };
    expect(planReadPaths(plan).some(needsFullDiskAccess)).toBe(true);
  });
});

describe("isPermissionWarning", () => {
  it("matches Unix and Windows permission wording", () => {
    expect(isPermissionWarning("open /etc/shadow: permission denied")).toBe(true);
    expect(isPermissionWarning("Operation not permitted")).toBe(true);
    expect(isPermissionWarning("Access is denied.")).toBe(true);
  });

  it("does not match other read errors", () => {
    expect(isPermissionWarning("Source path not found")).toBe(false);
    expect(isPermissionWarning("input/output error")).toBe(false);
  });
});

describe("parseRetention", () => {
  const blank = { keepLast: "", keepDaily: "", keepWeekly: "", keepMonthly: "", keepYearly: "" };
  it("treats all-blank as no retention", () => {
    expect(parseRetention(blank)).toEqual({ value: undefined });
    expect(parseRetention({ ...blank, keepLast: "  " })).toEqual({ value: undefined });
  });
  it("parses filled fields and leaves blanks unset", () => {
    expect(parseRetention({ ...blank, keepDaily: "7", keepWeekly: "4" })).toEqual({
      value: { keepLast: undefined, keepDaily: 7, keepWeekly: 4, keepMonthly: undefined, keepYearly: undefined },
    });
  });
  it("rejects 0, negative and non-numeric counts", () => {
    expect(parseRetention({ ...blank, keepLast: "0" })).toHaveProperty("error");
    expect(parseRetention({ ...blank, keepDaily: "-2" })).toHaveProperty("error");
    expect(parseRetention({ ...blank, keepYearly: "abc" })).toHaveProperty("error");
    expect(parseRetention({ ...blank, keepLast: "3", keepDaily: "0" })).toHaveProperty("error");
  });
  it("rejects decimals and exponents instead of truncating them", () => {
    expect(parseRetention({ ...blank, keepLast: "12.5" })).toHaveProperty("error");
    expect(parseRetention({ ...blank, keepLast: "1e2" })).toHaveProperty("error");
    expect(parseRetention({ ...blank, keepLast: "3", keepDaily: "abc" })).toHaveProperty("error");
  });
  it("round-trips through retentionToFields", () => {
    const policy = { keepLast: 3, keepMonthly: 12 };
    expect(parseRetention(retentionToFields(policy))).toEqual({
      value: { keepLast: 3, keepDaily: undefined, keepWeekly: undefined, keepMonthly: 12, keepYearly: undefined },
    });
    expect(retentionToFields(undefined)).toEqual(blank);
  });
});

describe("uniqueCopyName", () => {
  it("appends (copy), then numbers until the name is free", () => {
    expect(uniqueCopyName("Docs", ["Docs"])).toBe("Docs (copy)");
    expect(uniqueCopyName("Docs", ["Docs", "Docs (copy)"])).toBe("Docs (copy 2)");
    expect(uniqueCopyName("Docs", ["Docs (copy)", "Docs (copy 2)"])).toBe("Docs (copy 3)");
  });
});

describe("sortPaths", () => {
  it("sorts alphanumerically, ignoring case and comparing numbers by value", () => {
    expect(sortPaths(["/mnt/disk10", "/mnt/Zeta", "/mnt/disk2", "/mnt/alpha"])).toEqual([
      "/mnt/alpha", "/mnt/disk2", "/mnt/disk10", "/mnt/Zeta",
    ]);
  });

  it("drops duplicates and leaves the input untouched", () => {
    const input = ["/b", "/a", "/b"];
    expect(sortPaths(input)).toEqual(["/a", "/b"]);
    expect(input).toEqual(["/b", "/a", "/b"]);
  });
});

describe("planMatchesFilter", () => {
  const plan = { name: "Nightly", tags: ["media"], paths: ["/home/me/Photos"], filesFrom: ["/lists/work.txt"] };

  it("matches name, repository, tag, source path and list file, ignoring case", () => {
    for (const q of ["night", "NAS", "Media", "photos", "work.txt", "  nightly  "]) {
      expect(planMatchesFilter(plan, "Home NAS", q)).toBe(true);
    }
  });

  it("matches everything when blank and nothing when unrelated", () => {
    expect(planMatchesFilter(plan, "Home NAS", "   ")).toBe(true);
    expect(planMatchesFilter(plan, "Home NAS", "offsite")).toBe(false);
  });
});

describe("withKeepTags", () => {
  it("leaves the policy alone when there are no keep tags", () => {
    expect(withKeepTags(undefined, [], ["docs"])).toEqual({ value: undefined });
    expect(withKeepTags({ keepLast: 1 }, [], [])).toEqual({ value: { keepLast: 1 } });
  });

  it("attaches keep tags to a policy with a count", () => {
    expect(withKeepTags({ keepLast: 1 }, ["pinned"], ["docs"])).toEqual({
      value: { keepLast: 1, keepTags: ["pinned"] },
    });
  });

  it("rejects keep tags with no count, or matching a plan tag", () => {
    expect(withKeepTags(undefined, ["pinned"], [])).toHaveProperty("error");
    expect(withKeepTags({ keepLast: 1 }, ["docs"], ["docs"])).toHaveProperty("error");
  });
});

describe("mergeTags", () => {
  it("splits on commas, trims, and drops blanks and duplicates", () => {
    expect(mergeTags(["a"], " b, a ,, c ")).toEqual(["a", "b", "c"]);
    expect(mergeTags(["a"], "  ")).toEqual(["a"]);
  });
});
