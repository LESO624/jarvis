// Deep chessboard perception, honest FEN reconstruction, confidence gating,
// deterministic legality validation (chess.js), full-board move sync, and
// one-shot FFmpeg board-region cropping (no resident daemon, no disk writes).
import { spawn } from 'node:child_process';
import { Chess } from 'chess.js';
import { canInteractWithGame, parseSquare, squareRect, validateBoardBounds } from './chess.mjs';

export const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
export const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];
export const ALL_SQUARES = Object.freeze(RANKS.flatMap((r) => FILES.map((f) => `${f}${r}`)));

export const DEFAULT_CONFIDENCE_THRESHOLDS = Object.freeze({
  bounds: 0.85,
  orientation: 0.9,
  pieceClassification: 0.8,
  pieceColor: 0.85,
  occupancy: 0.85,
  sideToMove: 0.85,
  square: 0.75,
});

export const DEFAULT_MAX_BOARD_AGE_MS = 15_000;
export const DEFAULT_CROP_SIZE = 768;
export const MAX_CROP_STDOUT_BYTES = 8 * 1024 * 1024;
export const MAX_CROP_STDERR_BYTES = 64 * 1024;

const PIECE_TO_FEN = Object.freeze({
  wP: 'P', wN: 'N', wB: 'B', wR: 'R', wQ: 'Q', wK: 'K',
  bP: 'p', bN: 'n', bB: 'b', bR: 'r', bQ: 'q', bK: 'k',
});
const FEN_TO_PIECE = Object.freeze(
  Object.fromEntries(Object.entries(PIECE_TO_FEN).map(([k, v]) => [v, k])),
);
const PIECE_NAMES = Object.freeze({
  P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king',
});
const CASTLING_RE = /^(?:K?Q?k?q?|-)$/;
const CONFIDENCE_KEYS = ['bounds', 'orientation', 'pieceClassification', 'pieceColor', 'occupancy', 'sideToMove'];

/** Normalize a piece token ("wN", "N", "bP", "p", null, "empty") to canonical "wN"/"bP"/null. Throws on invalid. */
export function normalizePiece(value) {
  if (value == null || value === '' || value === '.' || String(value).toLowerCase() === 'empty') return null;
  const s = String(value).trim();
  if (s in PIECE_TO_FEN) return s;
  if (s in FEN_TO_PIECE) return FEN_TO_PIECE[s];
  throw new Error(`Invalid piece code "${value}". Use wP..wK, bP..bK, FEN chars, or null for empty.`);
}

/** Normalize side to move to 'w' | 'b' | null. */
export function normalizeSide(value) {
  if (value == null || value === '' || value === 'unknown') return null;
  const s = String(value).trim().toLowerCase();
  if (s === 'w' || s === 'white') return 'w';
  if (s === 'b' || s === 'black') return 'b';
  throw new Error(`Invalid sideToMove "${value}". Use "w", "b", "white", "black", or null.`);
}

function clampConfidence(value, fallback = null) {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error(`Invalid confidence value "${value}". Must be a number between 0 and 1.`);
  }
  return n;
}

function pieceLabel(code) {
  if (!code) return 'empty';
  return `${code[0] === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[code[1]] ?? code[1]}`;
}

function parseSquareEntry(entry, defaultConfidence = 1) {
  if (entry != null && typeof entry === 'object' && !Array.isArray(entry)) {
    const ambiguous = entry.ambiguous === true;
    return {
      piece: ambiguous && entry.piece == null ? null : normalizePiece(entry.piece),
      confidence: clampConfidence(entry.confidence, ambiguous ? 0 : defaultConfidence),
      ambiguous,
    };
  }
  return { piece: normalizePiece(entry), confidence: defaultConfidence, ambiguous: false };
}

/**
 * Build a validated 64-square board snapshot. Rejects missing squares and never assumes the starting position.
 */
