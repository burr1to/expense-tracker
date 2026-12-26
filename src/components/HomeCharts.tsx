import { useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import type { CashForecast } from "../lib/cash-forecast";
import { plainAmount as plain } from "../lib/currency";
import type { MonthComparison } from "../lib/month-compare";

const compact = (minor: number) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(minor / 100);

/** Rounds an axis top up to 1, 2, 2.5 or 5 times a power of ten, so its labels are clean numbers. */
function niceCeiling(value: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(value, 100)));
  return ([1, 2, 2.5, 5].find((step) => value <= step * power) ?? 10) * power;
}

/** The point under a finger, mouse or the arrow keys, over a plot whose points are evenly spaced. */
function usePlotCursor({ count, resting, banded, onPick }: { count: number; resting: number; banded?: boolean; onPick?: (index: number) => void }) {
  const [cursor, setCursor] = useState<number | null>(null);
  const clamp = (index: number) => Math.min(count - 1, Math.max(0, index));
  const at = (event: { currentTarget: Element; clientX: number }) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = box.width > 0 ? (event.clientX - box.left) / box.width : 0;
    return clamp(banded ? Math.floor(share * count) : Math.round(share * (count - 1)));
  };
  return {
    cursor: cursor === null ? null : clamp(cursor),
    handlers: {
      onPointerMove: (event: PointerEvent) => setCursor(at(event)),
      onPointerDown: (event: PointerEvent) => setCursor(at(event)),
      onPointerLeave: () => setCursor(null),
      onPointerCancel: () => setCursor(null),
      onBlur: () => setCursor(null),
      onClick: (event: MouseEvent) => onPick?.(at(event)),
      onKeyDown: (event: KeyboardEvent) => {
        const from = cursor ?? resting;
        const next = { ArrowLeft: from - 1, ArrowDown: from - 1, ArrowRight: from + 1, ArrowUp: from + 1, Home: 0, End: count - 1 }[event.key];
        if (next !== undefined) { event.preventDefault(); setCursor(clamp(next)); }
        else if ((event.key === "Enter" || event.key === " ") && onPick) { event.preventDefault(); onPick(clamp(from)); }
        else if (event.key === "Escape") setCursor(null);
      },
    },
  };
}

/** Sits beside the crosshair, on whichever side has room. */
function PlotTip({ share, children }: { share: number; children: ReactNode }) {
  const side: CSSProperties = share < 0.5 ? { left: `calc(${share * 100}% + 12px)` } : { right: `calc(${(1 - share) * 100}% + 12px)` };
  return <div className="hc-tip" style={side} aria-hidden="true">{children}</div>;
}

const PLOT = { width: 320, height: 150, top: 8, floor: 146 };

