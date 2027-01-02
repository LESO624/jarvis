// Comprehensive mocked Stage D tests for autonomous chess click-to-move execution,
// coordinate-space & orientation validation, promotion, unverified-move latch,
// single-use execution tokens, DesktopLane serialization, and full-board verification.
// Zero real desktop clicks and zero real Chess.com/Lichess accounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Chess } from 'chess.js';
import { ALL_SQUARES, FILES } from '../chess-board.mjs';
import {
  EXECUTION_OUTCOMES,
  createChessExecutor,
  validateAllSquareCenters,
  validateAndMapBoardBounds,
  validatePromotionOptionRect,
} from '../chess-executor.mjs';
import { shotMap } from '../pointing.mjs';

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
  return {
    squares,
    orientation: overrides.orientation ?? 'white',
    bounds: 'bounds' in overrides ? overrides.bounds : { x: 100, y: 100, w: 400, h: 400 },
    sideToMove: overrides.sideToMove ?? turn,
    castling: 'castling' in overrides ? overrides.castling : castling,
    enPassant: 'enPassant' in overrides ? overrides.enPassant : enPassant,
    halfmove: 'halfmove' in overrides ? overrides.halfmove : Number(halfmove),
    fullmove: 'fullmove' in overrides ? overrides.fullmove : Number(fullmove),
    moveHistory: overrides.moveHistory ?? [],
    confidence: overrides.confidence ?? FULL_CONF,
    transitioning: overrides.transitioning ?? false,
    obscured: overrides.obscured ?? false,
    screenshotId: 'screenshotId' in overrides ? overrides.screenshotId : 'shot-1',
    capturedAt: 'capturedAt' in overrides ? overrides.capturedAt : 10_000_000,
  };
}

function afterMoveBoard(fen, moveArg, extra = {}) {
  const c = new Chess(fen);
  const m = c.move(moveArg);
  return {
    san: m.san,
    board: boardFromFen(c.fen(), {
      moveHistory: [m.san],
      screenshotId: extra.screenshotId ?? 'shot-2',
      capturedAt: extra.capturedAt ?? 10_000_000,
      ...extra,
    }),
  };
}

// ---------- coordinate & orientation validation ----------

test('validateAndMapBoardBounds maps image_pixels/norm1000 cleanly and rejects invalid/mismatched/tiny/outside bounds', () => {
  const win = [0, 0, 1280, 720];
  const mapPx = shotMap(win, 1280, 720, 'pixels');
  const mapNorm = shotMap(win, 1280, 720, 'norm1000');

  // Screen points passthrough + containment check
  const sp = validateAndMapBoardBounds({ bounds: { x: 100, y: 100, w: 400, h: 400 }, boundsSpace: 'screen_points', windowBounds: win });
  assert.equal(sp.ok, true);
  assert.deepEqual(sp.bounds, { x: 100, y: 100, w: 400, h: 400 });

  // HiDPI / resized image_pixels -> screen_points via shotMap
  const hiMap = shotMap([100, 50, 960, 540], 1920, 1080, 'pixels');
  const pxRes = validateAndMapBoardBounds({ bounds: { x: 200, y: 100, w: 800, h: 800 }, boundsSpace: 'image_pixels', shotMap: hiMap });
  assert.equal(pxRes.ok, true);
  assert.deepEqual(pxRes.bounds, { x: 200, y: 100, w: 400, h: 400 });

  // norm1000 rejected when shotMap scale mismatches
  assert.equal(validateAndMapBoardBounds({ bounds: { x: 100, y: 100, w: 400, h: 400 }, boundsSpace: 'norm1000', shotMap: mapPx }).code, 'bounds_scale_mismatch');
  assert.equal(validateAndMapBoardBounds({ bounds: { x: 100, y: 100, w: 400, h: 400 }, boundsSpace: 'image_pixels', shotMap: null }).code, 'missing_shot_map');

  // norm1000 mapped within windowBounds? On 1280x720, 250x444 norm = 320x320 pt square!
  const nm = validateAndMapBoardBounds({ bounds: { x: 100, y: 100, w: 250, h: 444 }, boundsSpace: 'norm1000', shotMap: mapNorm, windowBounds: win });
  assert.equal(nm.ok, true);

  // Too small & outside window & non-square rejected
  assert.equal(validateAndMapBoardBounds({ bounds: { x: 10, y: 10, w: 80, h: 80 }, boundsSpace: 'screen_points' }).code, 'board_too_small');
  assert.equal(validateAndMapBoardBounds({ bounds: { x: 1100, y: 100, w: 400, h: 400 }, boundsSpace: 'screen_points', windowBounds: win }).code, 'bounds_outside_window');
  assert.equal(validateAndMapBoardBounds({ bounds: { x: 100, y: 100, w: 500, h: 300 }, boundsSpace: 'screen_points' }).code, 'invalid_bounds');
});

