import type { ComponentChildren } from "preact";

type EmptyIcon = "search" | "headphones" | "video";

/** A calm empty state for pages that have nothing to show yet. */
export function Empty({ icon, title, children, action }: { icon?: EmptyIcon; title: string; children: ComponentChildren; action?: { href: string; label: string } }) {
  return (
    <div className="empty-state">
      {icon && (
        <span className="empty-icon" aria-hidden="true">
          {icon === "search" ? (
            <svg viewBox="0 0 24 24"><path d="M20 20l-4.5-4.5" /><circle cx="11" cy="11" r="6" /></svg>
          ) : icon === "headphones" ? (
            <svg viewBox="0 0 16 16"><path d="M8 2a6 6 0 0 0-6 6v4.5A1.5 1.5 0 0 0 3.5 14H5V9H3.5V8a4.5 4.5 0 0 1 9 0v1H11v5h1.5a1.5 1.5 0 0 0 1.5-1.5V8a6 6 0 0 0-6-6z" /></svg>
          ) : (
            <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m10 9 5 3-5 3z" /></svg>
          )}
        </span>
      )}
      <strong>{title}</strong>
      <span className="empty-copy">{children}</span>
      {action && <a className="btn primary" href={action.href}>{action.label}</a>}
    </div>
  );
}