export function createBoardSnapshot(input = {}) {
  if (!input || typeof input !== 'object') throw new Error('Board snapshot must be an object.');
  if (!input.squares || typeof input.squares !== 'object' || Array.isArray(input.squares)) {
    throw new Error('Board snapshot requires an explicit squares object with all 64 squares (a1–h8).');
  }
  const missing = ALL_SQUARES.filter((sq) => !Object.prototype.hasOwnProperty.call(input.squares, sq));
  if (missing.length) {
    throw new Error(`Incomplete board snapshot: missing ${missing.length} square(s) (${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}).`);
  }

  const defaultSqConf = clampConfidence(input.defaultSquareConfidence, 1);
  const squares = {};
  for (const sq of ALL_SQUARES) {
    squares[sq] = parseSquareEntry(input.squares[sq], defaultSqConf);
  }

  const orientation = String(input.orientation ?? '').trim().toLowerCase();
  if (orientation !== 'white' && orientation !== 'black') {
    throw new Error(`Invalid board orientation "${input.orientation}". Use "white" or "black".`);
  }

  let bounds = null;
  if (input.bounds != null) {
    const check = validateBoardBounds(input.bounds);
    if (!check.ok) throw new Error(check.reason);
    bounds = check.bounds;
  }

  let castling = null;
  if (input.castling != null && input.castling !== '' && input.castling !== '?') {
    const c = String(input.castling).trim();
    if (!CASTLING_RE.test(c)) throw new Error(`Invalid castling rights "${input.castling}".`);
    castling = c === '' ? '-' : c;
  }

  let enPassant = null;
  if (input.enPassant != null && input.enPassant !== '' && input.enPassant !== '?') {
    const ep = String(input.enPassant).trim().toLowerCase();
    if (ep === '-') enPassant = '-';
    else {
      const parsed = parseSquare(ep);
      if (!parsed || (parsed.rank !== 2 && parsed.rank !== 5)) {
        throw new Error(`Invalid en passant target "${input.enPassant}".`);
      }
      enPassant = parsed.square;
    }
  }

  let halfmove = null;
  if (input.halfmove != null && input.halfmove !== '?') {
    const hm = Number(input.halfmove);
    if (!Number.isInteger(hm) || hm < 0) throw new Error(`Invalid halfmove clock "${input.halfmove}".`);
    halfmove = hm;
  }

  let fullmove = null;
  if (input.fullmove != null && input.fullmove !== '?') {
    const fm = Number(input.fullmove);
    if (!Number.isInteger(fm) || fm < 1) throw new Error(`Invalid fullmove number "${input.fullmove}".`);
    fullmove = fm;
  }

  const rawConf = input.confidence && typeof input.confidence === 'object' ? input.confidence : {};
  const confidence = {};
  for (const key of CONFIDENCE_KEYS) {
    confidence[key] = clampConfidence(rawConf[key], null);
  }

  const moveHistory = Array.isArray(input.moveHistory)
    ? input.moveHistory.map((m) => String(m ?? '').trim()).filter(Boolean)
    : [];

  return {
    squares,
    orientation,
    bounds,
    sideToMove: normalizeSide(input.sideToMove),
    castling,
    enPassant,
    halfmove,
    fullmove,
    moveHistory,
    confidence,
    transitioning: input.transitioning === true,
    obscured: input.obscured === true,
    screenshotId: input.screenshotId != null ? String(input.screenshotId) : null,
    capturedAt: typeof input.capturedAt === 'number' && Number.isFinite(input.capturedAt) ? input.capturedAt : null,
  };
}

/** Format a 64-square board map as explicit readable lines ("a1: White rook", "c3: White knight", "c4: empty"). */
export function describeBoard(board) {
  return ALL_SQUARES.map((sq) => {
    const cell = board.squares[sq];
    if (cell.ambiguous) return `${sq}: ambiguous (confidence ${cell.confidence.toFixed(2)})`;
    return `${sq}: ${pieceLabel(cell.piece)}`;
  }).join('\n');
}

/** True if a board snapshot is stale relative to currentScreenshotId or maxAgeMs. */
export function isBoardStale(board, { now = Date.now(), currentScreenshotId = null, maxAgeMs = DEFAULT_MAX_BOARD_AGE_MS } = {}) {
  if (!board) return { stale: true, reason: 'No board snapshot available.' };
  if (currentScreenshotId != null && board.screenshotId != null && String(board.screenshotId) !== String(currentScreenshotId)) {
    return { stale: true, reason: `Board snapshot (${board.screenshotId}) does not match current screenshot (${currentScreenshotId}).` };
  }
  if (board.capturedAt != null && maxAgeMs >= 0 && now - board.capturedAt > maxAgeMs) {
    return { stale: true, reason: `Board snapshot is ${now - board.capturedAt} ms old (limit ${maxAgeMs} ms).` };
  }
  return { stale: false, reason: '' };
}

/**
 * Check move-history consistency against sideToMove (ply parity) and, when an explicit
 * `anchorFen` is provided, replay every SAN/UCI move deterministically through chess.js.
 * Never claims full SAN replay verification when no anchor FEN is available.
 */