test('validateAllSquareCenters validates all 64 squares for both White and Black orientations', () => {
  const b = { x: 100, y: 100, w: 400, h: 400 };
  const white = validateAllSquareCenters(b, 'white', [0, 0, 800, 800]);
  assert.equal(white.ok, true);
  assert.deepEqual(white.centers.a1, { x: 125, y: 475 });
  assert.deepEqual(white.centers.e2, { x: 325, y: 425 });
  assert.deepEqual(white.centers.e4, { x: 325, y: 325 });
  assert.deepEqual(white.centers.h8, { x: 475, y: 125 });

  const black = validateAllSquareCenters(b, 'black', [0, 0, 800, 800]);
  assert.equal(black.ok, true);
  assert.deepEqual(black.centers.a1, { x: 475, y: 125 });
  assert.deepEqual(black.centers.h8, { x: 125, y: 475 });
  assert.deepEqual(black.centers.e2, { x: 275, y: 175 });
  assert.deepEqual(black.centers.e4, { x: 275, y: 275 });

  // Tiny board causes collapsed squares
  const collapsed = validateAllSquareCenters({ x: 0, y: 0, w: 4, h: 4 }, 'white');
  assert.equal(collapsed.ok, false);
  assert.equal(collapsed.code, 'collapsed_squares');
});

// ---------- execution, verification, promotion, special moves ----------

test('executeMove handles normal move, capture, castling, en passant, and updates authoritative state only on MOVE_VERIFIED', async () => {
  const clock = 10_000_000;
  const ex = createChessExecutor({ now: () => clock });
  const dispatched = [];
  const events = [];

  const runtime = (postBoard, postFrame) => ({
    settleMs: 0,
    acquireLane: async (label) => { events.push(`acquire:${label}`); return { release: () => events.push('release') }; },
    dispatchClickPlan: async ({ plan, authToken, phase }) => {
      assert.equal(ex.consumeExecutionToken(plan, authToken), true, 'token must verify exact steps');
      assert.equal(ex.consumeExecutionToken(plan, authToken), false, 'token must be single-use');
      events.push(`click:${phase}`);
      dispatched.push(plan);
    },
    observePostMove: async () => {
      events.push('observe');
      return { snapshot: postBoard, frameId: postFrame };
    },
  });

  // 1. Normal move e2->e4
  const f1 = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(f1, { screenshotId: 'n1', capturedAt: clock }), { frameId: 'nf1' });
  const afterE4 = afterMoveBoard(f1, { from: 'e2', to: 'e4' }, { screenshotId: 'n2', capturedAt: clock });
  const r1 = await ex.executeMove({ move: 'e4', opponentType: 'bot', userAuthorizedMove: true, frameId: 'nf1' }, runtime(afterE4.board, 'nf2'));
  assert.equal(r1.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
  assert.equal(r1.confirmedSuccess, true);
  assert.deepEqual(r1.clickPlan.steps, [
    { do: 'click_at', x: 325, y: 425, global: true },
    { do: 'click_at', x: 325, y: 325, global: true },
  ]);
  // Lane must be released strictly BEFORE post-move observation!
  assert.ok(events.indexOf('release') < events.indexOf('observe'));
  assert.equal(ex.getState().frameId, 'nf2');

  // 2. Capture (exd5)
  const capFen = '4k3/8/8/3p4/4P3/8/8/4K3 w - - 0 1';
  ex.setBoardSnapshot(boardFromFen(capFen, { screenshotId: 'c1', capturedAt: clock }), { frameId: 'cf1' });
  const afterCap = afterMoveBoard(capFen, { from: 'e4', to: 'd5' }, { screenshotId: 'c2', capturedAt: clock });
  const r2 = await ex.executeMove({ move: 'exd5', opponentType: 'bot', userAuthorizedMove: true }, runtime(afterCap.board, 'cf2'));
  assert.equal(r2.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);

  // 3. Castling (O-O)
  const casFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(casFen, { screenshotId: 'k1', capturedAt: clock }), { frameId: 'kf1' });
  const afterCas = afterMoveBoard(casFen, 'O-O', { screenshotId: 'k2', capturedAt: clock });
  const r3 = await ex.executeMove({ move: 'O-O', opponentType: 'bot', userAuthorizedMove: true }, runtime(afterCas.board, 'kf2'));
  assert.equal(r3.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);

  // 4. En passant (e5xd6)
  const epFen = '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1';
  ex.setBoardSnapshot(boardFromFen(epFen, { screenshotId: 'e1', capturedAt: clock }), { frameId: 'ef1' });
  const afterEp = afterMoveBoard(epFen, { from: 'e5', to: 'd6' }, { screenshotId: 'e2', capturedAt: clock });
  const r4 = await ex.executeMove({ from: 'e5', to: 'd6', opponentType: 'bot', userAuthorizedMove: true }, runtime(afterEp.board, 'ef2'));
  assert.equal(r4.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
});

