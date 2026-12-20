import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { filterLabel } from "../../studio/query";
import type { ActiveFilter, LayoutPreset, Suggestion, ViewMode } from "../../studio/types";

type TopBarProps = {
  query: string;
  onQuery: (value: string) => void;
  aiSearch: boolean;
  onAiSearch: (value: boolean) => void;
  suggestions: Suggestion[];
  filters: ActiveFilter[];
  onRemoveFilter: (id: string) => void;
  onApplySuggestion: (suggestion: Suggestion) => void;
  onSubmitQuery: () => void;
  viewMode: ViewMode;
  onViewMode: (mode: ViewMode) => void;
  preset: LayoutPreset;
  onPreset: (preset: LayoutPreset) => void;
  onAdd: () => void;
  addDisabled?: boolean;
  onPreferences: () => void;
  onHelp?: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
};

const VIEWS: { id: ViewMode; label: string }[] = [
  { id: "compact", label: "Compact" },
  { id: "timeline", label: "Timeline" },
  { id: "map", label: "Map" },
  { id: "insights", label: "Library" },
];

const PRESETS: { id: LayoutPreset; label: string }[] = [
  { id: "browse", label: "Browse" },
  { id: "inspect", label: "Inspect" },
  { id: "compare", label: "Compare" },
];

