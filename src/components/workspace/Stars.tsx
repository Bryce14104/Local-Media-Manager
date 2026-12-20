import { useId, type KeyboardEvent as ReactKeyboardEvent } from "react";

type StarsProps = {
  rating: number | null;
  onChange: (rating: number | null) => void;
  compact?: boolean;
};

const VALUES = [1, 2, 3, 4, 5];

export function Stars({ rating, onChange, compact = false }: StarsProps) {
  const groupId = useId();
  function onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1 : -1;
    const next = VALUES[(index + delta + VALUES.length) % VALUES.length];
    onChange(next);
    document.getElementById(`${groupId}-${next}`)?.focus();
  }
  return (
    <div role="radiogroup" aria-label="Rating" className="flex items-center">
      {VALUES.map((value, index) => {
        const filled = rating != null && value <= rating;
        const tabbable = rating === value || (rating == null && index === 0);
        return (
          <button
            key={value}
            id={`${groupId}-${value}`}
            type="button"
            role="radio"
            aria-checked={rating === value}
            aria-label={`${value} star${value === 1 ? "" : "s"}`}
            tabIndex={tabbable ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={(event) => {
              event.stopPropagation();
              onChange(rating === value ? null : value);
            }}
            className={`${compact ? "h-6 w-5 text-sm" : "h-7 w-6 text-base"} leading-none text-gold/35 transition hover:text-gold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-teal ${
              filled ? "text-gold" : ""
            }`}
          >
            ★
          </button>
        );
      })}
    </div>
  );
}
