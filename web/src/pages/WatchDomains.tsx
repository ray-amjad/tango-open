// Watch › Domains (/watch/domains): two measures per domain. Quizzes: mastery from their 見る quiz answers, now vs 4 weeks
// ago (live from the DB). Cards: how much of the domain's real spoken Japanese their Tango cards already cover, recorded
// daily by the pipeline (card_coverage). A spider chart with both shapes, then one row per domain with both.
// Live from GET /api/watch/domains; maths in src/lib/domains.ts.
import { useEffect, useState } from "preact/hooks";
import { cardRadius, domainLabel, labelLines, type CardRow, type DomainRow, type DomainsPage } from "@/lib/domains";
import { api } from "../api";
import { Keys } from "../components/Charts";
import { Empty } from "../components/Empty";
import { Nav } from "../components/Nav";
import { Skeleton } from "../components/Skeleton";
import type { Settings } from "../types";
import { cardChangeLabel, changeLabel, dmShortDate, isoShortDate, radarPoint, sparkPath, weekStartLabel } from "../watch";

const NOW_COLOR = "var(--mint)";
const THEN_COLOR = "var(--muted)";
const CARD_COLOR = "var(--purple)";

export function WatchDomains({ settings }: { settings: Settings }) {
  const [report, setReport] = useState<DomainsPage | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void api<DomainsPage>("/api/watch/domains")
      .catch(() => null)
      .then((r) => {
        if (!live) return;
        if (r?.ok) setReport(r.body);
        else setFailed(true);
      });
    return () => void (live = false);
  }, []);
  const any = report?.domains.some((d) => d.hasData) ?? false;
  const cards = report?.cards;
  const anyCards = cards?.latest != null;
  const cardOf = new Map((cards?.domains ?? []).map((c) => [c.domain, c]));
  return (
    <>
      <Nav on="domains" testDb={settings.testDb} />
      <main className="page watch-domains" data-testid="watch-domains">
        <h1 className="vh">Domains</h1>
        {failed && <Empty icon="video" title="Couldn't load scores">Pull to refresh.</Empty>}
        {!report && !failed && <Skeleton variant="tiles" />}
        {report && cards && (
          <>
            <section className="sec">
              <h2>Domain mastery</h2>
              <p className="sub">
                Cards: how much of each domain's real spoken Japanese your cards (+ N5/N4 basics) cover{anyCards ? ` (${isoShortDate(cards.latest!)})` : ""}. Quizzes: now vs 4 weeks ago ({dmShortDate(report.thenAt)}). Tap a domain.
              </p>
              {!any && (
                <p className="empty" data-testid="domains-empty">
                  No quiz scores yet: every domain is at 0 until you watch its videos and answer their quizzes.
                </p>
              )}
              {!anyCards && (
                <p className="empty" data-testid="cards-empty">
                  No card coverage yet: the daily Watch routine records it.
                </p>
              )}
              <Radar rows={report.domains} cards={cards.domains} />
              <Keys
                items={[
                  [CARD_COLOR, "Cards"],
                  [NOW_COLOR, "Quizzes"],
                  [THEN_COLOR, "Quizzes 4 weeks ago"],
                  ["var(--line-strong)", "Grey name: no data yet"],
                ]}
              />
              <p className="sub note" data-testid="cards-basis">
                Cards = words on your review cards and in their sentences, plus the JLPT N5/N4 basics.
              </p>
              <p className="sub note" data-testid="radar-scale">
                Scales differ: Cards run {cards.floor}% at the centre to 100% at the edge (coverage lives in {cards.floor}–100%); Quizzes run 0 to 100.
              </p>
            </section>
            <section className="sec">
              <h2>Over time</h2>
              <p className="sub">
                Cards: daily, last 8 weeks ({cards.floor}–100%), change vs 4 weeks ago. Quizzes: weekly, {report.weeks.length ? `${weekStartLabel(report.weeks[0].end)} – now` : "now"}, 0–100.
              </p>
              <ul className="dm-rows">
                {report.domains.map((d) => (
                  <Row key={d.domain} d={d} c={cardOf.get(d.domain)} />
                ))}
              </ul>
              <p className="sub note">{cards.formula}</p>
              <p className="sub note">{report.formula}</p>
            </section>
          </>
        )}
      </main>
    </>
  );
}

