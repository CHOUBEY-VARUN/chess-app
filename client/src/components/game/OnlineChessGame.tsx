import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard, type ChessboardOptions } from "react-chessboard";
import ChessClockRow from "./ChessClockRow";
import {
  createOnlineChessSocket,
  type OnlineChessSocket,
  type OnlineGameState,
  type PlayerColor,
} from "../../sockets/socket";

type OnlineChessGameProps = {
  roomCode: string;
  token: string;
  className?: string;
  onRedirectToRoom?: (roomCode: string) => void;
  onRedirectToLobby?: (message: string) => void;
};

type ConnectionStatus = "connecting" | "connected" | "disconnected";

const CLOCK_REFRESH_MS = 100;

const COLOR_LABELS: Record<PlayerColor, string> = {
  white: "White",
  black: "Black",
};

const RESULT_LABELS: Record<NonNullable<OnlineGameState["result"]>, string> = {
  white_win: "White wins",
  black_win: "Black wins",
  draw: "Draw",
};

const PIECE_COLOR_PREFIX: Record<PlayerColor, "w" | "b"> = {
  white: "w",
  black: "b",
};

function getConnectionLabel(status: ConnectionStatus) {
  switch (status) {
    case "connecting":
      return "Connecting";
    case "connected":
      return "Connected";
    case "disconnected":
      return "Disconnected";
    default:
      return status;
  }
}

function getPostGameTitle(gameState: OnlineGameState) {
  if (gameState.endedReason === "timeout") {
    const winner =
      gameState.winnerUsername ??
      (gameState.result === "white_win"
        ? "White"
        : gameState.result === "black_win"
          ? "Black"
          : "The opponent");
    return `${winner} wins on time`;
  }

  if (gameState.winnerUsername) {
    return `${gameState.winnerUsername} wins`;
  }

  if (gameState.result) {
    return RESULT_LABELS[gameState.result];
  }

  return "Game over";
}

