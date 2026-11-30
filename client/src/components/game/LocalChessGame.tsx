import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard, type ChessboardOptions } from "react-chessboard";
import ChessClockRow from "./ChessClockRow";

type LocalChessGameProps = {
  className?: string;
  initialFen?: string;
  initialLastMove?: string | null;
  boardOnly?: boolean;
  onMove?: (fen: string, lastMove: string) => void;
};

const TURN_LABELS = {
  w: "White",
  b: "Black",
} as const;

const INITIAL_CLOCK_MS = 10 * 60 * 1000;
const CLOCK_REFRESH_MS = 100;

type ClockSide = "w" | "b";

type ClockState = {
  whiteMs: number;
  blackMs: number;
  activeSide: ClockSide | null;
  startedAt: number | null;
  flaggedSide: ClockSide | null;
};

type ClockDisplay = Pick<ClockState, "whiteMs" | "blackMs" | "flaggedSide">;

function createClockState(activeSide: ClockSide | null): ClockState {
  return {
    whiteMs: INITIAL_CLOCK_MS,
    blackMs: INITIAL_CLOCK_MS,
    activeSide,
    startedAt: activeSide ? performance.now() : null,
    flaggedSide: null,
  };
}

function getClockBalance(clock: ClockState, side: ClockSide) {
  return side === "w" ? clock.whiteMs : clock.blackMs;
}

function setClockBalance(clock: ClockState, side: ClockSide, value: number): ClockState {
  return side === "w"
    ? { ...clock, whiteMs: value }
    : { ...clock, blackMs: value };
}

function getRemainingMs(clock: ClockState, side: ClockSide, now: number) {
  const balance = getClockBalance(clock, side);
  if (clock.activeSide !== side || clock.startedAt === null) {
    return balance;
  }

  return Math.max(0, balance - (now - clock.startedAt));
}

function createGame(initialFen?: string) {
  return initialFen ? new Chess(initialFen) : new Chess();
}

function getWinner(game: Chess) {
  return game.turn() === "w" ? "Black" : "White";
}

