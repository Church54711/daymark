import { money } from "./ledger-ui.js";

export function annualMonths(entries, year) {
  const sums = Array.from({ length: 12 }, (_, month) => ({
    month,
    name: new Date(year, month, 1).toLocaleDateString("en-US", {
      month: "long",
    }),
    count: 0,
    spent: 0,
  }));
  for (const entry of entries) {
    if (entry.kind !== "expense" || Number(entry.date.slice(0, 4)) !== year)
      continue;
    const row = sums[Number(entry.date.slice(5, 7)) - 1];
    if (row) {
      row.spent += entry.amountCents;
      row.count++;
    }
  }
  return sums;
}

const compactAmount = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 2,
});

export function annualChart(entries, year) {
  const months = annualMonths(entries, year);
  const highest = months.reduce(
    (best, month) => (month.spent > best.spent ? month : best),
    months[0],
  );
  const peak = highest.spent;
  const bars = months
    .map((row) => {
      const amount = money(row.spent),
        label =
          row.name +
          " " +
          year +
          " · " +
          (row.count ? amount + " spent" : "No expenses recorded");
      return (
        '<button class="annual-month" data-month="' +
        row.month +
        '" aria-label="' +
        label +
        '" title="' +
        label +
        '"><span class="annual-column"><span class="annual-fill ' +
        (row === highest && peak ? "peak" : "") +
        '" style="--height:' +
        (peak ? (row.spent / peak) * 100 : 0) +
        '%"></span></span><span>' +
        row.name.slice(0, 3) +
        '</span><small aria-hidden="true">' +
        (row.count ? compactAmount.format(row.spent / 100) : "—") +
        "</small></button>"
      );
    })
    .join("");
  return (
    '<section class="panel annual-panel"><div class="panel-head"><div><h2>Spending by month</h2><p>' +
    (peak
      ? "Highest recorded spending was " +
        money(peak) +
        " in " +
        highest.name +
        "."
      : "Add expenses to compare months in " + year + ".") +
    ' Choose a month to see its spending.</p></div><span class="annual-year">' +
    year +
    '</span></div><div class="annual-graph"><div class="annual-axis" aria-hidden="true"><span>' +
    money(peak).replace(/\.00$/, "") +
    '</span><span>$0</span></div><div class="annual-bars">' +
    bars +
    "</div></div></section>"
  );
}
