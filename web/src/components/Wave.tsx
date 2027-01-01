/** The live input level while recording: the last `n` levels (0–1 each) as bars, padded with silence on the left. */
export function Wave({ levels, n = 64 }: { levels: number[]; n?: number }) {
  // Live: the most recent n levels, scrolling in from the right.
  const bars = [...new Array<number>(Math.max(0, n - levels.length)).fill(0), ...levels.slice(-n)];
  return (
    <svg className="wave live" viewBox={`0 0 ${bars.length * 4} 40`} preserveAspectRatio="none" aria-hidden>
      {bars.map((v, i) => {
        const h = Math.max(2, Math.min(1, v) * 36);
        return <rect key={i} className="on" x={i * 4 + 0.5} y={20 - h / 2} width={3} height={h} rx={1} />;
      })}
    </svg>
  );
}
