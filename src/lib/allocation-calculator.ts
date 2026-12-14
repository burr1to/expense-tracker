/**
 * Splits a total into percentage shares by the largest-remainder method: every row gets its
 * share rounded down, and the paisa left over go one each to the rows with the largest fractions.
 * No row ever goes below zero, and the rows add up to the rounded allocated amount.
 */
export function calculateAllocationAmounts(totalMinor: number, percentages: readonly number[]): number[] {
  const safeTotalMinor = Number.isFinite(totalMinor) ? Math.max(0, Math.round(totalMinor)) : 0;
  const safePercentages = percentages.map((percentage) => Number.isFinite(percentage) ? Math.max(0, percentage) : 0);
  const exact = safePercentages.map((percentage) => safeTotalMinor * percentage / 100);
  // The small epsilon keeps float noise (33.33% of 10000 = 3332.9999…) from losing a paisa.
  const amounts = exact.map((value) => Math.floor(value + 1e-9));
  const targetMinor = Math.round(safeTotalMinor * safePercentages.reduce((sum, percentage) => sum + percentage, 0) / 100);
  let leftover = targetMinor - amounts.reduce((sum, amount) => sum + amount, 0);
  const byFraction = exact
    .map((value, index) => ({ index, fraction: value - amounts[index] }))
    .filter(({ index }) => safePercentages[index] > 0)
    .sort((left, right) => right.fraction - left.fraction || right.index - left.index);
  for (const { index } of byFraction) {
    if (leftover <= 0) break;
    amounts[index] += 1;
    leftover -= 1;
  }
  return amounts;
}

export function minorToMajorInput(amountMinor: number): string {
  return (amountMinor / 100).toFixed(2).replace(/\.?(0+)$/, "");
}
