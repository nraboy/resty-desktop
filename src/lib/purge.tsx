import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import PurgeDialog from "../components/PurgeDialog";
import type { BackupPlan, Repository } from "./types";

/** Mirrors `build_purge_rules` (purge.rs): a plan can be purged only if it has an exclude
 *  pattern or an exclude file. "Exclude if present" and "exclude caches" depend on the disk and
 *  can't be applied to existing snapshots. */
export function hasPurgeRules(plan: Pick<BackupPlan, "excludes" | "excludeFiles">): boolean {
  return (
    plan.excludes.some((p) => p.trim() !== "" && !p.trim().startsWith("#")) ||
    plan.excludeFiles.some((f) => f.path.trim() !== "")
  );
}

type OpenPurge = (plan: BackupPlan, repo: Repository) => void;

const PurgeContext = createContext<OpenPurge | null>(null);

export function usePurge(): OpenPurge {
  const open = useContext(PurgeContext);
  if (!open) throw new Error("usePurge must be used inside PurgeProvider");
  return open;
}

/** Owns the purge dialog above the routes: menu-bar and tray navigation work while a modal is
 *  up, and unmounting a page-level dialog mid-purge would leave nothing to stop it with. */
export function PurgeProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<{ plan: BackupPlan; repo: Repository } | null>(null);
  const open = useCallback<OpenPurge>((plan, repo) => setTarget({ plan, repo }), []);
  return (
    <PurgeContext.Provider value={open}>
      {children}
      {target && <PurgeDialog plan={target.plan} repo={target.repo} onClose={() => setTarget(null)} />}
    </PurgeContext.Provider>
  );
}
