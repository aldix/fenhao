/**
 * The day it is where the server runs, as YYYY-MM-DD: in the machine's own time
 * zone, or the one that TZ names (compose.yaml sets Asia/Taipei). The UTC date
 * is still yesterday's in Taipei until eight in the morning.
 *
 * Every "today" comes from here. A moment that is stored or logged stays an ISO
 * time in UTC, and the Taiwan market's own day stays market time (refresh.ts).
 */
export function ledgerToday(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
