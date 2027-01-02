// Comprehensive mocked Stage C tests for chess-executor.mjs, upgraded checkMoveHistoryConsistency(),
// desktop-action bypass protection, and tools.mjs registration/dispatch.
// Uses mocked `fake-hands` only — zero real Chess.com/Lichess accounts and zero real clicks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Chess } from 'chess.js';
import {
  ALL_SQUARES,
  FILES,
  checkMoveHistoryConsistency,
  createBoardSnapshot,
} from '../chess-board.mjs';
import {
  checkDesktopActionBypass,
  createChessExecutor,
  isChessWindow,
  pointInBoardBounds,
} from '../chess-executor.mjs';

const FEN_TO_PIECE = {
  P: 'wP', N: 'wN', B: 'wB', R: 'wR', Q: 'wQ', K: 'wK',
  p: 'bP', n: 'bN', b: 'bB', r: 'bR', q: 'bQ', k: 'bK',
};

const FULL_CONF = {
  bounds: 0.98,
  orientation: 0.98,
  pieceClassification: 0.96,
  pieceColor: 0.97,
  occupancy: 0.97,
  sideToMove: 0.96,
};

function boardFromFen(fen, overrides = {}) {
  const [placement, turn, castling, enPassant, halfmove, fullmove] = fen.split(' ');
  const squares = Object.fromEntries(ALL_SQUARES.map((sq) => [sq, null]));
  const ranks = placement.split('/');
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of ranks[r]) {
      if (/\d/.test(ch)) f += Number(ch);
      else squares[`${FILES[f++]}${8 - r}`] = FEN_TO_PIECE[ch];
    }
  }
  const hasCast = Object.prototype.hasOwnProperty.call(overrides, 'castling');
  const hasEp = Object.prototype.hasOwnProperty.call(overrides, 'enPassant');
  const hasHm = Object.prototype.hasOwnProperty.call(overrides, 'halfmove');
  const hasFm = Object.prototype.hasOwnProperty.call(overrides, 'fullmove');
  return {
    squares,
    orientation: overrides.orientation ?? 'white',
    bounds: 'bounds' in overrides ? overrides.bounds : { x: 100, y: 100, w: 400, h: 400 },
    sideToMove: overrides.sideToMove ?? turn,
    castling: hasCast ? overrides.castling : castling,
    enPassant: hasEp ? overrides.enPassant : enPassant,
    halfmove: hasHm ? overrides.halfmove : Number(halfmove),
    fullmove: hasFm ? overrides.fullmove : Number(fullmove),
    moveHistory: overrides.moveHistory ?? [],
    confidence: overrides.confidence ?? FULL_CONF,
    transitioning: overrides.transitioning ?? false,
    obscured: overrides.obscured ?? false,
    screenshotId: 'screenshotId' in overrides ? overrides.screenshotId : 'shot-1',
    capturedAt: 'capturedAt' in overrides ? overrides.capturedAt : 1_000_000,
  };
}

// ---------- legality gate & chess_propose_move ----------