export function checkMoveHistoryConsistency(moveHistory, sideToMove, opts = {}) {
  if (!Array.isArray(moveHistory) || !moveHistory.length) {
    return { ok: true, expectedSide: null, replayed: false, reason: '' };
  }
  const anchorFen = opts?.anchorFen;
  if (typeof anchorFen === 'string' && anchorFen.trim()) {
    let chess;
    try {
      chess = new Chess(anchorFen.trim());
    } catch (err) {
      return { ok: false, expectedSide: null, replayed: false, reason: `Invalid anchor FEN for move history replay: ${err?.message || String(err)}` };
    }
    for (let i = 0; i < moveHistory.length; i++) {
      const raw = String(moveHistory[i] ?? '').trim().replace(/^\d+\.+\s*/, '');
      if (!raw) continue;
      let played = null;
      try { played = chess.move(raw); } catch { played = null; }
      if (!played) {
        return {
          ok: false,
          expectedSide: chess.turn(),
          replayed: true,
          failedIndex: i,
          failedMove: raw,
          reason: `Move history token "${raw}" at index ${i} is illegal from the anchor position.`,
        };
      }
    }
    const expectedSide = chess.turn();
    if (sideToMove && expectedSide !== sideToMove) {
      return {
        ok: false,
        expectedSide,
        replayed: true,
        reason: `Replayed move history leaves ${expectedSide === 'w' ? 'White' : 'Black'} to move, but board reports ${sideToMove === 'w' ? 'White' : 'Black'}.`,
      };
    }
    return { ok: true, expectedSide, replayed: true, reason: '' };
  }
  if (!sideToMove) {
    return { ok: true, expectedSide: null, replayed: false, reason: '' };
  }
  const expectedSide = moveHistory.length % 2 === 0 ? 'w' : 'b';
  if (expectedSide !== sideToMove) {
    return {
      ok: false,
      expectedSide,
      replayed: false,
      reason: `Move history has ${moveHistory.length} half-move(s) (expected ${expectedSide === 'w' ? 'White' : 'Black'} to move), but board reports ${sideToMove === 'w' ? 'White' : 'Black'}.`,
    };
  }
  return { ok: true, expectedSide, replayed: false, reason: '' };
}

/**
 * Three-pass board reconciliation:
 * - pass1: bounds, orientation, transitioning/obscured, screenshotId, capturedAt
 * - pass2: full 64-square piece/color/occupancy reading, sideToMove, moveHistory, optional FEN fields
 * - pass3: independent full or partial recheck of ambiguous squares + move-history consistency
 * Disagreements mark affected squares ambiguous (never invent a piece identity).
 */
