// Mandatory Stage C Chess Legality Gate, Authoritative Board State,
// Opponent Move Synchronization, and Desktop-Action Bypass Protection.
//
// Stage C strictly separates:
//   - Legality (deterministic chess.js validation — cannot be bypassed)
//   - Quality (no engine / Stockfish integrated in Stage C)
//   - Execution authorization (prepares & authorizes validated bot moves for Stage D;
//     NEVER performs mouse clicks or dispatches board input itself).
import { randomUUID } from 'node:crypto';
import { Chess } from 'chess.js';
import {
  VERIFICATION_UNAVAILABLE_MESSAGE,
  canInteractWithGame,
  moveClickPlan,
  parseSquare,
  squareCenter,
  validateBoardBounds,
} from './chess.mjs';
import {
  ALL_SQUARES,
  DEFAULT_MAX_BOARD_AGE_MS,
  FILES,
  createBoardSnapshot,
  describeBoard,
  evaluateBoardConfidence,
  isBoardStale,
  reconcileBoardPasses,
  reconstructFen,
  syncBoardPosition,
  validateMove,
} from './chess-board.mjs';
import { toScreen } from './pointing.mjs';

export const DEFAULT_AUTH_TTL_MS = 15_000;
export const DEFAULT_MAX_HISTORY_LOG = 20;
export const DEFAULT_MIN_BOARD_SIZE_PT = 120;
export const DEFAULT_SETTLE_DELAY_MS = 350;
export const DEFAULT_MAX_VERIFIED_CAPTURES = 20;
export const CHESS_BOARD_HIT_MARGIN_PX = 4;

export const EXECUTION_OUTCOMES = Object.freeze({
  MOVE_VERIFIED: 'MOVE_VERIFIED',
  MOVE_FAILED: 'MOVE_FAILED',
  VERIFICATION_UNAVAILABLE: 'VERIFICATION_UNAVAILABLE',
  MANUAL_INTERVENTION_REQUIRED: 'MANUAL_INTERVENTION_REQUIRED',
});

// Private unforgeable symbol used strictly for single-use, exact-coordinate click authorization.
const EXEC_TOKEN_SYM = Symbol('nexus.chess.execToken');

