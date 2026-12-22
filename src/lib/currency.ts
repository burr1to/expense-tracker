import type { CurrencyCode } from "../types";

const locales: Record<CurrencyCode, string> = {
  NPR: "en-NP",
  USD: "en-US",
  AUD: "en-AU",
};

export function formatMoney(amountMinor: number, currency: CurrencyCode, compact = false): string {
  return new Intl.NumberFormat(locales[currency], {
    style: "currency",
    currency,
    currencyDisplay: "code",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
    notation: compact ? "compact" : "standard",
  }).format(amountMinor / 100);
}

/** Converts a typed amount ("1,234.56") to exact minor units, rounding half away from zero on the third decimal. */
export function majorToMinor(value: string): number {
  const cleaned = value.replace(/,/g, "").trim();
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(cleaned);
  if (match && (match[2] || match[3])) {
    const [, sign, whole, fraction = ""] = match;
    const cents = Number(whole || "0") * 100 + Number(fraction.padEnd(2, "0").slice(0, 2)) + (Number(fraction[2] ?? "0") >= 5 ? 1 : 0);
    return sign && cents ? -cents : cents;
  }
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
}

/** An amount without its currency code or paisa, for places where the code would only repeat. */
export const plainAmount = (minor: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(minor / 100));