export function reconcileBoardPasses(pass1 = {}, pass2 = {}, pass3 = {}, opts = {}) {
  const disagreements = [];
  const ambiguousSquares = [];
  const sameShot = !(pass1.screenshotId != null && pass3.screenshotId != null && String(pass1.screenshotId) !== String(pass3.screenshotId));
  if (!sameShot) {
    disagreements.push({ field: 'screenshotId', pass1: pass1.screenshotId, pass3: pass3.screenshotId, reason: 'Pass 3 used a different screenshot than Pass 1.' });
  }

  if (!pass2.squares || typeof pass2.squares !== 'object') {
    throw new Error('Pass 2 must provide a complete 64-square squares map.');
  }
  const missing = ALL_SQUARES.filter((sq) => !Object.prototype.hasOwnProperty.call(pass2.squares, sq));
  if (missing.length) {
    throw new Error(`Pass 2 is incomplete: missing ${missing.length} square(s) (${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''}).`);
  }

  const p3Squares = pass3.squares && typeof pass3.squares === 'object' ? pass3.squares : {};
  const mergedSquares = {};
  for (const sq of ALL_SQUARES) {
    const e2 = parseSquareEntry(pass2.squares[sq], clampConfidence(pass2.defaultSquareConfidence, 1));
    if (Object.prototype.hasOwnProperty.call(p3Squares, sq)) {
      const e3 = parseSquareEntry(p3Squares[sq], clampConfidence(pass3.defaultSquareConfidence, 1));
      if (e2.ambiguous || e3.ambiguous || e2.piece !== e3.piece) {
        const minConf = Math.min(e2.confidence, e3.confidence, 0.4);
        mergedSquares[sq] = { piece: null, confidence: minConf, ambiguous: true };
        ambiguousSquares.push(sq);
        disagreements.push({
          field: sq,
          pass2: e2.ambiguous ? 'ambiguous' : e2.piece,
          pass3: e3.ambiguous ? 'ambiguous' : e3.piece,
          reason: `Passes disagreed on ${sq}.`,
        });
      } else {
        mergedSquares[sq] = { piece: e2.piece, confidence: Math.min(e2.confidence, e3.confidence), ambiguous: false };
      }
    } else {
      mergedSquares[sq] = e2;
      if (e2.ambiguous) ambiguousSquares.push(sq);
    }
  }

  const s2 = normalizeSide(pass2.sideToMove);
  const s3 = Object.prototype.hasOwnProperty.call(pass3, 'sideToMove') ? normalizeSide(pass3.sideToMove) : null;
  let sideToMove = s2 ?? s3;
  if (s2 && s3 && s2 !== s3) {
    sideToMove = null;
    disagreements.push({ field: 'sideToMove', pass2: s2, pass3: s3, reason: 'Passes disagreed on whose turn it is.' });
  }

  const moveHistory = Array.isArray(pass3.moveHistory) && pass3.moveHistory.length
    ? pass3.moveHistory
    : Array.isArray(pass2.moveHistory)
      ? pass2.moveHistory
      : [];

  const historyCheck = checkMoveHistoryConsistency(moveHistory, sideToMove);
  if (!historyCheck.ok) {
    disagreements.push({ field: 'moveHistory', reason: historyCheck.reason });
  }

  const p1Conf = pass1.confidence ?? {};
  const p2Conf = pass2.confidence ?? {};
  const p3Conf = pass3.confidence ?? {};
  const minOr = (a, b) => (a != null && b != null ? Math.min(a, b) : a ?? b ?? null);

  const confidence = {
    bounds: clampConfidence(p1Conf.bounds ?? pass1.boundsConfidence, null),
    orientation: clampConfidence(p1Conf.orientation ?? pass1.orientationConfidence, null),
    pieceClassification: minOr(clampConfidence(p2Conf.pieceClassification, null), clampConfidence(p3Conf.pieceClassification, null)),
    pieceColor: minOr(clampConfidence(p2Conf.pieceColor, null), clampConfidence(p3Conf.pieceColor, null)),
    occupancy: minOr(clampConfidence(p2Conf.occupancy, null), clampConfidence(p3Conf.occupancy, null)),
    sideToMove: minOr(clampConfidence(p2Conf.sideToMove ?? pass2.sideToMoveConfidence, null), clampConfidence(p3Conf.sideToMove, null)),
  };
  if (ambiguousSquares.length) {
    confidence.pieceClassification = Math.min(confidence.pieceClassification ?? 1, 0.4);
    confidence.occupancy = Math.min(confidence.occupancy ?? 1, 0.4);
  }
  if (!historyCheck.ok || (s2 && s3 && s2 !== s3)) {
    confidence.sideToMove = Math.min(confidence.sideToMove ?? 1, 0.4);
  }

  const board = createBoardSnapshot({
    squares: mergedSquares,
    orientation: pass1.orientation ?? pass2.orientation,
    bounds: pass1.bounds ?? pass2.bounds ?? null,
    sideToMove,
    castling: pass3.castling ?? pass2.castling ?? null,
    enPassant: pass3.enPassant ?? pass2.enPassant ?? null,
    halfmove: pass3.halfmove ?? pass2.halfmove ?? null,
    fullmove: pass3.fullmove ?? pass2.fullmove ?? null,
    moveHistory,
    confidence,
    transitioning: pass1.transitioning === true || pass2.transitioning === true || pass3.transitioning === true,
    obscured: pass1.obscured === true || pass2.obscured === true || pass3.obscured === true,
    screenshotId: pass1.screenshotId ?? pass2.screenshotId ?? null,
    capturedAt: pass1.capturedAt ?? pass2.capturedAt ?? null,
  });

  const gate = evaluateBoardConfidence(board, opts.thresholds, opts);
  const ok = gate.ok && disagreements.length === 0 && historyCheck.ok && sameShot;
  return {
    ok,
    board,
    disagreements,
    ambiguousSquares,
    moveHistoryConsistent: historyCheck.ok,
    requiresFreshScreenshot: !ok,
    confidenceCheck: gate,
  };
}

/** Build the 8-rank FEN placement string. Returns null if any square is ambiguous. */
export function boardToPlacement(board) {
  const rows = [];
  for (let r = 7; r >= 0; r--) {
    let row = '';
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const sq = `${FILES[f]}${RANKS[r]}`;
      const cell = board.squares[sq];
      if (cell.ambiguous) return null;
      if (!cell.piece) {
        empty++;
      } else {
        if (empty) { row += empty; empty = 0; }
        row += PIECE_TO_FEN[cell.piece];
      }
    }
    if (empty) row += empty;
    rows.push(row);
  }
  return rows.join('/');
}

/**
 * Honestly reconstruct a FEN from a board snapshot without fabricating unknown fields.
 * `fen` is non-null only when every field is known and no square is ambiguous.
 */
export function reconstructFen(board) {
  const ambiguousSquares = ALL_SQUARES.filter((sq) => board.squares[sq].ambiguous);
  const placement = ambiguousSquares.length ? null : boardToPlacement(board);
  const unknownFields = [];
  if (!board.sideToMove) unknownFields.push('sideToMove');
  if (board.castling == null) unknownFields.push('castling');
  if (board.enPassant == null) unknownFields.push('enPassant');
  if (board.halfmove == null) unknownFields.push('halfmove');
  if (board.fullmove == null) unknownFields.push('fullmove');

  const complete = Boolean(placement && unknownFields.length === 0);
  const fen = complete
    ? `${placement} ${board.sideToMove} ${board.castling} ${board.enPassant} ${board.halfmove} ${board.fullmove}`
    : null;
  const partialFen = placement
    ? `${placement} ${board.sideToMove ?? '?'} ${board.castling ?? '?'} ${board.enPassant ?? '?'} ${board.halfmove ?? '?'} ${board.fullmove ?? '?'}`
    : null;

  return {
    complete,
    fen,
    partialFen,
    placement,
    unknownFields,
    ambiguousSquares,
  };
}