/** This month against last, as a running total or day by day. Point at a day to read it; tap it to list its entries. */
export function SpendChart({ comparison, label, previousLabel, mode, picked, onPick }: {
  comparison: MonthComparison; label: string; previousLabel: string; mode: "total" | "daily"; picked: number | null; onPick: (day: number) => void;
}) {
  const days = Math.max(comparison.daysInMonth, comparison.previousDaysInMonth);
  const daily = (running: number[]) => running.map((value, index) => value - (index ? running[index - 1] : 0));
  const byDay = daily(comparison.currentCumulative);
  const previousByDay = daily(comparison.previousCumulative);
  const isDaily = mode === "daily";
  const current = isDaily ? byDay : comparison.currentCumulative;
  const previous = isDaily ? previousByDay : comparison.previousCumulative;
  const last = current.length - 1;
  const { cursor, handlers } = usePlotCursor({ count: days, resting: picked ?? Math.max(0, last), banded: isDaily, onPick: (day) => { if (day <= last) onPick(day); } });
  const active = cursor ?? picked;

  const highest = Math.max(...current, ...previous, 0);
  const peak = niceCeiling(highest);
  const ticks = highest > 0 ? [peak, peak / 2] : [];
  const shareX = (index: number) => isDaily ? (index + 0.5) / days : days <= 1 ? 0 : index / (days - 1);
  const x = (index: number) => shareX(index) * PLOT.width;
  const y = (value: number) => PLOT.floor - (value / peak) * (PLOT.floor - PLOT.top);
  const points = (values: number[]) => values.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  const pct = (value: number, of: number) => `${(value / of) * 100}%`;
  const slot = PLOT.width / days;
  const spoken = (index: number) => `${label} ${index + 1}: ${index <= last ? `${plain(current[index])} ${isDaily ? "spent" : "so far"}` : "not reached yet"}${index < previous.length ? `, ${previousLabel} ${plain(previous[index])}` : ""}`;

  return (
    <figure className="v2-hero-chart">
      <div className="hc-plot is-spend" role="slider" tabIndex={0} aria-label={`${isDaily ? "Spending each day" : "Running total by day"}, ${label} against ${previousLabel}. Enter lists the day's entries.`}
        aria-valuemin={1} aria-valuemax={days} aria-valuenow={(active ?? Math.max(0, last)) + 1} aria-valuetext={spoken(active ?? Math.max(0, last))} {...handlers}>
        <svg viewBox={`0 0 ${PLOT.width} ${PLOT.height}`} preserveAspectRatio="none" aria-hidden="true">
          {ticks.map((tick) => <line key={tick} x1="0" x2={PLOT.width} y1={y(tick)} y2={y(tick)} className="v2-chart-grid" />)}
          <line x1="0" x2={PLOT.width} y1={PLOT.floor} y2={PLOT.floor} className="v2-chart-axis" />
          {isDaily ? <>
            {previous.map((value, index) => <rect key={index} className="hc-bar-previous" x={index * slot + slot * 0.1} width={slot * 0.8} y={y(value)} height={PLOT.floor - y(value)} />)}
            {current.map((value, index) => <rect key={index} className={active !== null && active !== index ? "hc-bar-current is-dim" : "hc-bar-current"} x={index * slot + slot * 0.27} width={slot * 0.46} y={y(value)} height={PLOT.floor - y(value)} />)}
          </> : <>
            {current.length > 1 && <polygon className="v2-chart-area" points={`0,${PLOT.floor} ${points(current)} ${x(last).toFixed(1)},${PLOT.floor}`} />}
            <polyline className="v2-chart-previous" points={points(previous)} />
            {current.length > 0 && <polyline className="v2-chart-current" points={points(current)} />}
          </>}
        </svg>
        {ticks.map((tick) => <span key={tick} className="hc-tick amount" style={{ top: pct(y(tick), PLOT.height) }} aria-hidden="true">{compact(tick)}</span>)}
        {active !== null && <span className="hc-crosshair" style={{ left: pct(shareX(active), 1) }} />}
        {!isDaily && active !== null && active < previous.length && <span className="v2-chart-dot is-previous" style={{ left: pct(shareX(active), 1), top: pct(y(previous[active]), PLOT.height) }} />}
        {!isDaily && last >= 0 && <span className="v2-chart-dot" style={{ left: pct(shareX(Math.min(active ?? last, last)), 1), top: pct(y(current[Math.min(active ?? last, last)]), PLOT.height) }} />}
        {active !== null && (
          <PlotTip share={shareX(active)}>
            <span className="hc-tip-head">Day {active + 1}{isDaily ? "" : ", so far"}</span>
            {active <= last && <span className="hc-tip-row"><i className="is-current" /><b className="amount">{plain(current[active])}</b>{label}</span>}
            {active < previous.length && <span className="hc-tip-row"><i className="is-previous" /><b className="amount">{plain(previous[active])}</b>{previousLabel}</span>}
            {!isDaily && active <= last && byDay[active] > 0 && <span className="hc-tip-note amount">{plain(byDay[active])} spent this day</span>}
          </PlotTip>
        )}
      </div>
      <figcaption className="v2-chart-legend">
        <span>{label.slice(0, 3)} 1</span>
        <span className={isDaily ? "v2-chart-keys is-bars" : "v2-chart-keys"}><span><i className="is-current" />{label}</span><span><i className="is-previous" />{previousLabel}</span></span>
        <span>{label.slice(0, 3)} {comparison.daysInMonth}</span>
      </figcaption>
    </figure>
  );
}

export interface RingSlice { key: string; label: string; minor: number; fill: string; icon: ReactNode }