const UCI_RE = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/i;
const CHESS_SITE_RE = /(?:^|[\s/\\.-])(?:chess\.com|lichess\.org)(?:$|[\s/\\:?#-])/i;
const CHESS_TITLE_RE = /\b(?:chess\.com|lichess\.org|lichess)\b/i;
const BOARD_CONTROL_LABEL_RE = /^(?:[a-h][1-8](?:\s*[-→>]?\s*[a-h][1-8])?|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|O-O(?:-O)?|chess\s*board|board|square\s+[a-h][1-8]|piece)$/i;
const CHESS_MOVE_TEXT_RE = /^(?:[a-h][1-8][a-h][1-8][qrbn]?|[KQRBN]?[a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?[+#]?|O-O(?:-O)?|0-0(?:-0)?)$/i;
const ACTION_VERBS_RE = /^(?:click_at|click|click_text|choose|fill|type|key|set)$/;

const FEN_TO_PIECE = Object.freeze({
  P: 'wP', N: 'wN', B: 'wB', R: 'wR', Q: 'wQ', K: 'wK',
  p: 'bP', n: 'bN', b: 'bB', r: 'bR', q: 'bQ', k: 'bK',
});

function fenToSquaresMap(fen) {
  const placement = String(fen).split(' ')[0];
  const ranks = placement.split('/');
  const out = {};
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of ranks[r]) {
      if (/\d/.test(ch)) {
        for (let k = 0; k < Number(ch); k++) out[`${FILES[f++]}${8 - r}`] = null;
      } else {
        out[`${FILES[f++]}${8 - r}`] = FEN_TO_PIECE[ch] ?? null;
      }
    }
  }
  return out;
}

/** True when window metadata clearly identifies Chess.com or Lichess (conservative to avoid false blocks). */
export function isChessWindow({ app = '', title = '', url = '' } = {}) {
  const u = String(url ?? '').trim();
  const t = String(title ?? '').trim();
  const a = String(app ?? '').trim();
  if (u && CHESS_SITE_RE.test(u)) return true;
  if (t && CHESS_TITLE_RE.test(t)) return true;
  if (a && CHESS_TITLE_RE.test(a)) return true;
  return false;
}

/** True when point (x, y) falls inside board bounds (with optional margin). */
export function pointInBoardBounds(x, y, bounds, margin = CHESS_BOARD_HIT_MARGIN_PX) {
  if (!bounds || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return false;
  }
  return x >= (bounds.x - margin)
    && x <= (bounds.x + bounds.w + margin)
    && y >= (bounds.y - margin)
    && y <= (bounds.y + bounds.h + margin);
}

const normalizeRect = (b) => {
  if (Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { x: b[0], y: b[1], w: b[2], h: b[3] };
  }
  if (b && typeof b === 'object' && [b.x, b.y, b.w, b.h].every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { x: b.x, y: b.y, w: b.w, h: b.h };
  }
  return null;
};

/**
 * Validate board bounds and deterministically map them into global `screen_points`
 * (the exact unit expected by `hands-win` `click_at` with `global: true`).
 * Rejects missing, non-square, tiny, mismatched-space, or out-of-window bounds.
 */
export function validateAndMapBoardBounds({
  bounds,
  boundsSpace = 'screen_points',
  shotMap = null,
  windowBounds = null,
  minBoardSizePt = DEFAULT_MIN_BOARD_SIZE_PT,
} = {}) {
  // Check numeric shape first; squareness aspect ratio MUST be checked AFTER mapping from
  // non-uniform normalized grids (`norm1000` on a 16:9 display) into `screen_points`.
  const rawRect = normalizeRect(bounds);
  if (!rawRect || rawRect.w <= 0 || rawRect.h <= 0) {
    return { ok: false, code: 'invalid_bounds', reason: 'Board bounds must have finite positive x, y, w, and h.' };
  }

  let mapped = rawRect;
  if (boundsSpace === 'image_pixels' || boundsSpace === 'norm1000') {
    if (!shotMap || !Array.isArray(shotMap.origin) || !Number.isFinite(shotMap.sx) || !Number.isFinite(shotMap.sy)) {
      return {
        ok: false,
        code: 'missing_shot_map',
        reason: `Cannot map board bounds from "${boundsSpace}" to screen_points without a valid shotMap.`,
      };
    }
    if (shotMap.scale && shotMap.scale !== (boundsSpace === 'norm1000' ? 'norm1000' : 'pixels')) {
      return {
        ok: false,
        code: 'bounds_scale_mismatch',
        reason: `Board boundsSpace "${boundsSpace}" does not match screenshot scale "${shotMap.scale}".`,
      };
    }
    if (shotMap.size && Array.isArray(shotMap.size)) {
      const [gw, gh] = shotMap.size;
      if (mapped.x < 0 || mapped.y < 0 || mapped.x + mapped.w > gw + 2 || mapped.y + mapped.h > gh + 2) {
        return {
          ok: false,
          code: 'bounds_out_of_image',
          reason: `Board bounds exceed ${boundsSpace} image dimensions (${gw}×${gh}).`,
        };
      }
    }
    const [x1, y1] = toScreen(shotMap, mapped.x, mapped.y);
    const [x2, y2] = toScreen(shotMap, mapped.x + mapped.w, mapped.y + mapped.h);
    mapped = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  } else if (boundsSpace !== 'screen_points') {
    return { ok: false, code: 'invalid_bounds_space', reason: `Unsupported boundsSpace "${boundsSpace}".` };
  }

  const finalCheck = validateBoardBounds(mapped);
  if (!finalCheck.ok) return { ok: false, code: 'invalid_bounds', reason: finalCheck.reason };
  const b = finalCheck.bounds;
  if (b.w < minBoardSizePt || b.h < minBoardSizePt) {
    return {
      ok: false,
      code: 'board_too_small',
      reason: `Mapped board bounds (${b.w}×${b.h} pt) are smaller than minimum ${minBoardSizePt} pt.`,
    };
  }

  if (windowBounds != null) {
    const wb = normalizeRect(windowBounds);
    if (!wb || wb.w <= 0 || wb.h <= 0) {
      return { ok: false, code: 'invalid_window_bounds', reason: 'Invalid windowBounds for board containment check.' };
    }
    const tol = 2;
    if (b.x < wb.x - tol || b.y < wb.y - tol || b.x + b.w > wb.x + wb.w + tol || b.y + b.h > wb.y + wb.h + tol) {
      return {
        ok: false,
        code: 'bounds_outside_window',
        reason: 'Mapped board bounds fall outside the target window bounds.',
      };
    }
  }

  return { ok: true, bounds: b, space: 'screen_points' };
}

/**
 * Validate all 64 square centers in global `screen_points` for either orientation.
 * Ensures every square center is finite, distinct, inside board bounds, inside windowBounds
 * (when supplied), and properly ordered for White-at-bottom or Black-at-bottom.
 */
export function validateAllSquareCenters(bounds, orientation = 'white', windowBounds = null) {
  const bCheck = validateBoardBounds(bounds);
  if (!bCheck.ok) return { ok: false, code: 'invalid_bounds', reason: bCheck.reason };
  const b = bCheck.bounds;
  const side = String(orientation ?? '').toLowerCase();
  if (side !== 'white' && side !== 'black') {
    return { ok: false, code: 'invalid_orientation', reason: `Invalid board orientation "${orientation}".` };
  }
  const wb = windowBounds != null ? normalizeRect(windowBounds) : null;
  const centers = {};
  const seen = new Set();
  for (const sq of ALL_SQUARES) {
    const pt = squareCenter(b, sq, side);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return { ok: false, code: 'invalid_square_center', reason: `Square ${sq} center is not finite.` };
    }
    if (pt.x < b.x || pt.x > b.x + b.w || pt.y < b.y || pt.y > b.y + b.h) {
      return { ok: false, code: 'square_outside_board', reason: `Square ${sq} center falls outside board bounds.` };
    }
    if (wb && (pt.x < wb.x - 2 || pt.x > wb.x + wb.w + 2 || pt.y < wb.y - 2 || pt.y > wb.y + wb.h + 2)) {
      return { ok: false, code: 'square_outside_window', reason: `Square ${sq} center falls outside target window.` };
    }
    const key = `${pt.x},${pt.y}`;
    if (seen.has(key)) {
      return { ok: false, code: 'collapsed_squares', reason: `Multiple squares map to the same point (${key}).` };
    }
    seen.add(key);
    centers[sq] = pt;
  }

  // Orientation sanity check: White bottom => a1 bottom-left, h8 top-right; Black bottom => reversed.
  const a1 = centers.a1;
  const h8 = centers.h8;
  if (side === 'white' && !(a1.x < h8.x && a1.y > h8.y)) {
    return { ok: false, code: 'orientation_mismatch', reason: 'White orientation square ordering failed (expected a1 bottom-left, h8 top-right).' };
  }
  if (side === 'black' && !(a1.x > h8.x && a1.y < h8.y)) {
    return { ok: false, code: 'orientation_mismatch', reason: 'Black orientation square ordering failed (expected h8 bottom-left, a1 top-right).' };
  }

  return { ok: true, orientation: side, centers };
}

/**
 * Lowest-layer guard inspecting a `hands('act', ...)` plan before OS input dispatch.
 *
 * Fails safely for unrelated apps: if the window cannot be identified as Chess.com/Lichess
 * AND no coordinate lands inside an active fresh authoritative board region, returns `allowed: true`.
 */
export function checkDesktopActionBypass({
  plan,
  windowInfo = null,
  lastRead = null,
  authoritativeBoard = null,
  now = Date.now(),
  maxBoardAgeMs = DEFAULT_MAX_BOARD_AGE_MS,
} = {}) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) {
    return { allowed: true, reason: '' };
  }
  const hasAction = plan.steps.some((s) => ACTION_VERBS_RE.test(String(s?.do ?? '')));
  if (!hasAction) return { allowed: true, reason: '' };

  const chessCtx = isChessWindow({
    app: windowInfo?.app ?? plan.app ?? lastRead?.app ?? '',
    title: windowInfo?.title ?? lastRead?.title ?? '',
    url: windowInfo?.url ?? lastRead?.url ?? '',
  });

  const freshBoardBounds = (() => {
    if (!authoritativeBoard?.bounds) return null;
    const stale = isBoardStale(authoritativeBoard, { now, maxAgeMs: maxBoardAgeMs });
    return stale.stale ? null : authoritativeBoard.bounds;
  })();

  for (const s of plan.steps) {
    const kind = String(s?.do ?? '');
    if (kind === 'click_at') {
      if (chessCtx) {
        return {
          allowed: false,
          code: 'chess_bypass_blocked',
          reason: 'Blocked: direct coordinate clicks (click_at) on Chess.com/Lichess cannot bypass the chess legality gate. Use chess_propose_move and chess_execute_move.',
        };
      }
      if (freshBoardBounds && pointInBoardBounds(Number(s.x), Number(s.y), freshBoardBounds)) {
        return {
          allowed: false,
          code: 'chess_bypass_blocked',
          reason: 'Blocked: click_at coordinates fall inside the active chessboard region. Use chess_propose_move and chess_execute_move.',
        };
      }
    }

    if (!chessCtx) continue;

    if (kind === 'click_text' || kind === 'click') {
      const label = String(s.text ?? s.label ?? '').trim();
      if (label && BOARD_CONTROL_LABEL_RE.test(label)) {
        return {
          allowed: false,
          code: 'chess_bypass_blocked',
          reason: `Blocked: clicking board control "${label}" on Chess.com/Lichess cannot bypass the chess legality gate. Use chess_propose_move and chess_execute_move.`,
        };
      }
      if (freshBoardBounds && s.bounds && Array.isArray(s.bounds) && s.bounds.length === 4) {
        const cx = s.bounds[0] + s.bounds[2] / 2;
        const cy = s.bounds[1] + s.bounds[3] / 2;
        if (pointInBoardBounds(cx, cy, freshBoardBounds)) {
          return {
            allowed: false,
            code: 'chess_bypass_blocked',
            reason: 'Blocked: board click target falls inside the active chessboard region. Use chess_propose_move and chess_execute_move.',
          };
        }
      }
    }

    if (kind === 'type' || kind === 'fill') {
      const text = String(s.text ?? '').trim();
      if (text && CHESS_MOVE_TEXT_RE.test(text)) {
        return {
          allowed: false,
          code: 'chess_bypass_blocked',
          reason: `Blocked: typing chess move notation "${text}" on Chess.com/Lichess cannot bypass the chess legality gate. Use chess_propose_move and chess_execute_move.`,
        };
      }
    }

    if (kind === 'key') {
      const key = String(s.key ?? '').trim().toLowerCase();
      if (freshBoardBounds && ['up', 'down', 'left', 'right', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'return', 'enter', 'space'].includes(key)) {
        return {
          allowed: false,
          code: 'chess_bypass_blocked',
          reason: `Blocked: keyboard input "${key}" while a Chess.com/Lichess board is active cannot bypass the chess legality gate. Use chess_propose_move and chess_execute_move.`,
        };
      }
    }
  }

  return { allowed: true, reason: '' };
}

/**
 * Parse a candidate move given as UCI (`e2e4`, `e7e8q`), SAN (`Nf3`, `O-O`, `e8=Q`),
 * or explicit `{ from, to, promotion }` against the given board snapshot.
 */