/**
 * Gate recommendations and board interactions behind explicit confidence, visibility, and staleness checks.
 */
export function evaluateBoardConfidence(board, thresholds = DEFAULT_CONFIDENCE_THRESHOLDS, opts = {}) {
  const th = { ...DEFAULT_CONFIDENCE_THRESHOLDS, ...(thresholds ?? {}) };
  const reasons = [];

  if (!board || !board.squares) {
    return { ok: false, canRecommend: false, canInteract: false, reasons: ['Missing board snapshot.'] };
  }
  if (board.transitioning) reasons.push('Board appears to be transitioning or animating.');
  if (board.obscured) reasons.push('Board appears covered or partially obscured.');
  if (!board.sideToMove) reasons.push('Side to move is unknown.');

  const stale = isBoardStale(board, opts);
  if (stale.stale) reasons.push(stale.reason);

  for (const key of CONFIDENCE_KEYS) {
    const val = board.confidence?.[key];
    if (val == null) reasons.push(`Missing confidence score for ${key}.`);
    else if (val < th[key]) reasons.push(`Low confidence for ${key} (${val.toFixed(2)} < ${th[key].toFixed(2)}).`);
  }

  const ambiguous = [];
  const lowSquares = [];
  for (const sq of ALL_SQUARES) {
    const cell = board.squares[sq];
    if (cell.ambiguous) ambiguous.push(sq);
    else if (cell.confidence < th.square) lowSquares.push(`${sq}(${cell.confidence.toFixed(2)})`);
  }
  if (ambiguous.length) reasons.push(`Ambiguous square(s): ${ambiguous.join(', ')}.`);
  if (lowSquares.length) reasons.push(`Low-confidence square(s): ${lowSquares.join(', ')}.`);

  const ok = reasons.length === 0;
  const interactionReasons = board.bounds == null ? ['Board bounds are missing; cannot interact with the board.'] : [];
  return {
    ok,
    canRecommend: ok,
    canInteract: ok && board.bounds != null,
    reasons,
    interactionReasons,
  };
}

function buildValidationFen(board) {
  const info = reconstructFen(board);
  if (!info.placement || !board.sideToMove) return { ok: false, reason: 'Cannot validate move without a complete placement and side to move.', info };
  // Unknown castling/enPassant are treated as unavailable ('-') solely for non-castling / non-ep moves;
  // castling and en passant moves are explicitly rejected below when their fields are unknown.
  const fen = `${info.placement} ${board.sideToMove} ${board.castling ?? '-'} ${board.enPassant ?? '-'} ${board.halfmove ?? 0} ${board.fullmove ?? 1}`;
  return { ok: true, fen, info };
}

function fenToSquaresMap(fen) {
  const placement = String(fen).split(' ')[0];
  const ranks = placement.split('/');
  const out = {};
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of ranks[r]) {
      if (/\d/.test(ch)) {
        for (let k = 0; k < Number(ch); k++) {
          out[`${FILES[f++]}${8 - r}`] = null;
        }
      } else {
        out[`${FILES[f++]}${8 - r}`] = FEN_TO_PIECE[ch] ?? null;
      }
    }
  }
  return out;
}

/**
 * Deterministically validate a candidate move against the reconstructed board using chess.js.
 */