/** Where the money went. Each slice, and its row beside the ring, narrows the whole page to that category. */
export function SpendRing({ slices, selected, onSelect }: { slices: RingSlice[]; selected: string | null; onSelect: (key: string) => void }) {
  const [pointed, setPointed] = useState<string | null>(null);
  const total = slices.reduce((sum, slice) => sum + slice.minor, 0);
  const active = slices.find((slice) => slice.key === (pointed ?? selected)) ?? null;
  const radius = 76, turn = 2 * Math.PI * radius, gap = slices.length > 1 ? 3 : 0;
  const share = (minor: number) => { const value = (minor / total) * 100; return value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`; };
  const starts = slices.map((_, index) => slices.slice(0, index).reduce((sum, slice) => sum + slice.minor, 0) / total);
  const point = (key: string) => ({ onPointerEnter: () => setPointed(key), onPointerLeave: () => setPointed(null) });
  return (
    <div className="hc-where">
      <div className="hc-ring" aria-hidden="true">
        <svg viewBox="0 0 200 200">
          {slices.map((slice, index) => (
            <circle key={slice.key} className={active && active.key !== slice.key ? "is-dim" : undefined} cx="100" cy="100" r={radius} stroke={slice.fill}
              strokeDasharray={`${Math.max(1, (slice.minor / total) * turn - gap)} ${turn}`} strokeDashoffset={-starts[index] * turn - gap / 2} onClick={() => onSelect(slice.key)} {...point(slice.key)} />
          ))}
        </svg>
        {slices.map((slice, index) => {
          if (slice.minor / total < 0.07) return null;
          const angle = (starts[index] + slice.minor / total / 2) * 2 * Math.PI - Math.PI / 2;
          return <span key={slice.key} className="hc-ring-icon" style={{ left: `${50 + Math.cos(angle) * 38}%`, top: `${50 + Math.sin(angle) * 38}%` }}>{slice.icon}</span>;
        })}
        <div className="hc-ring-middle">
          <span>{active ? active.label : "Total"}</span>
          <strong className="amount">{plain(active ? active.minor : total)}</strong>
          {active && <span>{share(active.minor)} of spending</span>}
        </div>
      </div>
      <ul className="hc-where-list">
        {slices.map((slice) => (
          <li key={slice.key}>
            <button type="button" aria-pressed={selected === slice.key} onClick={() => onSelect(slice.key)} onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) setPointed(slice.key); }} onBlur={() => setPointed(null)} {...point(slice.key)}>
              <i style={{ background: slice.fill }}>{slice.icon}</i>
              <span>{slice.label}</span>
              <strong className="amount">{plain(slice.minor)}</strong>
              <small>{share(slice.minor)}</small>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A round gauge: how much of a budget or goal is used, with an optional tick for where it should be by now. */
export function Gauge({ percent, ink, mark, icon }: { percent: number; ink: string; mark?: number; icon?: ReactNode }) {
  const radius = 42, turn = 2 * Math.PI * radius;
  const filled = Math.min(1, Math.max(0, percent / 100)) * turn;
  return (
    <span className="hc-gauge" aria-hidden="true">
      <svg viewBox="0 0 100 100">
        <circle className="hc-gauge-track" cx="50" cy="50" r={radius} style={{ stroke: ink }} />
        {filled > 0 && <circle cx="50" cy="50" r={radius} style={{ stroke: ink }} strokeDasharray={`${filled} ${turn}`} />}
        {mark !== undefined && <line x1="50" x2="50" y1="1" y2="13" transform={`rotate(${Math.min(100, Math.max(0, mark)) * 3.6} 50 50)`} />}
      </svg>
      <span>{icon}<b>{percent}%</b></span>
    </span>
  );
}

/** The balance expected each day until month end. Dots are days when a bill, a due or income lands. */
export function ForecastChart({ forecast, today, formatDay }: { forecast: CashForecast; today: string; formatDay: (date: string) => string }) {
  const days = [{ date: today, balanceMinor: forecast.startingBalanceMinor, incomeMinor: 0, billsMinor: 0, duesMinor: 0, paceMinor: 0 }, ...forecast.days];
  const { cursor, handlers } = usePlotCursor({ count: days.length, resting: days.length - 1 });
  const balances = days.map((day) => day.balanceMinor);
  const low = Math.min(...balances), high = Math.max(...balances);
  const share = (index: number) => index / (days.length - 1);
  const height = 84, top = 10, bottom = 74;
  const y = (value: number) => high === low ? (top + bottom) / 2 : bottom - ((value - low) / (high - low)) * (bottom - top);
  const shown = cursor ?? days.length - 1;
  const day = days[shown];
  const place = (index: number): CSSProperties => ({ left: `${share(index) * 100}%`, top: `${(y(balances[index]) / height) * 100}%` });
  return (
    <figure className="hc-forecast">
      <div className="hc-plot is-forecast" role="slider" tabIndex={0} aria-label="Expected balance by day" aria-valuemin={0} aria-valuemax={days.length - 1} aria-valuenow={shown} aria-valuetext={`${formatDay(day.date)}: about ${plain(day.balanceMinor)}`} {...handlers}>
        <svg viewBox={`0 0 320 ${height}`} preserveAspectRatio="none" aria-hidden="true">
          {low < 0 && high > 0 && <line x1="0" x2="320" y1={y(0)} y2={y(0)} className="hc-zero" />}
          <polyline className="v2-chart-current" points={days.map((item, index) => `${share(index) * 320},${y(item.balanceMinor)}`).join(" ")} />
        </svg>
        {days.map((item, index) => item.incomeMinor || item.billsMinor || item.duesMinor ? <span key={item.date} className="hc-event" style={place(index)} /> : null)}
        <span className="v2-chart-dot" style={place(shown)} />
        {cursor !== null && <>
          <span className="hc-crosshair" style={{ left: `${share(cursor) * 100}%` }} />
          <PlotTip share={share(cursor)}>
            <span className="hc-tip-head">{cursor === 0 ? "Today" : formatDay(day.date)}</span>
            <span className="hc-tip-row"><i className="is-current" /><b className="amount">{cursor === 0 ? "" : "≈ "}{plain(day.balanceMinor)}</b></span>
            {day.incomeMinor > 0 && <span className="hc-tip-note amount">+{plain(day.incomeMinor)} coming in</span>}
            {day.billsMinor + day.duesMinor > 0 && <span className="hc-tip-note amount">−{plain(day.billsMinor + day.duesMinor)} bills and dues</span>}
            {day.paceMinor > 0 && <span className="hc-tip-note amount">−{plain(day.paceMinor)} everyday spending</span>}
          </PlotTip>
        </>}
      </div>
      <figcaption className="v2-chart-legend"><span>Today</span><span className="hc-event-key"><i />Bills, dues or income</span><span>{formatDay(days[days.length - 1].date)}</span></figcaption>
    </figure>
  );
}
