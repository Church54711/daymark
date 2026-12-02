import test from "node:test";
import assert from "node:assert/strict";
import { filterActivity } from "../web/activity.js";

const records = [
  { id: "before", date: "2026-10-31", kind: "expense", category: "coffee", label: "Boba Garden", amountCents: 675 },
  { id: "first", date: "2026-11-01", kind: "expense", category: "coffee", label: "Bluebird", note: "Milk tea", amountCents: 600 },
  { id: "income", date: "2026-11-10", kind: "income", category: "income", label: "Paycheck", amountCents: 200000 },
  { id: "last", date: "2026-11-30", kind: "expense", category: "dining", label: "Meal", amountCents: 3400 },
  { id: "after", date: "2026-12-01", kind: "expense", category: "coffee", label: "Other", amountCents: 550 }
];

test("activity drilldowns include both date boundaries and total all matching records", () => {
  const result = filterActivity(records, { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(result.matched.map(e => e.id), ["first", "income", "last"]);
  assert.equal(result.spending, 4000);
  assert.equal(result.income, 200000);
  assert.equal(result.net, 196000);
});

test("search combines with category, date, and type filters using notes and category labels", () => {
  const result = filterActivity(records, { from: "2026-11-01", category: "coffee", type: "expense", query:"MILK tea" });
  assert.deepEqual(result.matched.map(e => e.id), ["first"]);
  assert.equal(filterActivity(records, { query:"Dining out" }).spending, 3400);
});
