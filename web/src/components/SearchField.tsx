import type { Ref } from "preact";

/** Search input with the shared Watch pill and magnifier. */
export function SearchField({ value, placeholder, onInput, inputRef, autoFocus, autoComplete }: { value: string; placeholder: string; onInput: (value: string) => void; inputRef?: Ref<HTMLInputElement>; autoFocus?: boolean; autoComplete?: string }) {
  return (
    <div className="search-field">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 20l-4.5-4.5" /><circle cx="11" cy="11" r="6" /></svg>
      <input
        ref={inputRef}
        className="input"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        onInput={(e) => onInput(e.currentTarget.value)}
      />
    </div>
  );
}