const W = 360, H = 320, CX = W / 2, CY = H / 2, R = 104;

function Radar({ rows, cards }: { rows: DomainRow[]; cards: CardRow[] }) {
  const [sel, setSel] = useState<number | null>(null);
  const n = rows.length;
  const poly = (vals: (number | null)[]) => vals.map((v, i) => radarPoint(i, n, ((v ?? 0) / 100) * R, CX, CY).join(",")).join(" ");
  const hasThen = rows.some((r) => r.then !== null);
  const cardVals = rows.map((_, i) => (cards[i]?.coverage == null ? null : cardRadius(cards[i].coverage!)));
  const hasCards = cardVals.some((v) => v !== null);
  const at = sel !== null && sel < n ? rows[sel] : null;
  const atCard = sel !== null ? cards[sel] : undefined;
  return (
    <>
      <svg className="chart dm-radar" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Spider chart of card coverage and quiz scores per domain">
        {[0.25, 0.5, 0.75, 1].map((f) => (
          <polygon key={f} className="grid" fill="none" points={rows.map((_, i) => radarPoint(i, n, f * R, CX, CY).join(",")).join(" ")} />
        ))}
        {rows.map((_, i) => {
          const [x, y] = radarPoint(i, n, R, CX, CY);
          return <line key={i} className="grid" x1={CX} y1={CY} x2={x} y2={y} />;
        })}
        {[50, 100].map((v) => (
          <text key={v} x={CX + 3} y={CY - (v / 100) * R + 10}>{v}</text>
        ))}
        {hasCards &&
          [95, 100].map((v) => (
            <text key={`c${v}`} className="dm-card-tick" x={CX - 3} y={CY - (cardRadius(v) / 100) * R + 10} text-anchor="end">{v}%</text>
          ))}
        {hasCards && (
          <polygon points={poly(cardVals)} fill="rgba(175,162,255,.12)" stroke={CARD_COLOR} stroke-width={2} stroke-linejoin="round" data-testid="radar-cards" />
        )}
        {hasThen && <polygon points={poly(rows.map((r) => r.then))} fill="none" stroke={THEN_COLOR} stroke-width={1.5} stroke-dasharray="4 3" data-testid="radar-then" />}
        <polygon points={poly(rows.map((r) => r.score))} fill="rgba(127,209,174,.22)" stroke={NOW_COLOR} stroke-width={2} stroke-linejoin="round" data-testid="radar-now" />
        {cardVals.map((v, i) => {
          if (v === null) return null;
          const [x, y] = radarPoint(i, n, (v / 100) * R, CX, CY);
          const s = sel === i ? 4.5 : 3;
          // Diamonds for cards, circles for quizzes: tell the shapes apart without colour.
          return <rect key={`c${i}`} x={x - s / 2} y={y - s / 2} width={s} height={s} transform={`rotate(45 ${x} ${y})`} fill={CARD_COLOR} />;
        })}
        {rows.map((r, i) => {
          if (!r.hasData) return null;
          const [x, y] = radarPoint(i, n, (r.score / 100) * R, CX, CY);
          return <circle key={i} cx={x} cy={y} r={sel === i ? 4 : 2.5} fill={NOW_COLOR} />;
        })}
        {rows.map((r, i) => {
          const [x, y] = radarPoint(i, n, R + 16, CX, CY);
          const anchor = Math.abs(x - CX) < 8 ? "middle" : x > CX ? "start" : "end";
          const lines = labelLines(domainLabel(r.domain));
          const y0 = y - ((lines.length - 1) * 11) / 2 + 3;
          const data = r.hasData || cards[i]?.coverage != null;
          return (
            <g key={r.domain} className={`dm-label${data ? "" : " nodata"}${sel === i ? " sel" : ""}`} onClick={() => setSel(i)}>
              <text x={x} y={y0} text-anchor={anchor}>
                {lines.map((l, k) => (
                  <tspan key={k} x={x} dy={k ? 11 : 0}>{l}</tspan>
                ))}
              </text>
              <circle className="hit" cx={x} cy={y} r={20} />
            </g>
          );
        })}
      </svg>
      <div className="tip" data-testid="radar-tip">
        {at ? (
          <>
            {domainLabel(at.domain)}: cards <b>{atCard?.coverage != null ? `${atCard.coverage.toFixed(1)}%` : "–"}</b>
            {" · "}
            {at.hasData ? (
              <>
                quizzes <b>{at.score}</b>
                {at.then !== null ? <> ({at.then} four weeks ago)</> : " (no data 4 weeks ago)"}
              </>
            ) : (
              <>quizzes <b>no data yet</b></>
            )}
          </>
        ) : (
          "Tap a domain name"
        )}
      </div>
    </>
  );
}

