import {
  Chess,
  type Color,
  type Move,
  type PieceSymbol,
  type Square,
} from "chess.js";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { PoolClient } from "pg";
import { pool } from "../db";
import type {
  GameResult,
  GameEndedReason,
  GameStatus,
  LastMove,
  MakeMovePayload,
  OnlineGameState,
  PlayerColor,
  PromotionPiece,
} from "../types/socket";
import {
  closeRoomAndCreateNewRoom,
  getRoomByCodeForUser,
  type RoomResponse,
} from "./roomService";

type PgBigInt = string | number;

type GameSessionRow = {
  id: number;
  room_id: number;
  game_number: number;
  white_user_id: number;
  white_username: string;
  black_user_id: number;
  black_username: string;
  status: GameStatus;
  fen: string;
  last_move: LastMove | null;
  result: GameResult | null;
  winner_user_id: number | null;
  winner_username: string | null;
  ended_reason: GameEndedReason | null;
  white_remaining_ms: PgBigInt;
  black_remaining_ms: PgBigInt;
  clock_started_at: string | null;
  time_control_ms: PgBigInt;
  state_revision: PgBigInt;
  effective_white_remaining_ms?: PgBigInt;
  effective_black_remaining_ms?: PgBigInt;
  clock_expired?: boolean;
  server_timestamp?: string;
  white_rematch_requested_at: Date | null;
  black_rematch_requested_at: Date | null;
  created_at: Date;
  updated_at: Date;
  ended_at: Date | null;
};

type CachedGame = {
  game: Chess;
  fen: string;
};

type LockedRoomRow = {
  id: number;
  room_code: string;
  host_user_id: number;
  opponent_user_id: number | null;
  status: RoomResponse["status"];
  closed_reason: RoomResponse["closedReason"];
};

type MoveSnapshotQueryRow = {
  room_id: number;
  room_code: string;
  host_user_id: number;
  opponent_user_id: number | null;
  room_status: RoomResponse["status"];
  room_closed_reason: RoomResponse["closedReason"];
  session_id: number | null;
  session_room_id: number | null;
  game_number: number | null;
  white_user_id: number | null;
  white_username: string | null;
  black_user_id: number | null;
  black_username: string | null;
  session_status: GameStatus | null;
  fen: string | null;
  last_move: LastMove | null;
  result: GameResult | null;
  winner_user_id: number | null;
  winner_username: string | null;
  ended_reason: GameEndedReason | null;
  white_remaining_ms: PgBigInt | null;
  black_remaining_ms: PgBigInt | null;
  clock_started_at: string | null;
  time_control_ms: PgBigInt | null;
  state_revision: PgBigInt | null;
  white_rematch_requested_at: Date | null;
  black_rematch_requested_at: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
  ended_at: Date | null;
  initial_sampled_at: string | null;
  initial_elapsed_ms: string | null;
};

type MoveCasQueryRow = {
  room_id: number;
  room_code: string;
  host_user_id: number;
  opponent_user_id: number | null;
  room_status: RoomResponse["status"];
  room_closed_reason: RoomResponse["closedReason"];
  session_id: number | null;
  session_room_id: number | null;
  session_status: GameStatus | null;
  session_white_user_id: number | null;
  session_black_user_id: number | null;
  session_state_revision: PgBigInt | null;
  session_fen: string | null;
  session_white_remaining_ms: PgBigInt | null;
  session_black_remaining_ms: PgBigInt | null;
  session_clock_started_at: string | null;
  session_matches_snapshot: boolean | null;
  sampled_at: string | null;
  elapsed_ms: string | null;
  clock_expired: boolean | null;
  updated_session_id: number | null;
  updated_fen: string | null;
  updated_last_move: LastMove | null;
  updated_status: GameStatus | null;
  updated_result: GameResult | null;
  updated_winner_user_id: number | null;
  updated_ended_reason: GameEndedReason | null;
  updated_white_remaining_ms: PgBigInt | null;
  updated_black_remaining_ms: PgBigInt | null;
  updated_clock_started_at: string | null;
  updated_state_revision: PgBigInt | null;
  updated_ended_at: Date | null;
  closed_room_id: number | null;
  closed_room_status: RoomResponse["status"] | null;
  closed_room_closed_reason: RoomResponse["closedReason"] | null;
};

export type RematchResult = {
  roomCode: string;
  started: boolean;
};

export type StartNewGameResult = {
  oldRoomCode: string;
  newRoomCode: string;
  requesterUserId: number;
  opponentUserId: number;
};

export type OnlineMoveResult =
  | {
      status: "accepted";
      roomCode: string;
      states: [CommittedPlayerState, CommittedPlayerState];
      diagnostics: OnlineMoveDiagnostics;
    }
  | {
      status: "timeout_finalized";
      roomCode: string;
      sessionId: number;
      states: [CommittedPlayerState, CommittedPlayerState];
      diagnostics: OnlineMoveDiagnostics;
    };

export type OnlineMoveDiagnostics = {
  moveId: string;
  clientSentAtEpochMs: number | null;
  serverReceivedAtEpochMs: number;
  serverReceivedAtMonotonicMs: number;
  handlerToConnectionAcquireMs: number;
  dbConnectionWaitMs: number;
  snapshotQueryMs: number;
  casStatementMs: number;
  totalMoveServiceMs: number;
  afterPersistenceMonotonicMs: number;
};

export type OnlineMoveTimingContext = {
  serverReceivedAtMonotonicMs: number;
  serverReceivedAtEpochMs: number;
};

export type CommittedPlayerState = {
  userId: number;
  state: OnlineGameState;
};

export type TimeoutFinalizationResult =
  | { status: "finalized"; roomCode: string; sessionId: number }
  | { status: "not_expired" | "inactive"; roomCode: string };

export type OnlineGameStateLookup = {
  state: OnlineGameState;
  timeoutFinalized: boolean;
};

const activeGames = new Map<number, CachedGame>();
const STARTING_FEN = new Chess().fen();

const TURN_LABELS: Record<PlayerColor, string> = {
  white: "White",
  black: "Black",
};

const PLAYER_COLOR_TO_CHESS_TURN: Record<PlayerColor, Color> = {
  white: "w",
  black: "b",
};

const CHESS_TURN_TO_PLAYER_COLOR: Record<Color, PlayerColor> = {
  w: "white",
  b: "black",
};

const PROMOTION_PIECES: readonly PromotionPiece[] = ["q", "r", "b", "n"];

export class OnlineGameServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OnlineGameServiceError";
  }
}

async function rollbackTransaction(client: PoolClient) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original transaction error.
  }
}

type ClockSample = { sampled_at: string; elapsed_ms: string };

type CommittedMoveFields = Pick<
  GameSessionRow,
  | "fen"
  | "last_move"
  | "status"
  | "result"
  | "winner_user_id"
  | "ended_reason"
  | "white_remaining_ms"
  | "black_remaining_ms"
  | "clock_started_at"
  | "state_revision"
  | "ended_at"
>;

