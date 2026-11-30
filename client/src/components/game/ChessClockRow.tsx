import "./ChessClockRow.css";
import { formatClockDisplay } from "./formatClockDisplay";

type ChessClockRowProps = {
  label: string;
  remainingMs: number;
  isActive: boolean;
  isFlagged: boolean;
};

export default function ChessClockRow({
  label,
  remainingMs,
  isActive,
  isFlagged,
}: ChessClockRowProps) {
  return (
    <div className="chess-clock-row" role="group" aria-label={`${label} player`}>
      <div
        className={[
          "chess-clock",
          isActive ? "is-active" : "",
          remainingMs <= 60_000 ? "is-low" : "",
          isFlagged ? "is-flagged" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        aria-label={`${label} clock${isActive ? ", active" : ""}${isFlagged ? ", time expired" : ""}`}
      >
        <span>{label}</span>
        <strong>{formatClockDisplay(isFlagged ? 0 : remainingMs)}</strong>
      </div>
    </div>
  );
}