test('proposeMove validates UCI, SAN, from/to, blocked paths, pins, and refuses without board', () => {
  const clock = 1_000_000;
  const ex = createChessExecutor({ now: () => clock });

  // No authoritative board yet (never assumes starting position).
  const noBoard = ex.proposeMove({ move: 'e2e4' });
  assert.equal(noBoard.ok, false);
  assert.equal(noBoard.code, 'no_authoritative_board');

  // Blocked pawn push: White knight occupies c3.
  const blockedBoard = boardFromFen('rnbqkbnr/pppppppp/8/8/8/2N5/PPPPPPPP/R1BQKBNR w KQkq - 1 1', { moveHistory: ['Nc3', 'e5'] });
  // Note: Nc3 + e5 parity = 2 (white). Let's keep e5 absent so FEN is exact with parity=0:
  const blockedExact = boardFromFen('rnbqkbnr/pppppppp/8/8/8/2N5/PPPPPPPP/R1BQKBNR w KQkq - 1 1');
  ex.setBoardSnapshot(blockedExact, { frameId: 'f1' });
  const c2c4 = ex.proposeMove({ move: 'c2c4' });
  assert.equal(c2c4.ok, false);
  assert.equal(c2c4.code, 'blocked_intermediate');
  assert.equal(c2c4.blockerSquare, 'c3');
  assert.equal(c2c4.engineUsed, false);

  // Legal UCI & SAN moves work.
  const e4Uci = ex.proposeMove({ move: 'e2e4' });
  assert.equal(e4Uci.ok, true);
  assert.equal(e4Uci.san, 'e4');
  assert.equal(e4Uci.legalityOnly, true);
  assert.equal(e4Uci.engineUsed, false);

  const e4San = ex.proposeMove({ move: 'e4' });
  assert.equal(e4San.ok, true);
  assert.equal(e4San.from, 'e2');
  assert.equal(e4San.to, 'e4');

  // Wrong turn & illegal move rejected.
  assert.equal(ex.proposeMove({ move: 'e7e5' }).code, 'wrong_turn');
  assert.equal(ex.proposeMove({ from: 'd1', to: 'd8' }).code, 'illegal_move');

  // Pinned piece: White bishop on e2 pinned by Black rook on e8 against White king on e1.
  const pinnedFen = '4r1k1/8/8/8/8/8/4B3/4K3 w - - 0 1';
  ex.setBoardSnapshot(boardFromFen(pinnedFen, { screenshotId: 'shot-pin' }), { frameId: 'f-pin' });
  const pinTry = ex.proposeMove({ move: 'Be2f3' });
  assert.equal(pinTry.ok, false);
  assert.equal(ex.proposeMove({ from: 'e2', to: 'f3' }).code, 'illegal_move');
  assert.equal(ex.proposeMove({ move: 'Kd1' }).ok, true);
});

test('castling, en passant, promotion, checkmate, stalemate, and unknown FEN fields', () => {
  const clock = 1_000_000;
  const ex = createChessExecutor({ now: () => clock });

  // Castling allowed when rights known, refused when castling rights unknown.
  const castleFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(castleFen, { screenshotId: 'c1' }), { frameId: 'fc1' });
  assert.equal(ex.proposeMove({ move: 'O-O' }).ok, true);
  assert.equal(ex.proposeMove({ move: 'e1c1' }).san, 'O-O-O');

  const castleUnknown = boardFromFen(castleFen, { castling: null, screenshotId: 'c2' });
  ex.setBoardSnapshot(castleUnknown, { frameId: 'fc2' });
  const castleUnkRes = ex.proposeMove({ move: 'O-O' });
  assert.equal(castleUnkRes.ok, false);
  assert.equal(castleUnkRes.code, 'unknown_castling');
  // Non-castling move still validates legally, but fenBefore/fenAfter stay null (honest!).
  const nonCastle = ex.proposeMove({ move: 'Kd1' });
  assert.equal(nonCastle.ok, true);
  assert.equal(nonCastle.fenBefore, null);
  assert.equal(nonCastle.fenAfter, null);
  assert.ok(nonCastle.unknownFields.includes('castling'));

  // En passant allowed when known, refused when unknown.
  const epFen = '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1';
  ex.setBoardSnapshot(boardFromFen(epFen, { screenshotId: 'e1' }), { frameId: 'fe1' });
  assert.equal(ex.proposeMove({ from: 'e5', to: 'd6' }).ok, true);

  ex.setBoardSnapshot(boardFromFen(epFen, { enPassant: null, screenshotId: 'e2' }), { frameId: 'fe2' });
  assert.equal(ex.proposeMove({ from: 'e5', to: 'd6' }).code, 'unknown_en_passant');
  assert.equal(ex.proposeMove({ move: 'exd6' }).code, 'unknown_en_passant');

  // Promotion (UCI & SAN — Black king on a8 so e8 is clear and e8=Q+ checks!).
  const promoFen = 'k7/4P3/8/8/8/8/8/4K3 w - - 0 1';
  ex.setBoardSnapshot(boardFromFen(promoFen, { screenshotId: 'p1' }), { frameId: 'fp1' });
  assert.equal(ex.proposeMove({ move: 'e7e8' }).ok, false); // missing promotion piece
  const qPromo = ex.proposeMove({ move: 'e7e8q' });
  assert.equal(qPromo.ok, true);
  assert.equal(qPromo.promotion, 'q');
  assert.equal(qPromo.isCheck, true);

  // Checkmate (Fool's mate position, Black queen delivers Qh4#).
  const mateFen = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
  ex.setBoardSnapshot(boardFromFen(mateFen, { screenshotId: 'm1' }), { frameId: 'fm1' });
  const mate = ex.proposeMove({ move: 'Qh4#' });
  assert.equal(mate.ok, true);
  assert.equal(mate.isCheckmate, true);

  // Stalemate (Black king on a8, White king on b6, White queen on c5 -> Qc7 is stalemate!).
  ex.setBoardSnapshot(boardFromFen('k7/8/1K6/2Q5/8/8/8/8 w - - 0 1', { screenshotId: 'st2' }), { frameId: 'fst2' });
  const stRes = ex.proposeMove({ move: 'Qc7' });
  assert.equal(stRes.ok, true);
  assert.equal(stRes.isStalemate, true);
});

