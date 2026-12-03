import test from "node:test";
import assert from "node:assert/strict";
import { annualMonths, annualChart } from "../web/annual.js";
import { cat, chartSwatches, expenseCategoryName } from "../web/ledger-ui.js";
import { occurrence } from "../web/regulars.js";

test("annual spending covers all twelve months and only the selected year's expenses", () => {
  const rows = [
    { kind: "expense", date: "2024-02-01", amountCents: 105 },
    { kind: "expense", date: "2024-02-29", amountCents: 210 },
    { kind: "income", date: "2024-02-21", amountCents: 45000 },
    { kind: "expense", date: "2024-12-31", amountCents: 1000 },
    { kind: "expense", date: "2025-02-01", amountCents: 900 },
  ];
  const series = annualMonths(rows, 2024);
  assert.equal(series.length, 12);
  assert.deepEqual(series[1], {
    month: 1,
    name: "February",
    count: 2,
    spent: 315,
  });
  assert.equal(series[11].spent, 1000);
  assert.equal(series.filter((month) => month.count === 0).length, 10);
});

test("a regular payment uses one ID per month and the last real day of short months", () => {
  const rent = {
    id: "rent",
    startMonth: "2023-01",
    day: 31,
    category: "housing",
    kind: "expense",
    label: "Rent",
    amountCents: 60000,
  };
  assert.equal(occurrence(rent, "2022-12"), null);
  assert.equal(occurrence(rent, "2024-13"), null);
  assert.equal(occurrence(rent, "2023-02").date, "2023-02-28");
  assert.equal(occurrence(rent, "2024-02").date, "2024-02-29");
  assert.equal(occurrence(rent, "2024-03").date, "2024-03-31");
  assert.equal(
    occurrence(rent, "2024-02").id,
    occurrence({ ...rent, amountCents: 65000 }, "2024-02").id,
  );
  assert.notEqual(
    occurrence(rent, "2024-02").id,
    occurrence(rent, "2024-03").id,
  );
});

test("the annual chart makes each month’s spending visible and accessible", () => {
  const html = annualChart(
    [{ kind: "expense", date: "2025-05-01", amountCents: 1534 }],
    2025,
  );
  assert.match(html, />\$15\.34<\/small>/);
  assert.match(html, /May 2025 · \$15\.34 spent/);
  assert.match(html, /June 2025 · No expenses recorded/);
});

test("custom category names reuse existing labels and have stable theme-aware swatches", () => {
  const choices = ["groceries", "coffee", "Art supplies"];
  assert.equal(expenseCategoryName(" Coffee & tea ", choices), "coffee");
  assert.equal(expenseCategoryName("ART SUPPLIES", choices), "Art supplies");
  assert.equal(expenseCategoryName("__proto__", choices), null);
  assert.equal(expenseCategoryName("Pet supplies", choices), "Pet supplies");
  assert.equal(cat("Books")[1], cat("books")[1]);
  assert.notEqual(cat("Books")[1], cat("Art supplies")[1]);
});

test("colliding custom categories have distinct ring and legend colors regardless of spending order", () => {
  const keys = ["Household", "Cleaning", "coffee"];
  const colors = chartSwatches(keys);
  assert.notEqual(colors.get("Cleaning"), colors.get("Household"));
  assert.equal(colors.get("coffee"), cat("coffee")[1]);
  assert.deepEqual(colors, chartSwatches(keys.toReversed()));
});