function resolveCandidateMove(board, { move, from, to, promotion } = {}) {
  const promoOpt = promotion ? String(promotion).trim().toLowerCase() : undefined;
  if (from != null && to != null) {
    return { ok: true, from, to, promotion: promoOpt };
  }
  if (typeof move !== 'string' || !move.trim()) {
    return { ok: false, code: 'missing_move', reason: 'Provide either "move" (UCI or SAN) or both "from" and "to".' };
  }
  const raw = move.trim();
  const uci = raw.match(UCI_RE);
  if (uci) {
    return {
      ok: true,
      from: uci[1].toLowerCase(),
      to: uci[2].toLowerCase(),
      promotion: promoOpt ?? (uci[3] ? uci[3].toLowerCase() : undefined),
    };
  }

  // SAN resolution requires a placement and sideToMove.
  const fenInfo = reconstructFen(board);
  if (!fenInfo.placement || !board.sideToMove) {
    return { ok: false, code: 'incomplete_fen', reason: 'Cannot parse SAN move without a complete board placement and side to move.' };
  }
  // Detect castling SAN explicitly when castling rights are unknown.
  if (/^(?:O-O(?:-O)?|0-0(?:-0)?)[+#!?]*$/i.test(raw) && board.castling == null) {
    return { ok: false, code: 'unknown_castling', reason: 'Cannot validate castling because castling rights are unknown.' };
  }
  // Detect pawn-capture SAN targeting an empty en-passant rank square when enPassant is unknown.
  const epSan = raw.match(/^([a-h])x([a-h][36])[+#!?]*$/i);
  if (epSan && board.enPassant == null) {
    const destSq = epSan[2].toLowerCase();
    const epRank = board.sideToMove === 'w' ? '6' : '3';
    if (destSq.endsWith(epRank) && !board.squares[destSq]?.piece) {
      return { ok: false, code: 'unknown_en_passant', reason: 'Cannot validate en passant because en passant target square is unknown.' };
    }
  }
  const probeFen = `${fenInfo.placement} ${board.sideToMove} ${board.castling ?? '-'} ${board.enPassant ?? '-'} ${board.halfmove ?? 0} ${board.fullmove ?? 1}`;
  let chess;
  try {
    chess = new Chess(probeFen);
  } catch (err) {
    return { ok: false, code: 'invalid_position', reason: `Invalid chess position: ${err?.message || String(err)}` };
  }
  const normalizedSan = raw.replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O');
  let parsed = null;
  try { parsed = chess.move(normalizedSan); } catch { parsed = null; }
  if (!parsed) {
    return {
      ok: false,
      code: 'illegal_move',
      reason: `Illegal or unrecognized SAN move "${raw}" in this position.`,
    };
  }
  // Refuse en passant if board.enPassant was genuinely unknown.
  if (parsed.flags.includes('e') && board.enPassant == null) {
    return { ok: false, code: 'unknown_en_passant', reason: 'Cannot validate en passant because en passant target square is unknown.' };
  }
  return {
    ok: true,
    from: parsed.from,
    to: parsed.to,
    promotion: promoOpt ?? parsed.promotion ?? undefined,
  };
}

/**
 * Create the Stage C authoritative Chess Executor & Bypass Guard.
 * Holds authoritative 64-square board state, validates every move through chess.js,
 * authorizes bot moves for Stage D without clicking, and synchronizes opponent moves.
 */
/**
 * Validate and map a promotion-dialog piece rectangle into global `screen_points`.
 * Rejects missing, non-square, tiny/huge, unmapped, or out-of-window rectangles.
 */
export function validatePromotionOptionRect({
  rect,
  boundsSpace = 'screen_points',
  shotMap = null,
  windowBounds = null,
} = {}) {
  const raw = normalizeRect(rect);
  if (!raw || raw.w <= 0 || raw.h <= 0) {
    return { ok: false, code: 'promotion_dialog_unavailable', reason: 'Promotion dialog coordinates are missing or invalid.' };
  }
  let mapped = raw;
  if (boundsSpace === 'image_pixels' || boundsSpace === 'norm1000') {
    if (!shotMap || !Array.isArray(shotMap.origin) || !Number.isFinite(shotMap.sx) || !Number.isFinite(shotMap.sy)) {
      return { ok: false, code: 'missing_shot_map', reason: `Cannot map promotion rectangle from "${boundsSpace}" without a valid shotMap.` };
    }
    const [x1, y1] = toScreen(shotMap, raw.x, raw.y);
    const [x2, y2] = toScreen(shotMap, raw.x + raw.w, raw.y + raw.h);
    mapped = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  } else if (boundsSpace !== 'screen_points') {
    return { ok: false, code: 'invalid_bounds_space', reason: `Unsupported promotion boundsSpace "${boundsSpace}".` };
  }
  if (mapped.w < 16 || mapped.h < 16 || mapped.w > 220 || mapped.h > 220) {
    return { ok: false, code: 'invalid_promotion_size', reason: `Promotion option size (${mapped.w}×${mapped.h} pt) is outside expected piece-button bounds (16–220 pt).` };
  }
  const ratio = Math.max(mapped.w, mapped.h) / Math.min(mapped.w, mapped.h);
  if (ratio > 1.6) {
    return { ok: false, code: 'invalid_promotion_aspect', reason: `Promotion option rectangle aspect ratio (${ratio.toFixed(2)}) is implausible.` };
  }
  const cx = Math.round(mapped.x + mapped.w / 2);
  const cy = Math.round(mapped.y + mapped.h / 2);
  if (windowBounds != null) {
    const wb = normalizeRect(windowBounds);
    if (!wb
      || mapped.x < wb.x - 2
      || mapped.y < wb.y - 2
      || mapped.x + mapped.w > wb.x + wb.w + 2
      || mapped.y + mapped.h > wb.y + wb.h + 2) {
      return { ok: false, code: 'promotion_outside_window', reason: 'Promotion option coordinates fall outside the target window. Please select the promotion piece manually.' };
    }
  }
  return { ok: true, rect: mapped, center: { x: cx, y: cy } };
}

export function createChessExecutor({
  now = Date.now,
  maxBoardAgeMs = DEFAULT_MAX_BOARD_AGE_MS,
  authTtlMs = DEFAULT_AUTH_TTL_MS,
  maxHistoryLog = DEFAULT_MAX_HISTORY_LOG,
  maxVerifiedCaptures = DEFAULT_MAX_VERIFIED_CAPTURES,
  requireTrustedCaptures = false,
} = {}) {
  let authoritative = null; // { snapshot, fenInfo, frameId, source, updatedAt }
  let pendingAuthorization = null;
  let unverifiedLatch = null; // { reason, setAt, previousSnapshot, previousFrameId, previousScreenshotId, pendingMove }
  const activeTokens = new Map(); // id -> { steps, expiresAt, used }
  const verifiedCaptures = new Map(); // screenshotId -> { screenshotId, capturedAt, windowId, bounds, pixels, shotMap }
  const auditLog = [];

  /** Register a screenshot genuinely captured by the runtime (never callable by arbitrary LLM args). */
  function recordCapturedScreenshot({ screenshotId, capturedAt = now(), windowId = null, bounds = null, pixels = null, shotMap: map = null, target = null } = {}) {
    if (!screenshotId || typeof screenshotId !== 'string') return null;
    const rec = {
      screenshotId,
      capturedAt: typeof capturedAt === 'number' && Number.isFinite(capturedAt) ? capturedAt : now(),
      windowId,
      bounds: normalizeRect(bounds),
      pixels,
      shotMap: map,
      target,
    };
    verifiedCaptures.set(screenshotId, rec);
    if (verifiedCaptures.size > maxVerifiedCaptures) {
      const oldestKey = verifiedCaptures.keys().next().value;
      verifiedCaptures.delete(oldestKey);
    }
    return rec;
  }

  function verifyTrustedCapture(screenshotId, { afterTimeMs = null, notEqualTo = null, maxAgeMs = maxBoardAgeMs } = {}) {
    if (!screenshotId) {
      return { ok: false, code: 'missing_screenshot_id', reason: 'A runtime-captured screenshotId is required for verification.' };
    }
    if (notEqualTo != null && String(screenshotId) === String(notEqualTo)) {
      return { ok: false, code: 'stale_screenshot', reason: `Screenshot "${screenshotId}" matches the previous frame; capture a fresh screenshot.` };
    }
    if (!requireTrustedCaptures) return { ok: true, capture: verifiedCaptures.get(String(screenshotId)) ?? null };
    const rec = verifiedCaptures.get(String(screenshotId));
    if (!rec) {
      return { ok: false, code: 'untrusted_screenshot', reason: `Screenshot "${screenshotId}" was not captured by the runtime and cannot be used to verify board state.` };
    }
    if (afterTimeMs != null && rec.capturedAt < afterTimeMs) {
      return { ok: false, code: 'pre_click_screenshot', reason: `Screenshot "${screenshotId}" was captured before the move/latch timestamp and cannot verify it.` };
    }
    if (maxAgeMs >= 0 && (now() - rec.capturedAt) > maxAgeMs) {
      return { ok: false, code: 'stale_screenshot', reason: `Screenshot "${screenshotId}" is too old (${now() - rec.capturedAt} ms > ${maxAgeMs} ms).` };
    }
    return { ok: true, capture: rec };
  }

  function invalidateAuthorization() {
    pendingAuthorization = null;
  }

  const mintExecToken = (steps) => {
    const id = randomUUID();
    const record = {
      id,
      steps: steps.map((s) => ({ do: s.do, x: s.x, y: s.y, global: s.global === true })),
      expiresAt: now() + authTtlMs,
      used: false,
    };
    activeTokens.set(id, record);
    return { [EXEC_TOKEN_SYM]: id };
  };

  /** Validate and atomically consume a single-use, exact-coordinate execution token. */
  function consumeExecutionToken(plan, token) {
    const id = token && typeof token === 'object' ? token[EXEC_TOKEN_SYM] : null;
    if (!id) return false;
    const rec = activeTokens.get(id);
    if (!rec) return false;
    activeTokens.delete(id); // always single-use
    if (rec.used || now() > rec.expiresAt) return false;
    rec.used = true;
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length !== rec.steps.length) return false;
    for (let i = 0; i < rec.steps.length; i++) {
      const a = plan.steps[i];
      const b = rec.steps[i];
      if (!a || a.do !== b.do || a.x !== b.x || a.y !== b.y || (a.global === true) !== b.global) return false;
    }
    return true;
  }

  const revokeToken = (token) => {
    const id = token && typeof token === 'object' ? token[EXEC_TOKEN_SYM] : null;
    if (id) activeTokens.delete(id);
  };

  const recordAudit = (entry) => {
    auditLog.push({ at: now(), ...entry });
    if (auditLog.length > maxHistoryLog) auditLog.shift();
  };

  const clearExpiredAuth = () => {
    if (pendingAuthorization && now() > pendingAuthorization.expiresAt) {
      pendingAuthorization = null;
    }
  };

  function validateAndBuildState(snapshot, { frameId = null, source = 'snapshot', currentScreenshotId = null, maxAgeMs = maxBoardAgeMs } = {}) {
    const gate = evaluateBoardConfidence(snapshot, undefined, { now: now(), currentScreenshotId, maxAgeMs });
    const fenInfo = reconstructFen(snapshot);
    if (!gate.ok) {
      return { ok: false, code: 'low_confidence', reason: gate.reasons.join(' '), confidenceCheck: gate, fen: fenInfo };
    }
    return {
      ok: true,
      entry: {
        snapshot,
        fenInfo,
        frameId: frameId != null ? String(frameId) : (snapshot.screenshotId ?? null),
        source,
        updatedAt: now(),
      },
      confidenceCheck: gate,
      fen: fenInfo,
    };
  }

  /** Reconcile 3 perception passes and promote the result to authoritative state only if valid. */
  function setBoardFromPasses({ pass1 = {}, pass2 = {}, pass3 = {}, frameId = null, currentScreenshotId = null, maxAgeMs = maxBoardAgeMs } = {}) {
    if (unverifiedLatch) {
      return {
        ok: false,
        code: 'latch_active',
        reason: `Unverified move latch is active (${unverifiedLatch.reason}). Use recoverLatch / chess_recover_move with a fresh verified screenshot to resolve it.`,
      };
    }
    const rec = reconcileBoardPasses(pass1, pass2, pass3, {
      now: now(),
      currentScreenshotId,
      maxAgeMs,
    });
    if (!rec.ok) {
      pendingAuthorization = null;
      recordAudit({ action: 'set_board_passes', ok: false, reason: rec.confidenceCheck.reasons.join(' ') || 'pass disagreement' });
      return {
        ok: false,
        code: 'reconciliation_failed',
        reason: rec.confidenceCheck.reasons.join(' ') || 'Board passes disagreed or move history was inconsistent.',
        disagreements: rec.disagreements,
        ambiguousSquares: rec.ambiguousSquares,
        moveHistoryConsistent: rec.moveHistoryConsistent,
        confidenceCheck: rec.confidenceCheck,
        fen: reconstructFen(rec.board),
      };
    }
    if (requireTrustedCaptures) {
      const capCheck = verifyTrustedCapture(rec.board.screenshotId, { maxAgeMs });
      if (!capCheck.ok) {
        pendingAuthorization = null;
        return capCheck;
      }
    }
    const built = validateAndBuildState(rec.board, { frameId, source: 'reconcile', currentScreenshotId, maxAgeMs });
    if (!built.ok) {
      pendingAuthorization = null;
      return built;
    }
    authoritative = built.entry;
    pendingAuthorization = null;
    recordAudit({ action: 'set_board_passes', ok: true, frameId: built.entry.frameId, screenshotId: rec.board.screenshotId });
    return {
      ok: true,
      frameId: built.entry.frameId,
      screenshotId: rec.board.screenshotId,
      capturedAt: rec.board.capturedAt,
      confidenceCheck: built.confidenceCheck,
      fen: built.fen,
      boardText: describeBoard(rec.board),
    };
  }

  /** Promote a complete 64-square board snapshot to authoritative state after strict validation. */
  function setBoardSnapshot(rawBoard, { frameId = null, currentScreenshotId = null, maxAgeMs = maxBoardAgeMs } = {}) {
    if (unverifiedLatch) {
      return {
        ok: false,
        code: 'latch_active',
        reason: `Unverified move latch is active (${unverifiedLatch.reason}). Use recoverLatch / chess_recover_move with a fresh verified screenshot to resolve it.`,
      };
    }
    let snapshot;
    try {
      snapshot = createBoardSnapshot(rawBoard);
    } catch (err) {
      return { ok: false, code: 'invalid_board', reason: err?.message || String(err) };
    }
    if (requireTrustedCaptures) {
      const capCheck = verifyTrustedCapture(snapshot.screenshotId, { maxAgeMs });
      if (!capCheck.ok) {
        pendingAuthorization = null;
        return capCheck;
      }
    }
    const built = validateAndBuildState(snapshot, { frameId, source: 'snapshot', currentScreenshotId, maxAgeMs });
    if (!built.ok) {
      pendingAuthorization = null;
      recordAudit({ action: 'set_board_snapshot', ok: false, reason: built.reason });
      return built;
    }
    authoritative = built.entry;
    pendingAuthorization = null;
    recordAudit({ action: 'set_board_snapshot', ok: true, frameId: built.entry.frameId, screenshotId: snapshot.screenshotId });
    return {
      ok: true,
      frameId: built.entry.frameId,
      screenshotId: snapshot.screenshotId,
      capturedAt: snapshot.capturedAt,
      confidenceCheck: built.confidenceCheck,
      fen: built.fen,
      boardText: describeBoard(snapshot),
    };
  }

  /**
   * Read-only mandatory move validation (`chess_propose_move`).
   * Never mutates authoritative state and never creates an execution authorization.
   */
  function proposeMove(input = {}) {
    const tNow = now();
    const maxAgeMs = input.maxAgeMs ?? maxBoardAgeMs;
    let targetSnapshot = null;
    let targetFrameId = input.frameId ?? null;

    if (input.pass1 && input.pass2 && input.pass3) {
      const rec = reconcileBoardPasses(input.pass1, input.pass2, input.pass3, {
        now: tNow,
        currentScreenshotId: input.currentScreenshotId ?? null,
        maxAgeMs,
      });
      if (!rec.ok) {
        return {
          ok: false,
          code: 'reconciliation_failed',
          reason: rec.confidenceCheck.reasons.join(' ') || 'Board passes disagreed or move history was inconsistent.',
          disagreements: rec.disagreements,
          ambiguousSquares: rec.ambiguousSquares,
          legalityOnly: true,
          engineUsed: false,
        };
      }
      targetSnapshot = rec.board;
      targetFrameId = targetFrameId ?? rec.board.screenshotId;
    } else if (input.board) {
      try {
        targetSnapshot = createBoardSnapshot(input.board);
      } catch (err) {
        return { ok: false, code: 'invalid_board', reason: err?.message || String(err), legalityOnly: true, engineUsed: false };
      }
      targetFrameId = targetFrameId ?? targetSnapshot.screenshotId;
    } else if (authoritative) {
      targetSnapshot = authoritative.snapshot;
      targetFrameId = targetFrameId ?? authoritative.frameId;
    } else {
      return {
        ok: false,
        code: 'no_authoritative_board',
        reason: 'No authoritative board snapshot is loaded. Capture and reconcile a fresh 64-square board first.',
        legalityOnly: true,
        engineUsed: false,
      };
    }

    const conf = evaluateBoardConfidence(targetSnapshot, undefined, {
      now: tNow,
      currentScreenshotId: input.currentScreenshotId ?? null,
      maxAgeMs,
    });
    if (!conf.ok) {
      return {
        ok: false,
        code: 'low_confidence',
        reason: conf.reasons.join(' '),
        confidenceCheck: conf,
        legalityOnly: true,
        engineUsed: false,
      };
    }

    const parsed = resolveCandidateMove(targetSnapshot, {
      move: input.move,
      from: input.from,
      to: input.to,
      promotion: input.promotion,
    });
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        reason: parsed.reason,
        legalityOnly: true,
        engineUsed: false,
      };
    }

    const res = validateMove(targetSnapshot, parsed.from, parsed.to, {
      promotion: parsed.promotion,
      now: tNow,
      currentScreenshotId: input.currentScreenshotId ?? null,
      maxAgeMs,
    });
    return {
      ...res,
      legalityOnly: true,
      engineUsed: false,
      qualityNote: 'Legality verified deterministically by chess.js only; no engine (Stockfish) evaluation was performed.',
      frameId: targetFrameId,
      screenshotId: targetSnapshot.screenshotId,
    };
  }

  /**
   * Stage C execution authorization boundary (`chess_execute_move`).
   * Validates bot-only authorization, fresh authoritative board, bounds, and chess.js legality,
   * and returns an execution plan authorized for Stage D — WITHOUT clicking anything.
   */
  function authorizeMove(input = {}) {
    clearExpiredAuth();
    const tNow = now();
    const maxAgeMs = input.maxAgeMs ?? maxBoardAgeMs;

    if (!authoritative) {
      return {
        ok: false,
        executed: false,
        code: 'no_authoritative_board',
        reason: 'Cannot authorize a chess move without a fresh authoritative 64-square board snapshot.',
      };
    }
    if (input.frameId != null && authoritative.frameId != null && String(input.frameId) !== String(authoritative.frameId)) {
      return {
        ok: false,
        executed: false,
        code: 'stale_frame',
        reason: `Requested frameId (${input.frameId}) does not match authoritative board frame (${authoritative.frameId}).`,
      };
    }
    if (input.currentScreenshotId != null && authoritative.snapshot.screenshotId != null && String(input.currentScreenshotId) !== String(authoritative.snapshot.screenshotId)) {
      return {
        ok: false,
        executed: false,
        code: 'stale_screenshot',
        reason: `Authoritative board screenshot (${authoritative.snapshot.screenshotId}) does not match current screenshot (${input.currentScreenshotId}).`,
      };
    }

    const auth = canInteractWithGame({
      opponentType: input.opponentType,
      userAuthorizedMove: input.userAuthorizedMove === true,
    });
    if (!auth.allowed) {
      recordAudit({ action: 'authorize_move', ok: false, code: 'unauthorized', reason: auth.reason });
      return { ok: false, executed: false, code: 'unauthorized', reason: auth.reason };
    }

    const conf = evaluateBoardConfidence(authoritative.snapshot, undefined, { now: tNow, maxAgeMs });
    if (!conf.ok) {
      return { ok: false, executed: false, code: 'low_confidence', reason: conf.reasons.join(' '), confidenceCheck: conf };
    }
    if (!conf.canInteract) {
      return {
        ok: false,
        executed: false,
        code: 'missing_bounds',
        reason: conf.interactionReasons.join(' ') || 'Board bounds are missing; cannot authorize interaction.',
        confidenceCheck: conf,
      };
    }

    const parsed = resolveCandidateMove(authoritative.snapshot, {
      move: input.move,
      from: input.from,
      to: input.to,
      promotion: input.promotion,
    });
    if (!parsed.ok) {
      recordAudit({ action: 'authorize_move', ok: false, code: parsed.code, reason: parsed.reason });
      return { ok: false, executed: false, code: parsed.code, reason: parsed.reason };
    }

    const check = validateMove(authoritative.snapshot, parsed.from, parsed.to, {
      promotion: parsed.promotion,
      requireAuthorization: true,
      requireBounds: true,
      opponentType: input.opponentType,
      userAuthorizedMove: input.userAuthorizedMove === true,
      now: tNow,
      maxAgeMs,
    });
    if (!check.ok) {
      recordAudit({ action: 'authorize_move', ok: false, code: check.code, reason: check.reason });
      return { ok: false, executed: false, ...check };
    }

    const clickPlan = moveClickPlan(
      authoritative.snapshot.bounds,
      check.from,
      check.to,
      authoritative.snapshot.orientation,
    );
    const authorization = {
      id: randomUUID(),
      status: 'authorized_pending_stage_d',
      executed: false,
      executionDeferred: 'Stage D',
      from: check.from,
      to: check.to,
      san: check.san,
      promotion: check.promotion,
      promotionRequired: Boolean(check.promotion),
      opponentType: 'bot',
      boardFrameId: authoritative.frameId,
      boardScreenshotId: authoritative.snapshot.screenshotId,
      boardCapturedAt: authoritative.snapshot.capturedAt,
      clickPlan,
      createdAt: tNow,
      expiresAt: tNow + authTtlMs,
    };
    pendingAuthorization = authorization;
    recordAudit({ action: 'authorize_move', ok: true, id: authorization.id, san: check.san, from: check.from, to: check.to });

    return {
      ok: true,
      executed: false,
      status: authorization.status,
      authorizationId: authorization.id,
      san: check.san,
      from: check.from,
      to: check.to,
      promotion: check.promotion,
      promotionRequired: authorization.promotionRequired,
      isCheck: check.isCheck,
      isCheckmate: check.isCheckmate,
      isStalemate: check.isStalemate,
      fenComplete: check.fenComplete,
      fenBefore: check.fenBefore,
      fenAfter: check.fenAfter,
      partialFenBefore: check.partialFenBefore,
      partialFenAfter: check.partialFenAfter,
      unknownFields: check.unknownFields,
      clickPlan,
      expiresAt: authorization.expiresAt,
      legalityOnly: true,
      engineUsed: false,
      message: `Move ${check.san} (${check.from}→${check.to}) is validated and authorized for Stage D execution. No click was dispatched in Stage C.`,
    };
  }

  /**
   * Synchronize a single legal opponent move by comparing a fresh 64-square board
   * snapshot against the current authoritative position.
   * Rejects stale observations, ambiguous matches, and illegal/multi-move transitions.
   */
  function syncOpponentMove(rawNext, { frameId = null, currentScreenshotId = null, maxAgeMs = maxBoardAgeMs } = {}) {
    if (unverifiedLatch) {
      return {
        ok: false,
        code: 'latch_active',
        reason: `Unverified move latch is active (${unverifiedLatch.reason}). Use recoverLatch / chess_recover_move with a fresh verified screenshot first.`,
      };
    }
    if (!authoritative) {
      return { ok: false, code: 'no_authoritative_board', reason: 'No prior authoritative position exists to sync an opponent move against.' };
    }
    const prev = authoritative.snapshot;
    let next;
    try {
      next = createBoardSnapshot(rawNext);
    } catch (err) {
      return { ok: false, code: 'invalid_board', reason: err?.message || String(err) };
    }

    const tNow = now();
    const nextConf = evaluateBoardConfidence(next, undefined, { now: tNow, currentScreenshotId, maxAgeMs });
    if (!nextConf.ok) {
      return { ok: false, code: 'low_confidence', reason: nextConf.reasons.join(' '), confidenceCheck: nextConf };
    }

    const nextFrameId = frameId != null ? String(frameId) : (next.screenshotId ?? null);
    if (prev.screenshotId != null && next.screenshotId != null && String(prev.screenshotId) === String(next.screenshotId)) {
      return { ok: false, code: 'stale_screenshot', reason: 'Opponent sync requires a fresh screenshotId different from the last authoritative board.' };
    }
    if (authoritative.frameId != null && nextFrameId != null && String(authoritative.frameId) === String(nextFrameId)) {
      return { ok: false, code: 'stale_frame', reason: 'Opponent sync requires a fresh frameId different from the last authoritative board.' };
    }
    if (next.sideToMove === prev.sideToMove) {
      return { ok: false, code: 'no_turn_change', reason: `Side to move is still ${prev.sideToMove === 'w' ? 'White' : 'Black'}; no opponent turn completed.` };
    }

    const prevInfo = reconstructFen(prev);
    if (!prevInfo.placement || !prev.sideToMove) {
      return { ok: false, code: 'incomplete_fen', reason: 'Previous authoritative board lacks complete placement or sideToMove.' };
    }
    if (requireTrustedCaptures) {
      const capCheck = verifyTrustedCapture(next.screenshotId, { notEqualTo: prev.screenshotId, maxAgeMs });
      if (!capCheck.ok) return capCheck;
    }

    // Build internal probe FEN (explicitly refusing unknown castling / en passant matches below).
    const probeFen = `${prevInfo.placement} ${prev.sideToMove} ${prev.castling ?? '-'} ${prev.enPassant ?? '-'} ${prev.halfmove ?? 0} ${prev.fullmove ?? 1}`;
    let chess;
    try {
      chess = new Chess(probeFen);
    } catch (err) {
      return { ok: false, code: 'invalid_position', reason: `Invalid previous position: ${err?.message || String(err)}` };
    }

    // Also inspect whether a castling or en-passant move might have happened while unknown.
    const changedSquares = ALL_SQUARES.filter((sq) => prev.squares[sq].piece !== next.squares[sq].piece);
    if (changedSquares.length === 0) {
      return { ok: false, code: 'no_change', reason: 'Board squares did not change from the previous authoritative position.' };
    }

    // Match all legal single moves generated by chess.js.
    const candidates = chess.moves({ verbose: true });
    const matches = [];
    for (const m of candidates) {
      const sim = new Chess(probeFen);
      sim.move(m);
      const expected = fenToSquaresMap(sim.fen());
      let same = true;
      for (const sq of ALL_SQUARES) {
        if (expected[sq] !== next.squares[sq].piece) { same = false; break; }
      }
      if (same && sim.turn() === next.sideToMove) {
        matches.push({ move: m, afterFen: sim.fen(), isCheck: sim.isCheck(), isCheckmate: sim.isCheckmate(), isStalemate: sim.isStalemate() });
      }
    }

    if (matches.length === 0) {
      // Honestly flag unknown castling/en-passant when a 4-square (castling) or 3-square (en passant) diff occurs.
      if (prev.castling == null && changedSquares.length === 4) {
        return { ok: false, code: 'unknown_castling', reason: 'Four squares changed (possible castling), but prior castling rights are unknown.' };
      }
      if (prev.enPassant == null && changedSquares.length === 3) {
        return { ok: false, code: 'unknown_en_passant', reason: 'Three squares changed (possible en passant), but prior en passant square is unknown.' };
      }
      const code = changedSquares.length > 4 ? 'multiple_changes' : 'illegal_opponent_transition';
      recordAudit({ action: 'sync_opponent', ok: false, code, changedSquares });
      return {
        ok: false,
        code,
        changedSquares,
        reason: `Board diff (${changedSquares.join(', ')}) does not match any single legal move from the authoritative position.`,
      };
    }

    if (matches.length > 1) {
      return {
        ok: false,
        code: 'ambiguous_opponent_move',
        candidates: matches.map((x) => x.move.san),
        reason: `Multiple legal moves (${matches.map((x) => x.move.san).join(', ')}) match the observed board diff.`,
      };
    }

    const hit = matches[0];
    const afterParts = hit.afterFen.split(' ');
    const mergedHistory = next.moveHistory.length ? next.moveHistory : [...prev.moveHistory, hit.move.san];
    const updatedSnapshot = {
      ...next,
      moveHistory: mergedHistory,
      castling: next.castling ?? (prev.castling != null ? afterParts[2] : null),
      enPassant: next.enPassant ?? (prev.enPassant != null ? afterParts[3] : null),
      halfmove: next.halfmove ?? (prev.halfmove != null ? Number(afterParts[4]) : null),
      fullmove: next.fullmove ?? (prev.fullmove != null ? Number(afterParts[5]) : null),
    };
    const updatedFen = reconstructFen(updatedSnapshot);
    authoritative = {
      snapshot: updatedSnapshot,
      fenInfo: updatedFen,
      frameId: nextFrameId,
      source: 'opponent_sync',
      updatedAt: tNow,
    };
    pendingAuthorization = null;
    recordAudit({ action: 'sync_opponent', ok: true, san: hit.move.san, from: hit.move.from, to: hit.move.to, frameId: nextFrameId });

    return {
      ok: true,
      detectedMove: {
        san: hit.move.san,
        from: hit.move.from,
        to: hit.move.to,
        promotion: hit.move.promotion ?? null,
        flags: hit.move.flags,
      },
      isCheck: hit.isCheck,
      isCheckmate: hit.isCheckmate,
      isStalemate: hit.isStalemate,
      fenComplete: updatedFen.complete,
      fenAfter: updatedFen.fen,
      partialFenAfter: updatedFen.partialFen,
      unknownFields: updatedFen.unknownFields,
      frameId: nextFrameId,
      screenshotId: updatedSnapshot.screenshotId,
    };
  }

  function getBypassVerdict({ plan, windowInfo = null, lastRead = null } = {}) {
    return checkDesktopActionBypass({
      plan,
      windowInfo,
      lastRead,
      authoritativeBoard: authoritative?.snapshot ?? null,
      now: now(),
      maxBoardAgeMs,
    });
  }

  /**
   * Stage D real click-to-move execution with mandatory legality gate,
   * coordinate-space & 64-square validation, DesktopLane serialization,
   * promotion selection handling, unverified-move latch, and fresh post-move
   * full-board verification. Never blindly retries.
   */
  async function executeMove(input = {}, runtime = {}) {
    if (unverifiedLatch) {
      return {
        ok: false,
        executed: false,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED,
        code: 'previous_move_unverified',
        reason: `Refusing new move because previous move is unverified (${unverifiedLatch.reason}). Capture and reconcile a fresh board snapshot first.`,
      };
    }

    const authRes = authorizeMove(input);
    if (!authRes.ok) {
      return {
        ok: false,
        executed: false,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
        ...authRes,
      };
    }

    const prev = authoritative.snapshot;
    const prevFrameId = authoritative.frameId;
    const mappedBounds = validateAndMapBoardBounds({
      bounds: prev.bounds,
      boundsSpace: input.boundsSpace ?? 'screen_points',
      shotMap: input.shotMap ?? null,
      windowBounds: input.windowBounds ?? null,
      minBoardSizePt: input.minBoardSizePt ?? DEFAULT_MIN_BOARD_SIZE_PT,
    });
    if (!mappedBounds.ok) {
      recordAudit({ action: 'execute_move', ok: false, code: mappedBounds.code, reason: mappedBounds.reason });
      return {
        ok: false,
        executed: false,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
        code: mappedBounds.code,
        reason: mappedBounds.reason,
      };
    }

    const gridCheck = validateAllSquareCenters(mappedBounds.bounds, prev.orientation, input.windowBounds ?? null);
    if (!gridCheck.ok) {
      recordAudit({ action: 'execute_move', ok: false, code: gridCheck.code, reason: gridCheck.reason });
      return {
        ok: false,
        executed: false,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
        code: gridCheck.code,
        reason: gridCheck.reason,
      };
    }

    // Build global screen-point click plan directly from validated 64-square centers.
    const fromPt = gridCheck.centers[authRes.from];
    const toPt = gridCheck.centers[authRes.to];
    const steps = [
      { do: 'click_at', x: fromPt.x, y: fromPt.y, global: true },
      { do: 'click_at', x: toPt.x, y: toPt.y, global: true },
    ];

    // Promotion requires explicit verified piece selection bounds mapped into screen_points;
    // otherwise stop before clicking and retain MANUAL_INTERVENTION_REQUIRED.
    let promoStep = null;
    if (authRes.promotionRequired) {
      const promoCheck = validatePromotionOptionRect({
        rect: input.promotionOption,
        boundsSpace: input.promotionBoundsSpace ?? input.boundsSpace ?? 'screen_points',
        shotMap: input.shotMap ?? null,
        windowBounds: input.windowBounds ?? null,
      });
      if (!promoCheck.ok) {
        if (promoCheck.code === 'promotion_dialog_unavailable') {
          unverifiedLatch = {
            reason: `Promotion to ${authRes.promotion} requires a verified promotion dialog location.`,
            setAt: now(),
            previousSnapshot: prev,
            previousFrameId: prevFrameId,
            previousScreenshotId: prev.screenshotId,
            pendingMove: { from: authRes.from, to: authRes.to, san: authRes.san, promotion: authRes.promotion },
          };
        }
        return {
          ok: false,
          executed: false,
          confirmedSuccess: false,
          outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED,
          code: promoCheck.code,
          reason: promoCheck.reason,
          san: authRes.san,
          from: authRes.from,
          to: authRes.to,
          promotion: authRes.promotion,
        };
      }
      if (requireTrustedCaptures) {
        const promoCap = verifyTrustedCapture(input.promotionScreenshotId ?? prev.screenshotId, { maxAgeMs: input.maxAgeMs ?? maxBoardAgeMs });
        if (!promoCap.ok) {
          return {
            ok: false,
            executed: false,
            confirmedSuccess: false,
            outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED,
            code: promoCap.code,
            reason: `Promotion rectangle requires a fresh runtime-captured screenshot: ${promoCap.reason}`,
          };
        }
      }
      promoStep = {
        do: 'click_at',
        x: promoCheck.center.x,
        y: promoCheck.center.y,
        global: true,
      };
    }

    const plan = {
      steps,
      ...(input.windowId != null ? { window: input.windowId } : input.app ? { app: input.app } : {}),
    };

    const {
      acquireLane = async () => ({ release: () => {} }),
      dispatchClickPlan,
      waitSettle = (ms) => new Promise((r) => setTimeout(r, ms)),
      observePostMove = null,
      signal = null,
      settleMs = DEFAULT_SETTLE_DELAY_MS,
      requireMoveHistory = true,
    } = runtime;

    if (typeof dispatchClickPlan !== 'function') {
      return {
        ok: false,
        executed: false,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
        code: 'missing_dispatcher',
        reason: 'No click dispatcher is configured for chess move execution.',
      };
    }

    // Phase 1: Atomically latch before acquiring DesktopLane so concurrent move requests
    // can NEVER dispatch a second move during execution or post-move settle/verification.
    const clickStartedAt = now();
    unverifiedLatch = {
      reason: `Move ${authRes.san} is in progress or awaiting post-move verification.`,
      setAt: clickStartedAt,
      previousSnapshot: prev,
      previousFrameId: prevFrameId,
      previousScreenshotId: prev.screenshotId,
      pendingMove: { from: authRes.from, to: authRes.to, san: authRes.san, promotion: authRes.promotion },
    };
    let clickErr = null;
    let clickFinishedAt = clickStartedAt;
    let moveToken = null;
    let promoToken = null;
    let hold = null;
    try {
      hold = await acquireLane(`chess_execute_move:${authRes.san}`, signal);
      moveToken = mintExecToken(steps);
      await dispatchClickPlan({ plan, authToken: moveToken, signal, phase: 'move' });
      if (promoStep) {
        const promoPlan = {
          steps: [promoStep],
          ...(input.windowId != null ? { window: input.windowId } : input.app ? { app: input.app } : {}),
        };
        promoToken = mintExecToken([promoStep]);
        await dispatchClickPlan({ plan: promoPlan, authToken: promoToken, signal, phase: 'promotion' });
      }
    } catch (err) {
      if (!moveToken) {
        unverifiedLatch = null;
        return {
          ok: false,
          executed: false,
          confirmedSuccess: false,
          outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
          code: 'lane_acquire_failed',
          reason: `Could not acquire desktop lane before clicking: ${err?.message || String(err)}`,
        };
      }
      clickErr = err;
    } finally {
      clickFinishedAt = now();
      revokeToken(moveToken);
      revokeToken(promoToken);
      pendingAuthorization = null;
      hold?.release();
    }

    // Phase 2: Settle and capture fresh post-move observation (never blindly retry!).
    if (settleMs > 0) await waitSettle(settleMs);

    let obs = null;
    try {
      if (input.postMoveBoard) {
        obs = {
          snapshot: createBoardSnapshot(input.postMoveBoard),
          frameId: input.postMoveFrameId ?? input.postMoveBoard.screenshotId ?? null,
        };
      } else if (typeof observePostMove === 'function') {
        obs = await observePostMove({ signal, previousScreenshotId: prev.screenshotId, previousFrameId: prevFrameId });
      }
    } catch (err) {
      obs = { unavailable: true, reason: String(err?.message ?? err).slice(0, 200) };
    }

    if (!obs || obs.unavailable || !obs.snapshot) {
      unverifiedLatch = {
        ...unverifiedLatch,
        reason: obs?.reason || 'Fresh post-move board observation unavailable.',
      };
      recordAudit({ action: 'execute_move', ok: false, outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE, san: authRes.san, clickError: clickErr?.message ?? null });
      return {
        ok: false,
        executed: !clickErr,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE,
        code: clickErr ? 'click_uncertain' : 'verification_unavailable',
        reason: clickErr ? `Click outcome uncertain (${clickErr.message}); ${unverifiedLatch.reason}` : unverifiedLatch.reason,
        message: VERIFICATION_UNAVAILABLE_MESSAGE,
        san: authRes.san,
        from: authRes.from,
        to: authRes.to,
        promotion: authRes.promotion,
        ...(obs?.capturedScreenshotId ? { capturedScreenshotId: obs.capturedScreenshotId } : {}),
        clickPlan: { steps, promotionStep: promoStep },
      };
    }

    let nextSnap;
    try {
      nextSnap = createBoardSnapshot(obs.snapshot);
    } catch (err) {
      unverifiedLatch = { ...unverifiedLatch, reason: `Invalid post-move board snapshot: ${err?.message || String(err)}` };
      return {
        ok: false,
        executed: true,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE,
        code: 'invalid_post_move_board',
        reason: unverifiedLatch.reason,
        message: VERIFICATION_UNAVAILABLE_MESSAGE,
      };
    }

    // Reject model-invented, pre-click, or reused screenshots when trusted capture tracking is active.
    const capCheck = verifyTrustedCapture(nextSnap.screenshotId, {
      afterTimeMs: clickFinishedAt,
      notEqualTo: prev.screenshotId,
      maxAgeMs: input.maxAgeMs ?? maxBoardAgeMs,
    });
    if (!capCheck.ok) {
      unverifiedLatch = { ...unverifiedLatch, reason: capCheck.reason };
      return {
        ok: false,
        executed: true,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE,
        code: capCheck.code,
        reason: capCheck.reason,
        message: VERIFICATION_UNAVAILABLE_MESSAGE,
      };
    }

    const nextFrameId = obs.frameId != null ? String(obs.frameId) : (nextSnap.screenshotId ?? null);
    if (prevFrameId != null && nextFrameId != null && String(prevFrameId) === String(nextFrameId)) {
      unverifiedLatch = { ...unverifiedLatch, reason: 'Post-move frameId matches pre-move frameId; capture a fresh frame.' };
      return {
        ok: false,
        executed: true,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE,
        code: 'stale_post_move_frame',
        reason: unverifiedLatch.reason,
        message: VERIFICATION_UNAVAILABLE_MESSAGE,
      };
    }

    const sync = syncBoardPosition(
      prev,
      nextSnap,
      { from: authRes.from, to: authRes.to, promotion: authRes.promotion },
      { now: now(), maxAgeMs: input.maxAgeMs ?? maxBoardAgeMs, requireMoveHistory },
    );

    if (sync.status === 'unavailable') {
      unverifiedLatch = { ...unverifiedLatch, reason: sync.reason };
      recordAudit({ action: 'execute_move', ok: false, outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE, san: authRes.san });
      return {
        ok: false,
        executed: true,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE,
        code: 'verification_unavailable',
        reason: sync.reason,
        message: VERIFICATION_UNAVAILABLE_MESSAGE,
        san: authRes.san,
        from: authRes.from,
        to: authRes.to,
        promotion: authRes.promotion,
      };
    }

    if (!sync.ok) {
      unverifiedLatch = { ...unverifiedLatch, reason: sync.reason || 'Post-move board did not match expected move.' };
      recordAudit({ action: 'execute_move', ok: false, outcome: EXECUTION_OUTCOMES.MOVE_FAILED, san: authRes.san, mismatchedSquares: sync.mismatchedSquares });
      return {
        ok: false,
        executed: true,
        confirmedSuccess: false,
        outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
        code: clickErr ? 'click_failed_board_mismatch' : 'post_move_mismatch',
        reason: clickErr ? `${clickErr.message}; post-move check: ${sync.reason}` : sync.reason,
        mismatchedSquares: sync.mismatchedSquares,
        san: authRes.san,
        from: authRes.from,
        to: authRes.to,
        promotion: authRes.promotion,
        clickPlan: { steps, promotionStep: promoStep },
      };
    }

    // Verified! Update authoritative board state honestly and clear the latch.
    const nextFenInfo = reconstructFen(nextSnap);
    authoritative = {
      snapshot: nextSnap,
      fenInfo: nextFenInfo,
      frameId: nextFrameId,
      source: 'verified_move',
      updatedAt: now(),
    };
    unverifiedLatch = null;
    recordAudit({ action: 'execute_move', ok: true, outcome: EXECUTION_OUTCOMES.MOVE_VERIFIED, san: authRes.san, from: authRes.from, to: authRes.to, frameId: nextFrameId });

    return {
      ok: true,
      executed: true,
      confirmedSuccess: true,
      outcome: EXECUTION_OUTCOMES.MOVE_VERIFIED,
      san: authRes.san,
      from: authRes.from,
      to: authRes.to,
      promotion: authRes.promotion,
      isCheck: authRes.isCheck,
      isCheckmate: authRes.isCheckmate,
      isStalemate: authRes.isStalemate,
      fenComplete: nextFenInfo.complete,
      fenAfter: nextFenInfo.fen,
      partialFenAfter: nextFenInfo.partialFen,
      unknownFields: nextFenInfo.unknownFields,
      frameId: nextFrameId,
      screenshotId: nextSnap.screenshotId,
      clickPlan: { steps, promotionStep: promoStep },
      recoveredAfterClickError: Boolean(clickErr),
      message: `Move verified: ${authRes.san} (${authRes.from}→${authRes.to}) is confirmed on the board.`,
    };
  }

  /**
   * Explicit, safe recovery path after MOVE_FAILED or VERIFICATION_UNAVAILABLE.
   * Requires a fresh, trusted post-latch screenshot observation reconciled against the
   * last authoritative position and pending move. Clears `unverifiedLatch` ONLY when
   * the position unambiguously matches either the landed pending move OR the exact
   * unchanged pre-move board. Ambiguous, stale, or unexpected states stay latched.
   */
  function recoverLatch({ board = null, pass1 = null, pass2 = null, pass3 = null, frameId = null, maxAgeMs = maxBoardAgeMs, requireMoveHistory = true } = {}) {
    if (!unverifiedLatch) {
      return { ok: false, recovered: false, code: 'no_active_latch', reason: 'No unverified move latch is active.' };
    }
    const latch = unverifiedLatch;
    const tNow = now();
    let snap = null;

    if (pass1 && pass2 && pass3) {
      const rec = reconcileBoardPasses(pass1, pass2, pass3, { now: tNow, maxAgeMs });
      if (!rec.ok) {
        return {
          ok: false,
          recovered: false,
          outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED,
          code: 'ambiguous_recovery_board',
          reason: rec.confidenceCheck.reasons.join(' ') || 'Recovery board passes disagreed or were ambiguous.',
          disagreements: rec.disagreements,
          ambiguousSquares: rec.ambiguousSquares,
        };
      }
      snap = rec.board;
    } else if (board) {
      try { snap = createBoardSnapshot(board); } catch (err) {
        return { ok: false, recovered: false, outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED, code: 'invalid_board', reason: err?.message || String(err) };
      }
    } else {
      return { ok: false, recovered: false, outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED, code: 'missing_recovery_board', reason: 'Provide a fresh reconciled board observation to recover.' };
    }

    const conf = evaluateBoardConfidence(snap, undefined, { now: tNow, maxAgeMs });
    if (!conf.ok) {
      return { ok: false, recovered: false, outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED, code: 'low_confidence', reason: conf.reasons.join(' '), confidenceCheck: conf };
    }

    const capCheck = verifyTrustedCapture(snap.screenshotId, {
      afterTimeMs: latch.setAt,
      notEqualTo: latch.previousScreenshotId,
      maxAgeMs,
    });
    if (!capCheck.ok) {
      return { ok: false, recovered: false, outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED, code: capCheck.code, reason: capCheck.reason };
    }

    const nextFrameId = frameId != null ? String(frameId) : (snap.screenshotId ?? null);
    if (latch.previousFrameId != null && nextFrameId != null && String(latch.previousFrameId) === String(nextFrameId)) {
      return { ok: false, recovered: false, outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED, code: 'stale_frame', reason: 'Recovery frameId matches the pre-move frameId; capture a fresh frame.' };
    }

    const prev = latch.previousSnapshot;
    const pending = latch.pendingMove;

    // Case A: Pending move unambiguously landed!
    if (prev && pending) {
      const landed = syncBoardPosition(
        prev,
        snap,
        { from: pending.from, to: pending.to, promotion: pending.promotion },
        { now: tNow, maxAgeMs, requireMoveHistory },
      );
      if (landed.ok) {
        const fenInfo = reconstructFen(snap);
        authoritative = { snapshot: snap, fenInfo, frameId: nextFrameId, source: 'recovered_verified', updatedAt: tNow };
        unverifiedLatch = null;
        recordAudit({ action: 'recover_latch', ok: true, resolution: 'move_landed', san: pending.san, frameId: nextFrameId });
        return {
          ok: true,
          recovered: true,
          resolution: 'move_landed',
          outcome: EXECUTION_OUTCOMES.MOVE_VERIFIED,
          confirmedSuccess: true,
          san: pending.san,
          frameId: nextFrameId,
          screenshotId: snap.screenshotId,
          fenAfter: fenInfo.fen,
          partialFenAfter: fenInfo.partialFen,
          unknownFields: fenInfo.unknownFields,
        };
      }

      // Case B: All 64 squares & sideToMove exactly match pre-move board (move definitely did not land).
      const allSame = ALL_SQUARES.every((sq) => prev.squares[sq].piece === snap.squares[sq].piece)
        && prev.sideToMove === snap.sideToMove;
      if (allSame) {
        const fenInfo = reconstructFen(snap);
        authoritative = { snapshot: snap, fenInfo, frameId: nextFrameId, source: 'recovered_unchanged', updatedAt: tNow };
        unverifiedLatch = null;
        recordAudit({ action: 'recover_latch', ok: true, resolution: 'move_not_played', san: pending.san, frameId: nextFrameId });
        return {
          ok: true,
          recovered: true,
          resolution: 'move_not_played',
          outcome: EXECUTION_OUTCOMES.MOVE_FAILED,
          confirmedSuccess: false,
          san: pending.san,
          frameId: nextFrameId,
          screenshotId: snap.screenshotId,
          reason: 'Fresh observation confirms the board is unchanged; the previous move did not land. Latch cleared (no automatic retry performed).',
        };
      }
    }

    // Case C: Unexpected, ambiguous, or diverged board -> keep latch active and require manual intervention!
    recordAudit({ action: 'recover_latch', ok: false, resolution: 'manual_intervention_required', frameId: nextFrameId });
    return {
      ok: false,
      recovered: false,
      resolution: 'manual_intervention_required',
      outcome: EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED,
      code: 'unexpected_recovery_state',
      reason: 'Observed board matches neither the expected pending move nor the unchanged pre-move position. Latch remains active; manual intervention required.',
    };
  }

  function getState() {
    clearExpiredAuth();
    return {
      hasBoard: Boolean(authoritative),
      frameId: authoritative?.frameId ?? null,
      screenshotId: authoritative?.snapshot.screenshotId ?? null,
      capturedAt: authoritative?.snapshot.capturedAt ?? null,
      orientation: authoritative?.snapshot.orientation ?? null,
      sideToMove: authoritative?.snapshot.sideToMove ?? null,
      bounds: authoritative?.snapshot.bounds ?? null,
      moveHistoryCount: authoritative?.snapshot.moveHistory.length ?? 0,
      fen: authoritative?.fenInfo ?? null,
      requireTrustedCaptures,
      verifiedCaptureCount: verifiedCaptures.size,
      unverifiedLatch: unverifiedLatch ? {
        reason: unverifiedLatch.reason,
        setAt: unverifiedLatch.setAt,
        previousFrameId: unverifiedLatch.previousFrameId,
        previousScreenshotId: unverifiedLatch.previousScreenshotId,
        pendingMove: unverifiedLatch.pendingMove,
      } : null,
      pendingAuthorization: pendingAuthorization ? { ...pendingAuthorization } : null,
      auditLog: auditLog.slice(),
    };
  }

  /** Explicit manual reset (never exposed as an LLM tool). */
  function clear() {
    authoritative = null;
    pendingAuthorization = null;
    unverifiedLatch = null;
    activeTokens.clear();
  }

  return {
    recordCapturedScreenshot,
    verifyTrustedCapture,
    invalidateAuthorization,
    setBoardFromPasses,
    setBoardSnapshot,
    proposeMove,
    authorizeMove,
    executeMove,
    recoverLatch,
    syncOpponentMove,
    consumeExecutionToken,
    checkDesktopActionBypass: getBypassVerdict,
    getState,
    clear,
  };
}

export { parseSquare };
