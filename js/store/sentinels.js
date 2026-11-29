// Write-time placeholders understood by both DocStore implementations (local demo and Firebase).
// They may appear at any depth inside plain objects, but never inside arrays (Firestore limitation).
// Reads never return sentinels: timestamps always come back as numbers (ms since epoch).

const KIND = Symbol.for('af1.sentinel');

/** Replaced by the server time when written (local store: Date.now()). */
export const SERVER_TIME = Object.freeze({ [KIND]: 'serverTime' });

const DELETE = Object.freeze({ [KIND]: 'delete' });

/** Removes the field (works in set-with-merge and update). */
export function deleteField() {
  return DELETE;
}

/** Appends the given values to an array field, skipping values already present. */
export function arrayUnion(...values) {
  return Object.freeze({ [KIND]: 'arrayUnion', values });
}

/**
 * Stores a real timestamp (Firestore Timestamp) instead of a plain number.
 * Needed for fields that security rules compare with request.time (e.g. gp.revealAt).
 * @param {number} ms milliseconds since epoch
 */
export function timestamp(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError('timestamp(ms) requires a finite number');
  return Object.freeze({ [KIND]: 'timestamp', ms });
}

/**
 * @param {unknown} value
 * @returns {'serverTime'|'delete'|'arrayUnion'|'timestamp'|null}
 */
export function sentinelKind(value) {
  return value !== null && typeof value === 'object' && KIND in value ? value[KIND] : null;
}
