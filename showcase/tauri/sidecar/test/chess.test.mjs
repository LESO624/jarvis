// Zero-dependency chess board geometry, move verification state machine, and unverified click_at warning.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_MOVE_RETRIES,
  MOVE_STATES,
  VERIFICATION_UNAVAILABLE_MESSAGE,
  canInteractWithGame,
  createMoveTracker,
  moveClickPlan,
  parseSquare,
  squareCenter,
  squareRect,
  validateBoardBounds,
} from '../chess.mjs';

// 1. Square parsing and board-bounds validation
assert.deepEqual(parseSquare('e2'), { square: 'e2', file: 4, rank: 1 });
assert.deepEqual(parseSquare('H8'), { square: 'h8', file: 7, rank: 7 });
assert.equal(parseSquare('i2'), null);
assert.equal(parseSquare('e9'), null);
assert.equal(parseSquare(''), null);

assert.equal(validateBoardBounds({ x: 100, y: 50, w: 640, h: 640 }).ok, true);
assert.equal(validateBoardBounds([100, 50, 640, 640]).ok, true);
assert.equal(validateBoardBounds({ x: 0, y: 0, w: 0, h: 640 }).ok, false);
assert.equal(validateBoardBounds({ x: 0, y: 0, w: 800, h: 400 }).ok, false);
assert.equal(validateBoardBounds({ x: NaN, y: 0, w: 400, h: 400 }).ok, false);

// 2. Dynamic board geometry — White and Black orientations
const bounds = { x: 100, y: 80, w: 640, h: 640 }; // 80x80 per square
assert.deepEqual(squareRect(bounds, 'a8', 'white'), { x: 100, y: 80, w: 80, h: 80 });
assert.deepEqual(squareRect(bounds, 'h1', 'white'), { x: 660, y: 640, w: 80, h: 80 });
assert.deepEqual(squareCenter(bounds, 'e2', 'white'), { x: 460, y: 600 });
assert.deepEqual(squareCenter(bounds, 'e4', 'white'), { x: 460, y: 440 });

assert.deepEqual(squareRect(bounds, 'h1', 'black'), { x: 100, y: 80, w: 80, h: 80 });
assert.deepEqual(squareRect(bounds, 'a8', 'black'), { x: 660, y: 640, w: 80, h: 80 });
assert.deepEqual(squareCenter(bounds, 'e7', 'black'), { x: 380, y: 600 });
assert.deepEqual(squareCenter(bounds, 'e5', 'black'), { x: 380, y: 440 });

const plan = moveClickPlan(bounds, 'e2', 'e4', 'white');
assert.deepEqual(plan.steps, [
  { do: 'click_at', x: 460, y: 600 },
  { do: 'click_at', x: 460, y: 440 },
]);
assert.throws(() => moveClickPlan(bounds, 'e2', 'e2', 'white'), /both "e2"/);
assert.throws(() => squareRect(bounds, 'e2', 'sideways'), /Invalid board orientation/);
assert.throws(() => squareRect({ x: 0, y: 0, w: 900, h: 300 }, 'e2', 'white'), /not square/);

// 3. Bot-only & explicit authorization guards
assert.equal(canInteractWithGame({ opponentType: 'bot', userAuthorizedMove: true }).allowed, true);
assert.equal(canInteractWithGame({ opponentType: 'human', userAuthorizedMove: true }).allowed, false);
assert.equal(canInteractWithGame({ opponentType: 'unknown', userAuthorizedMove: true }).allowed, false);
assert.equal(canInteractWithGame({ opponentType: 'bot', userAuthorizedMove: false }).allowed, false);

// 4. Move verification state machine — happy path
{
  const m = createMoveTracker({ from: 'e2', to: 'e4' });
  assert.equal(m.state, MOVE_STATES.MOVE_REQUESTED);
  assert.equal(m.confirmedSuccess, false);

  m.validatePosition({ ok: true, opponentType: 'bot', userAuthorizedMove: true });
  assert.equal(m.state, MOVE_STATES.POSITION_VALIDATED);
  assert.equal(m.confirmedSuccess, false);

  m.recordAttempt();
  assert.equal(m.state, MOVE_STATES.MOVE_ATTEMPTED);
  assert.equal(m.attempts, 1);
  assert.equal(m.confirmedSuccess, false);

  const done = m.verifyResult({
    sourceCleared: true,
    destinationOccupied: true,
    moveListUpdated: true,
    turnUpdated: true,
  });
  assert.equal(done.state, MOVE_STATES.MOVE_VERIFIED);
  assert.equal(done.confirmedSuccess, true);
  assert.match(done.message, /confirmed on the Chess\.com board/);
}

// 5. Partial verification never produces confirmedSuccess
{
  const m = createMoveTracker({ from: 'e2', to: 'e4' });
  m.validatePosition({ ok: true, opponentType: 'bot', userAuthorizedMove: true });
  m.recordAttempt();
  const failed = m.verifyResult({
    sourceCleared: true,
    destinationOccupied: true,
    moveListUpdated: false,
    turnUpdated: false,
  });
  assert.equal(failed.state, MOVE_STATES.MOVE_FAILED);
  assert.equal(failed.confirmedSuccess, false);
  assert.equal(failed.canRetry, true);
  assert.match(failed.reason, /move history not updated/);
  assert.match(failed.reason, /turn indicator not updated/);

  // One bounded retry allowed (total attempts = 1 + MAX_MOVE_RETRIES = 2)
  assert.equal(MAX_MOVE_RETRIES, 1);
  m.recordAttempt();
  assert.equal(m.attempts, 2);
  const failedAgain = m.verifyResult({
    sourceCleared: false,
    destinationOccupied: false,
    moveListUpdated: false,
    turnUpdated: false,
  });
  assert.equal(failedAgain.state, MOVE_STATES.MOVE_FAILED);
  assert.equal(failedAgain.canRetry, false);
  assert.throws(() => m.recordAttempt(), /Cannot attempt move/);
}