function Row({ d, c }: { d: DomainRow; c: CardRow | undefined }) {
  const change = changeLabel(d);
  const cardChange = c ? cardChangeLabel(c) : null;
  const counts = [
    `${d.videos} video${d.videos === 1 ? "" : "s"}`,
    d.videos ? `${d.completed}/${d.started} finished` : null,
    `${d.answers} quiz answer${d.answers === 1 ? "" : "s"}`,
  ].filter(Boolean);
  const cardData = c?.coverage != null;
  return (
    <li className={`dm-row${d.hasData || cardData ? "" : " nodata"}`} data-testid="domain-row">
      <div className="dm-name">
        <span className="dm-title" lang={domainLabel(d.domain) === d.domain ? "ja" : "en"}>{domainLabel(d.domain)}</span>
      </div>
      <div className="dm-line dm-cards" data-testid="domain-cards">
        <div className="dm-what">
          <span className="dm-tag card">Cards</span>
          <small>{cardData ? `${c!.videos} real videos` : "not recorded yet"}</small>
        </div>
        <Spark series={(c?.history ?? []).map((h) => cardRadius(h.coverage))} color={CARD_COLOR} />
        <div className={`dm-score${cardData ? "" : " none"}`}>
          <b>{cardData ? <>{c!.coverage!.toFixed(1)}<i>%</i></> : "–"}</b>
          {cardChange && (
            <small className={cardChange.cls} title={c!.full ? "Change since 4 weeks ago" : `Change since ${isoShortDate(c!.thenDate!)} (the first snapshot)`}>
              {cardChange.text}{c!.full ? "" : ` since ${isoShortDate(c!.thenDate!)}`}
            </small>
          )}
        </div>
        {cardData && c!.missing.length > 0 && (
          <p className="dm-missing" data-testid="missing-words">
            <span>Not in your cards:</span>{" "}
            {c!.missing.map((m) => (
              <span key={m.word} className="jp" title={`${m.count}× in ${m.videos} video${m.videos === 1 ? "" : "s"}`}>
                {m.word}
              </span>
            ))}
          </p>
        )}
      </div>
      <div className="dm-line dm-quiz">
        <div className="dm-what">
          <span className="dm-tag quiz">Quizzes</span>
          <small>{d.hasData ? counts.join(" · ") : d.videos ? `${d.videos} video${d.videos === 1 ? "" : "s"}, none started · no data yet` : "no data yet"}</small>
        </div>
        <Spark series={d.series} color={NOW_COLOR} />
        <div className={`dm-score${d.hasData ? "" : " none"}`}>
          <b>{d.hasData ? d.score : "–"}</b>
          {change && (
            <small className={change.cls} title="Change since 4 weeks ago">
              {change.text}
            </small>
          )}
        </div>
      </div>
    </li>
  );
}

const SW = 120, SH = 32;

/** A sparkline of 0–100 values (card coverage is passed already mapped to its 90–100 scale). */
function Spark({ series, color }: { series: (number | null)[]; color: string }) {
  const path = sparkPath(series, SW, SH, 3);
  const last = series.length - 1;
  const lastV = series[last];
  const x = (i: number) => (series.length < 2 ? SW / 2 : 3 + (i * (SW - 6)) / (series.length - 1));
  const y = (v: number) => SH - 3 - (v / 100) * (SH - 6);
  return (
    <svg className="dm-spark" viewBox={`0 0 ${SW} ${SH}`} aria-hidden="true">
      <line className="grid" x1={0} x2={SW} y1={y(0)} y2={y(0)} />
      {path && <path d={path} fill="none" stroke={color} stroke-width={1.5} stroke-linejoin="round" />}
      {lastV !== null && lastV !== undefined && <circle cx={x(last)} cy={y(lastV)} r={2.5} fill={color} />}
    </svg>
  );
}
