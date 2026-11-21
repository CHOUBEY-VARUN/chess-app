import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../hooks/useAuth";
import { useTheme } from "../../context/useTheme";

type PillNavProps = {
  className?: string;
};

function PillNav({ className = "" }: PillNavProps) {
  const { user, logoutUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const location = useLocation();
  const isHome = location.pathname === "/";
  const isLobby = location.pathname === "/lobby";
  const isDashboard = location.pathname === "/dashboard";
  const wrapperClassName = ["pill-nav-wrap", className]
    .filter(Boolean)
    .join(" ");

  return (
    <header className={wrapperClassName}>
      <nav className="pill-nav" aria-label="Primary navigation">
        <Link to="/" className="pill-nav__brand" aria-label="ChessRoom home">
          <span className="pill-nav__brand-mark" aria-hidden="true" />
          ChessRoom
        </Link>

        <button
          type="button"
          className="pill-nav__button pill-nav__theme-toggle"
          onClick={toggleTheme}
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
          aria-pressed={theme === "light"}
          title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
        >
          {theme === "dark" ? (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M20.4 15.5A8.5 8.5 0 0 1 8.5 3.6 8.5 8.5 0 1 0 20.4 15.5Z" />
            </svg>
          )}
        </button>

        <div className="pill-nav__links">
          {!isHome && (
            <Link to="/" className="pill-nav__link">
              Home
            </Link>
          )}

          {user ? (
            <>
              {!isDashboard && (
                <Link to="/dashboard" className="pill-nav__link">
                  Dashboard
                </Link>
              )}
              {!isLobby && (
                <Link to="/lobby" className="pill-nav__link">
                  Lobby
                </Link>
              )}
              <Link
                to="/account"
                className="pill-nav__link pill-nav__link--user"
              >
                {user.username}
              </Link>
              <button
                type="button"
                className="pill-nav__button pill-nav__button--coral"
                onClick={logoutUser}
              >
                Logout
              </button>
            </>
          ) : (
            <>
              <Link to="/login" className="pill-nav__link">
                Login
              </Link>
              <Link to="/register" className="pill-nav__button">
                Register
              </Link>
            </>
          )}
        </div>
      </nav>
    </header>
  );
}

export default PillNav;
