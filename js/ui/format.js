// Italian formatting helpers for the UI.

const dateTimeFmt = new Intl.DateTimeFormat('it-IT', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
const dateFmt = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
const relFmt = new Intl.RelativeTimeFormat('it', { numeric: 'auto' });

/** "sab 6 dic, 21:00" */
export function formatDateTime(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  return dateTimeFmt.format(new Date(Number(ms)));
}

/** "sabato 6 dicembre 2026" */
export function formatDate(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  return dateFmt.format(new Date(Number(ms)));
}

/** "21:00" */
export function formatTime(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—';
  return timeFmt.format(new Date(Number(ms)));
}

/** "tra 3 giorni", "2 ore fa", "adesso" */
export function formatRelative(ms, now = Date.now()) {
  if (ms == null) return '—';
  const diff = Number(ms) - now;
  const abs = Math.abs(diff);
  const units = [
    ['day', 86400000],
    ['hour', 3600000],
    ['minute', 60000],
  ];
  for (const [unit, size] of units) {
    if (abs >= size) return relFmt.format(Math.round(diff / size), unit);
  }
  return 'adesso';
}

/** Countdown text: "2 g 03 h 10 min", "03:12:45". Negative durations return "00:00:00". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (days > 0) return `${days} g ${pad(hours)} h ${pad(minutes)} min`;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/** 1 → "1°" */
export function ordinal(n) {
  return n == null ? '—' : `${n}°`;
}

/** plural(3, 'carta', 'carte') → "3 carte" */
export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** "2–1" */
export function scoreText(g1, g2) {
  if (g1 == null || g2 == null) return '–';
  return `${g1}–${g2}`;
}

/** Game difference with its sign: "+3", "−2", "0". */
export function signed(n) {
  if (!Number.isFinite(Number(n))) return '0';
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0';
}

/** Labels of the four match results, in the order of settings.matchPoints. */
export const MATCH_RESULTS = Object.freeze(['2-0', '2-1', '1-2', '0-2']);

/** "2-0: 3 · 2-1: 2 · 1-2: 1 · 0-2: 0" from settings.matchPoints (won 2-0, won 2-1, lost 1-2, lost 0-2). */
export function matchPointsText(points) {
  const p = Array.isArray(points) && points.length === 4 ? points : [3, 2, 1, 0];
  return MATCH_RESULTS.map((label, i) => `${label}: ${p[i]}`).join(' · ');
}

/** Value for <input type="datetime-local"> from ms (local time). */
export function toLocalInputValue(ms) {
  if (ms == null) return '';
  const d = new Date(Number(ms));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** ms from an <input type="datetime-local"> value (local time), or null. */
export function fromLocalInputValue(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** "Anna Rossi" → "AR" */
export function initials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

/** Joins names in Italian: ["a","b","c"] → "a, b e c" */
export function joinNames(names) {
  const list = names.filter(Boolean);
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} e ${list[list.length - 1]}`;
}