test('executeMove handles promotion selection and requests MANUAL_INTERVENTION_REQUIRED when dialog missing', async () => {
  const clock = 10_000_000;
  const ex = createChessExecutor({ now: () => clock });
  const promoFen = 'k7/4P3/8/8/8/8/8/4K3 w - - 0 1';
  ex.setBoardSnapshot(boardFromFen(promoFen, { screenshotId: 'p1', capturedAt: clock }), { frameId: 'pf1' });

  // Missing promotionOption -> refuses before clicking and sets unverified latch.
  let clicked = false;
  const noDlg = await ex.executeMove(
    { move: 'e7e8q', opponentType: 'bot', userAuthorizedMove: true },
    { settleMs: 0, dispatchClickPlan: async () => { clicked = true; } },
  );
  assert.equal(noDlg.outcome, EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED);
  assert.equal(noDlg.code, 'promotion_dialog_unavailable');
  assert.equal(clicked, false);

  // Explicit manual reset clears latch; test out-of-window promotion option.
  ex.clear();
  ex.setBoardSnapshot(boardFromFen(promoFen, { screenshotId: 'p2', capturedAt: clock }), { frameId: 'pf2' });
  const outWin = await ex.executeMove(
    { move: 'e7e8q', opponentType: 'bot', userAuthorizedMove: true, windowBounds: [0, 0, 600, 600], promotionOption: { x: 700, y: 700, w: 40, h: 40 } },
    { settleMs: 0, dispatchClickPlan: async () => { clicked = true; } },
  );
  assert.equal(outWin.outcome, EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED);
  assert.equal(outWin.code, 'promotion_outside_window');
  assert.equal(clicked, false);

  // Verified promotion dialog clicks move then promotion piece and verifies knight/queen!
  const phases = [];
  const afterPromo = afterMoveBoard(promoFen, { from: 'e7', to: 'e8', promotion: 'q' }, { screenshotId: 'p3', capturedAt: clock });
  const okPromo = await ex.executeMove(
    { move: 'e7e8q', opponentType: 'bot', userAuthorizedMove: true, windowBounds: [0, 0, 600, 600], promotionOption: { x: 300, y: 120, w: 50, h: 50 } },
    {
      settleMs: 0,
      dispatchClickPlan: async ({ plan, phase }) => { phases.push({ phase, steps: plan.steps }); },
      observePostMove: async () => ({ snapshot: afterPromo.board, frameId: 'pf3' }),
    },
  );
  assert.equal(okPromo.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
  assert.equal(phases.length, 2);
  assert.equal(phases[0].phase, 'move');
  assert.equal(phases[1].phase, 'promotion');
  assert.deepEqual(phases[1].steps, [{ do: 'click_at', x: 325, y: 145, global: true }]);
});

test('failure safety: no blind retry on click timeout, unexpected board change sets latch, unavailable screenshot returns exact state', async () => {
  const clock = 10_000_000;
  const ex = createChessExecutor({ now: () => clock });
  const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'f1', capturedAt: clock }), { frameId: 'ff1' });

  // 1. Click throws timeout -> NO retry, observes once, board unchanged -> MOVE_FAILED + latch set.
  let dispatchCount = 0;
  const unchanged = boardFromFen(startFen, { screenshotId: 'f2', capturedAt: clock });
  const failRes = await ex.executeMove(
    { move: 'e4', opponentType: 'bot', userAuthorizedMove: true },
    {
      settleMs: 0,
      dispatchClickPlan: async () => { dispatchCount++; throw new Error('click timed out'); },
      observePostMove: async () => ({ snapshot: unchanged, frameId: 'ff2' }),
    },
  );
  assert.equal(dispatchCount, 1, 'must never blindly retry');
  assert.equal(failRes.outcome, EXECUTION_OUTCOMES.MOVE_FAILED);
  assert.equal(failRes.confirmedSuccess, false);

  // Subsequent move is blocked by unverified latch until fresh board loaded.
  const blockedNext = await ex.executeMove(
    { move: 'd4', opponentType: 'bot', userAuthorizedMove: true },
    { settleMs: 0, dispatchClickPlan: async () => { dispatchCount++; } },
  );
  assert.equal(blockedNext.outcome, EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED);
  assert.equal(blockedNext.code, 'previous_move_unverified');
  assert.equal(dispatchCount, 1);

  // 2. Click timed out, BUT fresh observation shows move actually landed -> MOVE_VERIFIED!
  ex.clear();
  ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'f3', capturedAt: clock }), { frameId: 'ff3' });
  const landed = afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'f4', capturedAt: clock });
  const recovered = await ex.executeMove(
    { move: 'e4', opponentType: 'bot', userAuthorizedMove: true },
    {
      settleMs: 0,
      dispatchClickPlan: async () => { throw new Error('response timeout'); },
      observePostMove: async () => ({ snapshot: landed.board, frameId: 'ff4' }),
    },
  );
  assert.equal(recovered.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
  assert.equal(recovered.recoveredAfterClickError, true);

  // 3. Screenshot unavailable -> VERIFICATION_UNAVAILABLE + latch set.
  ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'f5', capturedAt: clock }), { frameId: 'ff5' });
  const unavail = await ex.executeMove(
    { move: 'e4', opponentType: 'bot', userAuthorizedMove: true },
    {
      settleMs: 0,
      dispatchClickPlan: async () => {},
      observePostMove: async () => null,
    },
  );
  assert.equal(unavail.outcome, EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE);
  assert.equal(unavail.confirmedSuccess, false);
  assert.ok(ex.getState().unverifiedLatch);
});

