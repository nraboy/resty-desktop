import React, { useEffect, useId, useRef } from "react";
import { XIcon } from "./icons";

interface ModalProps {
  title: string;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Tailwind max-width class for the dialog. Defaults to the standard `max-w-md` —
   *  only override for content that genuinely needs more room (e.g. side-by-side
   *  panels), so most modals stay visually consistent. */
  maxWidth?: string;
  /** `false` hides the close button, for a dialog that must stay up while work runs. The
   *  caller's `onClose` still receives Escape and backdrop clicks, so it must ignore them. */
  dismissible?: boolean;
  /** Action buttons pinned below the scrolling body, for a dialog tall enough that they'd
   *  otherwise sit below the fold. */
  footer?: React.ReactNode;
  /** Element to focus on open instead of the close button (`autoFocus` can't do this: the open
   *  effect below runs after it). Must be a stable `useRef` object. */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
}

export default function Modal({ title, open, onClose, children, maxWidth = "max-w-md", dismissible = true, footer, initialFocusRef }: ModalProps) {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);

  // Focus management: runs only on the open/close transition, not on every parent
  // re-render — onClose is intentionally excluded from these deps. Callers pass an
  // inline arrow function (e.g. `onClose={() => setModalMode(null)}`), so its identity
  // changes on every keystroke-triggered re-render; including it here previously caused
  // this effect (and its refocus-the-close-button body) to rerun on every keystroke,
  // stealing focus out of whatever input the user was typing into.
  useEffect(() => {
    if (!open) return;
    previouslyFocused.current = document.activeElement as HTMLElement | null;
    (initialFocusRef?.current ?? closeButtonRef.current)?.focus();
    return () => {
      previouslyFocused.current?.focus();
    };
  }, [open, initialFocusRef]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className={`relative z-10 bg-gray-900 border border-gray-700 rounded-xl shadow-2xl w-full ${maxWidth} mx-4 flex flex-col max-h-[90vh]`}>
        <div className="flex items-center justify-between flex-shrink-0 px-6 pt-6 pb-4">
          <h2 id={titleId} className="text-lg font-semibold text-gray-100 min-w-0 break-words">{title}</h2>
          {dismissible && (
            <button
              ref={closeButtonRef}
              onClick={onClose}
              aria-label="Close"
              className="text-gray-400 hover:text-gray-200 transition-colors flex-shrink-0 ml-4"
            >
              <XIcon className="w-5 h-5" />
            </button>
          )}
        </div>
        <div className={`overflow-y-auto overflow-x-hidden px-6 min-w-0 break-words ${footer ? "pb-4" : "pb-6"}`}>
          {children}
        </div>
        {footer && (
          <div className="flex justify-end gap-2 flex-shrink-0 border-t border-gray-800 px-6 py-4">{footer}</div>
        )}
      </div>
    </div>
  );
}