export function validateMove(board, from, to, opts = {}) {
  const gate = evaluateBoardConfidence(board, opts.thresholds, opts);
  if (!gate.ok) {
    return { ok: false, code: 'low_confidence', reason: gate.reasons.join(' '), confidenceCheck: gate };
  }

  if (opts.requireAuthorization) {
    const auth = canInteractWithGame({ opponentType: opts.opponentType, userAuthorizedMove: opts.userAuthorizedMove });
    if (!auth.allowed) {
      return { ok: false, code: 'unauthorized', reason: auth.reason };
    }
  }
  if ((opts.requireAuthorization || opts.requireBounds) && !gate.canInteract) {
    return {
      ok: false,
      code: 'missing_bounds',
      reason: gate.interactionReasons.join(' ') || 'Board bounds are missing; cannot interact with the board.',
      confidenceCheck: gate,
    };
  }

  const src = parseSquare(from);
  const dst = parseSquare(to);
  if (!src || !dst) return { ok: false, code: 'invalid_square', reason: `Invalid square(s): "${from}" to "${to}".` };
  if (src.square === dst.square) return { ok: false, code: 'same_square', reason: `Source and destination are both ${src.square}.` };

  const srcPiece = board.squares[src.square].piece;
  const dstPiece = board.squares[dst.square].piece;
  if (!srcPiece) {
    return { ok: false, code: 'empty_source', reason: `No piece on ${src.square}.` };
  }
  if (srcPiece[0] !== board.sideToMove) {
    return { ok: false, code: 'wrong_turn', reason: `It is ${board.sideToMove === 'w' ? 'White' : 'Black'}'s turn, not ${srcPiece[0] === 'w' ? 'White' : 'Black'}'s (${pieceLabel(srcPiece)} on ${src.square}).` };
  }
  if (dstPiece && dstPiece[0] === srcPiece[0]) {
    return { ok: false, code: 'friendly_capture', reason: `Cannot capture friendly ${pieceLabel(dstPiece)} on ${dst.square}.` };
  }

  // Explicit pawn double-push blocker check so errors name the exact blocking piece & square (e.g. knight on c3).
  if (srcPiece[1] === 'P' && src.file === dst.file) {
    const dir = srcPiece[0] === 'w' ? 1 : -1;
    const rankDelta = dst.rank - src.rank;
    if (rankDelta === 2 * dir) {
      const midSquare = `${FILES[src.file]}${RANKS[src.rank + dir]}`;
      const midPiece = board.squares[midSquare].piece;
      if (midPiece) {
        return {
          ok: false,
          code: 'blocked_intermediate',
          blockerSquare: midSquare,
          blockerPiece: midPiece,
          reason: `Blocked: ${pieceLabel(midPiece)} occupies intermediate square ${midSquare}, so pawn cannot advance from ${src.square} to ${dst.square}.`,
        };
      }
      if (dstPiece) {
        return {
          ok: false,
          code: 'blocked_destination',
          blockerSquare: dst.square,
          blockerPiece: dstPiece,
          reason: `Blocked: ${pieceLabel(dstPiece)} occupies ${dst.square}, so pawn cannot advance from ${src.square} to ${dst.square}.`,
        };
      }
    } else if (rankDelta === dir && dstPiece) {
      return {
        ok: false,
        code: 'blocked_destination',
        blockerSquare: dst.square,
        blockerPiece: dstPiece,
        reason: `Blocked: ${pieceLabel(dstPiece)} occupies ${dst.square}, so pawn cannot advance from ${src.square} to ${dst.square}.`,
      };
    }
  }

  // Refuse castling or en passant when the corresponding FEN state is genuinely unknown.
  if (srcPiece[1] === 'K' && Math.abs(dst.file - src.file) === 2 && board.castling == null) {
    return { ok: false, code: 'unknown_castling', reason: 'Cannot validate castling because castling rights are unknown.' };
  }
  if (srcPiece[1] === 'P' && Math.abs(dst.file - src.file) === 1 && !dstPiece && board.enPassant == null) {
    return { ok: false, code: 'unknown_en_passant', reason: 'Cannot validate en passant because en passant target square is unknown.' };
  }

  const built = buildValidationFen(board);
  if (!built.ok) return { ok: false, code: 'incomplete_fen', reason: built.reason };

  let chess;
  try {
    chess = new Chess(built.fen);
  } catch (err) {
    return { ok: false, code: 'invalid_position', reason: `Invalid chess position: ${err?.message || String(err)}` };
  }

  const promotion = opts.promotion ? String(opts.promotion).trim().toLowerCase() : undefined;
  let moved = null;
  try {
    moved = chess.move(promotion ? { from: src.square, to: dst.square, promotion } : { from: src.square, to: dst.square });
  } catch {
    moved = null;
  }

  if (!moved) {
    return {
      ok: false,
      code: 'illegal_move',
      reason: `Illegal move: ${pieceLabel(srcPiece)} from ${src.square} to ${dst.square} is not legal in this position.`,
    };
  }

  const afterFenInternal = chess.fen();
  const expectedPlacement = afterFenInternal.split(' ')[0];
  const expectedSideToMove = chess.turn();
  const hasCompleteFen = built.info.complete;
  const partialFenAfter = `${expectedPlacement} ${expectedSideToMove} ${board.castling ?? '?'} ${board.enPassant ?? '?'} ${board.halfmove ?? '?'} ${board.fullmove ?? '?'}`;

  return {
    ok: true,
    san: moved.san,
    from: moved.from,
    to: moved.to,
    promotion: moved.promotion ?? null,
    flags: moved.flags,
    isCheck: chess.isCheck(),
    isCheckmate: chess.isCheckmate(),
    isStalemate: chess.isStalemate(),
    fenComplete: hasCompleteFen,
    // Never expose internal fallback '-', 0, 1 values as confirmed complete FEN strings.
    fenBefore: hasCompleteFen ? built.fen : null,
    fenAfter: hasCompleteFen ? afterFenInternal : null,
    partialFenBefore: built.info.partialFen,
    partialFenAfter,
    expectedPlacement,
    expectedSquares: fenToSquaresMap(afterFenInternal),
    expectedSideToMove,
    unknownFields: built.info.unknownFields,
  };
}

