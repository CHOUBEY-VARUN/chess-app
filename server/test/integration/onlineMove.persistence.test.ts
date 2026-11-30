import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import { Chess } from "chess.js";
import { Pool, type PoolClient } from "pg";
import { pool as servicePool } from "../../src/db";
import { finalizeOnlineGameTimeout } from "../../src/services/onlineGameService";
import { registerGameSocketHandlers } from "../../src/sockets/gameSocketHandler";
const { createTestPoolOptions, getVerifiedTestDatabaseUrl, verifyPoolIdentity } = require("../../scripts/testDatabaseSafety.cjs");

const connectionString: string = getVerifiedTestDatabaseUrl();
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.DATABASE_URL, connectionString);
assert.equal(process.env.NODE_OPTIONS, undefined, "test child must not inherit NODE_OPTIONS");
assert.equal(
  Object.keys(process.env).some((key) => /^PG/i.test(key)),
  false,
  "test child must not inherit PostgreSQL connection overrides",
);

const expectedSystemIdentifier = process.env.CHESS_TEST_PG_SYSTEM_ID;
assert.ok(expectedSystemIdentifier, "verified Compose PostgreSQL system identifier is required");

// Production Pool construction is lazy. Configure only this imported test
// instance before its first checkout; normal application options stay unchanged.
assert.equal(servicePool.totalCount, 0);
assert.equal(servicePool.options.connectionString, connectionString);
Object.assign(servicePool.options, createTestPoolOptions(connectionString, expectedSystemIdentifier));

const testPool = new Pool({
  ...createTestPoolOptions(connectionString, expectedSystemIdentifier),
  application_name: "chess-app-integration-observer",
});

// Record idle-connection errors so they fail the test after fixture cleanup,
// instead of an unhandled EventEmitter error terminating the process first.
const poolErrors: Error[] = [];
servicePool.on("error", (error) => poolErrors.push(error));
testPool.on("error", (error) => poolErrors.push(error));

type Fixture = {
  roomId: number;
  roomCode: string;
  whiteUserId: number;
  blackUserId: number;
  sessionId: number;
  initialRevision: number;
};

let fixture: Fixture | null = null;

