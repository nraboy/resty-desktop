import { useState } from "react";
import { deleteBackupHistory } from "../lib/invoke";
import type { BackupHistoryEntry } from "../lib/types";
import Button from "./Button";
import Modal from "./Modal";

/** `days: null` means every entry. */
const OPTIONS = [
  { days: 30, label: "Older than 30 days" },
  { days: 14, label: "Older than 14 days" },
  { days: null, label: "All logs" },
];

interface ClearLogsModalProps {
  entries: BackupHistoryEntry[];
  onClose: () => void;
  onCleared: () => void;
}

export default function ClearLogsModal({ entries, onClose, onCleared }: ClearLogsModalProps) {
  const [days, setDays] = useState<number | null>(14);
  // Fixed when the dialog opens, so an entry can't age past the cutoff between count and delete.
  const [openedAt] = useState(() => Math.floor(Date.now() / 1000));
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState("");

  const cutoff = (d: number | null) => (d === null ? undefined : openedAt - d * 86400);
  const countFor = (d: number | null) => {
    const before = cutoff(d);
    return before === undefined ? entries.length : entries.filter((e) => e.startedAt < before).length;
  };
  const count = countFor(days);

  const clear = async () => {
    setClearing(true);
    setError("");
    try {
      await deleteBackupHistory(cutoff(days));
      onCleared();
    } catch (err) {
      setError(String(err));
      setClearing(false);
    }
  };

  return (
    <Modal title="Clear Logs" open onClose={() => { if (!clearing) onClose(); }}>
      <div className="space-y-4">
        <div className="space-y-2">
          {OPTIONS.map((option) => (
            <label key={option.label} className="flex items-center gap-2 text-sm text-gray-300">
              <input
                type="radio"
                name="clear-logs-age"
                className="w-4 h-4 accent-blue-500"
                checked={days === option.days}
                disabled={clearing}
                onChange={() => setDays(option.days)}
              />
              <span>{option.label}</span>
              <span className="text-gray-500">
                ({countFor(option.days).toLocaleString()})
              </span>
            </label>
          ))}
        </div>
        <p className="text-sm text-gray-500">
          This can't be undone. Your snapshots aren't affected. A plan with no logs left will show
          "Last run: Never".
        </p>
        {error && <p className="text-sm text-red-300">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={clearing}>Cancel</Button>
          <Button variant="danger" onClick={clear} loading={clearing} disabled={count === 0}>
            {count === 1 ? "Delete 1 Entry" : `Delete ${count.toLocaleString()} Entries`}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