async function sampleLockedSessionClock(
  client: PoolClient,
  roomId: number,
  sessionId: number,
): Promise<ClockSample | null> {
  const result = await client.query<ClockSample>(
    `
      WITH clock_sample AS MATERIALIZED (
        SELECT clock_timestamp() AS sampled_at
      )
      SELECT
        to_char(
          clock_sample.sampled_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ) AS sampled_at,
        GREATEST(
          0::numeric,
          FLOOR(EXTRACT(EPOCH FROM (
            clock_sample.sampled_at - game_sessions.clock_started_at
          )) * 1000)
        )::text AS elapsed_ms
      FROM game_sessions
      CROSS JOIN clock_sample
      WHERE game_sessions.id = $1
        AND game_sessions.room_id = $2
        AND game_sessions.status = 'active'
        AND game_sessions.clock_started_at IS NOT NULL
    `,
    [sessionId, roomId],
  );

  return result.rows[0] ?? null;
}

/** Finalizes an expired session while the caller holds room then session locks. */
async function finalizeExpiredSessionLocked(
  client: PoolClient,
  room: LockedRoomRow,
  session: GameSessionRow,
  clockSample?: ClockSample,
): Promise<boolean> {
  const sample = clockSample ??
    (await sampleLockedSessionClock(client, room.id, session.id));

  if (!sample || session.clock_started_at === null) {
    return false;
  }

  const activeSide = new Chess(session.fen).turn();
  const activeBalance = BigInt(
    toSafeClockMilliseconds(
      activeSide === "w" ? session.white_remaining_ms : session.black_remaining_ms,
      activeSide === "w" ? "white_remaining_ms" : "black_remaining_ms",
    ),
  );

  if (BigInt(sample.elapsed_ms) < activeBalance) {
    return false;
  }

  const winnerUserId = activeSide === "w" ? session.black_user_id : session.white_user_id;
  const result = activeSide === "w" ? "black_win" : "white_win";
  const sessionUpdate = await client.query(
    `
      UPDATE game_sessions
      SET status = 'completed',
          result = $1,
          winner_user_id = $2,
          ended_reason = 'timeout',
          white_remaining_ms = CASE WHEN $3 = 'w' THEN 0 ELSE white_remaining_ms END,
          black_remaining_ms = CASE WHEN $3 = 'b' THEN 0 ELSE black_remaining_ms END,
          clock_started_at = NULL,
          state_revision = state_revision + 1,
          ended_at = $4::timestamptz,
          updated_at = $4::timestamptz
      WHERE id = $5
        AND room_id = $6
        AND status = 'active'
    `,
    [result, winnerUserId, activeSide, sample.sampled_at, session.id, room.id],
  );

  if (sessionUpdate.rowCount !== 1) {
    throw new OnlineGameServiceError("This game has already been completed.");
  }

  const roomUpdate = await client.query(
    `
      UPDATE rooms
      SET status = 'completed',
          closed_reason = 'game_over',
          closed_by_user_id = NULL,
          closed_at = COALESCE(closed_at, $2::timestamptz),
          updated_at = $2::timestamptz
      WHERE id = $1
        AND status = 'active'
        AND closed_reason IS NULL
    `,
    [room.id, sample.sampled_at],
  );

  if (roomUpdate.rowCount !== 1) {
    throw new OnlineGameServiceError(
      "The room could not be closed with the timed-out game.",
    );
  }

  return true;
}

function normalizeRoomCode(roomCode: string) {
  return roomCode.trim().toUpperCase();
}

function isSquare(value: string): value is Square {
  return /^[a-h][1-8]$/.test(value);
}

function isPromotionPiece(value: string): value is PromotionPiece {
  return PROMOTION_PIECES.includes(value as PromotionPiece);
}

function toPromotionPiece(
  piece: PieceSymbol | undefined,
): PromotionPiece | undefined {
  if (!piece || !isPromotionPiece(piece)) {
    return undefined;
  }

  return piece;
}

function gameSessionSelectFields(sessionAlias: string) {
  return `
    ${sessionAlias}.id,
    ${sessionAlias}.room_id,
    ${sessionAlias}.game_number,
    ${sessionAlias}.white_user_id,
    white_user.username AS white_username,
    ${sessionAlias}.black_user_id,
    black_user.username AS black_username,
    ${sessionAlias}.status,
    ${sessionAlias}.fen,
    ${sessionAlias}.last_move,
    ${sessionAlias}.result,
    ${sessionAlias}.winner_user_id,
    winner_user.username AS winner_username,
    ${sessionAlias}.ended_reason,
    ${sessionAlias}.white_remaining_ms,
    ${sessionAlias}.black_remaining_ms,
    ${sessionAlias}.clock_started_at::text AS clock_started_at,
    ${sessionAlias}.time_control_ms,
    ${sessionAlias}.state_revision,
    ${sessionAlias}.white_rematch_requested_at,
    ${sessionAlias}.black_rematch_requested_at,
    ${sessionAlias}.created_at,
    ${sessionAlias}.updated_at,
    ${sessionAlias}.ended_at
  `;
}

function gameSessionClockSnapshotFields(
  sessionAlias: string,
  sampleAlias: string,
  elapsedAlias: string,
) {
  const sideToMove = `split_part(${sessionAlias}.fen, ' ', 2)`;
  const elapsedMs = `${elapsedAlias}.elapsed_ms`;

  return `
    to_char(
      ${sampleAlias}.sampled_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    ) AS server_timestamp,
    CASE
      WHEN ${sessionAlias}.status = 'active'
        AND ${sessionAlias}.clock_started_at IS NOT NULL
        AND ${sideToMove} = 'w'
      THEN GREATEST(0::numeric, ${sessionAlias}.white_remaining_ms::numeric - ${elapsedMs})
      ELSE ${sessionAlias}.white_remaining_ms::numeric
    END::bigint::text AS effective_white_remaining_ms,
    CASE
      WHEN ${sessionAlias}.status = 'active'
        AND ${sessionAlias}.clock_started_at IS NOT NULL
        AND ${sideToMove} = 'b'
      THEN GREATEST(0::numeric, ${sessionAlias}.black_remaining_ms::numeric - ${elapsedMs})
      ELSE ${sessionAlias}.black_remaining_ms::numeric
    END::bigint::text AS effective_black_remaining_ms,
    CASE
      WHEN ${sessionAlias}.status = 'active'
        AND ${sessionAlias}.clock_started_at IS NOT NULL
        AND (
          (${sideToMove} = 'w' AND ${elapsedMs} >= ${sessionAlias}.white_remaining_ms::numeric)
          OR (${sideToMove} = 'b' AND ${elapsedMs} >= ${sessionAlias}.black_remaining_ms::numeric)
        )
      THEN TRUE
      ELSE FALSE
    END AS clock_expired
  `;
}

function clockElapsedLateralSql(sessionAlias: string, sampleAlias: string) {
  return `
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN ${sessionAlias}.status = 'active'
          AND ${sessionAlias}.clock_started_at IS NOT NULL
        THEN GREATEST(
          0::numeric,
          FLOOR(EXTRACT(EPOCH FROM (${sampleAlias}.sampled_at - ${sessionAlias}.clock_started_at)) * 1000)
        )
        ELSE 0::numeric
      END AS elapsed_ms
    ) AS clock_elapsed
  `;
}