function getGameStatus(game: Chess) {
  const currentTurn = TURN_LABELS[game.turn()];

  if (game.isCheckmate()) {
    return `Checkmate. ${getWinner(game)} wins.`;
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

function LocalChessGame({
  className = "",
  initialFen,
  initialLastMove = null,
  boardOnly = false,
  onMove,
}: LocalChessGameProps) {
  const [game, setGame] = useState(() => createGame(initialFen));
  const gameRef = useRef(game);
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [lastMove, setLastMove] = useState<string | null>(initialLastMove);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [clock, setClock] = useState(() =>
    createClockState(!boardOnly && !game.isGameOver() ? game.turn() : null),
  );
  const clockRef = useRef(clock);
  const [clockDisplay, setClockDisplay] = useState<ClockDisplay>(() => ({
    whiteMs: clock.whiteMs,
    blackMs: clock.blackMs,
    flaggedSide: null,
  }));

  const currentTurn = TURN_LABELS[game.turn()];
  const isTimedOut = clock.flaggedSide !== null;
  const isGameOver = game.isGameOver() || isTimedOut;
  const status = isTimedOut
    ? `Time out. ${TURN_LABELS[clock.flaggedSide === "w" ? "b" : "w"]} wins.`
    : getGameStatus(game);

  const updateClock = useCallback((nextClock: ClockState) => {
    clockRef.current = nextClock;
    setClock(nextClock);
    setClockDisplay({
      whiteMs: nextClock.whiteMs,
      blackMs: nextClock.blackMs,
      flaggedSide: nextClock.flaggedSide,
    });
  }, []);

  useEffect(() => {
    if (boardOnly) {
      return;
    }

    const timerId = window.setInterval(() => {
      const currentClock = clockRef.current;
      if (currentClock.activeSide === null || currentClock.startedAt === null) {
        return;
      }

      const now = performance.now();
      const remainingMs = getRemainingMs(currentClock, currentClock.activeSide, now);
      if (remainingMs <= 0) {
        const timedOutClock = setClockBalance(currentClock, currentClock.activeSide, 0);
        updateClock({
          ...timedOutClock,
          activeSide: null,
          startedAt: null,
          flaggedSide: currentClock.activeSide,
        });
        return;
      }

      setClockDisplay({
        whiteMs: getRemainingMs(currentClock, "w", now),
        blackMs: getRemainingMs(currentClock, "b", now),
        flaggedSide: null,
      });
    }, CLOCK_REFRESH_MS);

    return () => window.clearInterval(timerId);
  }, [boardOnly, updateClock]);

  function resetGame() {
    const freshGame = createGame(initialFen);
    gameRef.current = freshGame;
    setGame(freshGame);
    setSelectedSquare(null);
    setLastMove(initialLastMove);
    setMoveError(null);
    updateClock(
      createClockState(
        !boardOnly && !freshGame.isGameOver() ? freshGame.turn() : null,
      ),
    );
  }

  const legalDestinations = useMemo(() => {
    if (!selectedSquare || isGameOver) {
      return [];
    }

    const currentPosition = new Chess(game.fen());
    return currentPosition
      .moves({ square: selectedSquare, verbose: true })
      .map((move) => move.to);
  }, [game, isGameOver, selectedSquare]);

  const applyMove = useCallback((sourceSquare: string, targetSquare: string) => {
    if (gameRef.current.isGameOver() || clockRef.current.flaggedSide !== null) {
      return false;
    }

    const currentGame = gameRef.current;
    const now = performance.now();
    const currentClock = clockRef.current;
    if (currentClock.activeSide !== null && currentClock.startedAt !== null) {
      const remainingMs = getRemainingMs(currentClock, currentClock.activeSide, now);
      if (remainingMs <= 0) {
        const timedOutClock = setClockBalance(currentClock, currentClock.activeSide, 0);
        updateClock({
          ...timedOutClock,
          activeSide: null,
          startedAt: null,
          flaggedSide: currentClock.activeSide,
        });
        return false;
      }
    }

    const piece = currentGame.get(sourceSquare as Square);
    if (!piece || piece.color !== currentGame.turn()) {
      setMoveError(`${TURN_LABELS[currentGame.turn()]} to move.`);
      return false;
    }

    const nextGame = new Chess(currentGame.fen());

    try {
      const move = nextGame.move({
        from: sourceSquare as Square,
        to: targetSquare as Square,
        promotion: "q",
      });

      gameRef.current = nextGame;
      setGame(nextGame);
      setSelectedSquare(null);
      const moveLabel = `${TURN_LABELS[move.color]} played ${move.san}`;
      setLastMove(moveLabel);
      setMoveError(null);

      if (!boardOnly && currentClock.activeSide !== null && currentClock.startedAt !== null) {
        const remainingMs = getRemainingMs(currentClock, currentClock.activeSide, now);
        const updatedBalances = setClockBalance(currentClock, currentClock.activeSide, remainingMs);
        if (nextGame.isGameOver()) {
          updateClock({ ...updatedBalances, activeSide: null, startedAt: null });
        } else {
          updateClock({
            ...updatedBalances,
            activeSide: currentClock.activeSide === "w" ? "b" : "w",
            startedAt: now,
          });
        }
      }

      onMove?.(nextGame.fen(), moveLabel);
      return true;
    } catch {
      setMoveError("Illegal move. Try a legal chess move.");
      return false;
    }
  }, [boardOnly, onMove, updateClock]);

  const handleSquareClick = useCallback(({ piece, square }: Parameters<NonNullable<ChessboardOptions["onSquareClick"]>>[0]) => {
    if (isGameOver) {
      setSelectedSquare(null);
      return;
    }

    if (selectedSquare && legalDestinations.includes(square as Square)) {
      applyMove(selectedSquare, square);
      return;
    }

    if (piece && piece.pieceType[0] === game.turn()) {
      setSelectedSquare(square === selectedSquare ? null : square as Square);
      setMoveError(null);
      return;
    }

    setSelectedSquare(null);
  }, [applyMove, game, isGameOver, legalDestinations, selectedSquare]);

  const chessboardOptions = useMemo<ChessboardOptions>(
    () => ({
      id: "local-chess-game-board",
      position: game.fen(),
      boardOrientation: "white",
      showNotation: true,
      showAnimations: true,
      animationDurationInMs: 180,
      allowDragging: !isGameOver,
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
        aspectRatio: "1 / 1",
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
        return !isGameOver && piece.pieceType[0] === game.turn();
      },
      onPieceDrop: ({ piece, sourceSquare, targetSquare }) => {
        if (!targetSquare || isGameOver) {
          return false;
        }

        if (piece.pieceType[0] !== game.turn()) {
          setMoveError(`${currentTurn} to move.`);
          return false;
        }

        return applyMove(sourceSquare, targetSquare);
      },
    }),
    [applyMove, currentTurn, game, handleSquareClick, isGameOver, selectedSquare, legalDestinations],
  );

  const rootClassName = [
    "local-chess-game",
    boardOnly ? "local-chess-game--board-only" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section className={rootClassName} aria-label="Local chess game">
      <div className="local-chess-game__board-column">
        {!boardOnly && (
          <div className="local-chess-game__player-row" role="group" aria-label="Black player">
            <ChessClockRow
              label="Black"
              remainingMs={clockDisplay.blackMs}
              isActive={clock.activeSide === "b" && !isGameOver}
              isFlagged={clockDisplay.flaggedSide === "b"}
            />
          </div>
        )}

        <div className="local-chess-game__board-wrap">
          <Chessboard options={chessboardOptions} />
        </div>

        {!boardOnly && (
          <div className="local-chess-game__player-row" role="group" aria-label="White player">
            <ChessClockRow
              label="White"
              remainingMs={clockDisplay.whiteMs}
              isActive={clock.activeSide === "w" && !isGameOver}
              isFlagged={clockDisplay.flaggedSide === "w"}
            />
          </div>
        )}
      </div>

      {!boardOnly && <aside className="local-chess-game__panel">
        <div className="local-chess-game__status-block">
          <p className="eyebrow">Current game</p>
          <h2>{status}</h2>
          {!isTimedOut && <p>Turn: {currentTurn}</p>}
        </div>

        {lastMove && (
          <p className="local-chess-game__message" aria-live="polite">
            {lastMove}
          </p>
        )}

        {moveError && (
          <p className="local-chess-game__error" role="alert">
            {moveError}
          </p>
        )}

        <button
          type="button"
          className="local-chess-game__reset"
          onClick={resetGame}
        >
          Reset game
        </button>
      </aside>}
    </section>
  );
}

export default LocalChessGame;
