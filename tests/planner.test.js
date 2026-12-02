import test from "node:test";
import assert from "node:assert/strict";
import { forecast, retirementEstimate } from "../web/planner.js";

const day = (year, month, date) => new Date(year, month - 1, date, 16, 30);

test("year-end estimate begins at the opening balance and includes each full month", () => {
  const result = forecast({
    startingCents: 100_00, monthlyIncomeCents: 2000_00,
    monthlyExpenseCents: 1800_00, cutCents: 25_00, cutFrequency: "month"
  }, day(2028, 1, 1));
  assert.equal(result.days, 366);
  assert.equal(result.baselineCents, 2500_00);
  assert.equal(result.extraCents, 300_00);
  assert.equal(result.projectedCents, 2800_00);
  assert.equal(result.points[0].projectedCents, 100_00);
  assert.equal(result.points.at(-1).x, 366);
});

test("partial December uses calendar days and weekly cutbacks use seven-day periods", () => {
  const result = forecast({
    monthlyIncomeCents: 3100_00, monthlyExpenseCents: 620_00, cutCents: 7_00
  }, day(2026, 12, 25));
  assert.equal(result.days, 7);
  assert.equal(result.baselineCents, 560_00);
  assert.equal(result.extraCents, 7_00);
  assert.equal(result.projectedCents, 567_00);
  assert.equal(forecast({}, day(2026, 12, 31)).days, 1);
});

test("a saved balance retains its reference date when reopening on a later day", () => {
  const plan = { startingCents: -500_00, savingsStartDate: "2028-02-29", monthlyExpenseCents: 290_00 };
  const early = forecast(plan, day(2028, 3, 1));
  assert.deepEqual(early, forecast(plan, day(2029, 3, 1)));
  assert.equal(early.days, 307);
  assert.equal(early.baselineCents, -3410_00);
  assert.equal(early.endDate, "2028-12-31");
});

test("invalid stored dates fall back to the local calendar date", () => {
  assert.equal(forecast({ savingsStartDate: "2027-02-29" }, day(2026, 12, 1)).startDate, "2026-12-01");
});

test("retirement grows the opening balance before accepting month-end deposits", () => {
  const result = retirementEstimate({ retirementCents: 1000_00, contributionCents: 100_00, matchCents: 30_00, annualRate: 12, years: 1 });
  const compounded = 1.01 ** 12;
  const expected = Math.round(1000_00 * compounded + 130_00 * (compounded - 1) / 0.01);
  assert.equal(result.projectedCents, expected);
  assert.equal(result.baselineCents, 2560_00);
  assert.equal(result.matchCents, 360_00);
  assert.equal(result.growthCents, expected - 2560_00);
});

test("Roth IRA excludes employer match and supports zero or negative assumed returns", () => {
  const plan = { accountType: "roth", retirementCents: 1000_00, contributionCents: 100_00, matchCents: 1000_00, annualRate: 0, years: 2 };
  const zero = retirementEstimate(plan);
  assert.equal(zero.matchCents, 0);
  assert.equal(zero.growthCents, 0);
  assert.equal(zero.projectedCents, 3400_00);
  assert.ok(retirementEstimate({ ...plan, annualRate: -8 }).growthCents < 0);
  assert.equal(retirementEstimate({ ...plan, annualRate: 6 }).points.length, 3);
});