const MOVE_SNAPSHOT_SQL = `
  WITH room_snapshot AS MATERIALIZED (
    SELECT id, room_code, host_user_id, opponent_user_id, status, closed_reason
    FROM rooms
    WHERE room_code = $1
  ),
  session_snapshot AS MATERIALIZED (
    SELECT
      ${gameSessionSelectFields("game_sessions")},
      game_sessions.clock_started_at AS clock_started_at_for_clock
    FROM game_sessions
    JOIN room_snapshot ON room_snapshot.id = game_sessions.room_id
    JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
    JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
    LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
    WHERE game_sessions.status = 'active'
    ORDER BY game_sessions.game_number DESC
    LIMIT 1
  ),
  clock_sample AS MATERIALIZED (
    SELECT clock_timestamp() AS sampled_at
  )
  SELECT
    room_snapshot.id AS room_id,
    room_snapshot.room_code AS room_code,
    room_snapshot.host_user_id AS host_user_id,
    room_snapshot.opponent_user_id AS opponent_user_id,
    room_snapshot.status AS room_status,
    room_snapshot.closed_reason AS room_closed_reason,
    session_snapshot.id AS session_id,
    session_snapshot.room_id AS session_room_id,
    session_snapshot.game_number AS game_number,
    session_snapshot.white_user_id AS white_user_id,
    session_snapshot.white_username AS white_username,
    session_snapshot.black_user_id AS black_user_id,
    session_snapshot.black_username AS black_username,
    session_snapshot.status AS session_status,
    session_snapshot.fen AS fen,
    session_snapshot.last_move AS last_move,
    session_snapshot.result AS result,
    session_snapshot.winner_user_id AS winner_user_id,
    session_snapshot.winner_username AS winner_username,
    session_snapshot.ended_reason AS ended_reason,
    session_snapshot.white_remaining_ms AS white_remaining_ms,
    session_snapshot.black_remaining_ms AS black_remaining_ms,
    session_snapshot.clock_started_at AS clock_started_at,
    session_snapshot.time_control_ms AS time_control_ms,
    session_snapshot.state_revision AS state_revision,
    session_snapshot.white_rematch_requested_at AS white_rematch_requested_at,
    session_snapshot.black_rematch_requested_at AS black_rematch_requested_at,
    session_snapshot.created_at AS created_at,
    session_snapshot.updated_at AS updated_at,
    session_snapshot.ended_at AS ended_at,
    to_char(
      clock_sample.sampled_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    ) AS initial_sampled_at,
    GREATEST(
      0::numeric,
      FLOOR(EXTRACT(EPOCH FROM (
        clock_sample.sampled_at - session_snapshot.clock_started_at_for_clock
      )) * 1000)
    )::text AS initial_elapsed_ms
  FROM room_snapshot
  LEFT JOIN session_snapshot ON TRUE
  CROSS JOIN clock_sample
`;

const MOVE_CAS_SQL = `
  WITH locked_room AS MATERIALIZED (
    SELECT id, room_code, host_user_id, opponent_user_id, status, closed_reason
    FROM rooms
    WHERE room_code = $1
    FOR UPDATE
  ),
  eligible_room AS MATERIALIZED (
    SELECT id
    FROM locked_room
    WHERE (host_user_id = $2 OR opponent_user_id = $2)
      AND status = 'active'
      AND closed_reason IS NULL
      AND opponent_user_id IS NOT NULL
  ),
  locked_session AS MATERIALIZED (
    SELECT
      ${gameSessionSelectFields("game_sessions")},
      game_sessions.clock_started_at AS clock_started_at_for_cas
    FROM game_sessions
    JOIN eligible_room ON eligible_room.id = game_sessions.room_id
    JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
    JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
    LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
    WHERE game_sessions.status = 'active'
    ORDER BY game_sessions.game_number DESC
    LIMIT 1
    FOR UPDATE OF game_sessions
  ),
  clock_sample AS MATERIALIZED (
    SELECT clock_timestamp() AS sampled_at
    FROM locked_session
  ),
  clock_evaluation AS MATERIALIZED (
    SELECT
      locked_session.id,
      locked_session.room_id,
      locked_session.status,
      locked_session.white_user_id,
      locked_session.black_user_id,
      locked_session.fen,
      locked_session.white_remaining_ms,
      locked_session.black_remaining_ms,
      locked_session.clock_started_at_for_cas,
      locked_session.state_revision,
      clock_sample.sampled_at,
      to_char(
        clock_sample.sampled_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      ) AS sampled_at_text,
      GREATEST(
        0::numeric,
        FLOOR(EXTRACT(EPOCH FROM (
          clock_sample.sampled_at - locked_session.clock_started_at_for_cas
        )) * 1000)
      ) AS elapsed_ms,
      split_part(locked_session.fen, ' ', 2) AS active_side,
      CASE split_part(locked_session.fen, ' ', 2)
        WHEN 'w' THEN locked_session.white_remaining_ms::numeric
        WHEN 'b' THEN locked_session.black_remaining_ms::numeric
      END AS active_balance,
      (
        locked_session.id = $4
        AND locked_session.room_id = $3
        AND locked_session.state_revision = $5::bigint
        AND locked_session.fen = $6
        AND locked_session.white_remaining_ms = $7::bigint
        AND locked_session.black_remaining_ms = $8::bigint
        AND locked_session.clock_started_at_for_cas IS NOT DISTINCT FROM $9::timestamptz
        AND locked_session.white_user_id = $18
        AND locked_session.black_user_id = $19
        AND (locked_session.white_user_id = $2 OR locked_session.black_user_id = $2)
        AND (
          $10::boolean
          OR (
            split_part(locked_session.fen, ' ', 2) = $13
            AND (
              (locked_session.white_user_id = $2 AND $13 = 'w')
              OR (locked_session.black_user_id = $2 AND $13 = 'b')
            )
          )
        )
      ) AS session_matches_snapshot
    FROM locked_session
    JOIN clock_sample ON TRUE
  ),
  clock_status AS MATERIALIZED (
    SELECT
      clock_evaluation.*,
      clock_evaluation.elapsed_ms >= clock_evaluation.active_balance AS clock_expired
    FROM clock_evaluation
  ),
  updated_session AS (
    UPDATE game_sessions
    SET status = CASE
          WHEN clock_status.clock_expired OR $17::boolean
            THEN 'completed'::varchar(20)
          ELSE game_sessions.status
        END,
        fen = CASE
          WHEN clock_status.clock_expired THEN game_sessions.fen
          ELSE $11::text
        END,
        last_move = CASE
          WHEN clock_status.clock_expired THEN game_sessions.last_move
          ELSE $12::jsonb
        END,
        result = CASE
          WHEN clock_status.clock_expired AND clock_status.active_side = 'w'
            THEN 'black_win'::varchar(20)
          WHEN clock_status.clock_expired AND clock_status.active_side = 'b'
            THEN 'white_win'::varchar(20)
          WHEN $17::boolean THEN $14::varchar(20)
          ELSE game_sessions.result
        END,
        winner_user_id = CASE
          WHEN clock_status.clock_expired AND clock_status.active_side = 'w'
            THEN clock_status.black_user_id
          WHEN clock_status.clock_expired AND clock_status.active_side = 'b'
            THEN clock_status.white_user_id
          WHEN $17::boolean THEN $15::integer
          ELSE game_sessions.winner_user_id
        END,
        ended_reason = CASE
          WHEN clock_status.clock_expired THEN 'timeout'::varchar(30)
          WHEN $17::boolean THEN $16::varchar(30)
          ELSE game_sessions.ended_reason
        END,
        white_remaining_ms = CASE
          WHEN clock_status.active_side = 'w' AND clock_status.clock_expired
            THEN 0::bigint
          WHEN clock_status.active_side = 'w'
            THEN (clock_status.active_balance - clock_status.elapsed_ms)::bigint
          ELSE game_sessions.white_remaining_ms
        END,
        black_remaining_ms = CASE
          WHEN clock_status.active_side = 'b' AND clock_status.clock_expired
            THEN 0::bigint
          WHEN clock_status.active_side = 'b'
            THEN (clock_status.active_balance - clock_status.elapsed_ms)::bigint
          ELSE game_sessions.black_remaining_ms
        END,
        clock_started_at = CASE
          WHEN clock_status.clock_expired OR $17::boolean
            THEN NULL::timestamptz
          ELSE clock_status.sampled_at
        END,
        state_revision = game_sessions.state_revision + 1,
        ended_at = CASE
          WHEN clock_status.clock_expired OR $17::boolean
            THEN clock_status.sampled_at::timestamp
          ELSE game_sessions.ended_at
        END,
        updated_at = clock_status.sampled_at::timestamp
    FROM clock_status
    WHERE game_sessions.id = clock_status.id
      AND clock_status.session_matches_snapshot
      AND (NOT $10::boolean OR clock_status.clock_expired)
    RETURNING
      game_sessions.id,
      game_sessions.room_id,
      game_sessions.fen,
      game_sessions.last_move,
      game_sessions.status,
      game_sessions.result,
      game_sessions.winner_user_id,
      game_sessions.ended_reason,
      game_sessions.white_remaining_ms,
      game_sessions.black_remaining_ms,
      game_sessions.clock_started_at::text AS clock_started_at,
      game_sessions.state_revision,
      game_sessions.ended_at
  ),
  closed_room AS (
    UPDATE rooms
    SET status = 'completed',
        closed_reason = 'game_over',
        closed_by_user_id = NULL,
        closed_at = COALESCE(rooms.closed_at, clock_status.sampled_at::timestamp),
        updated_at = clock_status.sampled_at::timestamp
    FROM updated_session
    JOIN clock_status ON clock_status.id = updated_session.id
    WHERE rooms.id = updated_session.room_id
      AND updated_session.status = 'completed'
    RETURNING rooms.id, rooms.status, rooms.closed_reason
  )
  SELECT
    locked_room.id AS room_id,
    locked_room.room_code AS room_code,
    locked_room.host_user_id AS host_user_id,
    locked_room.opponent_user_id AS opponent_user_id,
    locked_room.status AS room_status,
    locked_room.closed_reason AS room_closed_reason,
    locked_session.id AS session_id,
    locked_session.room_id AS session_room_id,
    locked_session.status AS session_status,
    locked_session.white_user_id AS session_white_user_id,
    locked_session.black_user_id AS session_black_user_id,
    locked_session.state_revision AS session_state_revision,
    locked_session.fen AS session_fen,
    locked_session.white_remaining_ms AS session_white_remaining_ms,
    locked_session.black_remaining_ms AS session_black_remaining_ms,
    locked_session.clock_started_at AS session_clock_started_at,
    clock_status.session_matches_snapshot AS session_matches_snapshot,
    clock_status.sampled_at_text AS sampled_at,
    clock_status.elapsed_ms::text AS elapsed_ms,
    clock_status.clock_expired AS clock_expired,
    updated_session.id AS updated_session_id,
    updated_session.fen AS updated_fen,
    updated_session.last_move AS updated_last_move,
    updated_session.status AS updated_status,
    updated_session.result AS updated_result,
    updated_session.winner_user_id AS updated_winner_user_id,
    updated_session.ended_reason AS updated_ended_reason,
    updated_session.white_remaining_ms AS updated_white_remaining_ms,
    updated_session.black_remaining_ms AS updated_black_remaining_ms,
    updated_session.clock_started_at AS updated_clock_started_at,
    updated_session.state_revision AS updated_state_revision,
    updated_session.ended_at AS updated_ended_at,
    closed_room.id AS closed_room_id,
    closed_room.status AS closed_room_status,
    closed_room.closed_reason AS closed_room_closed_reason
  FROM locked_room
  LEFT JOIN locked_session ON TRUE
  LEFT JOIN clock_status ON clock_status.id = locked_session.id
  LEFT JOIN updated_session ON updated_session.id = locked_session.id
  LEFT JOIN closed_room ON closed_room.id = locked_room.id
`;

