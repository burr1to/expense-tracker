import { ArrowDownRight, ArrowUpRight, CaretLeft, CaretRight, ClipboardText, DotsThree, Plus, X } from "@phosphor-icons/react";
import { parseISO } from "date-fns";
import Link from "next/link";
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { BalanceLocked, HiddenBalance } from "../components/BalancePrivacy";
import { CategoryIcon } from "../components/CategoryIcon";
import { ForecastChart, Gauge, SpendChart, SpendRing } from "../components/HomeCharts";
import { SlidingTabs } from "../components/SlidingTabs";
import { AccountTile, CategoryTile } from "../components/ToneIcon";
import { totalCurrentBalance } from "../lib/account-balances";
import { budgetLabel, isAllSpendingBudget } from "../lib/budgets";
import { forecastCash } from "../lib/cash-forecast";
import { accountLook, categoryFill, categoryTone } from "../lib/tones";
import { countsAsIncomeOrSpending, getCategory } from "../lib/categories";
import { formatMoney, plainAmount as plain } from "../lib/currency";
import { formatLedgerDay, formatLedgerMonth, monthKey, periodRange } from "../lib/dates";
import { dueRemaining } from "../lib/dues";
import { CASH_BUCKET, REST_SLICE, compareMonthSpend, daysSinceLastLogged, spendSlices } from "../lib/month-compare";
import { paymentAccountLabel } from "../lib/payment-accounts";
import { addDaysToIso, addMonthsToKey, currentMonthKey, dateOnlyInTimeZone, daysBetweenIso, APP_TIME_ZONE, isSameMonthKey, monthLabel, parseMonthKey, type PeriodKey } from "../lib/period";
import { calculateBudgetPacing, type BudgetPacingTone } from "../lib/planning-insights";
import { appRoutes } from "../lib/routes";
import { useToday } from "../lib/use-today";
import type { Budget, CalendarSystem, CurrencyCode, CustomCategory, DueItem, LedgerTransaction, PaymentAccount, RecurringEntry, SavingsGoal } from "../types";

/** How far ahead "Up next" looks for bills and dues. */
const UP_NEXT_DAYS = 7;
const BUDGET_FILL: Record<BudgetPacingTone, string> = { healthy: "#10b96a", watch: "#f7a600", warning: "#ff7a1a", over: "#f0384a" };
const BUDGET_INK: Record<BudgetPacingTone, string> = { healthy: "#2f6b4f", watch: "#a65a12", warning: "#b4541f", over: "#a6402f" };

interface HomePageProps {
  period: PeriodKey;
  calendarSystem: CalendarSystem;
  currency: CurrencyCode;
  transactions: LedgerTransaction[];
  paymentAccounts: PaymentAccount[];
  customCategories: CustomCategory[];
  budgets: Budget[];
  recurringEntries: RecurringEntry[];
  dueItems: DueItem[];
  goals: SavingsGoal[];
  /** False while balances are locked behind the ledger PIN; the forecast is money you have, so it hides too. */
  balancesVisible: boolean;
  onPeriodChange: (period: PeriodKey) => void;
  onAdd: () => void;
  onOpenEntry: (transaction: LedgerTransaction) => void;
  /** Messages a connected app sent for review, shown above everything else while any wait. */
  reviewQueue?: ReactNode;
}

const monthName = (key: PeriodKey) => monthLabel(key).split(" ")[0];

function Delta({ current, previous, pill = false }: { current: number; previous: number; pill?: boolean }) {
  const diff = current - previous;
  if (diff === 0) return <span className={pill ? "v2-delta is-pill is-flat" : "v2-delta is-flat"}>Same</span>;
  const up = diff > 0;
  return (
    <span className={`v2-delta ${up ? "is-up" : "is-down"}${pill ? " is-pill" : ""}`} aria-label={`${plain(Math.abs(diff))} ${up ? "more" : "less"} than last month`}>
      {up ? "▲" : "▼"} {plain(Math.abs(diff))}
    </span>
  );
}