// 6. VERIFICATION_UNAVAILABLE produces exact required wording
{
  const m = createMoveTracker({ from: 'e2', to: 'e4' });
  m.validatePosition({ ok: true, opponentType: 'bot', userAuthorizedMove: true });
  m.recordAttempt();
  const snap = m.verifyResult({ status: 'unavailable', reason: 'screenshot failed' });
  assert.equal(snap.state, MOVE_STATES.VERIFICATION_UNAVAILABLE);
  assert.equal(snap.confirmedSuccess, false);
  assert.equal(snap.message, VERIFICATION_UNAVAILABLE_MESSAGE);
  assert.equal(m.userMessage(), 'I attempted the move, but I cannot verify that Chess.com accepted it.');
  assert.throws(() => m.recordAttempt(), /Cannot attempt move/);
}

// 7. Human game or unauthorized move fails at validation and cannot attempt
{
  const m = createMoveTracker({ from: 'e2', to: 'e4' });
  const snap = m.validatePosition({ ok: true, opponentType: 'human', userAuthorizedMove: true });
  assert.equal(snap.state, MOVE_STATES.MOVE_FAILED);
  assert.equal(snap.confirmedSuccess, false);
  assert.match(snap.reason, /human-vs-human/);
  assert.throws(() => m.recordAttempt(), /Cannot attempt move/);
}

// 8. tools.mjs act_in_app marks raw click_at explicitly unverified (shared fake helper kept alive for Test 14)
const sharedHandsDir = ['darwin', 'win32'].includes(process.platform)
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-chess-tools-test-'))
  : null;