/**
 * Full-board post-move synchronization: compares a fresh 64-square post-move snapshot against
 * the expected resulting position after expectedMove (never assumes prev + move blindly).
 */
export function syncBoardPosition(prevBoard, nextBoard, expectedMove, opts = {}) {
  const nextGate = evaluateBoardConfidence(nextBoard, opts.thresholds, opts);
  if (!nextGate.ok) {
    return {
      ok: false,
      status: 'unavailable',
      mismatchedSquares: [],
      turnMatched: false,
      moveHistoryMatched: false,
      reason: `Post-move board unavailable for verification: ${nextGate.reasons.join(' ')}`,
    };
  }
  if (prevBoard.screenshotId != null && nextBoard.screenshotId != null && String(prevBoard.screenshotId) === String(nextBoard.screenshotId)) {
    return {
      ok: false,
      status: 'unavailable',
      mismatchedSquares: [],
      turnMatched: false,
      moveHistoryMatched: false,
      reason: 'Post-move screenshotId matches pre-move screenshotId; capture a fresh screenshot.',
    };
  }

  const check = validateMove(prevBoard, expectedMove?.from, expectedMove?.to, {
    promotion: expectedMove?.promotion,
    thresholds: opts.thresholds,
    now: opts.now,
    maxAgeMs: opts.prevMaxAgeMs ?? -1,
  });
  if (!check.ok) {
    return {
      ok: false,
      status: 'mismatch',
      mismatchedSquares: [],
      turnMatched: false,
      moveHistoryMatched: false,
      reason: `Expected move could not be applied to pre-move board: ${check.reason}`,
    };
  }

  const mismatchedSquares = [];
  for (const sq of ALL_SQUARES) {
    const actual = nextBoard.squares[sq].piece;
    const expected = check.expectedSquares[sq];
    if (actual !== expected) {
      mismatchedSquares.push({ square: sq, expected, actual });
    }
  }

  const turnMatched = nextBoard.sideToMove === check.expectedSideToMove;
  const requireHistory = opts.requireMoveHistory !== false;
  let moveHistoryMatched = false;
  let historyUnavailable = false;
  if (!requireHistory) {
    moveHistoryMatched = true;
  } else if (nextBoard.moveHistory.length === 0) {
    moveHistoryMatched = false;
    historyUnavailable = true;
  } else {
    const last = nextBoard.moveHistory.at(-1).replace(/^\d+\.+\s*/, '').replace(/[+#!?]+$/, '');
    const wantSan = check.san.replace(/[+#!?]+$/, '');
    const wantUci = `${check.from}${check.to}`;
    moveHistoryMatched = last === wantSan || last.toLowerCase() === wantUci;
  }

  const ok = mismatchedSquares.length === 0 && turnMatched && moveHistoryMatched;
  const status = ok ? 'verified' : (mismatchedSquares.length === 0 && turnMatched && historyUnavailable ? 'unavailable' : 'mismatch');
  const reasons = [];
  if (mismatchedSquares.length) reasons.push(`Board mismatch on ${mismatchedSquares.map((m) => m.square).join(', ')}.`);
  if (!turnMatched) reasons.push(`Turn mismatch: expected ${check.expectedSideToMove}, got ${nextBoard.sideToMove}.`);
  if (historyUnavailable) reasons.push('Move history is missing on the post-move board snapshot.');
  else if (!moveHistoryMatched) reasons.push(`Move history does not end with ${check.san}.`);

  return {
    ok,
    status,
    san: check.san,
    mismatchedSquares,
    turnMatched,
    moveHistoryMatched,
    reason: reasons.join(' '),
  };
}

/** Convert bounds from the model's pointing coordinate space ("pixels" or "norm1000") to image pixel bounds. */
export function scaleBoundsToPixels(bounds, imageWidth, imageHeight, scale = 'pixels') {
  const iw = Number(imageWidth);
  const ih = Number(imageHeight);
  if (!(iw > 0 && ih > 0)) throw new Error('Image dimensions must be positive numbers.');
  const raw = Array.isArray(bounds) && bounds.length === 4
    ? { x: bounds[0], y: bounds[1], w: bounds[2], h: bounds[3] }
    : bounds;
  if (!raw || typeof raw !== 'object' || ![raw.x, raw.y, raw.w, raw.h].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new Error('Board bounds must have finite numeric x, y, w, and h.');
  }
  if (scale === 'norm1000') {
    return {
      x: (raw.x * iw) / 1000,
      y: (raw.y * ih) / 1000,
      w: (raw.w * iw) / 1000,
      h: (raw.h * ih) / 1000,
    };
  }
  return { x: raw.x, y: raw.y, w: raw.w, h: raw.h };
}

/**
 * Build safe FFmpeg args for cropping a board (or single square) straight from stdin JPEG to stdout JPEG.
 * Uses zero disk writes and zero shell interpolation.
 */
export function buildCropArgs({ imageWidth, imageHeight, bounds, square, orientation = 'white', outputSize = DEFAULT_CROP_SIZE }) {
  const iw = Math.round(Number(imageWidth));
  const ih = Math.round(Number(imageHeight));
  if (!(iw > 0 && ih > 0)) throw new Error('Image dimensions must be positive numbers.');

  const region = square ? squareRect(bounds, square, orientation) : (() => {
    const v = validateBoardBounds(bounds);
    if (!v.ok) throw new Error(v.reason);
    return v.bounds;
  })();

  const x = Math.max(0, Math.min(iw - 1, Math.floor(region.x)));
  const y = Math.max(0, Math.min(ih - 1, Math.floor(region.y)));
  const w = Math.max(1, Math.min(iw - x, Math.round(region.w)));
  const h = Math.max(1, Math.min(ih - y, Math.round(region.h)));
  const size = Math.max(64, Math.min(1024, Math.round(Number(outputSize) || DEFAULT_CROP_SIZE)));

  return {
    crop: { x, y, w, h, outputSize: size },
    args: [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-vf', `crop=${w}:${h}:${x}:${y},scale=${size}:${size}:flags=lanczos`,
      '-frames:v', '1',
      '-q:v', '2',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    ],
  };
}

export function defaultRunFfmpeg(
  args,
  inputBuffer,
  {
    ffmpegPath = 'ffmpeg',
    timeoutMs = 10_000,
    maxStdoutBytes = MAX_CROP_STDOUT_BYTES,
    maxStderrBytes = MAX_CROP_STDERR_BYTES,
    signal = null,
    spawnFn = spawn,
  } = {},
) {
  if (signal?.aborted) {
    return Promise.reject(new Error('FFmpeg board crop aborted before start.'));
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      return reject(err);
    }
    const chunks = [];
    const errChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const onAbort = () => {
      try { child.kill(); } catch {}
      finish(reject, new Error('FFmpeg board crop aborted.'));
    };

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, new Error(`FFmpeg board crop timed out after ${timeoutMs} ms.`));
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d) => {
      if (settled) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxStdoutBytes) {
        try { child.kill(); } catch {}
        return finish(reject, new Error(`FFmpeg crop stdout exceeded ${maxStdoutBytes} bytes.`));
      }
      chunks.push(buf);
    });
    child.stderr.on('data', (d) => {
      if (settled) return;
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      stderrBytes += buf.length;
      if (stderrBytes > maxStderrBytes) {
        try { child.kill(); } catch {}
        return finish(reject, new Error(`FFmpeg crop stderr exceeded ${maxStderrBytes} bytes.`));
      }
      errChunks.push(buf);
    });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (code !== 0) {
        return finish(reject, new Error(`FFmpeg crop failed (exit ${code}): ${Buffer.concat(errChunks).toString('utf8').trim()}`));
      }
      const out = Buffer.concat(chunks);
      if (!out.length) return finish(reject, new Error('FFmpeg crop produced empty output.'));
      finish(resolve, out);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(inputBuffer);
  });
}