async function createFixture(whiteClockMs = 60_000): Promise<Fixture> {
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const client = await testPool.connect();
  try {
    await client.query("BEGIN");
    const white = await client.query<{ id: number }>(
      "INSERT INTO users (username, password) VALUES ($1, 'test') RETURNING id",
      [`it_white_${suffix}`],
    );
    const black = await client.query<{ id: number }>(
      "INSERT INTO users (username, password) VALUES ($1, 'test') RETURNING id",
      [`it_black_${suffix}`],
    );
    const roomCode = suffix;
    const room = await client.query<{ id: number }>(
      `INSERT INTO rooms (room_code, host_user_id, opponent_user_id, status)
       VALUES ($1, $2, $3, 'active') RETURNING id`,
      [roomCode, white.rows[0].id, black.rows[0].id],
    );
    const initialRevision = 41;
    const session = await client.query<{ id: number }>(
      `INSERT INTO game_sessions (
         room_id, game_number, white_user_id, black_user_id, status, fen,
         white_remaining_ms, black_remaining_ms, time_control_ms,
         clock_started_at, state_revision
       ) VALUES ($1, 1, $2, $3, 'active', $4, $5, 60000, 60000,
                 clock_timestamp(), $6)
       RETURNING id`,
      [room.rows[0].id, white.rows[0].id, black.rows[0].id, new Chess().fen(), whiteClockMs, initialRevision],
    );
    await client.query("COMMIT");
    return {
      roomId: room.rows[0].id,
      roomCode,
      whiteUserId: white.rows[0].id,
      blackUserId: black.rows[0].id,
      sessionId: session.rows[0].id,
      initialRevision,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function cleanupFixture() {
  if (!fixture) return;
  const current = fixture;
  fixture = null;
  const cleanupErrors: unknown[] = [];
  try {
    await testPool.query("DELETE FROM rooms WHERE id = $1", [current.roomId]);
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await testPool.query("DELETE FROM users WHERE id = ANY($1::integer[])", [
      [current.whiteUserId, current.blackUserId],
    ]);
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length) {
    const error = new Error("Could not completely clean up integration fixture.") as Error & {
      cleanupErrors?: unknown[];
    };
    error.cleanupErrors = cleanupErrors;
    throw error;
  }

}

type TestSocket = {
  id: string;
  data: { user: { id: number } };
  handlers: Map<string, (...args: any[]) => any>;
  events: Array<{ event: string; payload: any }>;
  on(event: string, handler: (...args: any[]) => any): void;
  emit(event: string, payload: any): void;
  join(room: string): Promise<void>;
  leave(room: string): Promise<void>;
};

function socket(userId: number): TestSocket {
  const result: TestSocket = {
    id: `test-${userId}`,
    data: { user: { id: userId } },
    handlers: new Map(),
    events: [],
    on(event, handler) { this.handlers.set(event, handler); },
    emit(event, payload) { this.events.push({ event, payload }); },
    async join() {},
    async leave() {},
  };
  return result;
}

function registerSockets(current: Fixture) {
  const white = socket(current.whiteUserId);
  const black = socket(current.blackUserId);
  const io = {
    in: () => ({ fetchSockets: async () => [white, black] }),
  };
  registerGameSocketHandlers(io as any, white as any);
  registerGameSocketHandlers(io as any, black as any);
  return { white, black };
}

async function invokeMove(target: TestSocket, current: Fixture, from: string, to: string) {
  const handler = target.handlers.get("makeMove");
  assert.ok(handler, "makeMove handler should be registered");
  await handler({ roomCode: current.roomCode, from, to });
}

async function backendPid(client: PoolClient) {
  const result = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  return result.rows[0].pid;
}

async function releaseBlockers(
  clients: Array<{ client: PoolClient | undefined; transactionOpen: boolean }>,
  pending: Promise<unknown>[],
) {
  // Roll back and release every holder even if another rollback fails. Destroy
  // that connection on error so a failed assertion cannot strand a row lock.
  const released = await Promise.allSettled(clients.map(async ({ client, transactionOpen }) => {
    if (!client) return;
    let destroy = false;
    try {
      if (transactionOpen) await client.query("ROLLBACK");
    } catch (error) {
      destroy = true;
      throw error;
    } finally {
      client.release(destroy);
    }
  }));
  await Promise.allSettled(pending);
  const failed = released.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

async function waitForBlockedQueries(
  predicates: Array<(query: string) => boolean>,
  expectedBlockerPids: number[],
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const activity = await testPool.query<{
      pid: number;
      query: string;
      blockers: number[];
      wait_event_type: string | null;
    }>(`
      SELECT pid, query, pg_blocking_pids(pid) AS blockers, wait_event_type
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
    `);
    // PostgreSQL can queue a waiter behind another waiter on the tuple lock.
    // Follow the chain instead of assuming the row holder is a direct blocker.
    const byPid = new Map(activity.rows.map((row) => [row.pid, row]));
    const blockingChain = (pid: number, seen = new Set<number>()): number[] => {
      for (const blocker of byPid.get(pid)?.blockers ?? []) {
        if (seen.has(blocker)) continue;
        seen.add(blocker);
        blockingChain(blocker, seen);
      }
      return [...seen];
    };
    const usedPids = new Set<number>();
    const matched = predicates.map((predicate) => {
      const row = activity.rows.find(
        (candidate) => candidate.wait_event_type === "Lock" &&
          predicate(candidate.query) && !usedPids.has(candidate.pid),
      );
      if (row) usedPids.add(row.pid);
      return row ? { ...row, blockers: blockingChain(row.pid) } : undefined;
    });
    if (matched.every(Boolean)) {
      for (const row of matched) {
        assert.ok(row, "Expected a blocked database statement");
        for (const blockerPid of expectedBlockerPids) {
          assert.ok(
            row.blockers.includes(blockerPid),
            `Expected backend ${blockerPid} to block ${row.query.slice(0, 120)}; blockers were ${row.blockers}`,
          );
        }
      }
      return matched as NonNullable<(typeof matched)[number]>[];
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for expected PostgreSQL lock contention");
}

async function waitForClockExpiry(current: Fixture, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isClockExpired(current)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Database clock did not reach the configured timeout boundary");
}

async function isClockExpired(current: Fixture) {
  const result = await testPool.query<{ expired: boolean }>(
    `SELECT FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - clock_started_at)) * 1000)
              >= white_remaining_ms AS expired
     FROM game_sessions WHERE id = $1`,
    [current.sessionId],
  );
  assert.equal(result.rowCount, 1, "clock observation must find the fixture");
  assert.equal(typeof result.rows[0].expired, "boolean", "fixture clock must be running");
  return result.rows[0].expired;
}

before(async () => {
  await Promise.all([
    verifyPoolIdentity(testPool, expectedSystemIdentifier),
    verifyPoolIdentity(servicePool, expectedSystemIdentifier),
  ]);
}, { timeout: 30_000 });

afterEach(async () => {
  await cleanupFixture();
  assert.deepEqual(poolErrors.splice(0), [], "test pools must not report connection errors");
}, { timeout: 55_000 });

after(async () => {
  await Promise.all([testPool.end(), servicePool.end()]);
}, { timeout: 30_000 });

test("same-revision concurrent socket moves persist and broadcast exactly one winner", { timeout: 30_000 }, async () => {
  fixture = await createFixture();
  const { white, black } = registerSockets(fixture);
  const blocker = await testPool.connect();
  let transactionOpen = false;
  let pending: Promise<void>[] = [];
  try {
    await blocker.query("BEGIN");
    transactionOpen = true;
    await blocker.query("SELECT id FROM rooms WHERE id = $1 FOR UPDATE", [fixture.roomId]);
    const blockerPid = await backendPid(blocker);

    const moveA = invokeMove(white, fixture, "e2", "e4");
    const moveB = invokeMove(white, fixture, "d2", "d4");
    pending = [moveA, moveB];
    // Both have finished the actual service snapshot/validation phase and
    // reached CAS while the fixture is unchanged behind the held room lock.
    await waitForBlockedQueries(
      [(query) => query.includes("WITH locked_room AS MATERIALIZED (") ,
       (query) => query.includes("WITH locked_room AS MATERIALIZED (")],
      [blockerPid],
    );
    assert.equal(
      [...white.events, ...black.events].filter(({ event }) => event === "gameState").length,
      0, "nothing may broadcast while persistence is blocked",
    );

    await blocker.query("COMMIT");
    transactionOpen = false;
    await Promise.all([moveA, moveB]);

    const state = await testPool.query<{
      fen: string;
      last_move: { from: string; to: string; san: string; color: string };
      state_revision: string;
    }>("SELECT fen, last_move, state_revision FROM game_sessions WHERE id = $1", [fixture.sessionId]);
    const row = state.rows[0];
    assert.equal(Number(row.state_revision), fixture.initialRevision + 1);
    assert.equal(row.last_move.color, "white");
    assert.ok(
      [["e2", "e4"], ["d2", "d4"]].some(([from, to]) =>
        row.last_move.from === from && row.last_move.to === to,
      ),
      "persisted last move must be one of the submitted competing moves",
    );
    const expected = new Chess();
    expected.move({ from: row.last_move.from, to: row.last_move.to });
    assert.equal(row.fen, expected.fen(), "persisted FEN must match the winning move");

    const allEvents = [...white.events, ...black.events];
    const rejections = allEvents.filter(({ event }) => event === "moveRejected");
    assert.equal(rejections.length, 1);
    assert.match(rejections[0].payload.message, /game changed while your move was being processed/i);
    const broadcasts = allEvents.filter(({ event }) => event === "gameState");
    assert.equal(broadcasts.length, 2);
    for (const { payload } of broadcasts) {
      assert.equal(payload.fen, row.fen);
      assert.deepEqual(payload.lastMove, row.last_move);
      assert.equal(payload.stateRevision, fixture.initialRevision + 1);
    }
    assert.equal(allEvents.filter(({ event }) => event === "gameOver").length, 0);
  } finally {
    await releaseBlockers([{ client: blocker, transactionOpen }], pending);
  }
});

test("CAS waits room-before-session and expired move/timeout race finalizes once", { timeout: 30_000 }, async () => {
  fixture = await createFixture(10_000);
  const { white, black } = registerSockets(fixture);
  const roomHolder = await testPool.connect();
  let sessionHolder: PoolClient | undefined;
  let roomTransactionOpen = false;
  let sessionTransactionOpen = false;
  let pending: Promise<unknown>[] = [];
  try {
    sessionHolder = await testPool.connect();
    await roomHolder.query("BEGIN");
    roomTransactionOpen = true;
    await roomHolder.query("SELECT id FROM rooms WHERE id = $1 FOR UPDATE", [fixture.roomId]);
    const roomHolderPid = await backendPid(roomHolder);

    await sessionHolder.query("BEGIN");
    sessionTransactionOpen = true;
    await sessionHolder.query("SELECT id FROM game_sessions WHERE id = $1 FOR UPDATE", [fixture.sessionId]);
    const sessionHolderPid = await backendPid(sessionHolder);

    const move = invokeMove(white, fixture, "e2", "e4");
    const timeoutFinalization = finalizeOnlineGameTimeout(fixture.roomCode);
    // Attach rejection handling immediately while observing the database locks.
    void timeoutFinalization.catch(() => {});
    pending = [move, timeoutFinalization];

    const blocked = await waitForBlockedQueries(
      [
        (query) => query.includes("WITH locked_room AS MATERIALIZED ("),
        (query) => query.includes("FROM rooms") && query.includes("FOR UPDATE") && !query.includes("WITH locked_room"),
      ],
      [roomHolderPid],
    );
    for (const row of blocked) {
      assert.ok(
        !row.blockers.includes(sessionHolderPid),
        "statement must wait for the room before requesting the locked session row",
      );
    }
    assert.equal(
      [...white.events, ...black.events].filter(({ event }) => event === "gameState").length,
      0, "nothing may broadcast while persistence is blocked",
    );

    assert.equal(
      await isClockExpired(fixture),
      false,
      "the clock must still be active after CAS and timeout requests are confirmed blocked",
    );
    await waitForClockExpiry(fixture);
    await waitForBlockedQueries(
      [
        (query) => query.includes("WITH locked_room AS MATERIALIZED ("),
        (query) => query.includes("FROM rooms") && query.includes("FOR UPDATE") && !query.includes("WITH locked_room"),
      ],
      [roomHolderPid],
    );
    await sessionHolder.query("COMMIT");
    sessionTransactionOpen = false;
    await roomHolder.query("COMMIT");
    roomTransactionOpen = false;

    await move;
    const finalizerResult = await timeoutFinalization;
    const persisted = await testPool.query<{
      room_status: string;
      closed_reason: string;
      status: string;
      result: string;
      ended_reason: string;
      fen: string;
      last_move: unknown;
      white_remaining_ms: string;
      state_revision: string;
      timeout_terminal_count: string;
    }>(`
      SELECT rooms.status AS room_status, rooms.closed_reason,
             game_sessions.status, game_sessions.result, game_sessions.ended_reason,
             game_sessions.fen, game_sessions.last_move,
             game_sessions.white_remaining_ms, game_sessions.state_revision,
             COUNT(*) FILTER (
               WHERE game_sessions.status = 'completed'
                 AND game_sessions.ended_reason = 'timeout'
             ) OVER () AS timeout_terminal_count
      FROM rooms JOIN game_sessions ON game_sessions.room_id = rooms.id
      WHERE rooms.id = $1
    `, [fixture.roomId]);
    const row = persisted.rows[0];
    assert.equal(row.room_status, "completed");
    assert.equal(row.closed_reason, "game_over");
    assert.equal(row.status, "completed");
    assert.equal(row.result, "black_win");
    assert.equal(row.ended_reason, "timeout");
    assert.equal(row.fen, new Chess().fen(), "the expired proposed move must not be applied");
    assert.equal(row.last_move, null);
    assert.equal(Number(row.white_remaining_ms), 0);
    assert.equal(Number(row.state_revision), fixture.initialRevision + 1);
    assert.equal(Number(row.timeout_terminal_count), 1);
    assert.ok(
      finalizerResult.status === "finalized" || finalizerResult.status === "inactive",
    );

    const events = [...white.events, ...black.events];
    const broadcasts = events.filter(({ event }) => event === "gameState");
    assert.ok(broadcasts.length === 0 || broadcasts.length === 2);
    if (broadcasts.length) {
      for (const { payload } of broadcasts) {
        assert.equal(payload.endedReason, "timeout");
        assert.equal(payload.fen, row.fen);
        assert.equal(payload.lastMove, null);
        assert.equal(payload.stateRevision, fixture.initialRevision + 1);
      }
    }
    assert.equal(events.filter(({ event }) => event === "gameOver").length, broadcasts.length);
    assert.equal(events.filter(({ event }) => event === "moveRejected").length, broadcasts.length ? 0 : 1);
    assert.equal(broadcasts.length, finalizerResult.status === "finalized" ? 0 : 2);
    assert.equal((await finalizeOnlineGameTimeout(fixture.roomCode)).status, "inactive");
    const afterRetry = await testPool.query<{ state_revision: string }>(
      "SELECT state_revision FROM game_sessions WHERE id = $1", [fixture.sessionId],
    );
    assert.equal(Number(afterRetry.rows[0].state_revision), fixture.initialRevision + 1);
  } finally {
    await releaseBlockers([
      { client: sessionHolder, transactionOpen: sessionTransactionOpen },
      { client: roomHolder, transactionOpen: roomTransactionOpen },
    ], pending);
  }
});