const prevHandsEnv = process.env.JARVIS_HANDS;
if (sharedHandsDir) {
  const fake = path.join(sharedHandsDir, 'hands.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs'; const a = process.argv.slice(2);
const win = { id: 42, app: 'Google Chrome', title: 'Chess.com', bounds: [0, 0, 1536, 864] };
if (a[0] === 'capture') { fs.writeFileSync(a[1], 'raw-shot'); console.log(JSON.stringify({ ok: true, file: a[1], window: win, pixels: [1568, 882] })); }
else if (a[0] === 'locate') console.log(JSON.stringify({ ok: true, window: win }));
else if (a[0] === 'act') { const p = JSON.parse(a[1]); console.log(JSON.stringify({ ok: true, done: p.steps.map((s) => 'clicked at ' + Math.round(s.x) + ',' + Math.round(s.y)), window: win, controls: [], texts: [] })); }
else console.log(JSON.stringify({ ok: true, window: win }));
`);
  process.env.JARVIS_HANDS = fake;
}
try {
  if (sharedHandsDir) {
    const { createTools } = await import('../tools.mjs');
    const noop = async () => {};
    const { tools } = createTools({ allowActions: () => true, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' });
    const tool = (n) => tools.find((t) => t.name === n);
    await tool('take_screenshot').execute({ target: 'window:42' }, { toolCallId: 'c1' });
    const res = await tool('act_in_app').execute({
      target: 'window:42',
      steps: [{ do: 'click_at', x: 784, y: 600 }, { do: 'click_at', x: 784, y: 440 }],
    }, { toolCallId: 'c2' });
    assert.match(res, /Unverified click_at action/);
    assert.match(res, /does NOT confirm the move or click succeeded/);
    assert.match(res, /I attempted the move, but I cannot verify that Chess\.com accepted it\./);
  }

// ---------- Phase 1.5 tests: 64-square perception, 3-pass reconcile, FEN, chess.js legality, crop, lane, framing ----------
{
  const {
    ALL_SQUARES,
    buildCropArgs,
    createBoardSnapshot,
    cropBoardRegion,
    defaultRunFfmpeg,
    describeBoard,
    evaluateBoardConfidence,
    isBoardStale,
    reconcileBoardPasses,
    reconstructFen,
    scaleBoundsToPixels,
    syncBoardPosition,
    validateMove,
  } = await import('../chess-board.mjs');
  const { EventEmitter } = await import('node:events');
  const { Writable } = await import('node:stream');
  const { DESKTOP_CROP_TAG, DESKTOP_SCREENSHOT_TAG, createDesktopLane, createTools } = await import('../tools.mjs');

  const highConf = {
    bounds: 0.96,
    orientation: 0.98,
    pieceClassification: 0.93,
    pieceColor: 0.95,
    occupancy: 0.96,
    sideToMove: 0.94,
  };

  function emptySquares() {
    const sq = {};
    for (const k of ALL_SQUARES) sq[k] = null;
    return sq;
  }

  function startingSquares() {
    const sq = emptySquares();
    const back = ['R', 'N', 'B', 'Q', 'K', 'B', 'N', 'R'];
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].forEach((f, i) => {
      sq[`${f}1`] = `w${back[i]}`;
      sq[`${f}2`] = 'wP';
      sq[`${f}7`] = 'bP';
      sq[`${f}8`] = `b${back[i]}`;
    });
    return sq;
  }

  const now = 1_700_000_000_000;

  // Test 1: Full 64-square reconstruction & incomplete-map rejection
  const incomplete = startingSquares();
  delete incomplete.c3;
  assert.throws(() => createBoardSnapshot({ squares: incomplete, orientation: 'white', sideToMove: 'w' }), /missing 1 square\(s\) \(c3\)/);

  const startBoard = createBoardSnapshot({
    squares: startingSquares(),
    orientation: 'white',
    bounds: { x: 100, y: 80, w: 640, h: 640 },
    sideToMove: 'w',
    confidence: highConf,
    screenshotId: 'shot-1',
    capturedAt: now,
  });
  assert.equal(Object.keys(startBoard.squares).length, 64);
  assert.match(describeBoard(startBoard), /a1: White rook/);
  assert.match(describeBoard(startBoard), /c3: empty/);

  // Test 2: White & Black orientation preserved cleanly
  const blackBoard = createBoardSnapshot({
    squares: startingSquares(),
    orientation: 'black',
    bounds: { x: 100, y: 80, w: 640, h: 640 },
    sideToMove: 'w',
    confidence: highConf,
    screenshotId: 'shot-b1',
    capturedAt: now,
  });
  assert.equal(blackBoard.orientation, 'black');
  assert.equal(squareCenter(blackBoard.bounds, 'e2', blackBoard.orientation).y, 200);

  // Test 3 & 4: Knight occupying c3 blocks c2 -> c4
  const c3Sq = startingSquares();
  c3Sq.b1 = null;
  c3Sq.c3 = 'wN';
  const c3Board = createBoardSnapshot({
    squares: c3Sq,
    orientation: 'white',
    bounds: { x: 100, y: 80, w: 640, h: 640 },
    sideToMove: 'w',
    moveHistory: ['Nc3', 'e5'],
    confidence: highConf,
    screenshotId: 'shot-c3',
    capturedAt: now,
  });
  assert.equal(c3Board.squares.c3.piece, 'wN');
  assert.match(describeBoard(c3Board), /c3: White knight/);

  const blocked = validateMove(c3Board, 'c2', 'c4', { now, currentScreenshotId: 'shot-c3' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'blocked_intermediate');
  assert.equal(blocked.blockerSquare, 'c3');
  assert.equal(blocked.blockerPiece, 'wN');
  assert.match(blocked.reason, /White knight occupies intermediate square c3/);

  // Single-step c2 -> c3 is also blocked by the friendly knight
  const blockedSingle = validateMove(c3Board, 'c2', 'c3', { now, currentScreenshotId: 'shot-c3' });
  assert.equal(blockedSingle.ok, false);
  assert.equal(blockedSingle.code, 'friendly_capture');

  // Test 5 & 6: Incorrect piece recognition / disagreement across 3 passes & ambiguous square handling
  const p2Disagree = startingSquares();
  p2Disagree.c3 = 'wB'; // misread knight as bishop
  const p3Disagree = { c3: 'wN' };
  const recBad = reconcileBoardPasses(
    { bounds: { x: 100, y: 80, w: 640, h: 640 }, orientation: 'white', confidence: { bounds: 0.95, orientation: 0.98 }, screenshotId: 'shot-2', capturedAt: now },
    { squares: p2Disagree, sideToMove: 'w', confidence: { pieceClassification: 0.9, pieceColor: 0.95, occupancy: 0.95, sideToMove: 0.92 } },
    { squares: p3Disagree, sideToMove: 'w', confidence: { pieceClassification: 0.92, pieceColor: 0.95, occupancy: 0.95, sideToMove: 0.92 } },
    { now, currentScreenshotId: 'shot-2' },
  );
  assert.equal(recBad.ok, false);
  assert.equal(recBad.requiresFreshScreenshot, true);
  assert.deepEqual(recBad.ambiguousSquares, ['c3']);
  assert.equal(recBad.board.squares.c3.ambiguous, true);
  assert.equal(recBad.board.squares.c3.piece, null, 'never invents piece identity on disagreement');
  assert.equal(reconstructFen(recBad.board).placement, null);
  assert.equal(reconstructFen(recBad.board).fen, null);

  // Clean 3-pass agreement succeeds
  const recOk = reconcileBoardPasses(
    { bounds: { x: 100, y: 80, w: 640, h: 640 }, orientation: 'white', confidence: { bounds: 0.95, orientation: 0.98 }, screenshotId: 'shot-3', capturedAt: now },
    { squares: c3Sq, sideToMove: 'w', moveHistory: ['Nc3', 'e5'], confidence: { pieceClassification: 0.92, pieceColor: 0.95, occupancy: 0.95, sideToMove: 0.92 } },
    { squares: { c3: 'wN' }, sideToMove: 'w', moveHistory: ['Nc3', 'e5'], confidence: { pieceClassification: 0.94, pieceColor: 0.96, occupancy: 0.96, sideToMove: 0.94 } },
    { now, currentScreenshotId: 'shot-3' },
  );
  assert.equal(recOk.ok, true);
  assert.equal(recOk.requiresFreshScreenshot, false);
  assert.equal(recOk.moveHistoryConsistent, true);

  // Test 7: Stale screenshot detection
  assert.equal(isBoardStale(startBoard, { now: now + 20_000, maxAgeMs: 15_000 }).stale, true);
  assert.equal(isBoardStale(startBoard, { now, currentScreenshotId: 'shot-other' }).stale, true);
  const staleRes = validateMove(startBoard, 'e2', 'e4', { now: now + 20_000, maxAgeMs: 15_000 });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.code, 'low_confidence');

  // Test 8: Move-history consistency & honest unknown FEN fields
  const partialFen = reconstructFen(c3Board);
  assert.equal(partialFen.complete, false);
  assert.equal(partialFen.fen, null, 'never fabricates full FEN when fields are unknown');
  assert.deepEqual(partialFen.unknownFields, ['castling', 'enPassant', 'halfmove', 'fullmove']);
  assert.match(partialFen.partialFen, / w \? \? \? \?$/);

  const recHistoryBad = reconcileBoardPasses(
    { bounds: { x: 100, y: 80, w: 640, h: 640 }, orientation: 'white', confidence: { bounds: 0.95, orientation: 0.98 }, screenshotId: 'shot-h', capturedAt: now },
    { squares: startingSquares(), sideToMove: 'w', moveHistory: ['e4'], confidence: highConf },
    { squares: {}, sideToMove: 'w', moveHistory: ['e4'], confidence: highConf },
    { now, currentScreenshotId: 'shot-h' },
  );
  assert.equal(recHistoryBad.ok, false);
  assert.equal(recHistoryBad.moveHistoryConsistent, false);

  // Complete FEN works when all fields are supplied
  const fullBoard = createBoardSnapshot({
    squares: startingSquares(),
    orientation: 'white',
    sideToMove: 'w',
    castling: 'KQkq',
    enPassant: '-',
    halfmove: 0,
    fullmove: 1,
    confidence: highConf,
    screenshotId: 'shot-full',
    capturedAt: now,
  });
  assert.equal(reconstructFen(fullBoard).fen, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');

  // Test 9: Illegal move rejection via chess.js (pinned piece, king in check, unknown castling, unknown ep)
  const pinSq = emptySquares();
  pinSq.e1 = 'wK';
  pinSq.e2 = 'wR';
  pinSq.e8 = 'bR';
  pinSq.h8 = 'bK';
  const pinBoard = createBoardSnapshot({
    squares: pinSq,
    orientation: 'white',
    sideToMove: 'w',
    confidence: highConf,
    screenshotId: 'shot-pin',
    capturedAt: now,
  });
  const pinnedMove = validateMove(pinBoard, 'e2', 'd2', { now, currentScreenshotId: 'shot-pin' });
  assert.equal(pinnedMove.ok, false);
  assert.equal(pinnedMove.code, 'illegal_move');
  // Staying on the pin line is legal
  assert.equal(validateMove(pinBoard, 'e2', 'e5', { now, currentScreenshotId: 'shot-pin' }).ok, true);

  const checkSq = emptySquares();
  checkSq.e1 = 'wK';
  checkSq.e8 = 'bR';
  checkSq.h8 = 'bK';
  const checkBoard = createBoardSnapshot({
    squares: checkSq,
    orientation: 'white',
    sideToMove: 'w',
    confidence: highConf,
    screenshotId: 'shot-chk',
    capturedAt: now,
  });
  assert.equal(validateMove(checkBoard, 'e1', 'e2', { now, currentScreenshotId: 'shot-chk' }).ok, false);
  assert.equal(validateMove(checkBoard, 'e1', 'd1', { now, currentScreenshotId: 'shot-chk' }).ok, true);

  // Unknown castling rights refused for castling moves
  const castleSq = emptySquares();
  castleSq.e1 = 'wK';
  castleSq.h1 = 'wR';
  castleSq.e8 = 'bK';
  const castleBoard = createBoardSnapshot({
    squares: castleSq,
    orientation: 'white',
    sideToMove: 'w',
    confidence: highConf,
    screenshotId: 'shot-castle',
    capturedAt: now,
  });
  const castleTry = validateMove(castleBoard, 'e1', 'g1', { now, currentScreenshotId: 'shot-castle' });
  assert.equal(castleTry.ok, false);
  assert.equal(castleTry.code, 'unknown_castling');

  // Bot-only authorization check inside validateMove
  const humanBlocked = validateMove(startBoard, 'e2', 'e4', {
    now,
    currentScreenshotId: 'shot-1',
    requireAuthorization: true,
    opponentType: 'human',
    userAuthorizedMove: true,
  });
  assert.equal(humanBlocked.ok, false);
  assert.equal(humanBlocked.code, 'unauthorized');

  // Test 10: Confidence threshold gate blocks both recommend & interact
  const lowConfBoard = createBoardSnapshot({
    squares: startingSquares(),
    orientation: 'white',
    sideToMove: 'w',
    confidence: { ...highConf, pieceClassification: 0.5 },
    screenshotId: 'shot-low',
    capturedAt: now,
  });
  const gate = evaluateBoardConfidence(lowConfBoard, undefined, { now, currentScreenshotId: 'shot-low' });
  assert.equal(gate.ok, false);
  assert.equal(gate.canRecommend, false);
  assert.equal(gate.canInteract, false);
  assert.equal(validateMove(lowConfBoard, 'e2', 'e4', { now, currentScreenshotId: 'shot-low' }).ok, false);

  // Test 11: Full-board post-move syncBoardPosition
  const afterE4Sq = startingSquares();
  afterE4Sq.e2 = null;
  afterE4Sq.e4 = 'wP';
  const afterE4Board = createBoardSnapshot({
    squares: afterE4Sq,
    orientation: 'white',
    sideToMove: 'b',
    moveHistory: ['e4'],
    confidence: highConf,
    screenshotId: 'shot-2',
    capturedAt: now + 500,
  });
  const syncOk = syncBoardPosition(startBoard, afterE4Board, { from: 'e2', to: 'e4' }, { now: now + 500, currentScreenshotId: 'shot-2' });
  assert.equal(syncOk.ok, true);
  assert.equal(syncOk.status, 'verified');

  // Unchanged board fails verification
  const unchangedBoard = createBoardSnapshot({
    squares: startingSquares(),
    orientation: 'white',
    sideToMove: 'w',
    moveHistory: [],
    confidence: highConf,
    screenshotId: 'shot-2-unchanged',
    capturedAt: now + 500,
  });
  const syncBad = syncBoardPosition(startBoard, unchangedBoard, { from: 'e2', to: 'e4' }, { now: now + 500, currentScreenshotId: 'shot-2-unchanged' });
  assert.equal(syncBad.ok, false);
  assert.equal(syncBad.status, 'mismatch');
  assert.ok(syncBad.mismatchedSquares.some((m) => m.square === 'e2'));
  assert.ok(syncBad.mismatchedSquares.some((m) => m.square === 'e4'));

  // Same screenshotId refused as unavailable
  const sameShotSync = syncBoardPosition(startBoard, startBoard, { from: 'e2', to: 'e4' }, { now, currentScreenshotId: 'shot-1' });
  assert.equal(sameShotSync.ok, false);
  assert.equal(sameShotSync.status, 'unavailable');

  // Test 12: FFmpeg crop argument building & mocked in-memory execution
  const built = buildCropArgs({
    imageWidth: 1568,
    imageHeight: 882,
    bounds: { x: 200, y: 100, w: 640, h: 640 },
    square: 'c3',
    orientation: 'white',
    outputSize: 256,
  });
  assert.equal(built.crop.w, 80);
  assert.equal(built.crop.h, 80);
  assert.ok(built.args.includes('pipe:0') && built.args.includes('pipe:1'));
  let seenArgs = null;
  const cropRes = await cropBoardRegion({
    imageBuffer: Buffer.from('fake-jpeg'),
    imageWidth: 1568,
    imageHeight: 882,
    bounds: { x: 200, y: 100, w: 640, h: 640 },
    square: 'c3',
    orientation: 'white',
    outputSize: 256,
    runCrop: async (args, buf) => {
      seenArgs = args;
      assert.equal(buf.toString(), 'fake-jpeg');
      return Buffer.from('cropped-jpeg');
    },
  });
  assert.equal(cropRes.ok, true);
  assert.equal(cropRes.square, 'c3');
  assert.equal(Buffer.from(cropRes.data, 'base64').toString(), 'cropped-jpeg');
  assert.ok(seenArgs.some((a) => a.startsWith('crop=80:80:')));

  // Test 13: DesktopLane FIFO serialization and abort/release cleanup
  const lane = createDesktopLane();
  const order = [];
  const h1 = await lane.acquire('first');
  order.push('h1-start');
  const p2 = lane.acquire('second').then((h) => { order.push('h2-start'); return h; });
  const ac3 = new AbortController();
  const p3 = lane.acquire('third', ac3.signal).catch(() => 'cancelled');
  assert.equal(lane.pending, 2);
  ac3.abort();
  assert.equal(await p3, 'cancelled');
  assert.equal(lane.pending, 1);
  h1.release();
  const h2 = await p2;
  assert.deepEqual(order, ['h1-start', 'h2-start']);
  h2.release();
  assert.equal(lane.holder, null);

  // Test 14: tools.mjs wires untrusted DESKTOP_SCREENSHOT tag, chess_validate, and chess_crop_board without overwriting lastShot
  if (sharedHandsDir) {
    const noop = async () => {};
    const { tools } = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => false,
      openUrl: noop,
      onCommitments: noop,
      showList: noop,
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
      cropRunner: async () => Buffer.from('zoomed-c3'),
    });
    const tool = (n) => tools.find((t) => t.name === n);
    const shot = await tool('take_screenshot').execute({ target: 'window:42' }, { toolCallId: 's1' });
    assert.ok(shot.content[0].text.includes(DESKTOP_SCREENSHOT_TAG));

    const crop = await tool('chess_crop_board').execute({
      target: 'window:42',
      bounds: { x: 200, y: 100, w: 640, h: 640 },
      square: 'c3',
      orientation: 'white',
    }, { toolCallId: 'z1' });
    assert.ok(crop.content[0].text.includes(DESKTOP_CROP_TAG));
    assert.equal(Buffer.from(crop.content[1].data, 'base64').toString(), 'zoomed-c3');

    // Confirm chess_crop_board did not break lastShot usage for click_at on the preceding take_screenshot
    const clickAfterCrop = await tool('act_in_app').execute({
      target: 'window:42',
      steps: [{ do: 'click_at', x: 784, y: 600 }],
    }, { toolCallId: 'c3' });
    assert.match(clickAfterCrop, /Unverified click_at action/);

    const vOut = JSON.parse(await tool('chess_validate').execute({
      action: 'validate_move',
      board: {
        squares: c3Sq,
        orientation: 'white',
        sideToMove: 'w',
        confidence: highConf,
        screenshotId: 'shot-c3',
        capturedAt: Date.now(),
      },
      from: 'c2',
      to: 'c4',
    }, { toolCallId: 'v1' }));
    assert.equal(vOut.ok, false);
    assert.equal(vOut.code, 'blocked_intermediate');
    assert.equal(vOut.blockerSquare, 'c3');

    // ---------- Phase 1.5.1 hardening regression tests ----------

    // 15. validateMove never leaks fallback FEN values as confirmed fenBefore/fenAfter
    const partialMove = validateMove(c3Board, 'd2', 'd4', { now, currentScreenshotId: 'shot-c3' });
    assert.equal(partialMove.ok, true);
    assert.equal(partialMove.fenComplete, false);
    assert.equal(partialMove.fenBefore, null);
    assert.equal(partialMove.fenAfter, null);
    assert.match(partialMove.partialFenBefore, / w \? \? \? \?$/);
    assert.match(partialMove.partialFenAfter, / b \? \? \? \?$/);
    assert.ok(partialMove.expectedPlacement.includes('3P4'));

    const fullMove = validateMove(fullBoard, 'e2', 'e4', { now, currentScreenshotId: 'shot-full' });
    assert.equal(fullMove.ok, true);
    assert.equal(fullMove.fenComplete, true);
    assert.equal(fullMove.fenBefore, 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    assert.match(fullMove.fenAfter, /^rnbqkbnr\/pppppppp\/8\/8\/4P3\/8\/PPPP1PPP\/RNBQKBNR b KQkq /);

    // 16. Missing board bounds allows read-only analysis (canRecommend: true) but blocks interaction (canInteract: false)
    const noBoundsBoard = createBoardSnapshot({
      squares: startingSquares(),
      orientation: 'white',
      bounds: null,
      sideToMove: 'w',
      confidence: highConf,
      screenshotId: 'shot-nobounds',
      capturedAt: now,
    });
    const noBoundsGate = evaluateBoardConfidence(noBoundsBoard, undefined, { now, currentScreenshotId: 'shot-nobounds' });
    assert.equal(noBoundsGate.ok, true);
    assert.equal(noBoundsGate.canRecommend, true);
    assert.equal(noBoundsGate.canInteract, false);
    assert.equal(validateMove(noBoundsBoard, 'e2', 'e4', { now, currentScreenshotId: 'shot-nobounds' }).ok, true);
    const noBoundsInteract = validateMove(noBoundsBoard, 'e2', 'e4', {
      now,
      currentScreenshotId: 'shot-nobounds',
      requireAuthorization: true,
      opponentType: 'bot',
      userAuthorizedMove: true,
    });
    assert.equal(noBoundsInteract.ok, false);
    assert.equal(noBoundsInteract.code, 'missing_bounds');
    assert.equal(validateMove(noBoundsBoard, 'e2', 'e4', { now, currentScreenshotId: 'shot-nobounds', requireBounds: true }).code, 'missing_bounds');

    // 17. syncBoardPosition requires non-empty moveHistory unless requireMoveHistory: false
    const noHistAfterE4 = createBoardSnapshot({
      squares: afterE4Sq,
      orientation: 'white',
      sideToMove: 'b',
      moveHistory: [],
      confidence: highConf,
      screenshotId: 'shot-nohist',
      capturedAt: now + 500,
    });
    const syncNoHist = syncBoardPosition(startBoard, noHistAfterE4, { from: 'e2', to: 'e4' }, { now: now + 500, currentScreenshotId: 'shot-nohist' });
    assert.equal(syncNoHist.ok, false);
    assert.equal(syncNoHist.status, 'unavailable');
    assert.equal(syncNoHist.moveHistoryMatched, false);
    const syncSkipHist = syncBoardPosition(startBoard, noHistAfterE4, { from: 'e2', to: 'e4' }, {
      now: now + 500,
      currentScreenshotId: 'shot-nohist',
      requireMoveHistory: false,
    });
    assert.equal(syncSkipHist.ok, true);
    assert.equal(syncSkipHist.status, 'verified');

    // 18. reconcileBoardPasses rejects differing pass3.screenshotId
    const diffShotRec = reconcileBoardPasses(
      { bounds: { x: 100, y: 80, w: 640, h: 640 }, orientation: 'white', confidence: highConf, screenshotId: 'shot-A', capturedAt: now },
      { squares: startingSquares(), sideToMove: 'w', confidence: highConf },
      { squares: {}, sideToMove: 'w', screenshotId: 'shot-B', confidence: highConf },
      { now, currentScreenshotId: 'shot-A' },
    );
    assert.equal(diffShotRec.ok, false);
    assert.equal(diffShotRec.requiresFreshScreenshot, true);
    assert.ok(diffShotRec.disagreements.some((d) => d.field === 'screenshotId'));

    // 19. Promotion, en passant (unknown refused & known legal), castling with known rights, checkmate, stalemate
    const promoSq = emptySquares();
    promoSq.a7 = 'wP';
    promoSq.e1 = 'wK';
    promoSq.h8 = 'bK';
    const promoBoard = createBoardSnapshot({ squares: promoSq, orientation: 'white', sideToMove: 'w', confidence: highConf, screenshotId: 'shot-promo', capturedAt: now });
    assert.equal(validateMove(promoBoard, 'a7', 'a8', { now, currentScreenshotId: 'shot-promo' }).ok, false, 'promotion piece required');
    const promoOk = validateMove(promoBoard, 'a7', 'a8', { now, currentScreenshotId: 'shot-promo', promotion: 'q' });
    assert.equal(promoOk.ok, true);
    assert.equal(promoOk.promotion, 'q');
    assert.equal(promoOk.expectedSquares.a8, 'wQ');

    const epSq = emptySquares();
    epSq.e5 = 'wP';
    epSq.d5 = 'bP';
    epSq.e1 = 'wK';
    epSq.h8 = 'bK';
    const epUnknown = createBoardSnapshot({ squares: epSq, orientation: 'white', sideToMove: 'w', enPassant: null, confidence: highConf, screenshotId: 'shot-ep1', capturedAt: now });
    assert.equal(validateMove(epUnknown, 'e5', 'd6', { now, currentScreenshotId: 'shot-ep1' }).code, 'unknown_en_passant');
    const epKnown = createBoardSnapshot({ squares: epSq, orientation: 'white', sideToMove: 'w', enPassant: 'd6', castling: '-', halfmove: 0, fullmove: 10, confidence: highConf, screenshotId: 'shot-ep2', capturedAt: now });
    const epOk = validateMove(epKnown, 'e5', 'd6', { now, currentScreenshotId: 'shot-ep2' });
    assert.equal(epOk.ok, true);
    assert.equal(epOk.expectedSquares.d5, null, 'captured pawn removed on en passant');
    assert.equal(epOk.expectedSquares.d6, 'wP');

    const knownCastleBoard = createBoardSnapshot({ squares: castleSq, orientation: 'white', sideToMove: 'w', castling: 'K', enPassant: '-', halfmove: 0, fullmove: 1, confidence: highConf, screenshotId: 'shot-ck', capturedAt: now });
    const castleOk = validateMove(knownCastleBoard, 'e1', 'g1', { now, currentScreenshotId: 'shot-ck' });
    assert.equal(castleOk.ok, true);
    assert.equal(castleOk.san, 'O-O');
    assert.equal(castleOk.expectedSquares.g1, 'wK');
    assert.equal(castleOk.expectedSquares.f1, 'wR');

    // Checkmate (Fool's Mate: Qh4#)
    const mateSq = startingSquares();
    mateSq.f2 = null; mateSq.f3 = 'wP';
    mateSq.g2 = null; mateSq.g4 = 'wP';
    mateSq.e7 = null; mateSq.e5 = 'bP';
    const mateBoard = createBoardSnapshot({ squares: mateSq, orientation: 'white', sideToMove: 'b', castling: 'KQkq', enPassant: '-', halfmove: 0, fullmove: 2, confidence: highConf, screenshotId: 'shot-mate', capturedAt: now });
    const mateMove = validateMove(mateBoard, 'd8', 'h4', { now, currentScreenshotId: 'shot-mate' });
    assert.equal(mateMove.ok, true);
    assert.equal(mateMove.isCheckmate, true);

    // Stalemate (Kf7 + Qa6 -> Qg6 leaves Kh8 unattacked with g8, g7, h7 all covered)
    const staleMateSq = emptySquares();
    staleMateSq.f7 = 'wK'; staleMateSq.a6 = 'wQ'; staleMateSq.h8 = 'bK';
    const staleMateBoard = createBoardSnapshot({ squares: staleMateSq, orientation: 'white', sideToMove: 'w', castling: '-', enPassant: '-', halfmove: 0, fullmove: 50, confidence: highConf, screenshotId: 'shot-sm', capturedAt: now });
    const smMove = validateMove(staleMateBoard, 'a6', 'g6', { now, currentScreenshotId: 'shot-sm' });
    assert.equal(smMove.ok, true);
    assert.equal(smMove.isStalemate, true);

    // 20. scaleBoundsToPixels handles both pixels and norm1000
    assert.deepEqual(scaleBoundsToPixels({ x: 200, y: 100, w: 640, h: 640 }, 1568, 882, 'pixels'), { x: 200, y: 100, w: 640, h: 640 });
    assert.deepEqual(scaleBoundsToPixels({ x: 250, y: 100, w: 400, h: 500 }, 1000, 800, 'norm1000'), { x: 250, y: 80, w: 400, h: 400 });

    // 21. Controlled defaultRunFfmpeg tests (success, non-zero exit, empty output, stdout cap, stderr cap, timeout, abort)
    const makeFakeChild = (behavior) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.kill = () => { child.killed = true; };
      child.stdin = new Writable({
        write(_chunk, _enc, cb) { cb(); },
        final(cb) { cb(); setImmediate(() => behavior(child)); },
      });
      return child;
    };

    const ffOk = await defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), { spawnFn: () => makeFakeChild((c) => { c.stdout.emit('data', Buffer.from('jpg-ok')); c.emit('close', 0); }) });
    assert.equal(ffOk.toString(), 'jpg-ok');

    await assert.rejects(
      () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), { spawnFn: () => makeFakeChild((c) => { c.stderr.emit('data', Buffer.from('bad frame')); c.emit('close', 1); }) }),
      /exit 1.*bad frame/,
    );
    await assert.rejects(
      () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), { spawnFn: () => makeFakeChild((c) => { c.emit('close', 0); }) }),
      /empty output/,
    );
    {
      let killed = false;
      await assert.rejects(
        () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), {
          maxStdoutBytes: 8,
          spawnFn: () => makeFakeChild((c) => { c.stdout.emit('data', Buffer.alloc(16)); killed = c.killed; }),
        }),
        /stdout exceeded 8 bytes/,
      );
      assert.equal(killed, true);
    }
    {
      let killed = false;
      await assert.rejects(
        () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), {
          maxStderrBytes: 6,
          spawnFn: () => makeFakeChild((c) => { c.stderr.emit('data', Buffer.alloc(12)); killed = c.killed; }),
        }),
        /stderr exceeded 6 bytes/,
      );
      assert.equal(killed, true);
    }
    {
      let ref = null;
      await assert.rejects(
        () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), {
          timeoutMs: 25,
          spawnFn: () => { ref = makeFakeChild(() => {}); return ref; },
        }),
        /timed out/,
      );
      assert.equal(ref.killed, true);
    }
    {
      const ac = new AbortController();
      ac.abort();
      let spawned = false;
      await assert.rejects(
        () => defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), { signal: ac.signal, spawnFn: () => { spawned = true; return makeFakeChild(() => {}); } }),
        /aborted before start/,
      );
      assert.equal(spawned, false);
    }
    {
      const ac = new AbortController();
      let killed = false;
      const p = defaultRunFfmpeg(['-i', 'pipe:0'], Buffer.from('in'), {
        signal: ac.signal,
        spawnFn: () => makeFakeChild((c) => { ac.abort(); killed = c.killed; }),
      });
      await assert.rejects(() => p, /aborted/);
      assert.equal(killed, true);
    }

    // 22. End-to-end tool tests: chess_validate reconcile / reconstruct_fen / sync, norm1000 crop scaling, temp cleanup on error
    const recToolOut = JSON.parse(await tool('chess_validate').execute({
      action: 'reconcile',
      pass1: { bounds: { x: 100, y: 80, w: 640, h: 640 }, orientation: 'white', confidence: highConf, screenshotId: 't-shot-1', capturedAt: Date.now() },
      pass2: { squares: c3Sq, sideToMove: 'w', moveHistory: ['Nc3', 'e5'], confidence: highConf },
      pass3: { squares: { c3: 'wN' }, sideToMove: 'w', moveHistory: ['Nc3', 'e5'], confidence: highConf },
      currentScreenshotId: 't-shot-1',
    }, { toolCallId: 'v-rec' }));
    assert.equal(recToolOut.ok, true);
    assert.equal(recToolOut.fen.complete, false);

    const fenToolOut = JSON.parse(await tool('chess_validate').execute({
      action: 'reconstruct_fen',
      board: { squares: c3Sq, orientation: 'white', sideToMove: 'w', confidence: highConf },
    }, { toolCallId: 'v-fen' }));
    assert.equal(fenToolOut.fen, null);
    assert.deepEqual(fenToolOut.unknownFields, ['castling', 'enPassant', 'halfmove', 'fullmove']);

    const syncToolNoHist = JSON.parse(await tool('chess_validate').execute({
      action: 'sync',
      prevBoard: { squares: startingSquares(), orientation: 'white', sideToMove: 'w', confidence: highConf, screenshotId: 'sync-1', capturedAt: Date.now() },
      nextBoard: { squares: afterE4Sq, orientation: 'white', sideToMove: 'b', moveHistory: [], confidence: highConf, screenshotId: 'sync-2', capturedAt: Date.now() },
      from: 'e2',
      to: 'e4',
      currentScreenshotId: 'sync-2',
    }, { toolCallId: 'v-sync-1' }));
    assert.equal(syncToolNoHist.ok, false);
    assert.equal(syncToolNoHist.status, 'unavailable');

    const syncToolSkip = JSON.parse(await tool('chess_validate').execute({
      action: 'sync',
      prevBoard: { squares: startingSquares(), orientation: 'white', sideToMove: 'w', confidence: highConf, screenshotId: 'sync-1', capturedAt: Date.now() },
      nextBoard: { squares: afterE4Sq, orientation: 'white', sideToMove: 'b', moveHistory: [], confidence: highConf, screenshotId: 'sync-2', capturedAt: Date.now() },
      from: 'e2',
      to: 'e4',
      requireMoveHistory: false,
      currentScreenshotId: 'sync-2',
    }, { toolCallId: 'v-sync-2' }));
    assert.equal(syncToolSkip.ok, true);
    assert.equal(syncToolSkip.status, 'verified');

    // norm1000 scaling & temp cleanup in chess_crop_board
    let seenCropSignal = null;
    const normTools = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => false,
      openUrl: noop,
      onCommitments: noop,
      showList: noop,
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
      pointScale: () => 'norm1000',
      cropRunner: async (args, _buf, opts) => {
        seenCropSignal = opts?.signal ?? null;
        assert.ok(args.some((a) => a.startsWith('crop=392:392:')), `expected norm1000-scaled crop in ${args.join(' ')}`);
        return Buffer.from('scaled-crop');
      },
    });
    const cropAc = new AbortController();
    const normCrop = await normTools.tools.find((t) => t.name === 'chess_crop_board').execute({
      target: 'window:42',
      bounds: { x: 250, y: 100, w: 250, h: 444.4444 }, // 392x392 on 1568x882
      orientation: 'white',
    }, { toolCallId: 'z-norm', signal: cropAc.signal });
    assert.equal(seenCropSignal, cropAc.signal);
    assert.equal(Buffer.from(normCrop.content[1].data, 'base64').toString(), 'scaled-crop');

    // Temp cleanup on crop error
    const beforeTemps = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('sidekick-crop-')));
    const failCropTools = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => false,
      openUrl: noop,
      onCommitments: noop,
      showList: noop,
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
      cropRunner: async () => { throw new Error('boom'); },
    });
    await assert.rejects(
      () => failCropTools.tools.find((t) => t.name === 'chess_crop_board').execute({ target: 'window:42', bounds: { x: 100, y: 100, w: 400, h: 400 } }, { toolCallId: 'z-fail' }),
      /boom/,
    );
    await new Promise((r) => setTimeout(r, 30));
    const afterTemps = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('sidekick-crop-') && !beforeTemps.has(n));
    assert.deepEqual(afterTemps, [], 'no temp crop file leaked on error');

    // 23. Concurrent act_in_app calls serialize cleanly via desktopLane (end-to-end tool test)
    const seqLog = [];
    const seqTools = createTools({
      allowActions: () => true,
      ui: () => {},
      ask: async () => false,
      openUrl: noop,
      onCommitments: noop,
      showList: noop,
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Test',
    });
    const actTool = seqTools.tools.find((t) => t.name === 'act_in_app');
    const pA = actTool.execute({ target: 'window:42', steps: [{ do: 'key', key: 'a' }] }, { toolCallId: 'a1' }).then(() => seqLog.push('A'));
    const pB = actTool.execute({ target: 'window:42', steps: [{ do: 'key', key: 'b' }] }, { toolCallId: 'b1' }).then(() => seqLog.push('B'));
    await Promise.all([pA, pB]);
    assert.deepEqual(seqLog, ['A', 'B']);
  }
}
} finally {
  if (prevHandsEnv === undefined) delete process.env.JARVIS_HANDS;
  else process.env.JARVIS_HANDS = prevHandsEnv;
  if (sharedHandsDir) fs.rmSync(sharedHandsDir, { recursive: true, force: true });
}

console.log('chess tests: passed');
