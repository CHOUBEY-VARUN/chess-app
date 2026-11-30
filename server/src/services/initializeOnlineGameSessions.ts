import type { PoolClient } from "pg";
import { pool } from "../db";
import { createInitialGameSession } from "./gameSessionService";

type ActiveRoomRow = {
  id: number;
  host_user_id: number;
  opponent_user_id: number;
};

type SessionRow = {
  id: number;
  game_number: number;
  white_user_id: number;
  black_user_id: number;
  clock_started_at: Date | null;
};

async function rollback(client: PoolClient) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the initialization error.
  }
}

/**
 * Repairs sessions left by the pre-clock lazy-creation lifecycle. This runs
 * once before the HTTP/socket server accepts traffic and is safe to repeat.
 */
export async function initializeOnlineGameSessions() {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;

    const rooms = await client.query<ActiveRoomRow>(`
      SELECT id, host_user_id, opponent_user_id
      FROM rooms
      WHERE status = 'active'
        AND closed_reason IS NULL
        AND opponent_user_id IS NOT NULL
      ORDER BY id
      FOR UPDATE
    `);

    for (const room of rooms.rows) {
      const activeSessionResult = await client.query<SessionRow>(
        `
          SELECT id, game_number, white_user_id, black_user_id, clock_started_at
          FROM game_sessions
          WHERE room_id = $1
            AND status = 'active'
          ORDER BY game_number DESC
          LIMIT 1
          FOR UPDATE
        `,
        [room.id],
      );
      const activeSession = activeSessionResult.rows[0];

      if (activeSession) {
        if (activeSession.clock_started_at === null) {
          await client.query(
            `
              UPDATE game_sessions
              SET clock_started_at = clock_timestamp(),
                  updated_at = clock_timestamp()
              WHERE id = $1
                AND status = 'active'
                AND clock_started_at IS NULL
            `,
            [activeSession.id],
          );
        }

        continue;
      }

      const latestSessionResult = await client.query<SessionRow>(
        `
          SELECT id, game_number, white_user_id, black_user_id, clock_started_at
          FROM game_sessions
          WHERE room_id = $1
          ORDER BY game_number DESC
          LIMIT 1
          FOR UPDATE
        `,
        [room.id],
      );
      const latestSession = latestSessionResult.rows[0];

      await createInitialGameSession(client, {
        roomId: room.id,
        gameNumber: latestSession ? latestSession.game_number + 1 : 1,
        whiteUserId: latestSession?.black_user_id ?? room.host_user_id,
        blackUserId: latestSession?.white_user_id ?? room.opponent_user_id,
      });
    }

    await client.query("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      await rollback(client);
    }

    throw error;
  } finally {
    client.release();
  }
}
