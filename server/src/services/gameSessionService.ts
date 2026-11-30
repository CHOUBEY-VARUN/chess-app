import { Chess } from "chess.js";
import type { PoolClient } from "pg";

type SessionWriter = Pick<PoolClient, "query">;

type InitialGameSessionInput = {
  roomId: number;
  gameNumber: number;
  whiteUserId: number;
  blackUserId: number;
};

const INITIAL_TIME_CONTROL_MS = 600_000;
const STARTING_FEN = new Chess().fen();

/** Inserts the first active session using the caller's existing transaction. */
export async function createInitialGameSession(
  executor: SessionWriter,
  input: InitialGameSessionInput,
) {
  await executor.query(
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
      VALUES ($1, $2, $3, $4, 'active', $5, $6, $6, $6, clock_timestamp())
    `,
    [
      input.roomId,
      input.gameNumber,
      input.whiteUserId,
      input.blackUserId,
      STARTING_FEN,
      INITIAL_TIME_CONTROL_MS,
    ],
  );
}