function toSafeClockMilliseconds(value: PgBigInt, fieldName: string): number {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
  } else if (/^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }

  throw new Error(`Invalid or unsafe BIGINT value for ${fieldName}`);
}

async function getLatestGameSession(roomId: number) {
  const result = await pool.query<GameSessionRow>(
    `
      WITH clock_sample AS MATERIALIZED (
        SELECT clock_timestamp() AS sampled_at
      )
      SELECT
        ${gameSessionSelectFields("game_sessions")},
        ${gameSessionClockSnapshotFields("game_sessions", "clock_sample", "clock_elapsed")}
      FROM game_sessions
      JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
      JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
      LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
      CROSS JOIN clock_sample
      ${clockElapsedLateralSql("game_sessions", "clock_sample")}
      WHERE game_sessions.room_id = $1
      ORDER BY game_sessions.game_number DESC
      LIMIT 1
    `,
    [roomId],
  );

  return result.rows[0] ?? null;
}

async function getActiveGameSession(roomId: number) {
  const result = await pool.query<GameSessionRow>(
    `
      WITH clock_sample AS MATERIALIZED (
        SELECT clock_timestamp() AS sampled_at
      )
      SELECT
        ${gameSessionSelectFields("game_sessions")},
        ${gameSessionClockSnapshotFields("game_sessions", "clock_sample", "clock_elapsed")}
      FROM game_sessions
      JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
      JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
      LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
      CROSS JOIN clock_sample
      ${clockElapsedLateralSql("game_sessions", "clock_sample")}
      WHERE game_sessions.room_id = $1
        AND game_sessions.status = 'active'
      ORDER BY game_sessions.game_number DESC
      LIMIT 1
    `,
    [roomId],
  );

  return result.rows[0] ?? null;
}

async function createGameSession(
  client: PoolClient,
  roomId: number,
  whiteUserId: number,
  blackUserId: number,
  gameNumber: number,
) {
  const result = await client.query<{ id: number; fen: string }>(
    `
      INSERT INTO game_sessions (
        room_id,
        game_number,
        white_user_id,
        black_user_id,
        status,
        fen,
        white_remaining_ms,
        black_remaining_ms,
        time_control_ms,
        clock_started_at
      )
      VALUES ($1, $2, $3, $4, 'active', $5, 600000, 600000, 600000, clock_timestamp())
      RETURNING id, fen
    `,
    [roomId, gameNumber, whiteUserId, blackUserId, STARTING_FEN],
  );

  const session = result.rows[0];
  return session;
}

async function getRequiredActiveGameSession(room: RoomResponse) {
  if (room.status !== "active" || room.closedReason !== null) {
    throw new OnlineGameServiceError("This room is not active.");
  }

  if (room.opponentUserId === null) {
    throw new OnlineGameServiceError("This room is waiting for an opponent.");
  }

  const existingSession = await getActiveGameSession(room.id);

  if (existingSession) {
    return existingSession;
  }

  throw new OnlineGameServiceError(
    "This active room has not finished initializing its game session. Please reconnect shortly.",
  );
}