test('single-use token cannot be forged or tampered with, and tools.mjs executes authorized move end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-staged-'));
  const fakeHands = path.join(tmpDir, 'fake-hands.mjs');
  const logFile = path.join(tmpDir, 'calls.log');
  await fs.writeFile(fakeHands, `
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'front') {
  console.log(JSON.stringify({ app: 'Chrome', title: 'Chess.com - Play Bot', url: 'https://www.chess.com/play/computer' }));
} else if (args[0] === 'act') {
  console.log(JSON.stringify({ ok: true, window: { id: 1, app: 'Chrome', title: 'Chess.com' }, done: ['clicked'] }));
} else {
  console.log(JSON.stringify({ ok: true }));
}
`);
  const prevHands = process.env.JARVIS_HANDS;
  process.env.JARVIS_HANDS = fakeHands;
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
    const execTool = toolkit.tools.find((t) => t.name === 'chess_execute_move');
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'd1', capturedAt: now }), { frameId: 'df1' });

    // Forged token rejected.
    assert.equal(ex.consumeExecutionToken({ steps: [{ do: 'click_at', x: 325, y: 425, global: true }] }, { fake: true }), false);

    // Raw hands('act', click_at) on Chess.com stays strictly blocked.
    await assert.rejects(
      () => toolkit.hands('act', JSON.stringify({ steps: [{ do: 'click_at', x: 325, y: 425, global: true }] })),
      (err) => err.code === 'chess_bypass_blocked',
    );

    // Authorized chess_execute_move succeeds through single-use token and verifies fresh post-move board!
    const afterE4 = afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'd2', capturedAt: now });
    const res = JSON.parse(await execTool.execute({
      move: 'e4',
      opponentType: 'bot',
      userAuthorizedMove: true,
      frameId: 'df1',
      boundsSpace: 'screen_points',
      postMoveBoard: afterE4.board,
      postMoveFrameId: 'df2',
    }));
    assert.equal(res.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
    assert.equal(res.confirmedSuccess, true);
    assert.equal(res.executed, true);
    assert.equal(ex.getState().frameId, 'df2');
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS;
    else process.env.JARVIS_HANDS = prevHands;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------- Stage D.1: trusted captures, latch recovery, promotion rect validation ----------

test('Stage D.1: trusted capture gate rejects fabricated, pre-click, and stale post-move boards', async () => {
  let clock = 20_000_000;
  const ex = createChessExecutor({ now: () => clock, requireTrustedCaptures: true });
  const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  // Untrusted initial snapshot is rejected.
  const badInit = ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'fake-0', capturedAt: clock }), { frameId: 'f0' });
  assert.equal(badInit.ok, false);
  assert.equal(badInit.code, 'untrusted_screenshot');

  // Register real pre-move capture.
  ex.recordCapturedScreenshot({ screenshotId: 'cap-1', capturedAt: clock });
  assert.equal(ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'cap-1', capturedAt: clock }), { frameId: 'f1' }).ok, true);

  // Fabricated postMoveBoard screenshotId MUST NOT verify MOVE_VERIFIED.
  const afterE4Fake = afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'model-invented-999', capturedAt: clock });
  const rFake = await ex.executeMove(
    { move: 'e4', opponentType: 'bot', userAuthorizedMove: true, postMoveBoard: afterE4Fake.board, postMoveFrameId: 'f2' },
    { settleMs: 0, dispatchClickPlan: async () => {} },
  );
  assert.equal(rFake.outcome, EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE);
  assert.equal(rFake.code, 'untrusted_screenshot');
  assert.equal(rFake.confirmedSuccess, false);
  assert.ok(ex.getState().unverifiedLatch);

  // Pre-click screenshotId cannot clear latch either.
  ex.recordCapturedScreenshot({ screenshotId: 'cap-old', capturedAt: clock - 100 });
  const rOld = ex.recoverLatch({
    board: afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'cap-old', capturedAt: clock }).board,
    frameId: 'f-old',
  });
  assert.equal(rOld.recovered, false);
  assert.equal(rOld.code, 'pre_click_screenshot');
  assert.ok(ex.getState().unverifiedLatch);

  // Reused pre-move screenshotId cannot clear latch.
  const rReused = ex.recoverLatch({
    board: boardFromFen(startFen, { screenshotId: 'cap-1', capturedAt: clock }),
    frameId: 'f-reused',
  });
  assert.equal(rReused.recovered, false);
  assert.equal(rReused.code, 'stale_screenshot');
  assert.ok(ex.getState().unverifiedLatch);

  // Real post-click capture recovers cleanly when move landed.
  clock += 500;
  ex.recordCapturedScreenshot({ screenshotId: 'cap-2', capturedAt: clock });
  const rOk = ex.recoverLatch({
    board: afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'cap-2', capturedAt: clock }).board,
    frameId: 'f2',
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.recovered, true);
  assert.equal(rOk.resolution, 'move_landed');
  assert.equal(rOk.outcome, EXECUTION_OUTCOMES.MOVE_VERIFIED);
  assert.equal(ex.getState().unverifiedLatch, null);
  assert.equal(ex.getState().frameId, 'f2');
});