// ---------- stale, ambiguous & execution authorization ----------

test('authorizeMove enforces bot-only, fresh board, bounds, and returns executed:false for Stage C', () => {
  let clock = 1_000_000;
  const ex = createChessExecutor({ now: () => clock, maxBoardAgeMs: 10_000 });

  const start = boardFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { screenshotId: 's1', capturedAt: clock });
  assert.equal(ex.setBoardSnapshot(start, { frameId: 'f1' }).ok, true);

  // Refuses human & unauthorized games.
  assert.equal(ex.authorizeMove({ move: 'e4', opponentType: 'human', userAuthorizedMove: true }).code, 'unauthorized');
  assert.equal(ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: false }).code, 'unauthorized');

  // Authorized bot move prepares clickPlan WITHOUT clicking (Stage C boundary).
  const auth = ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true, frameId: 'f1' });
  assert.equal(auth.ok, true);
  assert.equal(auth.executed, false);
  assert.equal(auth.status, 'authorized_pending_stage_d');
  assert.ok(auth.authorizationId);
  assert.equal(auth.clickPlan.steps.length, 2);

  // Mismatched frameId refused.
  assert.equal(ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true, frameId: 'old-frame' }).code, 'stale_frame');

  // Missing bounds refused for interaction, even though proposeMove works read-only.
  const noBounds = boardFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { bounds: null, screenshotId: 's2', capturedAt: clock });
  ex.setBoardSnapshot(noBounds, { frameId: 'f2' });
  assert.equal(ex.proposeMove({ move: 'e4' }).ok, true);
  assert.equal(ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true }).code, 'missing_bounds');

  // Stale board refused.
  ex.setBoardSnapshot(start, { frameId: 'f3' });
  clock += 15_000;
  assert.equal(ex.proposeMove({ move: 'e4' }).code, 'low_confidence');
  assert.equal(ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true }).code, 'low_confidence');

  // Ambiguous / transitioning / obscured reconciliation rejected and clears previous state auth.
  const p1 = { orientation: 'white', bounds: start.bounds, screenshotId: 's4', capturedAt: clock, confidence: { bounds: 0.95, orientation: 0.95 } };
  const p2 = { ...start, sideToMove: 'w', screenshotId: 's4', capturedAt: clock };
  const p3Disagree = { squares: { e2: null }, sideToMove: 'w', confidence: FULL_CONF };
  const recFail = ex.setBoardFromPasses({ pass1: p1, pass2: p2, pass3: p3Disagree, frameId: 'f4' });
  assert.equal(recFail.ok, false);
  assert.equal(recFail.code, 'reconciliation_failed');
  assert.ok(recFail.ambiguousSquares.includes('e2'));
  assert.equal(ex.getState().pendingAuthorization, null);
});

