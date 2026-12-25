// Timestamp label for response checkpoints: only as much detail as needed
// relative to `now` (local calendar).
//   same local day          -> time only            ("3:14 PM")
//   different day, same year -> month + day + time  ("Nov 29, 3:14 PM")
//   different calendar year  -> month + day + year + time ("Nov 29, 2025, 3:14 PM")
// Invalid / missing timestamps render as '' so callers can omit the label.

export function formatCheckpointTimestamp(
  timestamp: number | null | undefined,
  now: number = Date.now(),
): string {
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const reference = new Date(Number.isFinite(now) ? now : Date.now());
  if (Number.isNaN(reference.getTime())) return '';

  let time: string;
  try {
    time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }

  const sameDay =
    date.getFullYear() === reference.getFullYear() &&
    date.getMonth() === reference.getMonth() &&
    date.getDate() === reference.getDate();
  if (sameDay) return time;

  const sameYear = date.getFullYear() === reference.getFullYear();
  try {
    const dateLabel = date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    });
    return `${dateLabel}, ${time}`;
  } catch {
    return time;
  }
}

/** Full absolute label for tooltips: always month + day + year + time. */
export function formatCheckpointTimestampFull(
  timestamp: number | null | undefined,
): string {
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const dateLabel = date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `${dateLabel}, ${time}`;
  } catch {
    return '';
  }
}