test('Stage D.1: recoverLatch handles unchanged board, ambiguous board, unexpected diff, and refuses bypasses', async () => {
  let clock = 30_000_000;
  const ex = createChessExecutor({ now: () => clock, requireTrustedCaptures: true });
  const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  ex.recordCapturedScreenshot({ screenshotId: 'r-1', capturedAt: clock });
  ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'r-1', capturedAt: clock }), { frameId: 'rf-1' });

  // Trigger latch via unavailable verification.
  await ex.executeMove(
    { move: 'e4', opponentType: 'bot', userAuthorizedMove: true },
    { settleMs: 0, dispatchClickPlan: async () => {}, observePostMove: async () => null },
  );
  assert.ok(ex.getState().unverifiedLatch);

  // setBoardSnapshot, setBoardFromPasses, syncOpponentMove, and invalidateAuthorization must NOT clear latch!
  ex.invalidateAuthorization();
  assert.ok(ex.getState().unverifiedLatch);
  assert.equal(ex.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'r-1', capturedAt: clock })).code, 'latch_active');
  assert.equal(ex.syncOpponentMove(boardFromFen(startFen, { screenshotId: 'r-2', capturedAt: clock })).code, 'latch_active');

  // Second move strictly blocked while latched.
  const blocked = await ex.executeMove({ move: 'd4', opponentType: 'bot', userAuthorizedMove: true }, { settleMs: 0, dispatchClickPlan: async () => {} });
  assert.equal(blocked.code, 'previous_move_unverified');

  clock += 500;
  ex.recordCapturedScreenshot({ screenshotId: 'r-2', capturedAt: clock });

  // Ambiguous recovery passes keep latch active.
  const start = boardFromFen(startFen, { screenshotId: 'r-2', capturedAt: clock });
  const amb = ex.recoverLatch({
    pass1: { orientation: 'white', bounds: start.bounds, screenshotId: 'r-2', capturedAt: clock, confidence: { bounds: 0.95, orientation: 0.95 } },
    pass2: start,
    pass3: { squares: { e2: null }, sideToMove: 'w', confidence: FULL_CONF },
    frameId: 'rf-2',
  });
  assert.equal(amb.recovered, false);
  assert.equal(amb.outcome, EXECUTION_OUTCOMES.MANUAL_INTERVENTION_REQUIRED);
  assert.ok(ex.getState().unverifiedLatch);

  // Unexpected board state (e.g. a different move d4 instead of pending e4) keeps latch active!
  const wrongMove = afterMoveBoard(startFen, { from: 'd2', to: 'd4' }, { screenshotId: 'r-2', capturedAt: clock });
  const unexp = ex.recoverLatch({ board: wrongMove.board, frameId: 'rf-2' });
  assert.equal(unexp.recovered, false);
  assert.equal(unexp.code, 'unexpected_recovery_state');
  assert.ok(ex.getState().unverifiedLatch);

  // Exact unchanged board clears latch honestly as MOVE_FAILED / move_not_played (zero auto-retry).
  const unchanged = ex.recoverLatch({ board: boardFromFen(startFen, { screenshotId: 'r-2', capturedAt: clock }), frameId: 'rf-2' });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.recovered, true);
  assert.equal(unchanged.resolution, 'move_not_played');
  assert.equal(unchanged.outcome, EXECUTION_OUTCOMES.MOVE_FAILED);
  assert.equal(ex.getState().unverifiedLatch, null);
});