// ---------- opponent move synchronization ----------

test('syncOpponentMove detects normal, capture, castling, en passant, promotion, and rejects invalid/stale/unknown diffs', () => {
  const clock = 2_000_000;
  const ex = createChessExecutor({ now: () => clock });

  const applyAndBoard = (fen, uci, extra = {}) => {
    const c = new Chess(fen);
    c.move(uci);
    return boardFromFen(c.fen(), { capturedAt: clock, ...extra });
  };

  // 1. Normal move (e2e4 -> e7e5)
  const f1 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(f1, { screenshotId: 'op1', capturedAt: clock }), { frameId: 'op-f1' });
  // Stale screenshotId rejected.
  const staleSync = ex.syncOpponentMove(applyAndBoard(f1, { from: 'e7', to: 'e5' }, { screenshotId: 'op1' }), { frameId: 'op-f2' });
  assert.equal(staleSync.ok, false);
  assert.equal(staleSync.code, 'stale_screenshot');

  // Same turn rejected.
  const sameTurn = ex.syncOpponentMove(boardFromFen(f1, { screenshotId: 'op2', capturedAt: clock }), { frameId: 'op-f2' });
  assert.equal(sameTurn.ok, false);
  assert.equal(sameTurn.code, 'no_turn_change');

  const okNormal = ex.syncOpponentMove(applyAndBoard(f1, { from: 'e7', to: 'e5' }, { screenshotId: 'op2' }), { frameId: 'op-f2' });
  assert.equal(okNormal.ok, true);
  assert.equal(okNormal.detectedMove.san, 'e5');
  assert.equal(ex.getState().sideToMove, 'w');

  // 2. Capture
  const capFen = '4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1';
  ex.setBoardSnapshot(boardFromFen(capFen, { screenshotId: 'cap1', capturedAt: clock }), { frameId: 'cap-f1' });
  const okCap = ex.syncOpponentMove(applyAndBoard(capFen, { from: 'e4', to: 'd5' }, { screenshotId: 'cap2' }), { frameId: 'cap-f2' });
  assert.equal(okCap.ok, true);
  assert.equal(okCap.detectedMove.san, 'exd5');

  // 3. Castling (and unknown castling refusal)
  const casFen = 'r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(casFen, { screenshotId: 'cs1', capturedAt: clock }), { frameId: 'cs-f1' });
  const okCastle = ex.syncOpponentMove(applyAndBoard(casFen, 'O-O', { screenshotId: 'cs2' }), { frameId: 'cs-f2' });
  assert.equal(okCastle.ok, true);
  assert.equal(okCastle.detectedMove.san, 'O-O');

  ex.setBoardSnapshot(boardFromFen(casFen, { castling: null, screenshotId: 'cs3', capturedAt: clock }), { frameId: 'cs-f3' });
  const unkCastle = ex.syncOpponentMove(applyAndBoard(casFen, 'O-O', { screenshotId: 'cs4' }), { frameId: 'cs-f4' });
  assert.equal(unkCastle.ok, false);
  assert.equal(unkCastle.code, 'unknown_castling');

  // 4. En passant (and unknown en passant refusal)
  const epFen = '4k3/8/8/8/3pP3/8/8/4K3 b - e3 0 1';
  ex.setBoardSnapshot(boardFromFen(epFen, { screenshotId: 'ep1', capturedAt: clock }), { frameId: 'ep-f1' });
  const okEp = ex.syncOpponentMove(applyAndBoard(epFen, { from: 'd4', to: 'e3' }, { screenshotId: 'ep2' }), { frameId: 'ep-f2' });
  assert.equal(okEp.ok, true);
  assert.equal(okEp.detectedMove.san, 'dxe3');

  ex.setBoardSnapshot(boardFromFen(epFen, { enPassant: null, screenshotId: 'ep3', capturedAt: clock }), { frameId: 'ep-f3' });
  const unkEp = ex.syncOpponentMove(applyAndBoard(epFen, { from: 'd4', to: 'e3' }, { screenshotId: 'ep4' }), { frameId: 'ep-f4' });
  assert.equal(unkEp.ok, false);
  assert.equal(unkEp.code, 'unknown_en_passant');

  // 5. Promotion (White king away from e1 so pawn can promote).
  const prFen = '4k3/8/8/8/8/8/4p3/K7 b - - 0 1';
  ex.setBoardSnapshot(boardFromFen(prFen, { screenshotId: 'pr1', capturedAt: clock }), { frameId: 'pr-f1' });
  const okPromo = ex.syncOpponentMove(applyAndBoard(prFen, { from: 'e2', to: 'e1', promotion: 'q' }, { screenshotId: 'pr2' }), { frameId: 'pr-f2' });
  assert.equal(okPromo.ok, true);
  assert.equal(okPromo.detectedMove.promotion, 'q');

  // 6. Illegal / multiple unexplained changes rejected without mutating state.
  const beforeFrame = ex.getState().frameId;
  const badBoard = boardFromFen('4k3/8/8/8/8/8/8/K7 b - - 0 1', { screenshotId: 'bad1', capturedAt: clock });
  badBoard.squares.a2 = 'wQ';
  badBoard.squares.b2 = 'wQ';
  badBoard.squares.c2 = 'wQ';
  badBoard.squares.d2 = 'wQ';
  badBoard.squares.f2 = 'wQ';
  const illegal = ex.syncOpponentMove(badBoard, { frameId: 'bad-f1' });
  assert.equal(illegal.ok, false);
  assert.ok(['illegal_opponent_transition', 'multiple_changes'].includes(illegal.code));
  assert.equal(ex.getState().frameId, beforeFrame);
});