/**
 * Crop a chessboard (or single square) from an in-memory screenshot JPEG using one-shot FFmpeg pipes.
 */
export async function cropBoardRegion({
  imageBuffer,
  imageWidth,
  imageHeight,
  bounds,
  scale = 'pixels',
  square,
  orientation = 'white',
  outputSize = DEFAULT_CROP_SIZE,
  runCrop,
  ffmpegPath = 'ffmpeg',
  timeoutMs = 10_000,
  maxStdoutBytes = MAX_CROP_STDOUT_BYTES,
  maxStderrBytes = MAX_CROP_STDERR_BYTES,
  signal = null,
}) {
  if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
    throw new Error('cropBoardRegion requires a non-empty imageBuffer.');
  }
  if (signal?.aborted) {
    throw new Error('FFmpeg board crop aborted before start.');
  }
  const pixelBounds = scaleBoundsToPixels(bounds, imageWidth, imageHeight, scale);
  const { crop, args } = buildCropArgs({ imageWidth, imageHeight, bounds: pixelBounds, square, orientation, outputSize });
  const runner = runCrop ?? ((a, buf, opts) => defaultRunFfmpeg(a, buf, { ffmpegPath, timeoutMs, maxStdoutBytes, maxStderrBytes, signal: opts?.signal ?? signal }));
  const out = await runner(args, imageBuffer, { signal, timeoutMs, maxStdoutBytes, maxStderrBytes });
  return {
    ok: true,
    mediaType: 'image/jpeg',
    data: Buffer.from(out).toString('base64'),
    crop,
    square: square ? parseSquare(square)?.square ?? null : null,
  };
}
