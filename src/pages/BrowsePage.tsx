import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getRestorePath, listFiles, listRepos, listSnapshots, restorePath, tagSnapshot } from "../lib/invoke";
import type { Snapshot } from "../lib/types";
import type { FileEntry, Repository } from "../lib/types";
import { formatSize, formatDateOnly } from "../lib/format";
import Button from "../components/Button";
import ActionButton from "../components/ActionButton";
import ContextMenu from "../components/ContextMenu";
import Modal from "../components/Modal";
import Input from "../components/Input";
import EmptyState from "../components/EmptyState";
import TruncatedText from "../components/TruncatedText";
import Spinner from "../components/Spinner";
import { SearchIcon, RestoreIcon } from "../components/icons";
import { APPEND_ONLY_TITLE } from "../lib/backends";
import { isSelectingText } from "../lib/utils";

const SHOW_HIDDEN_KEY = "resty-show-hidden";

const FileIcon = ({ type }: { type: string }) => {
  if (type === "dir") {
    return (
      <svg className="w-4 h-4 text-gray-400 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
        <path d="M2 6a2 2 0 012-2h4l2 2h6a2 2 0 012 2v6a2 2 0 01-2 2H4a2 2 0 01-2-2V6z" />
      </svg>
    );
  }
  return (
    <svg className="w-4 h-4 text-gray-400 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
    </svg>
  );
};

