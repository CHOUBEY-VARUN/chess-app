import { pool } from "../db";
import { finalizeOnlineGameTimeout } from "./onlineGameService";

const TIMEOUT_SCAN_INTERVAL_MS = 1_000;

type TimeoutCandidate = { room_code: string };

async function findExpiredClockCandidates() {
  const result = await pool.query<TimeoutCandidate>(
    `
      WITH clock_sample AS MATERIALIZED (
        SELECT clock_timestamp() AS sampled_at
      )
      SELECT DISTINCT rooms.room_code
      FROM rooms
      JOIN game_sessions ON game_sessions.room_id = rooms.id
      CROSS JOIN clock_sample
      WHERE rooms.status = 'active'
        AND rooms.closed_reason IS NULL
        AND game_sessions.status = 'active'
        AND game_sessions.clock_started_at IS NOT NULL
        AND FLOOR(EXTRACT(EPOCH FROM (
          clock_sample.sampled_at - game_sessions.clock_started_at
        )) * 1000) >= CASE split_part(game_sessions.fen, ' ', 2)
          WHEN 'w' THEN game_sessions.white_remaining_ms::numeric
          WHEN 'b' THEN game_sessions.black_remaining_ms::numeric
        END
    `,
  );

  return result.rows;
}

/** Runs one immediate recovery scan, then schedules non-overlapping scans. */
export async function startOnlineGameTimeoutScheduler(
  onTimeoutFinalized: (roomCode: string) => Promise<void>,
) {
  let isRunning = false;
  let stopped = false;

  const runScan = async () => {
    if (isRunning || stopped) {
      return;
    }

    isRunning = true;
    try {
      let candidates: TimeoutCandidate[];
      try {
        candidates = await findExpiredClockCandidates();
      } catch (error) {
        console.error("Failed to scan for expired online games:", error);
        return;
      }

      for (const candidate of candidates) {
        try {
          const result = await finalizeOnlineGameTimeout(candidate.room_code);
          if (result.status === "finalized") {
            await onTimeoutFinalized(result.roomCode);
          }
        } catch (error) {
          // Keep one room's database or broadcast error from blocking others.
          console.error(
            `Failed to finalize timeout for room ${candidate.room_code}:`,
            error,
          );
        }
      }
    } finally {
      isRunning = false;
    }
  };

  await runScan();
  if (stopped) {
    return () => undefined;
  }

  const timer = setInterval(() => {
    void runScan();
  }, TIMEOUT_SCAN_INTERVAL_MS);
  timer.unref();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
