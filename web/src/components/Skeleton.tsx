type Variant = "rows" | "cover-grid" | "video-feed" | "tiles";

/** Quiet placeholders appear only after a short wait, so quick requests do not flash them. */
export function Skeleton({ variant, count }: { variant: Variant; count?: number }) {
  const total = count ?? (variant === "video-feed" ? 3 : variant === "tiles" ? 4 : 5);
  return (
    <div className={`skeleton sk-${variant}`} aria-hidden="true">
      {Array.from({ length: total }, (_, i) => (
        variant === "rows" ? (
          <div className="sk-row" key={i}>
            <i className="sk-thumb" />
            <span className="sk-lines"><i /><i /></span>
            <i className="sk-meta" />
          </div>
        ) : variant === "cover-grid" ? (
          <i className="sk-cover" key={i} />
        ) : variant === "video-feed" ? (
          <div className="sk-video" key={i}>
            <i className="sk-video-thumb" />
            <span className="sk-video-meta"><i /><i /></span>
          </div>
        ) : (
          <i className="sk-tile" key={i} />
        )
      ))}
    </div>
  );
}