test('Stage D.1: validatePromotionOptionRect validates size, aspect ratio, mapping, and window containment', () => {
  const win = [0, 0, 1280, 720];
  const map = shotMap(win, 1280, 720, 'pixels');
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 50, h: 50 }, boundsSpace: 'screen_points', windowBounds: win }).ok, true);
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 8, h: 8 }, boundsSpace: 'screen_points' }).code, 'invalid_promotion_size');
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 300, h: 300 }, boundsSpace: 'screen_points' }).code, 'invalid_promotion_size');
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 120, h: 40 }, boundsSpace: 'screen_points' }).code, 'invalid_promotion_aspect');
  assert.equal(validatePromotionOptionRect({ rect: { x: 1250, y: 120, w: 60, h: 60 }, boundsSpace: 'screen_points', windowBounds: win }).code, 'promotion_outside_window');
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 50, h: 50 }, boundsSpace: 'norm1000', shotMap: null }).code, 'missing_shot_map');
  assert.equal(validatePromotionOptionRect({ rect: { x: 300, y: 120, w: 50, h: 50 }, boundsSpace: 'image_pixels', shotMap: map, windowBounds: win }).ok, true);
});

test('Stage D.1: tools.mjs default chessExecutor enforces trusted captures and exposes chess_recover_move', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-staged1-'));
  const fakeHands = path.join(tmpDir, 'fake-hands.mjs');
  await fs.writeFile(fakeHands, `
const args = process.argv.slice(2);
if (args[0] === 'front') console.log(JSON.stringify({ app: 'Chrome', title: 'Chess.com - Play Bot', url: 'https://www.chess.com/play/computer' }));
else if (args[0] === 'capture') console.log(JSON.stringify({ ok: true, file: args[1], window: { id: 1, app: 'Chrome', title: 'Chess.com', bounds: [0, 0, 1280, 720] }, pixels: [1280, 720] }));
else if (args[0] === 'act') console.log(JSON.stringify({ ok: true, window: { id: 1, app: 'Chrome', title: 'Chess.com' }, done: ['clicked'] }));
else console.log(JSON.stringify({ ok: true }));
`);
  // Minimal 1x1 JPEG bytes aren't parsed by imageBlock (only base64 encoded).
  const prevHands = process.env.JARVIS_HANDS;
  process.env.JARVIS_HANDS = fakeHands;
  try {
    const { createTools } = await import('../tools.mjs');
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
    });
    const byName = (n) => toolkit.tools.find((t) => t.name === n);
    assert.ok(byName('chess_recover_move'));
    assert.equal(toolkit.chessExecutor.getState().requireTrustedCaptures, true);

    // Failed chess_validate reconcile must NOT clear an active latch.
    const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const now = Date.now();
    toolkit.chessExecutor.recordCapturedScreenshot({ screenshotId: 'cap-seed', capturedAt: now });
    toolkit.chessExecutor.setBoardSnapshot(boardFromFen(startFen, { screenshotId: 'cap-seed', capturedAt: now }), { frameId: 'f-seed' });

    const execRes = JSON.parse(await byName('chess_execute_move').execute({
      move: 'e4',
      opponentType: 'bot',
      userAuthorizedMove: true,
      postMoveBoard: afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'model-fake', capturedAt: now }).board,
    }));
    assert.equal(execRes.outcome, EXECUTION_OUTCOMES.VERIFICATION_UNAVAILABLE);
    assert.equal(execRes.code, 'untrusted_screenshot');
    assert.ok(toolkit.chessExecutor.getState().unverifiedLatch);

    // Failed reconcile keeps latch active.
    await byName('chess_validate').execute({
      action: 'reconcile',
      pass1: { orientation: 'white', screenshotId: 'bad', capturedAt: now },
      pass2: boardFromFen(startFen, { screenshotId: 'bad', capturedAt: now }),
      pass3: { squares: { e2: null } },
    });
    assert.ok(toolkit.chessExecutor.getState().unverifiedLatch);

    // chess_recover_move rejects untrusted IDs and keeps latch active.
    const badRec = JSON.parse(await byName('chess_recover_move').execute({
      board: afterMoveBoard(startFen, { from: 'e2', to: 'e4' }, { screenshotId: 'model-fake-2', capturedAt: now + 100 }).board,
    }));
    assert.equal(badRec.recovered, false);
    assert.equal(badRec.code, 'untrusted_screenshot');
    assert.ok(toolkit.chessExecutor.getState().unverifiedLatch);
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS;
    else process.env.JARVIS_HANDS = prevHands;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
