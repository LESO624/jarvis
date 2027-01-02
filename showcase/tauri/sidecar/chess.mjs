// Zero-dependency chess board geometry and move-verification state machine.
// Coordinates stay in the caller's screenshot/grid space (never hardcoded to a monitor or zoom level).

export const MOVE_STATES = Object.freeze({
  MOVE_REQUESTED: 'MOVE_REQUESTED',
  POSITION_VALIDATED: 'POSITION_VALIDATED',
  MOVE_ATTEMPTED: 'MOVE_ATTEMPTED',
  MOVE_VERIFIED: 'MOVE_VERIFIED',
  MOVE_FAILED: 'MOVE_FAILED',
  VERIFICATION_UNAVAILABLE: 'VERIFICATION_UNAVAILABLE',
});

export const VERIFICATION_UNAVAILABLE_MESSAGE = 'I attempted the move, but I cannot verify that Chess.com accepted it.';
export const MAX_MOVE_RETRIES = 1;
const SQUARE_RE = /^[a-h][1-8]$/i;
const BOARD_ASPECT_TOLERANCE = 0.15;

/** Validate an algebraic square like "e2" and return 0-based { square, file, rank }, or null. */
export function parseSquare(sq) {
  const s = String(sq ?? '').trim().toLowerCase();
  if (!SQUARE_RE.test(s)) return null;
  return {
    square: s,
    file: s.charCodeAt(0) - 97, // a=0 .. h=7
    rank: Number(s[1]) - 1,     // 1=0 .. 8=7
  };
}

/** Normalize and validate board bounds ({ x, y, w, h } or [x, y, w, h]). Returns { ok, bounds?, reason? }. */
export function validateBoardBounds(bounds) {
  const arr = Array.isArray(bounds) && bounds.length === 4
    ? bounds
    : bounds && typeof bounds === 'object'
      ? [bounds.x, bounds.y, bounds.w, bounds.h]
      : null;
  if (!arr || !arr.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { ok: false, reason: 'Board bounds must have finite numeric x, y, w, and h.' };
  }
  const [x, y, w, h] = arr;
  if (w <= 0 || h <= 0) {
    return { ok: false, reason: 'Board bounds width and height must be positive.' };
  }
  const ratio = Math.max(w, h) / Math.min(w, h);
  if (ratio > 1 + BOARD_ASPECT_TOLERANCE) {
    return { ok: false, reason: `Board bounds are not square enough (aspect ratio ${ratio.toFixed(2)}).` };
  }
  return { ok: true, bounds: { x, y, w, h } };
}

/** Guard: direct interaction is permitted only on explicitly authorized bot games. */
export function canInteractWithGame({ opponentType, userAuthorizedMove } = {}) {
  if (!userAuthorizedMove) {
    return { allowed: false, reason: 'Move not authorized: analysis-only is the default until the user asks to play a move.' };
  }
  if (opponentType === 'human') {
    return { allowed: false, reason: 'Blocked: never interact with human-vs-human games.' };
  }
  if (opponentType !== 'bot') {
    return { allowed: false, reason: 'Blocked: confirm the opponent is a Chess.com bot before moving any piece.' };
  }
  return { allowed: true, reason: '' };
}

/** Return the rectangle { x, y, w, h } for a square given dynamic board bounds and orientation. */
export function squareRect(bounds, square, orientation = 'white') {
  const check = validateBoardBounds(bounds);
  if (!check.ok) throw new Error(check.reason);
  const parsed = parseSquare(square);
  if (!parsed) throw new Error(`Invalid square "${square}". Use algebraic squares from a1 to h8.`);
  const side = String(orientation ?? '').toLowerCase();
  if (side !== 'white' && side !== 'black') {
    throw new Error(`Invalid board orientation "${orientation}". Use "white" or "black".`);
  }
  const { x, y, w, h } = check.bounds;
  const sw = w / 8;
  const sh = h / 8;
  const col = side === 'white' ? parsed.file : 7 - parsed.file;
  const row = side === 'white' ? 7 - parsed.rank : parsed.rank;
  return { x: x + col * sw, y: y + row * sh, w: sw, h: sh };
}

/** Return the center point { x, y } of a square (rounded to integer image/grid coordinates). */
export function squareCenter(bounds, square, orientation = 'white') {
  const r = squareRect(bounds, square, orientation);
  return { x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2) };
}

/** Build a click-to-move act_in_app step plan from dynamic board bounds and orientation. */
export function moveClickPlan(bounds, from, to, orientation = 'white') {
  const src = parseSquare(from);
  const dst = parseSquare(to);
  if (!src) throw new Error(`Invalid source square "${from}".`);
  if (!dst) throw new Error(`Invalid destination square "${to}".`);
  if (src.square === dst.square) throw new Error(`Source and destination squares are both "${src.square}".`);
  const fromCenter = squareCenter(bounds, src.square, orientation);
  const toCenter = squareCenter(bounds, dst.square, orientation);
  return {
    from: src.square,
    to: dst.square,
    orientation: String(orientation).toLowerCase(),
    fromCenter,
    toCenter,
    steps: [
      { do: 'click_at', x: fromCenter.x, y: fromCenter.y },
      { do: 'click_at', x: toCenter.x, y: toCenter.y },
    ],
  };
}