function getGame(session: GameSessionRow) {
  const cachedGame = activeGames.get(session.id);

  if (cachedGame && cachedGame.fen === session.fen) {
    return cachedGame.game;
  }

  const game = new Chess(session.fen);

  activeGames.set(session.id, {
    game,
    fen: session.fen,
  });

  return game;
}

function getPlayerColor(session: GameSessionRow, userId: number): PlayerColor {
  if (session.white_user_id === userId) {
    return "white";
  }

  if (session.black_user_id === userId) {
    return "black";
  }

  throw new OnlineGameServiceError("You are not part of this game.");
}

function getWinnerLabel(game: Chess) {
  const losingColor = CHESS_TURN_TO_PLAYER_COLOR[game.turn()];
  return losingColor === "white" ? "Black" : "White";
}

function getStatusText(game: Chess, session: GameSessionRow) {
  const turnColor = CHESS_TURN_TO_PLAYER_COLOR[game.turn()];
  const currentTurn = TURN_LABELS[turnColor];

  if (session.status === "completed") {
    if (session.result === "white_win") {
      return "Game over. White wins.";
    }

    if (session.result === "black_win") {
      return "Game over. Black wins.";
    }

    return "Game over. The game is drawn.";
  }

  if (game.isCheckmate()) {
    return `Checkmate. ${getWinnerLabel(game)} wins.`;
  }

  if (game.isStalemate()) {
    return "Stalemate. The game is drawn.";
  }

  if (game.isDraw()) {
    return "Draw. The game is over.";
  }

  if (game.isCheck()) {
    return `${currentTurn} is in check.`;
  }

  return `${currentTurn} to move.`;
}

function toLastMove(move: Move): LastMove {
  return {
    from: move.from,
    to: move.to,
    san: move.san,
    color: CHESS_TURN_TO_PLAYER_COLOR[move.color],
    promotion: toPromotionPiece(move.promotion),
  };
}

function getEndedReason(game: Chess): GameEndedReason | null {
  if (game.isCheckmate()) {
    return "checkmate";
  }

  if (game.isStalemate()) {
    return "stalemate";
  }

  if (game.isInsufficientMaterial()) {
    return "insufficient_material";
  }

  if (game.isThreefoldRepetition()) {
    return "threefold_repetition";
  }

  if (game.isDrawByFiftyMoves()) {
    return "fifty_move_rule";
  }

  if (game.isDraw()) {
    return "draw";
  }

  return null;
}

function getGameResult(game: Chess): GameResult | null {
  if (game.isCheckmate()) {
    const losingColor = CHESS_TURN_TO_PLAYER_COLOR[game.turn()];
    return losingColor === "white" ? "black_win" : "white_win";
  }

  if (game.isDraw()) {
    return "draw";
  }

  return null;
}

function getWinnerUserId(session: GameSessionRow, result: GameResult | null) {
  if (result === "white_win") {
    return session.white_user_id;
  }

  if (result === "black_win") {
    return session.black_user_id;
  }

  return null;
}

function buildGameState(
  room: Pick<RoomResponse, "roomCode" | "status" | "closedReason">,
  session: GameSessionRow,
  game: Chess,
  userId: number,
): OnlineGameState {
  if (
    session.effective_white_remaining_ms === undefined ||
    session.effective_black_remaining_ms === undefined ||
    session.clock_expired === undefined ||
    session.server_timestamp === undefined
  ) {
    throw new Error("A database clock snapshot is required to build game state.");
  }

  const playerColor = getPlayerColor(session, userId);
  const requestedByYou =
    playerColor === "white"
      ? Boolean(session.white_rematch_requested_at)
      : Boolean(session.black_rematch_requested_at);
  const requestedByOpponent =
    playerColor === "white"
      ? Boolean(session.black_rematch_requested_at)
      : Boolean(session.white_rematch_requested_at);
  const bothRequested =
    Boolean(session.white_rematch_requested_at) &&
    Boolean(session.black_rematch_requested_at);

  return {
    roomCode: room.roomCode,
    roomStatus: room.status,
    roomClosedReason: room.closedReason,
    gameSessionId: session.id,
    gameNumber: session.game_number,
    gameStatus: session.status,
    fen: game.fen(),
    turn: CHESS_TURN_TO_PLAYER_COLOR[game.turn()],
    statusText: getStatusText(game, session),
    isCheck: game.isCheck(),
    isCheckmate: game.isCheckmate(),
    isDraw: game.isDraw(),
    isStalemate: game.isStalemate(),
    isGameOver: game.isGameOver() || session.status === "completed",
    result: session.result,
    endedReason: session.ended_reason,
    winnerUsername: session.winner_username,
    lastMove: session.last_move,
    whiteRemainingMs: toSafeClockMilliseconds(
      session.effective_white_remaining_ms,
      "effective_white_remaining_ms",
    ),
    blackRemainingMs: toSafeClockMilliseconds(
      session.effective_black_remaining_ms,
      "effective_black_remaining_ms",
    ),
    clockStartedAt: session.clock_started_at,
    timeControlMs: toSafeClockMilliseconds(
      session.time_control_ms,
      "time_control_ms",
    ),
    activeClockSide:
      session.status === "active"
        ? CHESS_TURN_TO_PLAYER_COLOR[game.turn()]
        : null,
    clockExpired: session.clock_expired,
    serverTimestamp: session.server_timestamp,
    stateRevision: toSafeClockMilliseconds(
      session.state_revision,
      "state_revision",
    ),
    playerColor,
    rematch: {
      requestedByYou,
      requestedByOpponent,
      bothRequested,
    },
    canRequestRematch:
      session.status === "completed" && room.closedReason === "game_over",
    canStartNewGame:
      session.status === "completed" && room.closedReason === "game_over",
  };
}

function buildCommittedMoveStates(
  room: Pick<RoomResponse, "roomCode" | "status" | "closedReason">,
  previousSession: GameSessionRow,
  committedFields: CommittedMoveFields,
  game: Chess,
  serverTimestamp: string,
): [CommittedPlayerState, CommittedPlayerState] {
  const committedSession: GameSessionRow = {
    ...previousSession,
    ...committedFields,
    winner_username:
      committedFields.winner_user_id === previousSession.white_user_id
        ? previousSession.white_username
        : committedFields.winner_user_id === previousSession.black_user_id
          ? previousSession.black_username
          : null,
    effective_white_remaining_ms: committedFields.white_remaining_ms,
    effective_black_remaining_ms: committedFields.black_remaining_ms,
    clock_expired: false,
    server_timestamp: serverTimestamp,
    // A non-terminal move starts the next side at the exact accounting sample.
    clock_started_at:
      committedFields.status === "active" ? serverTimestamp : null,
  };

  return [
    {
      userId: committedSession.white_user_id,
      state: buildGameState(
        room,
        committedSession,
        game,
        committedSession.white_user_id,
      ),
    },
    {
      userId: committedSession.black_user_id,
      state: buildGameState(
        room,
        committedSession,
        game,
        committedSession.black_user_id,
      ),
    },
  ];
}