export default function BrowsePage() {
  const { repoId, snapshotId } = useParams<{ repoId: string; snapshotId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const locationState = location.state as { snapshot?: Snapshot; initialPath?: string; initialPathStack?: string[]; fromSearch?: boolean } | null;
  const snapshot = locationState?.snapshot;
  const fromSearch = locationState?.fromSearch ?? false;
  const [repo, setRepo] = useState<Repository | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [currentPath, setCurrentPath] = useState<string | undefined>(locationState?.initialPath);
  const [pathStack, setPathStack] = useState<string[]>(locationState?.initialPathStack ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<FileEntry | null>(null);
  const [targetDir, setTargetDir] = useState("");
  const [defaultTargetDir, setDefaultTargetDir] = useState("");
  const [stripLeadingPath, setStripLeadingPath] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(null);
  const [showHidden, setShowHidden] = useState(() => localStorage.getItem(SHOW_HIDDEN_KEY) === "true");
  const [tags, setTags] = useState<string[]>(snapshot?.tags ?? []);
  // SnapshotsPage/SearchPage pass the snapshot via router state, but LogsPage's hash links,
  // deep links, and a page refresh all arrive without it — backfill the tags from the
  // snapshot cache (a pure-DB read) so the tag chips render on those paths too.
  useEffect(() => {
    if (snapshot || !repoId || !snapshotId) return;
    let cancelled = false;
    listSnapshots(repoId)
      .then((snaps) => {
        if (cancelled) return;
        const match = snaps.find((s) => s.id === snapshotId);
        if (match) setTags(match.tags ?? []);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [snapshot, repoId, snapshotId]);
  const [showTagModal, setShowTagModal] = useState(false);
  const [newTag, setNewTag] = useState("");
  const [tagging, setTagging] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [multiRestoreOpen, setMultiRestoreOpen] = useState(false);
  const [multiTargetDir, setMultiTargetDir] = useState("");
  const [multiStripLeadingPath, setMultiStripLeadingPath] = useState(true);
  const [multiRestoring, setMultiRestoring] = useState(false);
  const [multiRestoreProgress, setMultiRestoreProgress] = useState<{ current: number; total: number; currentPath: string } | null>(null);
  const [multiRestoreError, setMultiRestoreError] = useState("");

  useEffect(() => {
    getRestorePath().then(setDefaultTargetDir).catch(() => {});
  }, []);

  useEffect(() => {
    if (!repoId) return;
    listRepos()
      .then((repos) => {
        setRepo(repos.find((r) => r.id === repoId) ?? null);
      })
      .catch((err) => setError(String(err)));
  }, [repoId]);

  // Same out-of-order guard as SearchPage's searchSeqRef: rapid directory navigation can
  // resolve out of order, and a stale response would render A's entries under B's breadcrumb.
  const loadSeqRef = useRef(0);
  const load = useCallback(
    async (path?: string) => {
      if (!repoId || !snapshotId) return;
      const seq = ++loadSeqRef.current;
      setLoading(true);
      setError("");
      setCurrentPath(path);
      try {
        const data = await listFiles(repoId, snapshotId, path);
        if (seq !== loadSeqRef.current) return; // a newer navigation superseded this one
        setEntries(data);
      } catch (err: any) {
        if (seq !== loadSeqRef.current) return;
        setError(String(err));
        setEntries([]); // stale rows no longer match the breadcrumb
      } finally {
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [repoId, snapshotId]
  );

  useEffect(() => {
    load(locationState?.initialPath);
  // locationState is stable (from router, never changes for this mount)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const enterDir = useCallback((entry: FileEntry) => {
    setPathStack((s) => [...s, currentPath ?? ""]);
    setSelectedPaths(new Set());
    load(entry.path);
  }, [currentPath, load]);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectedPaths(new Set());
  }, []);

  const toggleSelected = useCallback((path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const visibleEntries = useMemo(() =>
    entries
      .filter((entry) => showHidden || !entry.name.startsWith("."))
      .sort((a, b) => {
        if (a.type === "dir" && b.type !== "dir") return -1;
        if (a.type !== "dir" && b.type === "dir") return 1;
        return a.name.localeCompare(b.name);
      }),
  [entries, showHidden]);

  const allVisibleSelected = visibleEntries.length > 0 && visibleEntries.every((e) => selectedPaths.has(e.path));

  const toggleSelectAll = useCallback(() => {
    if (allVisibleSelected) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(visibleEntries.map((e) => e.path)));
    }
  }, [allVisibleSelected, visibleEntries]);

  const handleMultiRestore = async () => {
    if (!repoId || !snapshotId || !multiTargetDir) return;
    setMultiRestoring(true);
    setMultiRestoreError("");
    const paths = Array.from(selectedPaths);
    for (let i = 0; i < paths.length; i++) {
      setMultiRestoreProgress({ current: i, total: paths.length, currentPath: paths[i] });
      try {
        await restorePath(repoId, snapshotId, paths[i], multiTargetDir, multiStripLeadingPath);
        setMultiRestoreProgress({ current: i + 1, total: paths.length, currentPath: paths[i] });
      } catch (err: any) {
        setMultiRestoreError(String(err));
        setMultiRestoreProgress(null);
        setMultiRestoring(false);
        return;
      }
    }
    setMultiRestoring(false);
    setMultiRestoreProgress(null);
    setMultiRestoreOpen(false);
    exitSelectionMode();
  };

  const handleAddTag = async () => {
    if (!repoId || !snapshotId || !newTag.trim()) return;
    setTagging(true);
    try {
      await tagSnapshot(repoId, snapshotId, [newTag.trim()], []);
      setTags((prev) => [...prev, newTag.trim()]);
      setNewTag("");
      setShowTagModal(false);
    } catch (err: any) {
      setError(String(err));
    } finally {
      setTagging(false);
    }
  };

  const handleRemoveTag = async (tag: string) => {
    if (!repoId || !snapshotId) return;
    try {
      await tagSnapshot(repoId, snapshotId, [], [tag]);
      setTags((prev) => prev.filter((t) => t !== tag));
    } catch (err: any) {
      setError(String(err));
    }
  };

  const handlePickTargetDir = async () => {
    const dir = await openDialog({ directory: true, multiple: false });
    if (typeof dir === "string") setTargetDir(dir);
  };

  const handleRestore = async () => {
    if (!repoId || !snapshotId || !restoreTarget || !targetDir) return;
    setRestoring(true);
    try {
      await restorePath(repoId, snapshotId, restoreTarget.path, targetDir, stripLeadingPath);
      setRestoreTarget(null);
    } catch (err: any) {
      setError(String(err));
    } finally {
      setRestoring(false);
    }
  };

  if (!snapshotId || (!repo && !repoId)) {
    return (
      <EmptyState
        title="Snapshot not found"
        action={<Button variant="secondary" onClick={() => navigate("/")}>Go to Repositories</Button>}
      />
    );
  }

  return (
    <div className="p-6">
      <div className="mb-6">
        <div className="flex items-center gap-3">
          {fromSearch ? (
            <Button variant="ghost" size="sm" onClick={() => navigate(-1)}>
              ← Search
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={() => navigate(`/snapshots/${repoId}`)}>
              ← Snapshots
            </Button>
          )}
        </div>
        <h1 className="text-xl font-semibold text-gray-100 mt-3">Browse Snapshot</h1>
        {repo && (
          <div className="flex items-center gap-2 mt-0.5 flex-wrap">
            <p className="text-sm text-gray-400">{repo.name}</p>
            {repo.readOnly && (
              <span
                className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-gray-400"
                title="Every restic call uses --no-lock; writing operations are disabled."
              >
                Read-only
              </span>
            )}
            {repo.appendOnly && (
              <span
                className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-gray-400"
                title={APPEND_ONLY_TITLE}
              >
                Append-only
              </span>
            )}
            <div className="flex items-center gap-1 flex-wrap">
              {tags.map((tag) => (
                <span key={tag} className="flex items-center gap-1 pl-1.5 pr-0.5 py-0.5 text-xs rounded bg-gray-800 text-gray-400 border border-gray-700">
                  {tag}
                  <button
                    onClick={() => handleRemoveTag(tag)}
                    disabled={repo.readOnly || repo.appendOnly}
                    className="text-gray-400 hover:text-red-300 transition-colors leading-none disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-gray-400"
                    title={repo.readOnly ? "This repository is read-only" : repo.appendOnly ? APPEND_ONLY_TITLE : "Remove tag"}
                  >
                    ×
                  </button>
                </span>
              ))}
              <button
                onClick={() => { setNewTag(""); setShowTagModal(true); }}
                disabled={repo.readOnly || repo.appendOnly}
                className="px-1.5 py-0.5 text-xs rounded border border-dashed border-gray-700 text-gray-400 hover:text-gray-200 hover:border-gray-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:text-gray-400 disabled:hover:border-gray-700"
                title={repo.readOnly ? "This repository is read-only" : repo.appendOnly ? APPEND_ONLY_TITLE : "Add tag"}
              >
                + tag
              </button>
            </div>
          </div>
        )}
        <p className="text-xs text-gray-500 font-mono mt-0.5">{snapshotId}</p>
      </div>

      <div className="flex items-center gap-1 mb-4 text-sm text-gray-400 justify-between">
        <button onClick={() => { setPathStack([]); setSelectedPaths(new Set()); load(); }} className="hover:text-gray-200 transition-colors">
          root
        </button>
        {pathStack.map((p, i) => {
          if (!p) return null;
          return (
            <span key={i} className="contents">
              <span className="text-gray-500">/</span>
              <button
                className="hover:text-gray-200 transition-colors"
                onClick={() => { setPathStack(pathStack.slice(0, i)); setSelectedPaths(new Set()); load(p); }}
              >
                {p.split("/").pop() || "/"}
              </button>
            </span>
          );
        })}
        {currentPath && (
          <>
            <span className="text-gray-500">/</span>
            <span className="text-gray-300">{currentPath.split("/").pop()}</span>
          </>
        )}
        <div className="ml-auto pl-4 flex items-center gap-4">
          {selectionMode ? (
            <button
              onClick={exitSelectionMode}
              className="text-blue-400 hover:text-blue-300 transition-colors font-medium"
            >
              Cancel select
            </button>
          ) : (
            <button
              onClick={() => setSelectionMode(true)}
              className="hover:text-gray-200 transition-colors"
            >
              Select Multiple
            </button>
          )}
          <div className="w-px h-4 bg-gray-700 flex-shrink-0" />
          <label className="flex items-center gap-2 select-none">
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => {
                setShowHidden(e.target.checked);
                localStorage.setItem(SHOW_HIDDEN_KEY, String(e.target.checked));
              }}
              className="w-4 h-4 accent-blue-500"
            />
            Show hidden files
          </label>
          <div className="w-px h-4 bg-gray-700 flex-shrink-0" />
          <button
            title="Search files in this snapshot"
            onClick={() => navigate(`/snapshots/${repoId}/${snapshotId}/search`, { state: { snapshot, fromBrowse: true, returnPath: currentPath, returnStack: pathStack } })}
            className="hover:text-gray-200 transition-colors"
          >
            <SearchIcon className="w-4 h-4" />
          </button>
        </div>
      </div>

      {selectionMode && selectedPaths.size > 0 && (
        <div className="mb-3 px-4 py-2.5 rounded-lg bg-blue-900/30 border border-blue-700 flex items-center justify-between">
          <span className="text-sm text-blue-300">
            {selectedPaths.size} item{selectedPaths.size !== 1 ? "s" : ""} selected
          </span>
          <Button
            size="sm"
            onClick={() => { setMultiTargetDir(defaultTargetDir); setMultiStripLeadingPath(true); setMultiRestoreError(""); setMultiRestoreProgress(null); setMultiRestoreOpen(true); }}
          >
            Restore selected
          </Button>
        </div>
      )}

      {error && (
        <div className="mb-4 p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300">
          {error}
        </div>
      )}

      <div className="rounded-xl border border-gray-800 overflow-hidden">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-900 border-b border-gray-800 text-left">
              {selectionMode && (
                <th className="pl-4 py-3 w-10">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAll}
                    className="w-4 h-4 accent-blue-500"
                  />
                </th>
              )}
              <th className="px-4 py-3 text-xs text-gray-500 font-medium uppercase tracking-wider">Name</th>
              <th className="px-4 py-3 text-xs text-gray-500 font-medium uppercase tracking-wider w-32 min-w-[8rem]">Size</th>
              <th className="px-4 py-3 text-xs text-gray-500 font-medium uppercase tracking-wider w-32 min-w-[8rem]">Modified</th>
              <th className="px-4 py-3 text-xs text-gray-500 font-medium uppercase tracking-wider w-24 wide:w-auto text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {loading ? (
              <tr>
                <td colSpan={selectionMode ? 5 : 4}>
                  <div className="flex items-center justify-center py-20 text-gray-500">
                    <Spinner className="w-6 h-6 mr-2 text-current" />
                    Loading…
                  </div>
                </td>
              </tr>
            ) : (
              visibleEntries.map((entry) => (
                <tr
                  key={entry.path}
                  className={`hover:bg-gray-900/50 transition-colors ${selectionMode && selectedPaths.has(entry.path) ? "bg-blue-900/10" : ""}`}
                  onClick={(e) => {
                    if (isSelectingText(e.currentTarget)) return;
                    if (selectionMode) toggleSelected(entry.path);
                    // detail > 1: the second half of a double-click.
                    else if (entry.type === "dir" && e.detail <= 1) enterDir(entry);
                  }}
                  onContextMenu={(e) => { e.preventDefault(); setContextMenu({ x: e.clientX, y: e.clientY, entry }); }}
                >
                  {selectionMode && (
                    <td className="pl-4 py-2.5 w-10" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selectedPaths.has(entry.path)}
                        onChange={() => toggleSelected(entry.path)}
                        className="w-4 h-4 accent-blue-500"
                      />
                    </td>
                  )}
                  <td className="px-4 py-2.5 max-w-0 w-full">
                    <div className="flex items-center gap-2">
                      <FileIcon type={entry.type} />
                      {entry.type === "dir" ? (
                        <button
                          onClick={(e) => { e.stopPropagation(); enterDir(entry); }}
                          className="text-gray-200 hover:text-gray-50 transition-colors text-left min-w-0 overflow-hidden"
                        >
                          <TruncatedText as="span" text={entry.name} className="block truncate" />
                        </button>
                      ) : (
                        <TruncatedText as="span" text={entry.name} className="text-gray-300 min-w-0 truncate" />
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-2.5 text-gray-500 text-xs min-w-[8rem] whitespace-nowrap">
                    {entry.type === "dir" ? "—" : formatSize(entry.size)}
                  </td>
                  <td className="px-4 py-2.5 text-gray-500 text-xs min-w-[8rem] whitespace-nowrap">
                    {entry.mtime ? formatDateOnly(entry.mtime) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                    <ActionButton
                      label="Restore"
                      tone="green"
                      onClick={() => { setRestoreTarget(entry); setTargetDir(defaultTargetDir); setStripLeadingPath(true); }}
                      icon={<RestoreIcon className="w-4 h-4" />}
                    />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {!loading && !error && entries.length === 0 && (
          <div className="py-10 text-center text-gray-500 text-sm">Empty directory</div>
        )}
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={[
            {
              label: "Restore…",
              onClick: () => { setRestoreTarget(contextMenu.entry); setTargetDir(defaultTargetDir); setStripLeadingPath(true); },
            },
          ]}
        />
      )}

      <Modal
        title="Add Tag"
        open={showTagModal}
        onClose={() => setShowTagModal(false)}
      >
        <p className="text-sm text-gray-300 mb-4">
          Add a tag to snapshot <span className="font-mono text-blue-400">{snapshotId?.slice(0, 8)}</span>
        </p>
        <Input
          label="Tag"
          value={newTag}
          onChange={(e) => setNewTag(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleAddTag(); }}
          placeholder="e.g. weekly"
        />
        <div className="flex justify-end gap-2 mt-4">
          <Button variant="secondary" onClick={() => setShowTagModal(false)}>Cancel</Button>
          <Button loading={tagging} onClick={handleAddTag}>Add</Button>
        </div>
      </Modal>

      <Modal
        title="Restore Selected"
        open={multiRestoreOpen}
        onClose={() => { if (!multiRestoring) { setMultiRestoreOpen(false); setMultiRestoreProgress(null); setMultiRestoreError(""); } }}
      >
        {multiRestoreProgress ? (
          <div className="py-2">
            <p className="text-sm text-gray-300 mb-3">
              Restoring {multiRestoreProgress.current} of {multiRestoreProgress.total}…
            </p>
            <p className="text-xs font-mono text-gray-500 break-all mb-4">{multiRestoreProgress.currentPath}</p>
            <div className="w-full bg-gray-800 rounded-full h-1.5">
              <div
                className="bg-blue-500 h-1.5 rounded-full transition-all"
                style={{ width: `${(multiRestoreProgress.current / multiRestoreProgress.total) * 100}%` }}
              />
            </div>
          </div>
        ) : (
          <>
            <p className="text-sm text-gray-300 mb-4">
              Restore <span className="text-blue-400">{selectedPaths.size} item{selectedPaths.size !== 1 ? "s" : ""}</span> to a target directory.
            </p>
            {multiRestoreError && (
              <div className="mb-3 p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300 break-all">
                {multiRestoreError}
              </div>
            )}
            <div className="flex gap-2 mb-3">
              <div className="flex-1">
                <Input
                  placeholder="Select a target directory…"
                  value={multiTargetDir}
                  onChange={(e) => setMultiTargetDir(e.target.value)}
                />
              </div>
              <Button variant="secondary" onClick={async () => {
                const dir = await openDialog({ directory: true, multiple: false });
                if (typeof dir === "string") setMultiTargetDir(dir);
              }}>Browse</Button>
            </div>
            <label className="flex items-center gap-2 select-none mb-4 text-sm text-gray-400">
              <input
                type="checkbox"
                checked={multiStripLeadingPath}
                onChange={(e) => setMultiStripLeadingPath(e.target.checked)}
                className="w-4 h-4 accent-blue-500"
              />
              Restore files/folders only (skip original path structure)
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => { setMultiRestoreOpen(false); setMultiRestoreError(""); }} disabled={multiRestoring}>
                Cancel
              </Button>
              <Button loading={multiRestoring} onClick={handleMultiRestore} disabled={!multiTargetDir}>
                Restore
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal
        title="Restore"
        open={restoreTarget !== null}
        onClose={() => { if (!restoring) setRestoreTarget(null); }}
      >
        <p className="text-sm text-gray-300 mb-4">
          Restore <span className="font-mono text-blue-400 text-xs break-all">{restoreTarget?.path}</span> to a target directory.
          Only files that conflict with the restored content will be overwritten; other files in the target are left untouched.
        </p>
        <div className="flex gap-2 mb-3">
          <div className="flex-1">
            <Input
              placeholder="Select a target directory…"
              value={targetDir}
              onChange={(e) => setTargetDir(e.target.value)}
              className="w-full"
            />
          </div>
          <Button variant="secondary" onClick={handlePickTargetDir}>Browse</Button>
        </div>
        <label className="flex items-center gap-2 select-none mb-4 text-sm text-gray-400">
          <input
            type="checkbox"
            checked={stripLeadingPath}
            onChange={(e) => setStripLeadingPath(e.target.checked)}
            className="w-4 h-4 accent-blue-500"
          />
          Restore {restoreTarget?.type === "dir" ? "folder" : "file"} only (skip original path structure)
        </label>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setRestoreTarget(null)} disabled={restoring}>Cancel</Button>
          <Button loading={restoring} onClick={handleRestore} disabled={!targetDir}>Restore</Button>
        </div>
      </Modal>
    </div>
  );
}