function OnlineChessGame({
  roomCode,
  token,
  className = "",
  onRedirectToRoom,
  onRedirectToLobby,
}: OnlineChessGameProps) {
  const socketRef = useRef<OnlineChessSocket | null>(null);
  const clientMoveEmittedAtRef = useRef(new Map<string, number>());
  const clientMoveReceivedAtRef = useRef(
    new Map<string, { receivedAt: number; serverEmittedAtEpochMs?: number }>(),
  );
  const [gameState, setGameState] = useState<OnlineGameState | null>(null);
  const gameStateRef = useRef<OnlineGameState | null>(null);
  const [clockSnapshotReceivedAt, setClockSnapshotReceivedAt] = useState(0);
  const [clockNow, setClockNow] = useState(0);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  const applyGameState = useCallback((nextState: OnlineGameState) => {
    const currentState = gameStateRef.current;
    if (currentState?.roomCode === nextState.roomCode) {
      if (nextState.gameNumber < currentState.gameNumber) {
        return false;
      }

      if (nextState.gameSessionId === currentState.gameSessionId) {
        if (nextState.stateRevision < currentState.stateRevision) {
          return false;
        }

        if (nextState.stateRevision === currentState.stateRevision) {
          if (nextState.serverTimestamp <= currentState.serverTimestamp) {
            return false;
          }

          const refreshedState = {
            ...currentState,
            whiteRemainingMs: nextState.whiteRemainingMs,
            blackRemainingMs: nextState.blackRemainingMs,
            clockStartedAt: nextState.clockStartedAt,
            activeClockSide: nextState.activeClockSide,
            clockExpired: nextState.clockExpired,
            serverTimestamp: nextState.serverTimestamp,
          };
          setClockSnapshotReceivedAt(performance.now());
          gameStateRef.current = refreshedState;
          setGameState(refreshedState);
          return true;
        }
      }
    }

    setClockSnapshotReceivedAt(performance.now());
    gameStateRef.current = nextState;
    setGameState(nextState);
    return true;
  }, []);

  useEffect(() => {
    const timerId = window.setInterval(() => {
      setClockNow(performance.now());
    }, CLOCK_REFRESH_MS);

    return () => window.clearInterval(timerId);
  }, []);

  useEffect(() => {
    const socket = createOnlineChessSocket(token);
    socketRef.current = socket;

    socket.on("connect", () => {
      setConnectionStatus("connected");
      setConnectionError(null);
      socket.emit("joinRoom", { roomCode });
    });

    socket.on("connect_error", (error) => {
      setConnectionStatus("disconnected");
      setSelectedSquare(null);
      setConnectionError(error.message || "Could not connect to the game.");
    });

    socket.on("disconnect", (reason) => {
      setConnectionStatus("disconnected");
      setSelectedSquare(null);

      if (reason !== "io client disconnect") {
        setConnectionError("Disconnected from the game server.");
      }
    });

    socket.on("gameState", (state) => {
      const receivedAt = performance.now();
      if (state.diagnosticMoveId) {
        clientMoveReceivedAtRef.current.set(state.diagnosticMoveId, {
          receivedAt,
          serverEmittedAtEpochMs: state.diagnosticServerEmittedAtEpochMs,
        });
      }
      if (!applyGameState(state)) {
        if (state.diagnosticMoveId) {
          clientMoveReceivedAtRef.current.delete(state.diagnosticMoveId);
        }
        return;
      }

      if (state.diagnosticMoveId) {
        const moveId = state.diagnosticMoveId;
        const emittedAt = clientMoveEmittedAtRef.current.get(moveId);
        console.info(JSON.stringify({
          type: "online_move_client_receive",
          moveId,
          playerColor: state.playerColor,
          clientEmitToReceiveMs:
            emittedAt === undefined ? null : receivedAt - emittedAt,
          serverToClientDeliveryApproxMs:
            state.diagnosticServerEmittedAtEpochMs === undefined
              ? null
              : Date.now() - state.diagnosticServerEmittedAtEpochMs,
        }));
        clientMoveEmittedAtRef.current.delete(moveId);
      }

      setSelectedSquare(null);
      setConnectionError(null);
      setMoveError(null);
    });

    socket.on("gameOver", (state) => {
      if (!applyGameState(state)) {
        return;
      }

      setSelectedSquare(null);
      setMoveError(null);
    });

    socket.on("rematchUpdated", (state) => {
      if (!applyGameState(state)) {
        return;
      }

      setSelectedSquare(null);
      setMoveError(null);
    });

    socket.on("rematchStarted", (state) => {
      if (!applyGameState(state)) {
        return;
      }

      setSelectedSquare(null);
      setConnectionError(null);
      setMoveError(null);
    });

    socket.on("roomClosed", (payload) => {
      setConnectionError(payload.message);
      setSelectedSquare(null);
    });

    socket.on("redirectToRoom", (payload) => {
      onRedirectToRoom?.(payload.roomCode);
    });

    socket.on("redirectToLobby", (payload) => {
      onRedirectToLobby?.(payload.message);
    });

    socket.on("roomError", (error) => {
      setConnectionError(error.message);
    });

    socket.on("moveRejected", (error) => {
      setMoveError(error.message);
      setSelectedSquare(null);
    });

    socket.connect();

    return () => {
      socketRef.current = null;
      socket.disconnect();
    };
  }, [applyGameState, onRedirectToLobby, onRedirectToRoom, roomCode, token]);

  useLayoutEffect(() => {
    const moveId = gameState?.diagnosticMoveId;
    if (!moveId) {
      return;
    }

    const received = clientMoveReceivedAtRef.current.get(moveId);
    if (!received) {
      return;
    }

    console.info(JSON.stringify({
      type: "online_move_client_render",
      moveId,
      playerColor: gameState.playerColor,
      clientEventToReactCommitMs: performance.now() - received.receivedAt,
    }));
    clientMoveReceivedAtRef.current.delete(moveId);
  }, [gameState]);

  const isMyTurn = Boolean(
    gameState && gameState.turn === gameState.playerColor,
  );

  const canInteract = Boolean(
    gameState && connectionStatus === "connected" && !gameState.isGameOver,
  );

  const elapsedSinceClockSnapshot = Math.max(
    0,
    clockNow - (clockSnapshotReceivedAt || clockNow),
  );
  const getDisplayedClock = (side: PlayerColor) => {
    if (!gameState) {
      return 0;
    }

    const remainingMs =
      side === "white" ? gameState.whiteRemainingMs : gameState.blackRemainingMs;
    const isRunning =
      gameState.gameStatus === "active" &&
      gameState.clockStartedAt !== null &&
      gameState.activeClockSide === side &&
      !gameState.clockExpired;

    return isRunning
      ? Math.max(0, remainingMs - elapsedSinceClockSnapshot)
      : remainingMs;
  };

  const whiteDisplayedMs = getDisplayedClock("white");
  const blackDisplayedMs = getDisplayedClock("black");
  const whiteClockFlagged = Boolean(
    gameState &&
      ((gameState.clockExpired && gameState.activeClockSide === "white") ||
        (gameState.endedReason === "timeout" && gameState.turn === "white")),
  );
  const blackClockFlagged = Boolean(
    gameState &&
      ((gameState.clockExpired && gameState.activeClockSide === "black") ||
        (gameState.endedReason === "timeout" && gameState.turn === "black")),
  );

  const legalDestinations = useMemo(() => {
    if (!gameState || !selectedSquare || !canInteract || !isMyTurn) {
      return [];
    }

    const currentPosition = new Chess(gameState.fen);
    return currentPosition
      .moves({ square: selectedSquare, verbose: true })
      .map((move) => move.to);
  }, [canInteract, gameState, isMyTurn, selectedSquare]);

  const sendMove = useCallback((sourceSquare: string, targetSquare: string) => {
    if (!gameState || !canInteract || !isMyTurn || !socketRef.current?.connected) {
      return false;
    }

    while (clientMoveEmittedAtRef.current.size >= 16) {
      const oldestMoveId = clientMoveEmittedAtRef.current.keys().next().value;
      if (oldestMoveId === undefined) {
        break;
      }
      clientMoveEmittedAtRef.current.delete(oldestMoveId);
    }

    const moveId = globalThis.crypto.randomUUID();
    const clientSentAtEpochMs = Date.now();
    const clientSentAtMonotonicMs = performance.now();
    clientMoveEmittedAtRef.current.set(moveId, clientSentAtMonotonicMs);
    socketRef.current.emit("makeMove", {
      roomCode,
      from: sourceSquare,
      to: targetSquare,
      promotion: "q",
      diagnostic: { moveId, clientSentAtEpochMs },
    });
    console.info(JSON.stringify({
      type: "online_move_client_emit",
      moveId,
      playerColor: gameState.playerColor,
      clientSentAtMonotonicMs,
    }));
    setSelectedSquare(null);
    setMoveError(null);
    return true;
  }, [canInteract, gameState, isMyTurn, roomCode]);

  const handleSquareClick = useCallback(({ piece, square }: Parameters<NonNullable<ChessboardOptions["onSquareClick"]>>[0]) => {
    if (!gameState || !canInteract || !isMyTurn) {
      setSelectedSquare(null);
      return;
    }

    if (selectedSquare && legalDestinations.includes(square as Square)) {
      sendMove(selectedSquare, square);
      return;
    }

    if (piece && piece.pieceType[0] === PIECE_COLOR_PREFIX[gameState.playerColor]) {
      setSelectedSquare(square === selectedSquare ? null : square as Square);
      setMoveError(null);
      return;
    }

    setSelectedSquare(null);
  }, [canInteract, gameState, isMyTurn, legalDestinations, selectedSquare, sendMove]);

  const chessboardOptions = useMemo<ChessboardOptions>(
    () => ({
      id: `online-chess-game-board-${roomCode}`,
      position: gameState?.fen,
      boardOrientation: gameState?.playerColor ?? "white",
      showNotation: true,
      showAnimations: true,
      animationDurationInMs: 180,
      allowDragging: canInteract && isMyTurn,
      allowDrawingArrows: false,
      squareStyles: {
        ...(selectedSquare
          ? { [selectedSquare]: { backgroundColor: "var(--square-selected)" } }
          : {}),
        ...Object.fromEntries(
          legalDestinations.map((square) => [square, { backgroundColor: "var(--square-legal)" }]),
        ),
      },
      onSquareClick: handleSquareClick,
      boardStyle: {
        border: "2px solid var(--color-ink-black)",
        borderRadius: "34px",
        overflow: "hidden",
        background: "var(--color-ink-black)",
      },
      lightSquareStyle: {
        backgroundColor: "var(--square-light)",
      },
      darkSquareStyle: {
        backgroundColor: "var(--square-dark)",
      },
      canDragPiece: ({ piece }) => {
        if (!gameState || !canInteract || !isMyTurn) {
          return false;
        }

        return piece.pieceType[0] === PIECE_COLOR_PREFIX[gameState.playerColor];
      },
      onPieceDrop: ({ piece, sourceSquare, targetSquare }) => {
        if (!gameState || !targetSquare) {
          return false;
        }

        if (!canInteract) {
          setMoveError("The game is not ready for moves.");
          return false;
        }

        if (!isMyTurn) {
          setMoveError(`${COLOR_LABELS[gameState.turn]} to move.`);
          return false;
        }

        if (piece.pieceType[0] !== PIECE_COLOR_PREFIX[gameState.playerColor]) {
          setMoveError("You can only move your own pieces.");
          return false;
        }

        if (!socketRef.current?.connected) {
          setMoveError("Still connecting to the game server.");
          return false;
        }

        sendMove(sourceSquare, targetSquare);
        return false;
      },
    }),
    [canInteract, gameState, handleSquareClick, isMyTurn, roomCode, selectedSquare, legalDestinations, sendMove],
  );

  function handleRequestRematch() {
    socketRef.current?.emit("requestRematch", { roomCode });
  }

  function handleCancelRematch() {
    socketRef.current?.emit("cancelRematch", { roomCode });
  }

  function handleStartNewGame() {
    socketRef.current?.emit("startNewGame", { roomCode });
  }

  const rootClassName = ["online-chess-game", className]
    .filter(Boolean)
    .join(" ");

  const connectionLabel = getConnectionLabel(connectionStatus);

  const lastMoveText = gameState?.lastMove
    ? `${COLOR_LABELS[gameState.lastMove.color]} played ${gameState.lastMove.san}`
    : null;

  const showPostGameActions = Boolean(
    gameState?.isGameOver && gameState.canStartNewGame,
  );

  return (
    <section className={rootClassName} aria-label="Online chess game">
      <div className="online-chess-game__board-column">
        {gameState && (
          <ChessClockRow
            label="Black"
            remainingMs={blackDisplayedMs}
            isActive={
              gameState.gameStatus === "active" &&
              gameState.activeClockSide === "black" &&
              !gameState.clockExpired
            }
            isFlagged={blackClockFlagged}
          />
        )}

        <div className="online-chess-game__board-wrap">
          {gameState ? (
            <Chessboard options={chessboardOptions} />
          ) : (
            <div className="online-chess-game__board-placeholder">
              Connecting board...
            </div>
          )}
        </div>

        {gameState && (
          <ChessClockRow
            label="White"
            remainingMs={whiteDisplayedMs}
            isActive={
              gameState.gameStatus === "active" &&
              gameState.activeClockSide === "white" &&
              !gameState.clockExpired
            }
            isFlagged={whiteClockFlagged}
          />
        )}
      </div>

      <aside className="online-chess-game__panel">
        <div className="online-chess-game__status-block">
          <p className="eyebrow">Online game</p>
          <h2>{gameState?.statusText ?? "Connecting to game"}</h2>
          <p>
            Turn:{" "}
            {gameState ? COLOR_LABELS[gameState.turn] : "Waiting for state"}
          </p>
        </div>

        <ul className="online-chess-game__facts">
          <li>
            Color:{" "}
            {gameState ? COLOR_LABELS[gameState.playerColor] : "Assigning"}
          </li>
          <li>
            Game: {gameState ? `#${gameState.gameNumber}` : "Preparing"}
          </li>
          <li>
            Connection:{" "}
            <span
              className={`online-chess-game__connection online-chess-game__connection--${connectionStatus}`}
            >
              {connectionLabel}
            </span>
          </li>
          <li>{isMyTurn ? "Your move" : "Waiting for opponent"}</li>
        </ul>

        {lastMoveText && (
          <p className="online-chess-game__message" aria-live="polite">
            {lastMoveText}
          </p>
        )}

        {connectionError && (
          <p className="online-chess-game__error" role="alert">
            {connectionError}
          </p>
        )}

        {moveError && (
          <p className="online-chess-game__error" role="alert">
            {moveError}
          </p>
        )}

        {showPostGameActions && gameState && (
          <div className="online-chess-game__post-game">
            <div className="online-chess-game__post-game-copy">
              <p className="eyebrow">Game over</p>
              <h3>{getPostGameTitle(gameState)}</h3>
              <p>
                Request a rematch to keep this room. Both players must agree,
                and colors flip for the next game.
              </p>
            </div>

            {gameState.rematch.requestedByOpponent &&
              !gameState.rematch.requestedByYou && (
                <p className="online-chess-game__message">
                  Your opponent requested a rematch.
                </p>
              )}

            {gameState.rematch.requestedByYou &&
              !gameState.rematch.bothRequested && (
                <p className="online-chess-game__message">
                  Waiting for your opponent to accept the rematch.
                </p>
              )}

            <div className="online-chess-game__post-game-actions">
              {gameState.rematch.requestedByYou ? (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={handleCancelRematch}
                >
                  Cancel rematch
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-button"
                  onClick={handleRequestRematch}
                >
                  Rematch
                </button>
              )}

              <button
                type="button"
                className="secondary-button"
                onClick={handleStartNewGame}
              >
                New game
              </button>
            </div>
          </div>
        )}
      </aside>
    </section>
  );
}

export default OnlineChessGame;