// ---------- upgraded checkMoveHistoryConsistency ----------

test('checkMoveHistoryConsistency replays SAN when anchorFen provided and stays honest without one', () => {
  const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const ok = checkMoveHistoryConsistency(['1. e4', 'e5', 'Nf3', 'Nc6'], 'w', { anchorFen: start });
  assert.equal(ok.ok, true);
  assert.equal(ok.replayed, true);

  const badMove = checkMoveHistoryConsistency(['e4', 'e5', 'Nd5'], 'b', { anchorFen: start });
  assert.equal(badMove.ok, false);
  assert.equal(badMove.replayed, true);
  assert.equal(badMove.failedIndex, 2);

  const noAnchor = checkMoveHistoryConsistency(['e4', 'e5'], 'w');
  assert.equal(noAnchor.ok, true);
  assert.equal(noAnchor.replayed, false);
});

// ---------- desktop-action bypass protection ----------

test('checkDesktopActionBypass blocks Chess.com/Lichess raw board actions and preserves non-chess apps', () => {
  assert.equal(isChessWindow({ app: 'Chrome', title: 'Play Chess', url: 'https://www.chess.com/play/computer' }), true);
  assert.equal(isChessWindow({ app: 'Edge', title: 'lichess.org • Free Online Chess', url: '' }), true);
  assert.equal(isChessWindow({ app: 'Notepad', title: 'notes.txt', url: '' }), false);
  assert.equal(isChessWindow({ app: 'Chrome', title: 'YouTube', url: 'https://www.youtube.com/watch?v=123' }), false);

  const bounds = { x: 100, y: 100, w: 400, h: 400 };
  const board = createBoardSnapshot(boardFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { bounds, capturedAt: 1_000 }));
  assert.equal(pointInBoardBounds(200, 200, bounds), true);
  assert.equal(pointInBoardBounds(800, 800, bounds), false);

  // 1. Chess.com click_at blocked unconditionally.
  const c1 = checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_at', x: 50, y: 50 }] },
    windowInfo: { app: 'Chrome', title: 'Chess.com', url: 'https://www.chess.com/play/computer' },
    now: 1_500,
  });
  assert.equal(c1.allowed, false);
  assert.equal(c1.code, 'chess_bypass_blocked');

  // 2. Unknown window click_at INSIDE active fresh board bounds blocked.
  const c2 = checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_at', x: 250, y: 250 }] },
    windowInfo: null,
    authoritativeBoard: board,
    now: 1_500,
  });
  assert.equal(c2.allowed, false);
  assert.equal(c2.code, 'chess_bypass_blocked');

  // 3. Chess.com click_text / type / key board bypasses blocked.
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_text', text: 'e4' }] },
    windowInfo: { app: 'Chrome', url: 'https://lichess.org/abc' },
    now: 1_500,
  }).allowed, false);
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'type', text: 'Nf3' }] },
    windowInfo: { app: 'Chrome', url: 'https://www.chess.com/play/computer' },
    now: 1_500,
  }).allowed, false);
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'key', key: 'ArrowRight' }] },
    windowInfo: { app: 'Chrome', url: 'https://www.chess.com/play/computer' },
    authoritativeBoard: board,
    now: 1_500,
  }).allowed, false);

  // 4. Non-board Chess.com UI remains allowed.
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_text', text: 'Settings' }] },
    windowInfo: { app: 'Chrome', url: 'https://www.chess.com/play/computer' },
    now: 1_500,
  }).allowed, true);

  // 5. Non-chess app (Notepad / YouTube) and uncertain window outside board bounds remain allowed!
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_at', x: 800, y: 800 }, { do: 'type', text: 'hello' }] },
    windowInfo: { app: 'Notepad', title: 'todo.txt', url: '' },
    authoritativeBoard: board,
    now: 1_500,
  }).allowed, true);
  assert.equal(checkDesktopActionBypass({
    plan: { steps: [{ do: 'click_at', x: 800, y: 800 }] },
    windowInfo: null,
    authoritativeBoard: board,
    now: 1_500,
  }).allowed, true);
});

