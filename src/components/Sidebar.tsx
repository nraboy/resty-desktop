import { useEffect, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { getVersion } from "@tauri-apps/api/app";
import { LockIcon, ChevronRightIcon } from "./icons";
import { useActivity, activeTaskCount } from "../lib/activity";
import ProgressBar from "./ProgressBar";
import Button from "./Button";
import Modal from "./Modal";

const navItems = [
  {
    to: "/",
    label: "Repositories",
    icon: (
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M3 7a2 2 0 012-2h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M8 7v10M16 7v10" />
      </svg>
    ),
  },
  {
    to: "/backup-plans",
    label: "Backup Plans",
    icon: (
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
      </svg>
    ),
  },
  {
    to: "/schedules",
    label: "Schedules",
    icon: (
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ),
  },
  {
    to: "/logs",
    label: "Logs",
    icon: (
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
      </svg>
    ),
  },
  {
    to: "/settings",
    label: "Settings",
    icon: (
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
          d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      </svg>
    ),
  },
];

interface SidebarProps {
  /** Locks the session immediately; the Lock button asks first. Only passed when the app is
   *  unlocked (Sidebar renders solely in App.tsx's unlocked branch), so its presence doubles as
   *  that gate. */
  onLock?: () => void;
  /** Whether the Activity panel is currently shown — drives the status strip's highlight. */
  activityOpen: boolean;
  /** Toggles the Activity panel (state lives in App.tsx; see ActivityPanel). */
  onToggleActivity: () => void;
}

// True below Tailwind's `xl` (1280px), where the sidebar is an icon rail. The nav links' hover
// title is only needed there (the label is hidden); a plain `title` would also show a redundant
// tooltip over the visible label at full width, which the compact tier must not change.
function useIsCompact(): boolean {
  const query = "(min-width: 1280px)"; // = Tailwind `xl`; pinned by src/lib/breakpoints.test.ts
  const [compact, setCompact] = useState(() => !window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setCompact(!mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return compact;
}

export default function Sidebar({ onLock, activityOpen, onToggleActivity }: SidebarProps) {
  const [appVersion, setAppVersion] = useState("");
  const compact = useIsCompact();
  const activity = useActivity();
  // Only this button asks; the tray's and menu bar's "Lock Now" stay instant. Kept here rather than
  // in App.tsx so a lock from elsewhere unmounts the dialog with the sidebar.
  const [confirmLock, setConfirmLock] = useState(false);
  const lockButtonRef = useRef<HTMLButtonElement>(null);
  // Same shared counter the panel's own empty-state derives from (see activity.tsx), so the
  // status strip can never disagree with what the drawer shows. Includes queued batches/mirrors.
  const activityCount = activeTaskCount(activity);
  const activityLabel =
    activityCount === 0
      ? "No background activity"
      : `${activityCount} ${activityCount === 1 ? "task" : "tasks"} running`;

  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);

  // The route nav items' NavLink body — extracted as a shared rendering path.
  const renderNavLink = (item: (typeof navItems)[number]) => (
    <NavLink
      key={item.to}
      to={item.to}
      end={item.to === "/"}
      title={compact ? item.label : undefined}
      aria-label={item.label}
      className={({ isActive }) =>
        `flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-colors cursor-default max-xl:justify-center max-xl:px-0 ${
          isActive
            ? "bg-blue-600/20 text-blue-400 font-medium"
            : "text-gray-400 hover:text-gray-200 hover:bg-gray-800"
        }`
      }
    >
      {item.icon}
      <span className="max-xl:hidden">{item.label}</span>
    </NavLink>
  );

  return (
    <aside data-sidebar className="w-56 max-xl:w-16 flex-shrink-0 bg-gray-900 border-r border-gray-800 flex flex-col h-full">
      <div className="px-4 py-4 border-b border-gray-800 max-xl:px-0">
        <div className="flex items-center gap-2 max-xl:justify-center">
          <img src="/icon.svg" alt="" className="w-7 h-7 flex-shrink-0" />
          <div className="max-xl:hidden">
            <h1 className="text-base font-bold text-gray-50 tracking-tight">Resty Desktop</h1>
          </div>
        </div>
      </div>

      <nav className="flex-1 px-2 py-3 space-y-0.5 overflow-y-auto">
        {navItems.map(renderNavLink)}
        {onLock && (
          <button
            onClick={() => setConfirmLock(true)}
            title="Lock Now"
            aria-label="Lock Now"
            className="flex w-full items-center gap-3 px-3 py-2 rounded-lg text-sm text-gray-400 hover:text-gray-200 hover:bg-gray-800 transition-colors max-xl:justify-center max-xl:px-0"
          >
            <LockIcon className="w-5 h-5" />
            <span className="max-xl:hidden">Lock</span>
          </button>
        )}
      </nav>

      <div className="px-2 py-2 border-t border-gray-800 flex-shrink-0">
        <button
          onClick={onToggleActivity}
          data-activity-toggle
          aria-expanded={activityOpen}
          aria-label={`Activity: ${activityLabel}`}
          title={activityOpen ? "Hide activity" : "Show activity"}
          className={`flex w-full items-center gap-2.5 px-2 py-1.5 rounded-lg transition-colors max-xl:justify-center max-xl:gap-1 max-xl:px-0 ${
            activityOpen ? "bg-gray-800 text-gray-200" : "hover:bg-gray-800"
          }`}
        >
          <svg
            className={`w-4 h-4 flex-shrink-0 ${activityCount > 0 ? "text-blue-400" : "text-gray-500"}`}
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2 12h4l2.5-6 4 12 2.5-6h5" />
          </svg>
          <span className={`text-xs truncate max-xl:hidden ${activityCount > 0 ? "text-gray-400" : "text-gray-500"}`}>
            {activityLabel}
          </span>
          {activityCount > 0 && (
            <span className="xl:hidden text-[10px] tabular-nums text-blue-400">{activityCount}</span>
          )}
          <ChevronRightIcon
            className={`w-3.5 h-3.5 ml-auto flex-shrink-0 text-gray-500 transition-transform max-xl:hidden ${activityOpen ? "rotate-180" : "rotate-0"}`}
          />
        </button>
        {activityCount > 0 && <ProgressBar indeterminate heightClass="h-0.5" className="mt-1.5" />}
      </div>

      {appVersion && (
        <div className="px-4 py-3 border-t border-gray-800 max-xl:px-1">
          <NavLink
            to="/about"
            title="About Resty Desktop"
            aria-label={`Version ${appVersion}, about Resty Desktop`}
            className="block text-xs text-center text-gray-500 cursor-default max-xl:truncate"
          >
            <span className="max-xl:hidden">VER </span>{appVersion}
          </NavLink>
        </div>
      )}

      <Modal
        title="Lock Resty Desktop?"
        open={confirmLock}
        onClose={() => setConfirmLock(false)}
        initialFocusRef={lockButtonRef}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmLock(false)}>Cancel</Button>
            <Button ref={lockButtonRef} onClick={() => { setConfirmLock(false); onLock?.(); }}>Lock</Button>
          </>
        }
      >
        <div className="space-y-3 text-sm text-gray-400">
          <p>You&rsquo;ll need your master password to get back in. Any unsaved edits will be lost.</p>
          <p>
            A running backup will finish, but its retention won&rsquo;t be applied. Queued backups are
            cancelled, and scheduled backups won&rsquo;t start until you unlock.
          </p>
        </div>
      </Modal>
    </aside>
  );
}
