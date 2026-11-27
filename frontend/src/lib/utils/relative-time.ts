/** Compact "how long ago" label for freshness lines ("just now", "5 min ago",
 *  "3 h ago", "2 d ago"). A future or missing timestamp is never shown as a
 *  fake age. */
export function formatAgo(timestamp: number | null | undefined, now: number = Date.now()): string {
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) return 'never';
  const delta = now - timestamp;
  if (delta < 0) return 'just now';
  const seconds = Math.floor(delta / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.max(1, Math.floor(seconds / 60));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}
