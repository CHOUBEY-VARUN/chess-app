import { useLocation } from "react-router-dom";
import LocalChessGame from "../components/game/LocalChessGame";
import PillNav from "../components/shared/PillNav";
import "./LocalGame.css";

function LocalGame() {
  const location = useLocation();
  const gameState = location.state as {
    initialFen?: unknown;
    lastMove?: unknown;
  } | null;
  const initialFen =
    typeof gameState?.initialFen === "string" ? gameState.initialFen : undefined;
  const initialLastMove =
    typeof gameState?.lastMove === "string" ? gameState.lastMove : null;

  return (
    <div className="local-game-page">
      <PillNav />

      <main className="local-game-main">
        <section className="local-game-hero">
          <p className="eyebrow">Same-device chess</p>
          <h1>Play a local game.</h1>
          <p>
            Take turns on one device. Moves are checked by chess.js, so illegal
            moves stay off the board.
          </p>
        </section>

        <div className="local-game-card">
          <LocalChessGame
            key={initialFen ?? "fresh-game"}
            initialFen={initialFen}
            initialLastMove={initialLastMove}
          />
        </div>
      </main>
    </div>
  );
}

export default LocalGame;