export function TopBar({
  query,
  onQuery,
  aiSearch,
  onAiSearch,
  suggestions,
  filters,
  onRemoveFilter,
  onApplySuggestion,
  onSubmitQuery,
  viewMode,
  onViewMode,
  preset,
  onPreset,
  onAdd,
  addDisabled = false,
  onPreferences,
  onHelp,
  inputRef,
}: TopBarProps) {
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [arrowed, setArrowed] = useState(false);
  const blurTimer = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (blurTimer.current != null) window.clearTimeout(blurTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    function onDown(event: MouseEvent) {
      if (menuRef.current?.contains(event.target as Node)) return;
      setMenuOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    setHighlight(0);
    setArrowed(false);
  }, [query]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inputRef]);

  function choose(suggestion: Suggestion) {
    onApplySuggestion(suggestion);
    setOpen(false);
    setMenuOpen(false);
  }

  function onInputKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setArrowed(true);
      setHighlight((current) => Math.min(suggestions.length - 1, current + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setArrowed(true);
      setHighlight((current) => Math.max(0, current - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const suggestion = suggestions[highlight];
      if (open && arrowed && suggestion) choose(suggestion);
      else onSubmitQuery();
      setOpen(false);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  }

  return (
    <header className="relative z-30 border-b border-line bg-studio/95">
      <div className="flex items-center gap-2 px-3 py-2">
        <div className="hidden items-center gap-2 pr-1 sm:flex">
          <span className="grid h-7 w-7 place-items-center rounded-md border border-teal/40 text-teal" aria-hidden>
            <span className="h-px w-3 bg-teal" />
          </span>
          <span className="text-sm font-medium tracking-wide">Shelf</span>
        </div>

        <div className="relative min-w-0 flex-1">
          <label className="sr-only" htmlFor="command-palette">
            Search and commands
          </label>
          <div className="flex min-w-0 items-center gap-2">
            <input
              id="command-palette"
              ref={inputRef}
              value={query}
              role="combobox"
              aria-expanded={open}
              aria-controls="command-suggestions"
              aria-activedescendant={open ? suggestions[highlight]?.id : undefined}
              placeholder={aiSearch ? "Search objects, places, or a command" : "Search file names and paths"}
              onChange={(event) => {
                onQuery(event.target.value);
                setOpen(true);
              }}
              onFocus={() => {
                if (blurTimer.current != null) {
                  window.clearTimeout(blurTimer.current);
                  blurTimer.current = null;
                }
                setOpen(true);
              }}
              onBlur={() => {
                if (blurTimer.current != null) window.clearTimeout(blurTimer.current);
                blurTimer.current = window.setTimeout(() => {
                  blurTimer.current = null;
                  setOpen(false);
                }, 150);
              }}
              onKeyDown={onInputKey}
              className="min-w-0 flex-1 rounded-full border border-line bg-card px-4 py-2 text-sm outline-none placeholder:text-mute focus:border-teal"
            />
            <SmartSearchSwitch checked={aiSearch} onChange={onAiSearch} />
          </div>
          {open && suggestions.length > 0 ? (
            <ul
              id="command-suggestions"
              role="listbox"
              className="absolute left-0 right-0 top-[calc(100%+0.4rem)] z-40 overflow-hidden rounded-2xl border border-line bg-card shadow-2xl shadow-black/40"
            >
              {suggestions.map((suggestion, index) => (
                <li key={suggestion.id} id={suggestion.id} role="option" aria-selected={index === highlight}>
                  <button
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setHighlight(index)}
                    onClick={() => choose(suggestion)}
                    className={`flex w-full items-baseline justify-between gap-3 border-l-2 px-3 py-2 text-left text-sm ${
                      index === highlight ? "border-teal bg-raised text-teal" : "border-transparent"
                    }`}
                  >
                    <span>{suggestion.label}</span>
                    <span className="truncate font-mono text-[10px] text-mute">{suggestion.hint}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="hidden items-center gap-1 lg:flex">
          {onHelp ? <Action label="Help" onClick={onHelp} /> : null}
          <Action label="Add media" onClick={onAdd} locked={addDisabled} />
        </div>

        <div className="relative lg:hidden" ref={menuRef}>
          <Action label="Menu" pressed={menuOpen} onClick={() => setMenuOpen((current) => !current)} />
          {menuOpen ? (
            <div className="absolute right-0 top-[calc(100%+0.4rem)] z-40 w-52 rounded-2xl border border-line bg-card p-2">
              {VIEWS.map((item) => (
                <MenuRow
                  key={item.id}
                  label={item.label}
                  active={preset !== "compare" && viewMode === item.id}
                  onClick={() => {
                    onViewMode(item.id);
                    setMenuOpen(false);
                  }}
                />
              ))}
              {PRESETS.map((item) => (
                <MenuRow
                  key={item.id}
                  label={item.label}
                  active={preset === item.id}
                  onClick={() => {
                    onPreset(item.id);
                    setMenuOpen(false);
                  }}
                />
              ))}
              {onHelp ? <MenuRow label="Help" onClick={() => { onHelp(); setMenuOpen(false); }} /> : null}
              <MenuRow
                label="Add media"
                onClick={() => {
                  onAdd();
                  setMenuOpen(false);
                }}
                locked={addDisabled}
              />
              <MenuRow
                label="Preferences"
                onClick={() => {
                  onPreferences();
                  setMenuOpen(false);
                }}
              />
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 px-3 pb-2">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
          <ViewSwitch viewMode={viewMode} preset={preset} onViewMode={onViewMode} />
        </div>
        <PresetSwitch preset={preset} onPreset={onPreset} />
      </div>

      {filters.length > 0 ? (
        <div className="flex gap-2 overflow-x-auto px-3 pb-2">
          {filters.map((filter) => (
            <button
              key={filter.id}
              type="button"
              onClick={() => onRemoveFilter(filter.id)}
              className="shrink-0 rounded-full border border-teal/40 bg-teal/10 px-2.5 py-1 text-xs text-teal"
            >
              {filterLabel(filter)}
              <span className="sr-only">, remove filter</span>
              <span aria-hidden> ×</span>
            </button>
          ))}
        </div>
      ) : null}
    </header>
  );
}

function SmartSearchSwitch({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label="Smart Search"
      data-ai-search={checked ? "on" : "off"}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onChange(!checked)}
      className={`shrink-0 whitespace-nowrap rounded-full border px-3 py-1.5 text-[11px] font-medium leading-none ${
        checked ? "border-teal bg-teal/15 text-teal" : "border-line text-mute hover:text-foam"
      }`}
    >
      Smart Search
    </button>
  );
}

function ViewSwitch({
  viewMode,
  preset,
  onViewMode,
}: {
  viewMode: ViewMode;
  preset: LayoutPreset;
  onViewMode: (mode: ViewMode) => void;
}) {
  const activeIndex = VIEWS.findIndex((item) => preset !== "compare" && viewMode === item.id);
  function onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = VIEWS[(index + delta + VIEWS.length) % VIEWS.length];
    onViewMode(next.id);
    document.getElementById(`view-tab-${next.id}`)?.focus();
  }
  return (
    <div role="radiogroup" aria-label="View" className="flex rounded-full border border-line p-0.5">
      {VIEWS.map((item, index) => {
        const active = preset !== "compare" && viewMode === item.id;
        const tabbable = activeIndex === -1 ? index === 0 : activeIndex === index;
        return (
          <button
            key={item.id}
            id={`view-tab-${item.id}`}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={tabbable ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onViewMode(item.id)}
            className={`rounded-full px-2.5 py-1 text-xs ${
              active ? "bg-teal text-teal-ink" : "text-mute hover:text-foam"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

function PresetSwitch({
  preset,
  onPreset,
}: {
  preset: LayoutPreset;
  onPreset: (preset: LayoutPreset) => void;
}) {
  const activeIndex = PRESETS.findIndex((item) => preset === item.id);
  function onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = PRESETS[(index + delta + PRESETS.length) % PRESETS.length];
    onPreset(next.id);
    document.getElementById(`preset-tab-${next.id}`)?.focus();
  }
  return (
    <div role="radiogroup" aria-label="Layout preset" className="flex rounded-full border border-line p-0.5">
      {PRESETS.map((item, index) => {
        const active = preset === item.id;
        const tabbable = activeIndex === -1 ? index === 0 : activeIndex === index;
        return (
          <button
            key={item.id}
            id={`preset-tab-${item.id}`}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={tabbable ? 0 : -1}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onPreset(item.id)}
            className={`rounded-full px-2.5 py-1 text-xs ${
              active ? "bg-teal text-teal-ink" : "text-mute hover:text-foam"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

function Action({
  label,
  onClick,
  pressed,
  locked = false,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  locked?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-disabled={locked || undefined}
      title={locked ? "Trial ended — imports are locked" : undefined}
      onClick={onClick}
      className={`rounded-full border px-3 py-1.5 text-xs ${
        locked ? "border-line text-mute" : pressed ? "border-teal text-teal" : "border-line text-foam hover:border-mute"
      }`}
    >
      {label}
    </button>
  );
}

function MenuRow({
  label,
  onClick,
  locked = false,
  active,
}: {
  label: string;
  onClick: () => void;
  locked?: boolean;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      aria-disabled={locked || undefined}
      aria-checked={active}
      role={active === undefined ? undefined : "menuitemradio"}
      title={locked ? "Trial ended — imports are locked" : undefined}
      onClick={onClick}
      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-sm hover:bg-raised ${
        locked ? "text-mute" : ""
      }`}
    >
      <span>{label}</span>
      {active ? (
        <span aria-hidden className="text-teal">
          ✓
        </span>
      ) : null}
    </button>
  );
}