/**
 * Tracks one requested chess move through explicit states.
 * Only MOVE_VERIFIED sets confirmedSuccess = true.
 */
export function createMoveTracker({ from, to, maxRetries = MAX_MOVE_RETRIES } = {}) {
  const src = parseSquare(from)?.square ?? String(from ?? '').trim().toLowerCase();
  const dst = parseSquare(to)?.square ?? String(to ?? '').trim().toLowerCase();
  const cap = Number.isInteger(maxRetries) && maxRetries >= 0 ? maxRetries : MAX_MOVE_RETRIES;

  let state = MOVE_STATES.MOVE_REQUESTED;
  let attempts = 0;
  let reason = '';

  const canRetry = () => state === MOVE_STATES.MOVE_FAILED && attempts > 0 && attempts <= cap;

  function userMessage() {
    switch (state) {
      case MOVE_STATES.MOVE_VERIFIED:
        return `Move verified: ${src} to ${dst} is confirmed on the Chess.com board.`;
      case MOVE_STATES.VERIFICATION_UNAVAILABLE:
        return VERIFICATION_UNAVAILABLE_MESSAGE;
      case MOVE_STATES.MOVE_ATTEMPTED:
        return `Move attempted (${src} to ${dst}), awaiting fresh screenshot verification.`;
      case MOVE_STATES.POSITION_VALIDATED:
        return `Position validated for ${src} to ${dst}; ready to attempt the move.`;
      case MOVE_STATES.MOVE_FAILED:
        return reason ? `Move failed (${src} to ${dst}): ${reason}` : `Move failed (${src} to ${dst}).`;
      default:
        return `Move requested (${src} to ${dst}); awaiting position validation.`;
    }
  }

  function snapshot() {
    return {
      state,
      from: src,
      to: dst,
      attempts,
      maxRetries: cap,
      canRetry: canRetry(),
      confirmedSuccess: state === MOVE_STATES.MOVE_VERIFIED,
      reason,
      message: userMessage(),
    };
  }

  return {
    get state() { return state; },
    get attempts() { return attempts; },
    get confirmedSuccess() { return state === MOVE_STATES.MOVE_VERIFIED; },
    get canRetry() { return canRetry(); },
    userMessage,
    snapshot,

    /** Step 1: validate opponent type, user authorization, squares, and fresh board state. */
    validatePosition({ ok = false, reason: why = '', opponentType, userAuthorizedMove } = {}) {
      if (state !== MOVE_STATES.MOVE_REQUESTED) {
        throw new Error(`Cannot validate position from state ${state}.`);
      }
      const guard = canInteractWithGame({ opponentType, userAuthorizedMove });
      if (!guard.allowed) {
        state = MOVE_STATES.MOVE_FAILED;
        reason = guard.reason;
        return snapshot();
      }
      if (!parseSquare(src) || !parseSquare(dst) || src === dst) {
        state = MOVE_STATES.MOVE_FAILED;
        reason = `Invalid move squares "${src}" to "${dst}".`;
        return snapshot();
      }
      if (!ok) {
        state = MOVE_STATES.MOVE_FAILED;
        reason = why || 'Current board position could not be validated.';
        return snapshot();
      }
      state = MOVE_STATES.POSITION_VALIDATED;
      reason = '';
      return snapshot();
    },

    /** Step 2: record one bounded move attempt (at most 1 + maxRetries total attempts). */
    recordAttempt() {
      if (state !== MOVE_STATES.POSITION_VALIDATED && !canRetry()) {
        throw new Error(`Cannot attempt move from state ${state} (attempts: ${attempts}, maxRetries: ${cap}).`);
      }
      attempts++;
      state = MOVE_STATES.MOVE_ATTEMPTED;
      reason = '';
      return snapshot();
    },

    /** Step 3: record post-move verification from a fresh screenshot. */
    verifyResult({ status, sourceCleared, destinationOccupied, moveListUpdated, turnUpdated, reason: why = '' } = {}) {
      if (state !== MOVE_STATES.MOVE_ATTEMPTED) {
        throw new Error(`Cannot verify move from state ${state}.`);
      }
      if (status === 'unavailable') {
        state = MOVE_STATES.VERIFICATION_UNAVAILABLE;
        reason = why || 'Fresh post-move verification could not be performed.';
        return snapshot();
      }
      const allChecksPass = sourceCleared === true
        && destinationOccupied === true
        && moveListUpdated === true
        && turnUpdated === true;
      if (status === 'verified' || (status == null && allChecksPass)) {
        state = MOVE_STATES.MOVE_VERIFIED;
        reason = '';
        return snapshot();
      }
      state = MOVE_STATES.MOVE_FAILED;
      if (why) {
        reason = why;
      } else {
        const missing = [];
        if (sourceCleared !== true) missing.push('source square not cleared');
        if (destinationOccupied !== true) missing.push('destination square not occupied');
        if (moveListUpdated !== true) missing.push('move history not updated');
        if (turnUpdated !== true) missing.push('turn indicator not updated');
        reason = missing.length ? missing.join(', ') : 'board did not confirm the move.';
      }
      return snapshot();
    },
  };
}