export function HomePage({ period, calendarSystem, currency, transactions, paymentAccounts, customCategories, budgets, recurringEntries, dueItems, goals, balancesVisible, onPeriodChange, onAdd, onOpenEntry, reviewQueue }: HomePageProps) {
  const today = useToday();
  const overall = useMemo(() => compareMonthSpend(transactions, paymentAccounts, period, today), [transactions, paymentAccounts, period, today]);
  const slices = useMemo(() => overall.elapsedDays > 0 ? spendSlices(transactions, overall.start, overall.through) : [], [transactions, overall]);
  // Tapping a category narrows the chart, accounts, changes and entries to it. It stays on across months.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [chartMode, setChartMode] = useState<"total" | "daily">("total");
  const [picked, setPicked] = useState<{ period: PeriodKey; day: number } | null>(null);
  const focus = useMemo(() => {
    if (!focusKey) return null;
    if (focusKey !== REST_SLICE) return { label: getCategory(focusKey, customCategories).label, categories: [focusKey] };
    const rest = slices.find((slice) => slice.key === REST_SLICE);
    return rest ? { label: "Everything else", categories: rest.categories } : null;
  }, [focusKey, slices, customCategories]);
  const toggleFocus = (key: string) => setFocusKey((now) => now === key ? null : key);
  const shown = useMemo(() => focus ? transactions.filter((item) => item.kind === "expense" && focus.categories.includes(item.category)) : transactions, [transactions, focus]);
  const comparison = useMemo(() => focus ? compareMonthSpend(shown, paymentAccounts, period, today) : overall, [focus, shown, paymentAccounts, period, today, overall]);
  const idleDays = useMemo(() => daysSinceLastLogged(transactions, today, (instant) => dateOnlyInTimeZone(APP_TIME_ZONE, new Date(instant))), [transactions, today]);
  const recent = useMemo(() => {
    const days = new Map<string, LedgerTransaction[]>();
    const { start, end } = periodRange(period);
    for (const transaction of [...shown].sort((a, b) => b.occurredOn.localeCompare(a.occurredOn) || b.createdAt.localeCompare(a.createdAt))) {
      if (transaction.occurredOn > today || (focus && (transaction.occurredOn < start || transaction.occurredOn > end))) continue;
      const list = days.get(transaction.occurredOn) ?? [];
      if (!days.has(transaction.occurredOn) && days.size >= (focus ? 5 : 3)) break;
      list.push(transaction);
      days.set(transaction.occurredOn, list);
    }
    return [...days.entries()];
  }, [shown, focus, period, today]);

  const name = monthName(period);
  const previousName = monthName(addMonthsToKey(period, -1));
  const isCurrent = isSameMonthKey(period, currentMonthKey(parseMonthKey(period).system));
  const range = comparison.elapsedDays > 0 ? `${name} 1–${comparison.elapsedDays}` : name;
  const previousRange = comparison.elapsedDays >= comparison.daysInMonth ? `all of ${previousName}` : `${previousName} 1–${Math.min(comparison.elapsedDays, comparison.previousDaysInMonth)}`;
  const diff = comparison.currentMinor - comparison.previousMinor;
  const percent = comparison.previousMinor > 0 ? Math.round((Math.abs(diff) / comparison.previousMinor) * 100) : null;
  const accountPeak = Math.max(1, ...comparison.accounts.map((row) => Math.max(row.currentMinor, row.previousMinor)));
  const accountRows = comparison.accounts.filter((row) => row.account || row.currentMinor || row.previousMinor);
  // The overall changes stay put while one category is in focus, so the list can still be used to switch.
  const changes = overall.categories.slice(0, 4);
  const changePeak = Math.max(1, ...changes.map((row) => Math.max(row.currentMinor, row.previousMinor)));
  const step = (delta: number) => { try { onPeriodChange(addMonthsToKey(period, delta)); } catch { /* outside the supported range */ } };

  const span = useMemo(() => periodRange(period), [period]);
  // Income over the same days the hero counts spending, so "kept" compares like with like.
  const incomeMinor = useMemo(() => {
    const through = isCurrent ? today : span.end;
    return transactions.reduce((total, item) => item.kind === "income" && countsAsIncomeOrSpending(item) && item.occurredOn >= span.start && item.occurredOn <= through ? total + item.amountMinor : total, 0);
  }, [transactions, span, isCurrent, today]);
  const daysLeft = isCurrent ? daysBetweenIso(today, span.end) : 0;
  const forecast = useMemo(() => daysLeft > 0 && paymentAccounts.length
    ? forecastCash({ startingBalanceMinor: totalCurrentBalance(paymentAccounts), transactions, recurringEntries, dueItems, today, days: daysLeft })
    : null, [daysLeft, paymentAccounts, transactions, recurringEntries, dueItems, today]);
  const pacing = useMemo(() => {
    const key = monthKey(period);
    const rows = calculateBudgetPacing(budgets.filter((item) => item.monthKey === key), transactions, recurringEntries, dueItems, period, parseISO(today));
    return rows.sort((a, b) => Number(isAllSpendingBudget(b.budget)) - Number(isAllSpendingBudget(a.budget)) || b.spentPercentage - a.spentPercentage);
  }, [budgets, transactions, recurringEntries, dueItems, period, today]);
  const upNext = useMemo(() => {
    const horizon = addDaysToIso(today, UP_NEXT_DAYS);
    const bills = recurringEntries.filter((entry) => entry.active && entry.nextDueOn <= horizon).map((entry) => ({
      key: `r-${entry.id}`, on: entry.nextDueOn, title: entry.note || getCategory(entry.category, customCategories).label,
      minor: entry.kind === "income" ? entry.amountMinor : -entry.amountMinor, href: `${appRoutes.plan}?tab=recurring`,
    }));
    const dues = dueItems.filter((item) => item.status === "open" && item.dueOn <= horizon && (!item.snoozedUntil || item.snoozedUntil <= today) && dueRemaining(item) > 0).map((item) => ({
      key: `d-${item.id}`, on: item.dueOn, title: item.person ? `${item.title} · ${item.person}` : item.title,
      minor: item.kind === "receivable" || item.kind === "lent" ? dueRemaining(item) : -dueRemaining(item), href: `${appRoutes.dues}?due=${encodeURIComponent(item.id)}`,
    }));
    return [...bills, ...dues].sort((a, b) => a.on.localeCompare(b.on)).slice(0, 5);
  }, [recurringEntries, dueItems, customCategories, today]);
  const when = (date: string) => date < today ? `Overdue since ${formatLedgerDay(date, calendarSystem, "date")}` : date === today ? "Today" : formatLedgerDay(date, calendarSystem);

  const spentMinor = overall.currentMinor;
  const kept = incomeMinor - spentMinor;
  const spentShare = incomeMinor > 0 ? Math.min(100, Math.round((spentMinor / incomeMinor) * 100)) : 0;
  const month = incomeMinor > 0 || forecast ? (
    <section className="v2-card v2-month" aria-label="This month so far">
      {incomeMinor > 0 && <>
        <header className="v2-card-head"><h2>Income</h2><span className="v2-muted amount">{plain(incomeMinor)} came in</span></header>
        <div className="v2-split" role="img" aria-label={`Income ${plain(incomeMinor)}: spent ${plain(spentMinor)}${kept >= 0 ? `, kept ${plain(kept)}` : `, ${plain(-kept)} more than came in`}`}>
          {spentMinor > 0 && <i style={{ flexGrow: Math.min(spentMinor, incomeMinor) }} className={kept < 0 ? "is-over" : undefined}>{spentShare >= 15 && kept >= 0 ? `${spentShare}%` : ""}</i>}
          {kept > 0 && <i className="is-kept" style={{ flexGrow: kept }}>{100 - spentShare >= 15 ? `${100 - spentShare}%` : ""}</i>}
        </div>
        <p className="v2-split-keys">
          <span><i />Spent <b className="amount">{plain(spentMinor)}</b></span>
          {kept >= 0 ? <span><i className="is-kept" />Kept <b className="amount">{plain(kept)}</b></span> : <span className="is-over">Spent <b className="amount">{plain(-kept)}</b> more than came in</span>}
        </p>
      </>}
      {forecast && <>
        <p className="v2-forecast">
          <span>Expected across your accounts on {formatLedgerDay(span.end, calendarSystem, "date")}</span>
          {balancesVisible ? <strong className="amount">≈ {formatMoney(forecast.day30.balanceMinor, currency)}</strong> : <><HiddenBalance /><BalanceLocked compact title="Balance locked" /></>}
        </p>
        {balancesVisible && <ForecastChart forecast={forecast} today={today} formatDay={(date) => formatLedgerDay(date, calendarSystem, "date")} />}
      </>}
    </section>
  ) : null;

  const upNextCard = upNext.length ? (
    <section className="v2-card" aria-labelledby="v2-upnext">
      <header className="v2-card-head"><h2 id="v2-upnext">Up next</h2><Link href={`${appRoutes.plan}?tab=recurring`}>Recurring</Link></header>
      <ul className="v2-rows">
        {upNext.map((item) => (
          <li key={item.key}>
            <Link className="v2-next" href={item.href}>
              <span className="v2-row-main"><strong>{item.title}</strong><small className={item.on < today ? "is-late" : undefined}>{when(item.on)}</small></span>
              <strong className={item.minor > 0 ? "v2-money is-in amount" : "v2-money amount"}>{item.minor > 0 ? "+" : "−"}{plain(Math.abs(item.minor))}</strong>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  ) : null;

  const budgetsCard = pacing.length ? (
    <section className="v2-card" aria-labelledby="v2-budgets">
      <header className="v2-card-head"><h2 id="v2-budgets">Budgets</h2><Link href={`${appRoutes.plan}?tab=budgets`}>Plan</Link></header>
      <ul className="hc-gauges">
        {pacing.slice(0, 4).map((row) => {
          const whole = isAllSpendingBudget(row.budget);
          const label = budgetLabel(row.budget.category, customCategories);
          return (
            <li key={row.budget.id}>
              <button type="button" aria-pressed={whole ? focus === null : focusKey === row.budget.category} onClick={() => whole ? setFocusKey(null) : toggleFocus(row.budget.category)}
                aria-label={`${label}: ${plain(row.spentMinor)} of ${plain(row.budget.amountMinor)}, ${row.spentPercentage}% used. ${row.alertTitle}.`}>
                <Gauge percent={row.spentPercentage} ink={BUDGET_FILL[row.tone]} mark={isCurrent ? row.elapsedPercentage : undefined}
                  icon={whole ? undefined : <CategoryIcon category={row.budget.category} icon={getCategory(row.budget.category, customCategories).icon} size={20} weight="duotone" />} />
                <strong>{label}</strong>
                <span className="amount">{plain(row.spentMinor)} of {plain(row.budget.amountMinor)}</span>
                <small style={{ color: BUDGET_INK[row.tone] }}>{row.alertTitle}</small>
              </button>
            </li>
          );
        })}
      </ul>
      {isCurrent && <p className="v2-footnote">The tick shows where even spending would be today.</p>}
    </section>
  ) : null;

  const goalsCard = goals.length ? (
    <section className="v2-card" aria-labelledby="v2-goals">
      <header className="v2-card-head"><h2 id="v2-goals">Saving for</h2><Link href={`${appRoutes.plan}?tab=goals`}>Goals</Link></header>
      <ul className="hc-gauges">
        {goals.slice(0, 3).map((goal) => (
          <li key={goal.id}>
            <Link href={`${appRoutes.plan}?tab=goals`}>
              <Gauge percent={goal.targetMinor > 0 ? Math.floor((goal.savedMinor / goal.targetMinor) * 100) : 0} ink={BUDGET_FILL.healthy} />
              <strong>{goal.name}</strong>
              <span className="amount">{plain(goal.savedMinor)} of {plain(goal.targetMinor)}</span>
              <small className="amount">{goal.savedMinor >= goal.targetMinor ? "Reached" : `${plain(goal.targetMinor - goal.savedMinor)} to go`}</small>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  ) : null;

  const entryRow = (entry: LedgerTransaction) => {
    const category = getCategory(entry.category, customCategories);
    const account = entry.paymentAccount ?? paymentAccounts.find((item) => item.id === entry.paymentAccountId) ?? null;
    return (
      <li key={entry.id}>
        <button type="button" className="v2-row" onClick={() => onOpenEntry(entry)}>
          <CategoryTile category={entry.category} custom={customCategories} />
          <span className="v2-row-main"><strong>{entry.note || category.label}</strong><small>{category.label} · {account ? paymentAccountLabel(account) : entry.paymentMode === "cash" ? "Cash" : "No account"}</small></span>
          <strong className={entry.kind === "income" ? "v2-money is-in amount" : "v2-money amount"}>{entry.kind === "income" ? "+" : "−"}{plain(entry.amountMinor)}</strong>
        </button>
      </li>
    );
  };

  const pickedDay = picked?.period === period && picked.day < comparison.elapsedDays ? picked.day : null;
  const pickedDate = pickedDay === null ? null : addDaysToIso(comparison.start, pickedDay);
  const pickedEntries = pickedDate ? shown.filter((item) => item.occurredOn === pickedDate && item.kind === "expense" && countsAsIncomeOrSpending(item)).sort((a, b) => b.amountMinor - a.amountMinor) : [];

  const hasSpending = [comparison.currentCumulative, comparison.previousCumulative].some((running) => (running.at(-1) ?? 0) > 0);

  const hero = (
    <section className="v2-hero" aria-labelledby="v2-spent-label">
      <span id="v2-spent-label" className="v2-hero-label">{focus ? focus.label : isCurrent ? "Spent so far" : "Spent"} · {range}</span>
      <strong className="v2-hero-amount amount">{formatMoney(comparison.currentMinor, currency)}</strong>
      {comparison.previousMinor > 0 || comparison.currentMinor > 0 ? (
        <span className="v2-hero-pill">
          {diff >= 0 ? <ArrowUpRight size={15} weight="bold" /> : <ArrowDownRight size={15} weight="bold" />}
          {diff === 0 ? `Same as ${previousRange}` : <span><span className="amount">{formatMoney(Math.abs(diff), currency)}</span>{percent !== null ? ` · ${percent}%` : ""} {diff > 0 ? "more" : "less"} than {previousRange}</span>}
        </span>
      ) : <span className="v2-hero-pill">Nothing spent yet</span>}
      {hasSpending ? <>
        <SlidingTabs<"total" | "daily"> className="hc-mode" label="Chart view" value={chartMode} onChange={setChartMode} options={[{ id: "total", label: "Running total" }, { id: "daily", label: "Each day" }]} />
        <SpendChart comparison={comparison} label={name} previousLabel={previousName} mode={chartMode} picked={pickedDay} onPick={(day) => setPicked((now) => now?.period === period && now.day === day ? null : { period, day })} />
      </> : <p className="v2-empty">Your spending will be drawn here, day by day, once you log it.</p>}
      {pickedDate && (
        <div className="hc-day" role="region" aria-label={`Spending on ${formatLedgerDay(pickedDate, calendarSystem)}`}>
          <header><strong>{formatLedgerDay(pickedDate, calendarSystem)}</strong><span className="amount">{plain(pickedEntries.reduce((total, item) => total + item.amountMinor, 0))} spent</span>
            <button type="button" className="v2-icon-btn is-quiet" onClick={() => setPicked(null)} aria-label="Close this day"><X size={16} weight="bold" /></button></header>
          {pickedEntries.length ? <ul className="v2-rows">{pickedEntries.map(entryRow)}</ul> : <p className="v2-empty">Nothing spent this day.</p>}
        </div>
      )}
    </section>
  );

  const where = slices.length ? (
    <section className="v2-card" aria-labelledby="v2-where">
      <header className="v2-card-head"><h2 id="v2-where">Where it went</h2><Link href={appRoutes.reports}>Reports</Link></header>
      <SpendRing selected={focus ? focusKey : null} onSelect={toggleFocus} slices={slices.map((slice) => {
        const isRest = slice.key === REST_SLICE;
        const definition = getCategory(slice.key, customCategories);
        return {
          key: slice.key, minor: slice.minor, label: isRest ? "Everything else" : definition.label, fill: isRest ? "#8b95a7" : categoryFill(slice.key, customCategories),
          icon: isRest ? <DotsThree size={18} weight="bold" /> : <CategoryIcon category={slice.key} icon={definition.icon} size={18} weight="fill" />,
        };
      })} />
    </section>
  ) : null;

  const nudge = isCurrent && idleDays !== null && idleDays >= 2 ? (
    <button type="button" className="v2-nudge" onClick={onAdd}>
      <span className="v2-tile" style={{ "--tile-bg": "#fbe3a6", "--tile-ink": "#8a5a00", "--tile-size": "42px" } as CSSProperties} aria-hidden="true"><ClipboardText size={22} weight="duotone" /></span>
      <span className="v2-nudge-copy"><strong>{idleDays} days since your last entry</strong><span>Catch up from SMS, a statement or a receipt</span></span>
      <CaretRight size={18} weight="bold" aria-hidden="true" />
    </button>
  ) : null;

  const byAccount = (
    <section className="v2-card" aria-labelledby="v2-by-account">
      <header className="v2-card-head"><h2 id="v2-by-account">By account</h2><Link href={appRoutes.accounts}>All accounts</Link></header>
      {accountRows.length === 0 ? <p className="v2-empty">Add an account to see where your money goes.</p> : (
        <ul className="v2-rows">
          {accountRows.map((row) => {
            const { tone } = accountLook(row.account, row.key);
            const label = row.account ? paymentAccountLabel(row.account) : row.key === CASH_BUCKET ? "Cash" : "No account set";
            return (
              <li key={row.key}>
                <Link className="v2-row" href={row.account ? `${appRoutes.accounts}?account=${encodeURIComponent(row.account.id)}` : appRoutes.transactions}>
                  <AccountTile account={row.account} bucket={row.key} />
                  <span className="v2-row-main">
                    <strong>{label}</strong>
                    {(row.currentMinor > 0 || row.previousMinor > 0) && <>
                      <span className="v2-bar" style={{ width: `${(row.currentMinor / accountPeak) * 100}%`, background: tone.fill }} />
                      <span className="v2-bar" style={{ width: `${(row.previousMinor / accountPeak) * 100}%`, background: tone.pale }} />
                    </>}
                    {row.currentMinor === 0 && row.previousMinor === 0 && <small>Nothing spent either month</small>}
                  </span>
                  <span className="v2-row-end"><strong className="amount">{plain(row.currentMinor)}</strong><Delta current={row.currentMinor} previous={row.previousMinor} /></span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {accountRows.length > 0 && <p className="v2-footnote">Strong bar: {range}. Pale bar: {previousRange}.</p>}
    </section>
  );

  const biggest = (
    <section className="v2-card" aria-labelledby="v2-changes">
      <header className="v2-card-head"><h2 id="v2-changes">Biggest changes</h2><Link href={appRoutes.reports}>Compare</Link></header>
      {changes.length === 0 ? <p className="v2-empty">No change from last month yet.</p> : (
        <ul className="v2-rows">
          {changes.map((row) => {
            const tone = categoryTone(row.category, customCategories);
            return (
              <li key={row.category}>
                <button type="button" className="v2-row" aria-pressed={focusKey === row.category} onClick={() => toggleFocus(row.category)}>
                  <CategoryTile category={row.category} custom={customCategories} />
                  <span className="v2-row-main">
                    <strong>{getCategory(row.category, customCategories).label}</strong>
                    <span className="v2-bar" style={{ width: `${(row.currentMinor / changePeak) * 100}%`, background: tone.fill }} />
                    <span className="v2-bar" style={{ width: `${(row.previousMinor / changePeak) * 100}%`, background: tone.pale }} />
                    <small className="amount">{plain(row.currentMinor)} vs {plain(row.previousMinor)}</small>
                  </span>
                  <Delta current={row.currentMinor} previous={row.previousMinor} pill />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );

  const recentCard = (
    <section className="v2-card" aria-labelledby="v2-recent">
      <header className="v2-card-head"><h2 id="v2-recent">{focus ? `${focus.label} in ${name}` : "Recent entries"}</h2><Link href={appRoutes.transactions}>All transactions</Link></header>
      {recent.length === 0 ? <p className="v2-empty">{focus ? `Nothing here in ${name}.` : "Nothing logged yet. Tap + to add your first entries."}</p> : recent.map(([day, entries]) => {
        const net = entries.reduce((total, entry) => total + (entry.kind === "income" ? entry.amountMinor : -entry.amountMinor), 0);
        return (
          <div key={day} className="v2-day">
            <div className="v2-day-head"><span>{formatLedgerDay(day, calendarSystem)}</span><span className="amount">{net > 0 ? "+" : net < 0 ? "−" : ""}{plain(Math.abs(net))}</span></div>
            <ul className="v2-rows">
              {entries.map(entryRow)}
            </ul>
          </div>
        );
      })}
    </section>
  );

  return (
    <div className="v2-page v2-home">
      <header className="v2-page-head">
        <div>
          <span className="v2-eyebrow">{formatLedgerDay(today, calendarSystem)}</span>
          <h1>{formatLedgerMonth(period, calendarSystem)}</h1>
        </div>
        <div className="v2-head-actions">
          <button type="button" className="v2-add-inline" onClick={onAdd}><Plus size={18} weight="bold" />Add entries</button>
          <button type="button" className="v2-icon-btn" onClick={() => step(-1)} aria-label="Previous month"><CaretLeft size={18} weight="bold" /></button>
          <button type="button" className="v2-icon-btn" onClick={() => step(1)} aria-label="Next month" disabled={isCurrent}><CaretRight size={18} weight="bold" /></button>
        </div>
      </header>
      {reviewQueue}
      <div className="v2-home-grid">
        <div className="v2-home-col is-main">
          <div className="v2-slot is-hero">{hero}</div>
          {where && <div className="v2-slot is-where">{where}</div>}
          {month && <div className="v2-slot is-month">{month}</div>}
          {budgetsCard && <div className="v2-slot is-budgets">{budgetsCard}</div>}
          {goalsCard && <div className="v2-slot is-goals">{goalsCard}</div>}
        </div>
        <div className="v2-home-col is-side">
          {nudge && <div className="v2-slot is-nudge">{nudge}</div>}
          <div className="v2-slot is-accounts">{byAccount}</div>
          <div className="v2-slot is-changes">{biggest}</div>
          {upNextCard && <div className="v2-slot is-upnext">{upNextCard}</div>}
          <div className="v2-slot is-recent">{recentCard}</div>
        </div>
      </div>
      <div className="hc-focus" role="status">
        {focus && <button type="button" onClick={() => setFocusKey(null)}><span>Showing only <b>{focus.label}</b></span><span className="hc-focus-clear"><X size={14} weight="bold" />Show all</span></button>}
      </div>
    </div>
  );
}