async function getJoinableSession(room: RoomResponse) {
  if (room.status === "active" && room.closedReason === null) {
    return getRequiredActiveGameSession(room);
  }

  if (room.status === "waiting") {
    throw new OnlineGameServiceError("This room is waiting for an opponent.");
  }

  if (room.status === "completed" && room.closedReason === "game_over") {
    const latestSession = await getLatestGameSession(room.id);

    if (!latestSession) {
      throw new OnlineGameServiceError("This completed room has no game.");
    }

    return latestSession;
  }

  throw new OnlineGameServiceError("This room is closed.");
}

export async function joinOnlineGame(roomCodeInput: string, userId: number) {
  return (await joinOnlineGameWithTimeoutResult(roomCodeInput, userId)).state;
}

export async function joinOnlineGameWithTimeoutResult(
  roomCodeInput: string,
  userId: number,
): Promise<OnlineGameStateLookup> {
  const roomCode = normalizeRoomCode(roomCodeInput);

  if (!roomCode) {
    throw new OnlineGameServiceError("Room code is required.");
  }

  let timeoutFinalized = false;

  // Validate membership before allowing the retrieval path to finalize a game.
  let room = await getRoomByCodeForUser(roomCode, userId);
  if (room.status === "active" && room.closedReason === null) {
    const timeoutResult = await finalizeOnlineGameTimeout(roomCode);
    timeoutFinalized = timeoutResult.status === "finalized";
    room = await getRoomByCodeForUser(roomCode, userId);
  }

  let session = await getJoinableSession(room);

  // The clock can expire between the first check and snapshot read. In that
  // case finalize and reload instead of returning an expired active game.
  if (session.status === "active" && session.clock_expired) {
    const timeoutResult = await finalizeOnlineGameTimeout(roomCode);
    timeoutFinalized ||= timeoutResult.status === "finalized";
    room = await getRoomByCodeForUser(roomCode, userId);
    session = await getJoinableSession(room);
  }

  const game = getGame(session);

  return {
    state: buildGameState(room, session, game, userId),
    timeoutFinalized,
  };
}

export async function getOnlineGameState(
  roomCodeInput: string,
  userId: number,
) {
  return joinOnlineGame(roomCodeInput, userId);
}

/** Rechecks a scheduler candidate under the canonical room -> session locks. */
export async function finalizeOnlineGameTimeout(
  roomCodeInput: string,
): Promise<TimeoutFinalizationResult> {
  const roomCode = normalizeRoomCode(roomCodeInput);
  if (!roomCode) {
    throw new OnlineGameServiceError("Room code is required.");
  }

  const client = await pool.connect();
  let transactionStarted = false;
  let finalizedSessionId: number | null = null;
  let finalizationStatus: "finalized" | "not_expired" | "inactive" = "inactive";
  let canonicalRoomCode = roomCode;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    const roomResult = await client.query<LockedRoomRow>(
      `
        SELECT id, room_code, host_user_id, opponent_user_id, status, closed_reason
        FROM rooms
        WHERE room_code = $1
        FOR UPDATE
      `,
      [roomCode],
    );
    const room = roomResult.rows[0];

    if (!room) {
      await client.query("COMMIT");
      transactionStarted = false;
      return { status: "inactive", roomCode };
    }

    canonicalRoomCode = room.room_code;
    if (room.status !== "active" || room.closed_reason !== null) {
      await client.query("COMMIT");
      transactionStarted = false;
      return { status: "inactive", roomCode: canonicalRoomCode };
    }

    const sessionResult = await client.query<GameSessionRow>(
      `
        SELECT ${gameSessionSelectFields("game_sessions")}
        FROM game_sessions
        JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
        JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
        LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
        WHERE game_sessions.room_id = $1
          AND game_sessions.status = 'active'
        ORDER BY game_sessions.game_number DESC
        LIMIT 1
        FOR UPDATE OF game_sessions
      `,
      [room.id],
    );
    const session = sessionResult.rows[0];

    if (!session || session.room_id !== room.id || session.status !== "active") {
      await client.query("COMMIT");
      transactionStarted = false;
      return { status: "inactive", roomCode: canonicalRoomCode };
    }

    const finalized = await finalizeExpiredSessionLocked(client, room, session);
    if (finalized) {
      finalizationStatus = "finalized";
      finalizedSessionId = session.id;
    } else {
      finalizationStatus = "not_expired";
    }

    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      await rollbackTransaction(client);
    }
    throw error;
  } finally {
    client.release();
  }

  if (finalizationStatus === "finalized" && finalizedSessionId !== null) {
    try {
      activeGames.delete(finalizedSessionId);
    } catch {
      // PostgreSQL is authoritative; cache maintenance cannot affect finalization.
    }
    return {
      status: "finalized",
      roomCode: canonicalRoomCode,
      sessionId: finalizedSessionId,
    };
  }

  return { status: "not_expired", roomCode: canonicalRoomCode };
}

