import { useCallback, useMemo, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard, type ChessboardOptions } from "react-chessboard";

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
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [lastMove, setLastMove] = useState<string | null>(initialLastMove);
  const [moveError, setMoveError] = useState<string | null>(null);

  const currentTurn = TURN_LABELS[game.turn()];
  const isGameOver = game.isGameOver();
  const status = getGameStatus(game);

  function resetGame() {
    setGame(createGame(initialFen));
    setSelectedSquare(null);
    setLastMove(null);
    setMoveError(null);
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
    if (isGameOver) {
      return false;
    }

    const piece = game.get(sourceSquare as Square);
    if (!piece || piece.color !== game.turn()) {
      setMoveError(`${currentTurn} to move.`);
      return false;
    }

    const nextGame = new Chess(game.fen());

    try {
      const move = nextGame.move({
        from: sourceSquare as Square,
        to: targetSquare as Square,
        promotion: "q",
      });

      setGame(nextGame);
      setSelectedSquare(null);
      const moveLabel = `${TURN_LABELS[move.color]} played ${move.san}`;
      setLastMove(moveLabel);
      setMoveError(null);
      onMove?.(nextGame.fen(), moveLabel);
      return true;
    } catch {
      setMoveError("Illegal move. Try a legal chess move.");
      return false;
    }
  }, [currentTurn, game, isGameOver, onMove]);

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
      <div className="local-chess-game__board-wrap">
        <Chessboard options={chessboardOptions} />
      </div>

      {!boardOnly && <aside className="local-chess-game__panel">
        <div className="local-chess-game__status-block">
          <p className="eyebrow">Current game</p>
          <h2>{status}</h2>
          <p>Turn: {currentTurn}</p>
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
