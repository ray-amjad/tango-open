// Shared UI icons (16×16 grid, filled with currentColor via CSS). Decorative: the button carries the name.

/** Back / exit: the one chevron for leaving a session or a detail view. */
export const BackIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M10.3 2.3a1 1 0 0 1 0 1.4L6 8l4.3 4.3a1 1 0 0 1-1.4 1.4l-5-5a1 1 0 0 1 0-1.4l5-5a1 1 0 0 1 1.4 0z" />
  </svg>
);

export const MoreIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <circle cx="3" cy="8" r="1.5" />
    <circle cx="8" cy="8" r="1.5" />
    <circle cx="13" cy="8" r="1.5" />
  </svg>
);

export const UndoIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M5 3L1 7l4 4V8h5a3 3 0 0 1 0 6H8v2h2a5 5 0 0 0 0-10H5z" />
  </svg>
);

export const ReplayIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M8 2a6 6 0 1 0 6 6h-2a4 4 0 1 1-4-4v2.5L11.5 3 8 0z" />
  </svg>
);

/** Skip to the next card. */
export const SkipIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M2 3.2v9.6a.8.8 0 0 0 1.25.66L10 8.66V12a1 1 0 0 0 2 0V4a1 1 0 0 0-2 0v3.34L3.25 2.54A.8.8 0 0 0 2 3.2z" />
  </svg>
);

export const PlayIcon = () => (
  <svg viewBox="0 0 10 12" aria-hidden>
    <path d="M0 0l10 6-10 6z" />
  </svg>
);

export const PauseIcon = () => (
  <svg viewBox="0 0 10 12" aria-hidden>
    <path d="M0 0h3.5v12H0zM6.5 0H10v12H6.5z" />
  </svg>
);

/** Forward / next: the back chevron mirrored. */
export const ForwardIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M5.7 2.3a1 1 0 0 0 0 1.4L10 8l-4.3 4.3a1 1 0 0 0 1.4 1.4l5-5a1 1 0 0 0 0-1.4l-5-5a1 1 0 0 0-1.4 0z" />
  </svg>
);

/** Close a pop-up or dismiss a small panel. */
export const CloseIcon = () => (
  <svg className="lico" viewBox="0 0 24 24" aria-hidden>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

export const DownloadIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M8 1a1 1 0 0 1 1 1v6.6l2.3-2.3a1 1 0 1 1 1.4 1.4l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.4L7 8.6V2a1 1 0 0 1 1-1zM2 11a1 1 0 0 1 1 1v1h10v-1a1 1 0 1 1 2 0v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-1a1 1 0 0 1 1-1z" />
  </svg>
);

export const StopIcon = () => (
  <svg viewBox="0 0 12 12" aria-hidden>
    <rect width="12" height="12" rx="2" />
  </svg>
);
export const MicIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M8 1a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0v-4A2.5 2.5 0 0 0 8 1zM3.5 7a.75.75 0 0 1 1.5 0 3 3 0 0 0 6 0 .75.75 0 0 1 1.5 0 4.5 4.5 0 0 1-3.75 4.43V13.5h2a.75.75 0 0 1 0 1.5h-5.5a.75.75 0 0 1 0-1.5h2v-2.07A4.5 4.5 0 0 1 3.5 7z" />
  </svg>
);
export const CheckIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M6.2 11.6 2.9 8.3a.9.9 0 0 1 1.3-1.3l2 2 5.6-5.6a.9.9 0 0 1 1.3 1.3z" />
  </svg>
);
export const HeadphonesIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M8 2a6 6 0 0 0-6 6v4.5A1.5 1.5 0 0 0 3.5 14H5V9H3.5V8a4.5 4.5 0 0 1 9 0v1H11v5h1.5a1.5 1.5 0 0 0 1.5-1.5V8a6 6 0 0 0-6-6z" />
  </svg>
);

/** The Flashcards mode: two stacked cards. */
export const CardsIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M5 1.5h8.5V12H12V3H5zM2.5 4.5h8.5v10H2.5z" />
  </svg>
);

/** The Watch mode: a screen with a play triangle. */
export const WatchIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path fill-rule="evenodd" d="M1.5 3h13v10h-13zM6.5 5.5v5l4-2.5z" />
  </svg>
);

export const GearIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path fill-rule="evenodd" d="M6.9 1h2.2l.4 1.9c.4.1.8.3 1.1.5l1.6-1 1.6 1.5-1 1.7c.2.3.4.7.5 1.1l1.9.4v2.2l-1.9.4c-.1.4-.3.8-.5 1.1l1 1.6-1.5 1.6-1.7-1c-.3.2-.7.4-1.1.5L9.1 15H6.9l-.4-1.9c-.4-.1-.8-.3-1.1-.5l-1.6 1-1.6-1.5 1-1.7c-.2-.3-.4-.7-.5-1.1L1 9.1V6.9l1.9-.4c.1-.4.3-.8.5-1.1l-1-1.6 1.5-1.6 1.7 1c.3-.2.7-.4 1.1-.5zM8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z" />
  </svg>
);

/** Translate (文/A): the reviewer's English toggle. */
export const TranslateIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden>
    <path d="M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z" />
  </svg>
);

/** A bin: delete (a Shadow take). */
export const TrashIcon = () => (
  <svg viewBox="0 0 16 16" aria-hidden>
    <path d="M6 1h4a1 1 0 0 1 1 1v1h3a1 1 0 1 1 0 2h-.6l-.7 8.6A1.5 1.5 0 0 1 11.2 15H4.8a1.5 1.5 0 0 1-1.5-1.4L2.6 5H2a1 1 0 0 1 0-2h3V2a1 1 0 0 1 1-1zm-1.4 4 .6 8h5.6l.6-8zM7 3h2V2.5H7z" />
  </svg>
);