export async function makeOnlineMove(
  payload: MakeMovePayload,
  userId: number,
  timingContext: OnlineMoveTimingContext,
): Promise<OnlineMoveResult> {
  const moveId = payload.diagnostic?.moveId ?? randomUUID();
  const trace = async <T>(operation: string, work: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    try { return await work(); }
    finally {
      const end = performance.now();
      console.info(JSON.stringify({ event: "online_move_db_timing", moveId, operation, startedAtMonotonicMs: start, completedAtMonotonicMs: end, durationMs: end - start }));
    }
  };
  const roomCode = normalizeRoomCode(payload.roomCode);
  if (!roomCode) throw new OnlineGameServiceError("Room code is required.");
  const acquireStart = performance.now();
  const client = await trace("connection_acquire", () => pool.connect());
  const acquiredAt = performance.now();
  let output: OnlineMoveResult | null = null;
  try {
    const snapshotStart = performance.now();
    const snapshotResult = await trace("move_snapshot_query_sql", () => client.query<MoveSnapshotQueryRow>(MOVE_SNAPSHOT_SQL, [roomCode]));
    const snapshotQueryMs = performance.now() - snapshotStart;
    const row = snapshotResult.rows[0];
    if (!row) throw new OnlineGameServiceError("Room not found.");
    const room: LockedRoomRow = {
      id: row.room_id, room_code: row.room_code, host_user_id: row.host_user_id,
      opponent_user_id: row.opponent_user_id, status: row.room_status, closed_reason: row.room_closed_reason,
    };
    const validateRoom = (r: {
      host_user_id: number;
      opponent_user_id: number | null;
      status: RoomResponse["status"];
      closed_reason: RoomResponse["closedReason"];
    }) => {
      if (r.host_user_id !== userId && r.opponent_user_id !== userId) throw new OnlineGameServiceError("You do not have access to this room.");
      if (r.status !== "active" || r.closed_reason !== null) throw new OnlineGameServiceError("This room is closed to new moves.");
      if (r.opponent_user_id === null) throw new OnlineGameServiceError("This room is waiting for an opponent.");
    };
    validateRoom(room);
    const session: GameSessionRow | null = row.session_id === null ? null : {
      id: row.session_id, room_id: row.session_room_id as number, game_number: row.game_number as number,
      white_user_id: row.white_user_id as number, white_username: row.white_username as string,
      black_user_id: row.black_user_id as number, black_username: row.black_username as string,
      status: row.session_status as GameStatus, fen: row.fen as string, last_move: row.last_move,
      result: row.result, winner_user_id: row.winner_user_id, winner_username: row.winner_username,
      ended_reason: row.ended_reason, white_remaining_ms: row.white_remaining_ms as PgBigInt,
      black_remaining_ms: row.black_remaining_ms as PgBigInt, clock_started_at: row.clock_started_at,
      time_control_ms: row.time_control_ms as PgBigInt, state_revision: row.state_revision as PgBigInt,
      white_rematch_requested_at: row.white_rematch_requested_at, black_rematch_requested_at: row.black_rematch_requested_at,
      created_at: row.created_at as Date, updated_at: row.updated_at as Date, ended_at: row.ended_at,
    };
    if (!session || session.room_id !== room.id || session.status !== "active") throw new OnlineGameServiceError("This game is already over.");
    if (session.clock_started_at === null) throw new OnlineGameServiceError("The active game's clock has not been initialized.");
    const playerColor = getPlayerColor(session, userId);
    if (row.initial_sampled_at === null || row.initial_elapsed_ms === null) throw new OnlineGameServiceError("The active game's clock could not be sampled.");
    const game = new Chess(session.fen);
    const side = game.turn();
    const balance = BigInt(toSafeClockMilliseconds(side === "w" ? session.white_remaining_ms : session.black_remaining_ms, side === "w" ? "white_remaining_ms" : "black_remaining_ms"));
    const timeoutOnly = BigInt(row.initial_elapsed_ms) >= balance;
    let lastMove: LastMove | null = null;
    let moveResult: GameResult | null = null;
    let endedReason: GameEndedReason | null = null;
    let gameCompleted = false;
    let candidateFen = session.fen;
    let moveColor: "w" | "b" = game.turn();
    // Preserve timeout detection before inspecting the proposed move.
    if (!timeoutOnly) {
      const expectedTurn = PLAYER_COLOR_TO_CHESS_TURN[playerColor];
      if (game.isGameOver()) throw new OnlineGameServiceError("This game is already over.");
      if (game.turn() !== expectedTurn) throw new OnlineGameServiceError("It is not your turn.");
      if (!isSquare(payload.from) || !isSquare(payload.to)) throw new OnlineGameServiceError("Invalid move squares.");
      const piece = game.get(payload.from);
      if (!piece) throw new OnlineGameServiceError("No piece exists on that square.");
      if (piece.color !== expectedTurn) throw new OnlineGameServiceError("You can only move your own pieces.");
      let move: Move;
      try { move = game.move({ from: payload.from, to: payload.to, promotion: payload.promotion ?? "q" }); }
      catch { throw new OnlineGameServiceError("Illegal move."); }
      lastMove = toLastMove(move);
      moveResult = getGameResult(game);
      endedReason = getEndedReason(game);
      gameCompleted = game.isGameOver();
      if (gameCompleted && (!moveResult || !endedReason)) throw new OnlineGameServiceError("The game ended in an unsupported state and could not be saved.");
      candidateFen = game.fen();
      moveColor = move.color;
    }
    const casStart = performance.now();
    const casResult = await trace("move_cas_statement_sql", () => client.query<MoveCasQueryRow>(MOVE_CAS_SQL, [
      roomCode, userId, room.id, session.id, session.state_revision, session.fen,
      session.white_remaining_ms, session.black_remaining_ms, session.clock_started_at,
      timeoutOnly, candidateFen, JSON.stringify(lastMove), moveColor, moveResult,
      getWinnerUserId(session, moveResult), endedReason, gameCompleted,
      session.white_user_id, session.black_user_id,
    ]));
    const casStatementMs = performance.now() - casStart;
    const afterPersistenceMonotonicMs = performance.now();
    const cas = casResult.rows[0];
    if (!cas) throw new OnlineGameServiceError("Room not found.");
    validateRoom({
      host_user_id: cas.host_user_id,
      opponent_user_id: cas.opponent_user_id,
      status: cas.room_status,
      closed_reason: cas.room_closed_reason,
    });
    if (cas.session_id === null) throw new OnlineGameServiceError("This game is already over.");
    if (!cas.session_matches_snapshot) throw new OnlineGameServiceError("The game changed while your move was being processed. Please try again.");
    if (cas.updated_session_id === null || cas.sampled_at === null || cas.elapsed_ms === null || cas.clock_expired === null || cas.updated_state_revision === null || cas.updated_fen === null || cas.updated_status === null || cas.updated_white_remaining_ms === null || cas.updated_black_remaining_ms === null) {
      throw new OnlineGameServiceError(timeoutOnly ? "The expired game's timeout could not be finalized." : "This game is already over.");
    }
    const timedOut = cas.clock_expired;
    if ((timedOut || gameCompleted) && cas.closed_room_id === null) throw new OnlineGameServiceError("The room could not be closed with the completed game.");
    const fields: CommittedMoveFields = {
      fen: cas.updated_fen, last_move: cas.updated_last_move, status: cas.updated_status,
      result: cas.updated_result, winner_user_id: cas.updated_winner_user_id, ended_reason: cas.updated_ended_reason,
      white_remaining_ms: cas.updated_white_remaining_ms, black_remaining_ms: cas.updated_black_remaining_ms,
      clock_started_at: cas.updated_clock_started_at, state_revision: cas.updated_state_revision, ended_at: cas.updated_ended_at,
    };
    const finalGame = new Chess(fields.fen);
    const states = buildCommittedMoveStates({
      roomCode: room.room_code, status: timedOut || gameCompleted ? "completed" : "active",
      closedReason: timedOut || gameCompleted ? "game_over" : null,
    }, session, fields, finalGame, cas.sampled_at);
    const diagnostics: OnlineMoveDiagnostics = {
      moveId, clientSentAtEpochMs: payload.diagnostic?.clientSentAtEpochMs ?? null,
      serverReceivedAtEpochMs: timingContext.serverReceivedAtEpochMs,
      serverReceivedAtMonotonicMs: timingContext.serverReceivedAtMonotonicMs,
      handlerToConnectionAcquireMs: acquireStart - timingContext.serverReceivedAtMonotonicMs,
      dbConnectionWaitMs: acquiredAt - acquireStart, snapshotQueryMs, casStatementMs,
      totalMoveServiceMs: performance.now() - timingContext.serverReceivedAtMonotonicMs,
      afterPersistenceMonotonicMs,
    };
    try {
      if (timedOut || gameCompleted) activeGames.delete(session.id);
      else activeGames.set(session.id, { game, fen: finalGame.fen() });
    } catch { /* PostgreSQL is authoritative; cache maintenance cannot reject a committed move. */ }
    output = timedOut
      ? { status: "timeout_finalized", roomCode: room.room_code, sessionId: session.id, states, diagnostics }
      : { status: "accepted", roomCode: room.room_code, states, diagnostics };
  } finally { client.release(); }
  if (!output) throw new Error("Committed move did not produce a game state.");
  return output;
}
export async function requestRematch(
  roomCodeInput: string,
  userId: number,
): Promise<RematchResult> {
  const roomCode = normalizeRoomCode(roomCodeInput);
  if (!roomCode) {
    throw new OnlineGameServiceError("Room code is required.");
  }

  const client = await pool.connect();
  let transactionStarted = false;
  let room: LockedRoomRow | null = null;
  let latestSession: GameSessionRow | null = null;
  let nextSession: { id: number; fen: string } | null = null;
  let started = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    const roomResult = await client.query<LockedRoomRow>(
      `
        SELECT id, room_code, host_user_id, opponent_user_id, status, closed_reason
        FROM rooms
        WHERE room_code = $1
        FOR UPDATE
      `,
      [roomCode],
    );
    room = roomResult.rows[0] ?? null;

    if (!room) {
      throw new OnlineGameServiceError("Room not found.");
    }
    if (room.host_user_id !== userId && room.opponent_user_id !== userId) {
      throw new OnlineGameServiceError("You do not have access to this room.");
    }
    if (room.status !== "completed" || room.closed_reason !== "game_over") {
      throw new OnlineGameServiceError(
        "Rematch is only available after a completed game.",
      );
    }

    const sessionResult = await client.query<GameSessionRow>(
      `
        SELECT ${gameSessionSelectFields("game_sessions")}
        FROM game_sessions
        JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
        JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
        LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
        WHERE game_sessions.room_id = $1
        ORDER BY game_sessions.game_number DESC
        LIMIT 1
        FOR UPDATE OF game_sessions
      `,
      [room.id],
    );
    latestSession = sessionResult.rows[0] ?? null;

    if (!latestSession || latestSession.status !== "completed") {
      throw new OnlineGameServiceError(
        "No completed game is available for rematch.",
      );
    }

    const playerColor = getPlayerColor(latestSession, userId);
    const requestColumn =
      playerColor === "white"
        ? "white_rematch_requested_at"
        : "black_rematch_requested_at";
    const requestAlreadyExists = Boolean(
      playerColor === "white"
        ? latestSession.white_rematch_requested_at
        : latestSession.black_rematch_requested_at,
    );

    if (!requestAlreadyExists) {
      const requestUpdate = await client.query(
        `
          UPDATE game_sessions
          SET ${requestColumn} = clock_timestamp(),
              state_revision = state_revision + 1,
              updated_at = clock_timestamp()
          WHERE id = $1
            AND room_id = $2
            AND status = 'completed'
            AND ${requestColumn} IS NULL
        `,
        [latestSession.id, room.id],
      );
      if (requestUpdate.rowCount !== 1) {
        throw new OnlineGameServiceError("The rematch request could not be saved.");
      }
    }

    const otherPlayerRequested =
      playerColor === "white"
        ? Boolean(latestSession.black_rematch_requested_at)
        : Boolean(latestSession.white_rematch_requested_at);

    if (otherPlayerRequested) {
      nextSession = await createGameSession(
        client,
        room.id,
        latestSession.black_user_id,
        latestSession.white_user_id,
        latestSession.game_number + 1,
      );

      const roomUpdate = await client.query(
        `
          UPDATE rooms
          SET status = 'active',
              closed_reason = NULL,
              closed_by_user_id = NULL,
              closed_at = NULL,
              updated_at = clock_timestamp()
          WHERE id = $1
            AND status = 'completed'
            AND closed_reason = 'game_over'
        `,
        [room.id],
      );
      if (roomUpdate.rowCount !== 1) {
        throw new OnlineGameServiceError("The rematch could not be activated.");
      }
      started = true;
    }

      await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      await rollbackTransaction(client);
    }
    throw error;
  } finally {
    client.release();
  }

  if (!room || !latestSession) {
    throw new Error("Committed rematch request is missing its source game.");
  }

  if (started && nextSession) {
    try {
      activeGames.delete(latestSession.id);
      activeGames.set(nextSession.id, {
        game: new Chess(nextSession.fen),
        fen: nextSession.fen,
      });
    } catch {
      // PostgreSQL is authoritative; cache maintenance cannot undo a rematch.
    }
  }

  return { roomCode: room.room_code, started };
}

