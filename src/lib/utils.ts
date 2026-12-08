import { MAX_PACK_SIZE_MIB, MIN_PACK_SIZE_MIB } from "./config";
import type { BackupPlan, RetentionPolicy } from "./types";

export function needsFullDiskAccess(p: string): boolean {
  return (
    /\/Library(\/|$)/.test(p) ||
    p === "/System" || p.startsWith("/System/") ||
    p === "/private" || p.startsWith("/private/") ||
    p === "/var" || p.startsWith("/var/")
  );
}

/** True when a restic warning message is a permission problem (Unix and Windows wording). */
export function isPermissionWarning(message: string): boolean {
  return /permission denied|operation not permitted|access is denied/i.test(message);
}

/** Every local file restic must read for this plan: source paths plus both list-file kinds. */
export function planReadPaths(
  plan: Pick<BackupPlan, "paths" | "filesFrom" | "excludeFiles">,
): string[] {
  return [...plan.paths, ...(plan.filesFrom ?? []), ...(plan.excludeFiles ?? []).map((f) => f.path)];
}

/** True for a Windows WebView2 user-agent (WKWebView reports "Macintosh", WebKitGTK "X11; Linux"). */
export function isWindowsUserAgent(ua: string): boolean {
  return /\bWindows\b/.test(ua);
}

/** Whether this app instance is running on Windows — gates the Windows-only backup options. */
export function isWindows(): boolean {
  return typeof navigator !== "undefined" && isWindowsUserAgent(navigator.userAgent);
}

/** Example of a full local path, for the repository path field's placeholder and error. */
export function localPathExample(windows: boolean): string {
  return windows ? "C:\\Backups\\repo" : "/path/to/repo";
}

/**
 * Why a typed local repository path is unusable, or null if it's fine. Expects an already
 * trimmed path. Only a full path is accepted (`/…`, or on Windows `C:\…` / `\\server\share`):
 * no shell expands `~`, a relative path would resolve against the app's own working directory,
 * and anything else (quotes from "Copy as path", a remote URL) is malformed here. Existence is
 * deliberately not checked.
 */
export function localPathError(path: string, windows: boolean): string | null {
  const absolute = windows ? /^([A-Za-z]:[\\/]|\\\\)/.test(path) : path.startsWith("/");
  return absolute ? null : `Enter a full path, such as ${localPathExample(windows)}`;
}

/**
 * Parses the pack-size field (MiB). Blank = restic's default (`value: undefined`). Whole
 * numbers only — `parseInt` alone would silently truncate "12.5" or "1e2" — within restic's
 * accepted 4–128 range. Surrounding whitespace is ignored.
 */
export function parsePackSize(input: string): { value: number | undefined } | { error: string } {
  const s = input.trim();
  if (s === "") return { value: undefined };
  const range = `Pack size must be a whole number between ${MIN_PACK_SIZE_MIB} and ${MAX_PACK_SIZE_MIB} MiB.`;
  if (!/^\d+$/.test(s)) return { error: range };
  const n = Number(s);
  if (n < MIN_PACK_SIZE_MIB || n > MAX_PACK_SIZE_MIB) return { error: range };
  return { value: n };
}

/** The five retention inputs as the strings the user typed (blank = unset). */
export type RetentionFields = {
  keepLast: string;
  keepDaily: string;
  keepWeekly: string;
  keepMonthly: string;
  keepYearly: string;
};

export const EMPTY_RETENTION_FIELDS: RetentionFields = {
  keepLast: "",
  keepDaily: "",
  keepWeekly: "",
  keepMonthly: "",
  keepYearly: "",
};

export function retentionToFields(r?: RetentionPolicy): RetentionFields {
  return {
    keepLast: r?.keepLast?.toString() ?? "",
    keepDaily: r?.keepDaily?.toString() ?? "",
    keepWeekly: r?.keepWeekly?.toString() ?? "",
    keepMonthly: r?.keepMonthly?.toString() ?? "",
    keepYearly: r?.keepYearly?.toString() ?? "",
  };
}

/**
 * Turns the retention inputs into a policy. All blank → `{ value: undefined }` (no pruning).
 * 0 means "unset" throughout the app (restic rejects a `forget` with no effective policy), so a
 * 0, negative, decimal or non-numeric count is an error rather than a silently dead rule.
 */
