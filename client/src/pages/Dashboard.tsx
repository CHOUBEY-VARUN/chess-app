import { useCallback } from "react";
import { Link, useNavigate } from "react-router-dom";
import LocalChessGame from "../components/game/LocalChessGame";
import PillNav from "../components/shared/PillNav";
import { useAuth } from "../hooks/useAuth";
import "./Dashboard.css";

function Dashboard() {
  const { user } = useAuth();
  const navigate = useNavigate();

  const continueLocalGame = useCallback(
    (initialFen: string, lastMove: string) => {
      navigate("/local-game", {
        state: { initialFen, lastMove },
      });
    },
    [navigate],
  );

  return (
    <div className="dashboard-page">
      <PillNav />

      <main className="dashboard-main">
        <section className="dashboard-heading">
          <p className="eyebrow">Your chess room</p>
          <h1>Welcome back{user?.username ? `, ${user.username}` : ""}.</h1>
          <p>Make a move or choose how you’d like to play.</p>
        </section>

        <div className="dashboard-layout">
          <section
            className="dashboard-board-card"
            aria-label="Interactive chessboard preview"
          >
            <LocalChessGame boardOnly onMove={continueLocalGame} />
            <p className="dashboard-board-hint">
              Make your first move as White to continue this game locally.
            </p>
          </section>

          <aside className="dashboard-actions" aria-labelledby="dashboard-actions-title">
            <div>
              <p className="eyebrow">Choose your game</p>
              <h2 id="dashboard-actions-title">Ready to play?</h2>
            </div>

            <Link to="/lobby" className="primary-button">
              Play Online
            </Link>
            <Link to="/local-game" state={null} className="secondary-button">
              Play Local
            </Link>
          </aside>
        </div>
      </main>
    </div>
  );
}

export default Dashboard;