// ---------- tools.mjs integration (registration, execute() dispatch, hands() bypass gate, DesktopLane) ----------

test('tools.mjs registers chess tools, blocks raw hands/act_in_app Chess.com clicks, allows Notepad, and serializes execute', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-stagec-'));
  const fakeHands = path.join(tmpDir, 'fake-hands.mjs');
  const logFile = path.join(tmpDir, 'hands.log');
  await fs.writeFile(fakeHands, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const cmd = args[0];
const mode = process.env.FAKE_FRONT_MODE || 'chess';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (cmd === 'front') {
  if (mode === 'chess') console.log(JSON.stringify({ app: 'Chrome', title: 'Chess.com - Play Bot', url: 'https://www.chess.com/play/computer' }));
  else console.log(JSON.stringify({ app: 'Notepad', title: 'notes.txt', url: '' }));
} else if (cmd === 'act') {
  const plan = JSON.parse(args[1]);
  if (plan.steps?.[0]?.do === 'click_text' && plan.steps[0].text === 'PlayMoveOcr') {
    console.log(JSON.stringify({ ok: false, error: 'Step 1: no visible text "PlayMoveOcr"' }));
  } else {
    console.log(JSON.stringify({ ok: true, window: { id: 1, app: mode === 'chess' ? 'Chrome' : 'Notepad', title: 'win' }, done: ['done'] }));
  }
} else if (cmd === 'ocr-find') {
  console.log(JSON.stringify({ ok: true, matches: [{ text: 'PlayMoveOcr', bounds: [200, 200, 40, 20] }] }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`);

  const prevHands = process.env.JARVIS_HANDS;
  const prevMode = process.env.FAKE_FRONT_MODE;
  process.env.JARVIS_HANDS = fakeHands;
  process.env.FAKE_FRONT_MODE = 'chess';

  try {
    const { createTools } = await import('../tools.mjs');
    const now = Date.now();
    const ex = createChessExecutor({ now: () => now });
    const toolkit = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => 'Allow',
      openUrl: () => {},
      onCommitments: () => {},
      showList: () => {},
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
      chessExecutor: ex,
    });

    const byName = (n) => toolkit.tools.find((t) => t.name === n);
    assert.ok(byName('chess_propose_move'));
    assert.ok(byName('chess_execute_move'));
    assert.ok(byName('chess_sync_opponent'));
    assert.ok(byName('act_in_app'));

    // Reconcile via chess_validate populates authoritative executor state.
    const startBoard = boardFromFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { screenshotId: 't1', capturedAt: now });
    const recJson = JSON.parse(await byName('chess_validate').execute({
      action: 'reconcile',
      pass1: { orientation: 'white', bounds: startBoard.bounds, screenshotId: 't1', capturedAt: now, confidence: { bounds: 0.96, orientation: 0.96 } },
      pass2: startBoard,
      pass3: { sideToMove: 'w', confidence: FULL_CONF },
    }));
    assert.equal(recJson.ok, true);
    assert.equal(ex.getState().hasBoard, true);

    // chess_propose_move works read-only via tool execute().
    const prop = JSON.parse(await byName('chess_propose_move').execute({ move: 'e2e4' }));
    assert.equal(prop.ok, true);
    assert.equal(prop.san, 'e4');
    assert.equal(prop.engineUsed, false);

    // Stage C authorization boundary (authorizeMove) still prepares clickPlan without clicking.
    const a1 = ex.authorizeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true });
    assert.equal(a1.executed, false);
    assert.equal(a1.status, 'authorized_pending_stage_d');

    // Stage D chess_execute_move serializes via DesktopLane and returns VERIFICATION_UNAVAILABLE without a fresh post-move board.
    const [e1, e2] = await Promise.all([
      byName('chess_execute_move').execute({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true }),
      byName('chess_execute_move').execute({ move: 'd4', opponentType: 'bot', userAuthorizedMove: true }),
    ]);
    assert.equal(JSON.parse(e1).outcome, 'VERIFICATION_UNAVAILABLE');
    assert.equal(JSON.parse(e1).confirmedSuccess, false);
    assert.equal(JSON.parse(e2).code, 'previous_move_unverified');

    // Explicit manual reset clears latch before opponent sync check.
    ex.clear();
    ex.setBoardSnapshot(startBoard, { frameId: 't1' });

    // chess_sync_opponent updates authoritative state from fresh opponent snapshot.
    const afterE4 = new Chess('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    afterE4.move('e4');
    const syncRes = JSON.parse(await byName('chess_sync_opponent').execute({
      nextBoard: boardFromFen(afterE4.fen(), { screenshotId: 't2', capturedAt: now }),
      frameId: 'tf2',
    }));
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.detectedMove.san, 'e4');

    // Raw hands('act', click_at) bypass on Chess.com MUST throw chess_bypass_blocked.
    await assert.rejects(
      () => toolkit.hands('act', JSON.stringify({ steps: [{ do: 'click_at', x: 200, y: 200 }] })),
      (err) => err.code === 'chess_bypass_blocked',
    );

    // OCR fallback click_at inside runAct MUST also be blocked by hands() guard!
    await assert.rejects(
      () => byName('act_in_app').execute({ target: 'front', steps: [{ do: 'click_text', text: 'PlayMoveOcr' }] }),
      (err) => err.code === 'chess_bypass_blocked',
    );

    // Non-chess desktop interaction (Notepad) continues working normally!
    process.env.FAKE_FRONT_MODE = 'notepad';
    const noteRes = await toolkit.hands('act', JSON.stringify({ app: 'Notepad', steps: [{ do: 'type', text: 'hello world' }] }));
    assert.equal(noteRes.ok, true);
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS;
    else process.env.JARVIS_HANDS = prevHands;
    if (prevMode === undefined) delete process.env.FAKE_FRONT_MODE;
    else process.env.FAKE_FRONT_MODE = prevMode;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