export function parseRetention(f: RetentionFields): { value: RetentionPolicy | undefined } | { error: string } {
  const entries = Object.values(f);
  if (entries.every((s) => s.trim() === "")) return { value: undefined };
  // Digits only: restic's --keep-* flags take integers, and `parseInt` alone would silently
  // truncate "12.5" or "1e2". A blank field is unset; anything else must be a whole number ≥ 1.
  const error = "Retention counts must be whole numbers of at least 1 — leave a field blank to disable it.";
  const toNum = (s: string): number | undefined | null => {
    const t = s.trim();
    if (t === "") return undefined;
    if (!/^\d+$/.test(t)) return null;
    const n = Number(t);
    return n < 1 ? null : n;
  };
  const parsed = {
    keepLast: toNum(f.keepLast),
    keepDaily: toNum(f.keepDaily),
    keepWeekly: toNum(f.keepWeekly),
    keepMonthly: toNum(f.keepMonthly),
    keepYearly: toNum(f.keepYearly),
  };
  if (Object.values(parsed).some((v) => v === null)) return { error };
  const value = parsed as RetentionPolicy;
  return { value };
}

/** A name not already in `existingNames`, appending " (copy)" then numbered variants. Used when
 *  duplicating a repository or backup plan. Names are not DB-unique — this is a usability
 *  nicety so a run of duplicates isn't a list of identical rows, not a constraint. */
export function uniqueCopyName(base: string, existingNames: string[]): string {
  const used = new Set(existingNames);
  let candidate = `${base} (copy)`;
  let n = 2;
  while (used.has(candidate)) candidate = `${base} (copy ${n++})`;
  return candidate;
}

/** Backup-plan sources in display order: de-duplicated and alphanumeric, with digit runs
 *  compared as numbers ("disk2" before "disk10"). */
export function sortPaths(paths: string[]): string[] {
  return [...new Set(paths)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** Whether a backup plan matches the plan list's filter box: a case-insensitive substring of
 *  its name, repository name, tags, source paths or path-list files. */
export function planMatchesFilter(
  plan: Pick<BackupPlan, "name" | "tags" | "paths" | "filesFrom">,
  repoName: string,
  filter: string,
): boolean {
  const f = filter.trim().toLowerCase();
  if (!f) return true;
  return [plan.name, repoName, ...plan.tags, ...plan.paths, ...(plan.filesFrom ?? [])]
    .some((v) => v.toLowerCase().includes(f));
}

/**
 * Attaches the editor's "always keep" tags to a parsed retention policy. They only exempt
 * snapshots, so a count rule is required; and one of the plan's own tags is on every snapshot
 * retention looks at, so listing it would silently keep everything.
 */
export function withKeepTags(
  policy: RetentionPolicy | undefined,
  keepTags: string[],
  planTags: string[],
): { value: RetentionPolicy | undefined } | { error: string } {
  if (keepTags.length === 0) return { value: policy };
  if (!policy) {
    return { error: "Set at least one retention count to use \"Always keep\" tags, or remove them." };
  }
  const own = keepTags.find((t) => planTags.includes(t));
  if (own !== undefined) {
    return { error: `"${own}" is one of this plan's own tags, so keeping it would keep every snapshot. Use a different tag.` };
  }
  return { value: { ...policy, keepTags } };
}

/** Adds what's typed in a tag box to a tag list: comma-separated, trimmed, no duplicates. */
export function mergeTags(tags: string[], input: string): string[] {
  const added = input.split(",").map((t) => t.trim()).filter(Boolean);
  return [...new Set([...tags, ...added])];
}

/**
 * True when text inside `container` is highlighted, i.e. the click being handled ended a
 * drag-to-select. Clickable rows and cards ignore such a click. A selection elsewhere on the
 * page doesn't count.
 */
export function isSelectingText(container: Node): boolean {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && container.contains(selection.anchorNode);
}

/**
 * Call from a mousedown that dismisses an overlay (context menu, Activity panel): eats the click
 * that completes it, so dismissing doesn't also open a row or press a button. Deliberately
 * outlives the overlay, which may be gone by the time the click arrives.
 */
export function swallowNextClick(): void {
  const swallow = (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); };
  const release = () => window.removeEventListener("click", swallow, true);
  window.addEventListener("click", swallow, true);
  // The click, if any, is dispatched right after mouseup and before this timeout. Releasing here
  // keeps a drag or Ctrl-click (no click event) from eating a later, unrelated click.
  window.addEventListener("mouseup", () => setTimeout(release, 0), { capture: true, once: true });
  // Backstop for a mouseup the window never sees: the next press starts a new gesture, so a
  // stale swallow can't outlive the one that armed it. Added mid-dispatch of the arming
  // mousedown, after the window's capture phase, so it can't fire for that same press.
  window.addEventListener("mousedown", release, { capture: true, once: true });
}