export async function cancelRematch(roomCodeInput: string, userId: number) {
  const roomCode = normalizeRoomCode(roomCodeInput);
  if (!roomCode) {
    throw new OnlineGameServiceError("Room code is required.");
  }

  const client = await pool.connect();
  let transactionStarted = false;
  let room: LockedRoomRow | null = null;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    const roomResult = await client.query<LockedRoomRow>(
      `
        SELECT id, room_code, host_user_id, opponent_user_id, status, closed_reason
        FROM rooms
        WHERE room_code = $1
        FOR UPDATE
      `,
      [roomCode],
    );
    room = roomResult.rows[0] ?? null;
    if (!room) {
      throw new OnlineGameServiceError("Room not found.");
    }
    if (room.host_user_id !== userId && room.opponent_user_id !== userId) {
      throw new OnlineGameServiceError("You do not have access to this room.");
    }
    if (room.status !== "completed" || room.closed_reason !== "game_over") {
      throw new OnlineGameServiceError("No rematch request can be cancelled.");
    }

    const sessionResult = await client.query<GameSessionRow>(
      `
        SELECT ${gameSessionSelectFields("game_sessions")}
        FROM game_sessions
        JOIN users AS white_user ON white_user.id = game_sessions.white_user_id
        JOIN users AS black_user ON black_user.id = game_sessions.black_user_id
        LEFT JOIN users AS winner_user ON winner_user.id = game_sessions.winner_user_id
        WHERE game_sessions.room_id = $1
        ORDER BY game_sessions.game_number DESC
        LIMIT 1
        FOR UPDATE OF game_sessions
      `,
      [room.id],
    );
    const latestSession = sessionResult.rows[0];
    if (!latestSession || latestSession.status !== "completed") {
      throw new OnlineGameServiceError("No rematch request can be cancelled.");
    }

    const playerColor = getPlayerColor(latestSession, userId);
    const requestColumn =
      playerColor === "white"
        ? "white_rematch_requested_at"
        : "black_rematch_requested_at";
    const requestExists = Boolean(
      playerColor === "white"
        ? latestSession.white_rematch_requested_at
        : latestSession.black_rematch_requested_at,
    );

    if (requestExists) {
      const cancelUpdate = await client.query(
        `
          UPDATE game_sessions
          SET ${requestColumn} = NULL,
              state_revision = state_revision + 1,
              updated_at = clock_timestamp()
          WHERE id = $1
            AND room_id = $2
            AND status = 'completed'
            AND ${requestColumn} IS NOT NULL
        `,
        [latestSession.id, room.id],
      );
      if (cancelUpdate.rowCount !== 1) {
        throw new OnlineGameServiceError("The rematch request could not be cancelled.");
      }
    }

    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      await rollbackTransaction(client);
    }
    throw error;
  } finally {
    client.release();
  }

  if (!room) {
    throw new Error("Committed rematch cancellation has no room.");
  }
  return room.room_code;
}

export async function startNewGameFromRoom(
  roomCodeInput: string,
  userId: number,
): Promise<StartNewGameResult> {
  const result = await closeRoomAndCreateNewRoom(roomCodeInput, userId);

  try {
    activeGames.delete(result.latestGameSessionId);
  } catch {
    // PostgreSQL is authoritative; cache maintenance cannot undo this transition.
  }

  return {
    oldRoomCode: result.oldRoom.roomCode,
    newRoomCode: result.newRoom.roomCode,
    requesterUserId: userId,
    opponentUserId: result.opponentUserId,
  };
}
