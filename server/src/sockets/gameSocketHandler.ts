import type { Server } from "socket.io";
import { performance } from "node:perf_hooks";
import {
  cancelRematch,
  getOnlineGameState,
  joinOnlineGameWithTimeoutResult,
  makeOnlineMove,
  OnlineGameServiceError,
  requestRematch,
  startNewGameFromRoom,
  type OnlineMoveResult,
} from "../services/onlineGameService";
import { getRoomByCodeForUser, RoomServiceError } from "../services/roomService";
import type {
  AuthenticatedSocket,
  AuthenticatedSocketData,
  ClientToServerEvents,
  InterServerEvents,
  JoinRoomPayload,
  MakeMovePayload,
  PromotionPiece,
  RoomActionPayload,
  ServerToClientEvents,
} from "../types/socket";

type OnlineChessServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  AuthenticatedSocketData
>;

const PROMOTION_PIECES: readonly PromotionPiece[] = ["q", "r", "b", "n"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPromotionPiece(value: string): value is PromotionPiece {
  return PROMOTION_PIECES.includes(value as PromotionPiece);
}

function parseJoinRoomPayload(payload: unknown): JoinRoomPayload {
  if (!isRecord(payload) || typeof payload.roomCode !== "string") {
    throw new OnlineGameServiceError("Room code is required.");
  }

  return {
    roomCode: payload.roomCode,
  };
}

function parseRoomActionPayload(payload: unknown): RoomActionPayload {
  if (!isRecord(payload) || typeof payload.roomCode !== "string") {
    throw new OnlineGameServiceError("Room code is required.");
  }

  return {
    roomCode: payload.roomCode,
  };
}

function parseMakeMovePayload(payload: unknown): MakeMovePayload {
  if (
    !isRecord(payload) ||
    typeof payload.roomCode !== "string" ||
    typeof payload.from !== "string" ||
    typeof payload.to !== "string"
  ) {
    throw new OnlineGameServiceError("Move payload is invalid.");
  }

  let promotion: PromotionPiece | undefined;
  if (payload.promotion !== undefined) {
    if (typeof payload.promotion !== "string") {
      throw new OnlineGameServiceError("Promotion piece is invalid.");
    }

    const normalizedPromotion = payload.promotion.toLowerCase();
    if (!isPromotionPiece(normalizedPromotion)) {
      throw new OnlineGameServiceError("Promotion piece is invalid.");
    }
    promotion = normalizedPromotion;
  }

  const diagnostic = isRecord(payload.diagnostic) &&
    typeof payload.diagnostic.moveId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      payload.diagnostic.moveId,
    ) &&
    typeof payload.diagnostic.clientSentAtEpochMs === "number" &&
    Number.isSafeInteger(payload.diagnostic.clientSentAtEpochMs)
    ? {
        moveId: payload.diagnostic.moveId,
        clientSentAtEpochMs: payload.diagnostic.clientSentAtEpochMs,
      }
    : undefined;

  return {
    roomCode: payload.roomCode,
    from: payload.from,
    to: payload.to,
    ...(promotion ? { promotion } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  };
}

function getErrorMessage(error: unknown, fallbackMessage: string) {
  if (
    error instanceof OnlineGameServiceError ||
    error instanceof RoomServiceError
  ) {
    return error.message;
  }

  console.error(fallbackMessage, error);
  return fallbackMessage;
}

export async function emitGameStateToRoom(io: OnlineChessServer, roomCode: string) {
  const sockets = await io.in(roomCode).fetchSockets();

  await Promise.all(
    sockets.map(async (playerSocket) => {
      try {
        const state = await getOnlineGameState(
          roomCode,
          playerSocket.data.user.id,
        );

        playerSocket.emit("gameState", state);

        if (state.isGameOver) {
          playerSocket.emit("gameOver", state);
        }
      } catch (error) {
        playerSocket.emit("roomError", {
          message: getErrorMessage(error, "Failed to sync game state."),
        });
      }
    }),
  );
}

async function emitCommittedMoveToRoom(
  io: OnlineChessServer,
  result: OnlineMoveResult,
) {
  const sockets = await io.in(result.roomCode).fetchSockets();

  await Promise.all(
    sockets.map(async (playerSocket) => {
      const committedPlayer = result.states.find(
        ({ userId }) => userId === playerSocket.data.user.id,
      );

      // Room membership is authorized on join; retain a participant check here
      // so stale or unrelated room members never receive game state.
      if (!committedPlayer) {
        return;
      }

      const serverEmittedAtEpochMs = Date.now();
      const emittedAt = performance.now();
      const state = {
        ...committedPlayer.state,
        diagnosticMoveId: result.diagnostics.moveId,
        diagnosticServerEmittedAtEpochMs: serverEmittedAtEpochMs,
      };
      playerSocket.emit("gameState", state);

      if (state.isGameOver) {
        playerSocket.emit("gameOver", state);
      }

      console.info(JSON.stringify({
        type: "online_move_server",
        moveId: result.diagnostics.moveId,
        recipientColor: state.playerColor,
        clientToServerArrivalApproxMs:
          result.diagnostics.clientSentAtEpochMs === null
            ? null
            : result.diagnostics.serverReceivedAtEpochMs -
              result.diagnostics.clientSentAtEpochMs,
        dbConnectionWaitMs: result.diagnostics.dbConnectionWaitMs,
        snapshotQueryMs: result.diagnostics.snapshotQueryMs,
        casStatementMs: result.diagnostics.casStatementMs,
        totalMoveServiceMs: result.diagnostics.totalMoveServiceMs,
        postPersistenceBroadcastPreparationMs:
          emittedAt - result.diagnostics.afterPersistenceMonotonicMs,
        serverMoveHandlerToEmitMs:
          emittedAt - result.diagnostics.serverReceivedAtMonotonicMs,
        serverToClientEmitAtEpochMs: serverEmittedAtEpochMs,
      }));
    }),
  );
}

async function emitRematchUpdated(io: OnlineChessServer, roomCode: string) {
  const sockets = await io.in(roomCode).fetchSockets();

  await Promise.all(
    sockets.map(async (playerSocket) => {
      try {
        const state = await getOnlineGameState(
          roomCode,
          playerSocket.data.user.id,
        );

        playerSocket.emit("rematchUpdated", state);
      } catch (error) {
        playerSocket.emit("roomError", {
          message: getErrorMessage(error, "Failed to sync rematch state."),
        });
      }
    }),
  );
}

async function emitRematchStarted(io: OnlineChessServer, roomCode: string) {
  const sockets = await io.in(roomCode).fetchSockets();

  await Promise.all(
    sockets.map(async (playerSocket) => {
      try {
        const state = await getOnlineGameState(
          roomCode,
          playerSocket.data.user.id,
        );

        playerSocket.emit("rematchStarted", state);
        playerSocket.emit("gameState", state);
      } catch (error) {
        playerSocket.emit("roomError", {
          message: getErrorMessage(error, "Failed to start rematch."),
        });
      }
    }),
  );
}

export function registerGameSocketHandlers(
  io: OnlineChessServer,
  socket: AuthenticatedSocket,
) {
  socket.on("joinRoom", async (payload: unknown) => {
    let authorizedRoomCode: string | null = null;

    try {
      const { roomCode } = parseJoinRoomPayload(payload);
      const authorizedRoom = await getRoomByCodeForUser(
        roomCode,
        socket.data.user.id,
      );
      authorizedRoomCode = authorizedRoom.roomCode;
      await socket.join(authorizedRoomCode);

      const { state, timeoutFinalized } = await joinOnlineGameWithTimeoutResult(
        authorizedRoomCode,
        socket.data.user.id,
      );

      if (timeoutFinalized) {
        await emitGameStateToRoom(io, state.roomCode);
        return;
      }

      socket.emit("gameState", state);

      if (state.isGameOver) {
        socket.emit("gameOver", state);
      }
    } catch (error) {
      if (authorizedRoomCode) {
        try {
          await socket.leave(authorizedRoomCode);
        } catch {
          // Preserve the state-retrieval error reported to this socket.
        }
      }
      socket.emit("roomError", {
        message: getErrorMessage(error, "Failed to join room."),
      });
    }
  });

  socket.on("makeMove", async (payload: unknown) => {
    const serverReceivedAtMonotonicMs = performance.now();
    const serverReceivedAtEpochMs = Date.now();
    try {
      const movePayload = parseMakeMovePayload(payload);
      const result = await makeOnlineMove(movePayload, socket.data.user.id, {
        serverReceivedAtMonotonicMs,
        serverReceivedAtEpochMs,
      });
      await emitCommittedMoveToRoom(io, result);
    } catch (error) {
      socket.emit("moveRejected", {
        message: getErrorMessage(error, "Move rejected."),
      });
    }
  });

  socket.on("requestRematch", async (payload: unknown) => {
    try {
      const { roomCode } = parseRoomActionPayload(payload);
      const result = await requestRematch(roomCode, socket.data.user.id);

      if (result.started) {
        await emitRematchStarted(io, result.roomCode);
      } else {
        await emitRematchUpdated(io, result.roomCode);
      }
    } catch (error) {
      socket.emit("roomError", {
        message: getErrorMessage(error, "Failed to request rematch."),
      });
    }
  });

  socket.on("cancelRematch", async (payload: unknown) => {
    try {
      const { roomCode } = parseRoomActionPayload(payload);
      const updatedRoomCode = await cancelRematch(
        roomCode,
        socket.data.user.id,
      );

      await emitRematchUpdated(io, updatedRoomCode);
    } catch (error) {
      socket.emit("roomError", {
        message: getErrorMessage(error, "Failed to cancel rematch."),
      });
    }
  });

  socket.on("startNewGame", async (payload: unknown) => {
    try {
      const { roomCode } = parseRoomActionPayload(payload);
      const result = await startNewGameFromRoom(
        roomCode,
        socket.data.user.id,
      );
      const sockets = await io.in(result.oldRoomCode).fetchSockets();

      await Promise.all(
        sockets.map(async (playerSocket) => {
          playerSocket.emit("roomClosed", {
            roomCode: result.oldRoomCode,
            reason: "new_game",
            message:
              "This room was closed because a player started a new game.",
          });

          if (playerSocket.data.user.id === result.requesterUserId) {
            playerSocket.emit("redirectToRoom", {
              roomCode: result.newRoomCode,
              reason: "new_game",
            });
          } else if (playerSocket.data.user.id === result.opponentUserId) {
            playerSocket.emit("redirectToLobby", {
              reason: "opponent_started_new_game",
              message:
                "Your opponent started a new game. You can join or start another room.",
            });
          }

          await playerSocket.leave(result.oldRoomCode);
        }),
      );
    } catch (error) {
      socket.emit("roomError", {
        message: getErrorMessage(error, "Failed to start a new game."),
      });
    }
  });

  socket.on("disconnect", (reason) => {
    console.log(
      `Socket disconnected: ${socket.id} user=${socket.data.user.id} reason=${reason}`,
    );
  });
}
