import { mountMonthlyBudgets } from "./monthly-budgets.js";
export { monthlyBudgetProgress } from "./monthly-budgets.js";

const defaults = Object.freeze({
  startingCents: 0, monthlyIncomeCents: 0, monthlyExpenseCents: 0,
  cutCents: 0, cutFrequency: "week", savingsStartDate: "",
  retirementCents: 0, contributionCents: 0, matchCents: 0,
  annualRate: 5, years: 20, accountType: "401k",
  monthlyLimits: Object.freeze({}), recurringEntries: Object.freeze([])
});

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const largeUSD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });
const dateFormat = (date, options) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(date);
const shortDate = d => dateFormat(d, { month: "short", day: "numeric" });
const iso = d => d.toISOString().slice(0, 10);
const money = cents => Math.abs(cents) >= 1e12 ? largeUSD.format(cents / 100) : usd.format(cents / 100).replace(/\.00$/, "");
function localDay(date) {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
}
function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(+date) && iso(date) === value ? date : null;
}
function normalizedPlan(plan) {
  const p = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (typeof defaults[key] === "number" && Number.isFinite(plan?.[key])) p[key] = plan[key];
  }
  if (plan?.accountType === "roth") p.accountType = "roth";
  if (plan?.cutFrequency === "month") p.cutFrequency = "month";
  if (calendarDate(plan?.savingsStartDate)) p.savingsStartDate = plan.savingsStartDate;
  p.monthlyLimits = Object.fromEntries(Object.entries(plan?.monthlyLimits || {}).sort(([a],[b]) => a.localeCompare(b)));
  p.recurringEntries = structuredClone(plan?.recurringEntries || []);
  return p;
}

// Monthly cash flow is spread evenly across the real calendar days of each month.
// A dated balance is measured at the start of that day, including its cash flow.
export function forecast(plan = {}, asOf = new Date()) {
  const p = normalizedPlan(plan);
  const start = calendarDate(p.savingsStartDate) || localDay(asOf);
  const year = start.getUTCFullYear();
  const end = new Date(Date.UTC(year, 11, 31));
  const points = [{ label: shortDate(start), x: 0, baselineCents: p.startingCents, projectedCents: p.startingCents }];
  let days = 0;
  let months = 0;
  const monthlyNetCents = p.monthlyIncomeCents - p.monthlyExpenseCents;
  for (let month = start.getUTCMonth(); month < 12; month++) {
    const last = new Date(Date.UTC(year, month + 1, 0));
    const monthDays = last.getUTCDate();
    const elapsed = monthDays - (month === start.getUTCMonth() ? start.getUTCDate() - 1 : 0);
    days += elapsed;
    months += elapsed / monthDays;
    const baselineCents = Math.round(p.startingCents + monthlyNetCents * months);
    const extra = p.cutFrequency === "month" ? months : days / 7;
    points.push({
      label: shortDate(last), x: days, baselineCents,
      projectedCents: baselineCents + Math.round(p.cutCents * extra)
    });
  }
  const { baselineCents, projectedCents } = points.at(-1);
  return { baselineCents, projectedCents, extraCents: projectedCents - baselineCents,
    monthlyNetCents, days, startDate: iso(start), endDate: iso(end), points };
}

// Deposits land at month end, after interest on the opening balance. Retain
// fractional cents during the simulation and round only at displayed points.
export function retirementEstimate(plan = {}) {
  const p = normalizedPlan(plan);
  const years = Math.max(1, Math.min(100, Math.trunc(p.years) || 1));
  const monthlyMatch = p.accountType === "roth" ? 0 : p.matchCents;
  const deposit = p.contributionCents + monthlyMatch;
  const rate = p.annualRate / 1200;
  let balance = p.retirementCents;
  const points = [{ label: "Today", x: 0, baselineCents: balance, projectedCents: balance }];
  for (let year = 1; year <= years; year++) {
    for (let month = 0; month < 12; month++) balance = balance * (1 + rate) + deposit;
    points.push({ x: year, label: "Year " + year, baselineCents: p.retirementCents + deposit * 12 * year, projectedCents: Math.round(balance) });
  }
  const { projectedCents, baselineCents } = points.at(-1);
  return { projectedCents, baselineCents, growthCents: projectedCents - baselineCents,
    contributionCents: p.contributionCents * 12 * years, matchCents: monthlyMatch * 12 * years, points };
}

const savingsIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17l6-7 4 4 8-9m-6 0h6v6"/></svg>';
const accountIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20h18M5 17v-5m7 5V8m7 9V4"/></svg>';
const budgetIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8m-8 4h5m-5 4h3"/></svg>';

function drawChart(points, projectedLabel, baselineLabel) {
  const values = points.flatMap(p => [p.baselineCents, p.projectedCents]);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const range = high - low || Math.max(100, Math.abs(high) * .1);
  const min = high === low ? low - range / 2 : low;
  const max = high === low ? high + range / 2 : high;
  const left = 8, top = 11, bottom = 132, right = 490;
  const x = p => left + (right - left) * p.x / points.at(-1).x;
  const y = v => bottom - (v - min) * (bottom - top) / (max - min);
  const path = key => points.map((p, i) => (i ? "L" : "M") + x(p).toFixed(2) + " " + y(p[key]).toFixed(2)).join(" ");
  const main = path("projectedCents");
  const last = points.at(-1);
  const mid = points.length > 3 ? points[Math.floor((points.length - 1) / 2)].label : "";
  return `<div class="pl-chart" role="img" aria-label="${projectedLabel}, ${money(last.projectedCents)}. ${baselineLabel}, ${money(last.baselineCents)}. From ${points[0].label} to ${last.label}.">
    <div class="pl-chart-values" aria-hidden="true"><span>${money(Math.round(max))}</span><span>${money(Math.round(min))}</span></div>
    <svg viewBox="0 0 500 145" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <path class="pl-grid" d="M8 11H490M8 71.5H490M8 132H490"/>
      <path class="pl-fill" d="${main} L490 132H8Z"/>
      <path class="pl-trend" d="${main}"/>
      <path class="pl-baseline" d="${path("baselineCents")}"/>
    </svg>
    <div class="pl-chart-dates" aria-hidden="true"><span>${points[0].label === last.label ? "Start of day" : points[0].label}</span><span>${mid}</span><span>${last.label}</span></div>
  </div>`;
}

function numberField(key, label, prefix, suffix, options = {}) {
  const min = options.min ?? 0, max = options.max ?? 1e12;
  return `<label class="pl-field"><span>${label}</span><span class="pl-input">
    ${prefix ? `<span aria-hidden="true">${prefix}</span>` : ""}
    <input type="number" inputmode="${options.integer ? "numeric" : "decimal"}" name="${key}" min="${min}" max="${max}" step="${options.integer ? 1 : ".01"}" placeholder="0" autocomplete="off" ${options.required ? "required" : ""}>
    ${suffix ? `<span aria-hidden="true">${suffix}</span>` : ""}</span></label>`;
}
function formFields(mode, previousMonth) {
  if (mode === "savings") return `
    <section class="pl-card pl-form-section">
      <div class="pl-section-heading"><h2>Your starting point</h2></div>
      ${numberField("startingCents", "Current savings balance", "$", "", { min: -1e12 })}
      <label class="pl-field"><span>Balance as of</span><input name="savingsStartDate" type="date" required></label>
      ${numberField("monthlyIncomeCents", "Monthly take-home income", "$", "")}
      ${numberField("monthlyExpenseCents", "Usual monthly spending", "$", "")}
      ${previousMonth ? `<button type="button" class="pl-text-action" data-act="ledger">Use ${previousMonth.name} ledger totals</button>` : ""}
    </section>
    <section class="pl-card pl-form-section">
      <h2>Try a spending change</h2>
      <p>Choose an amount you could set aside from your usual spending.</p>
      <div class="pl-field-pair">${numberField("cutCents", "Set aside", "$", "")}
      <label class="pl-field"><span>How often</span><select name="cutFrequency"><option value="week">Every week</option><option value="month">Every month</option></select></label></div>
    </section>`;
  return `<section class="pl-card pl-form-section">
      <h2>Your account</h2>
      <label class="pl-field"><span>Account type</span><select name="accountType"><option value="401k">401(k)</option><option value="roth">Roth IRA</option></select></label>
      ${numberField("retirementCents", "Current retirement balance", "$", "")}
      ${numberField("contributionCents", "Your monthly contribution", "$", "")}
      <div data-match>${numberField("matchCents", "Employer’s monthly contribution", "$", "")}</div>
    </section>
    <section class="pl-card pl-form-section">
      <h2>Growth assumptions</h2>
      <div class="pl-field-pair">${numberField("annualRate", "Annual return", "", "%", { min: -99, max: 100, required: true })}
      ${numberField("years", "Time to grow", "", "years", { min: 1, max: 100, integer: true, required: true })}</div>
    </section>`;
}

function ledgerTotals(entries, day) {
  const prior = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - 1, 1));
  const prefix = iso(prior).slice(0, 7);
  const rows = entries.filter(e => e.date.startsWith(prefix));
  if (!rows.length) return null;
  return {
    name: dateFormat(prior, { month: "long" }),
    income: rows.filter(e => e.kind === "income").reduce((n, e) => n + e.amountCents, 0),
    expense: rows.filter(e => e.kind === "expense").reduce((n, e) => n + e.amountCents, 0)
  };
}

function metrics(groups) {
  return '<dl class="pl-metrics">' + groups.map(([label, amount]) => `<div><dt>${label}</dt><dd>${money(amount)}</dd></div>`).join("") + "</dl>";
}
function resultHTML(mode, p) {
  const savings = mode === "savings";
  const result = savings ? forecast(p) : retirementEstimate(p);
  const label = savings ? "With your change" : "Projected balance";
  const baselineLabel = savings ? "At current pace" : "Money put in";
  const date = savings ? calendarDate(result.endDate) : null;
  const period = savings ? dateFormat(date, { month: "long", day: "numeric", year: "numeric" }) : "in " + p.years + (p.years === 1 ? " year" : " years");
  if (!Number.isSafeInteger(result.projectedCents)) return `<div class="pl-card pl-outside"><h2>Estimate exceeds the calculator range</h2><p>Try fewer years, a lower return, or a smaller balance.</p></div>`;
  const group = savings
    ? [["Starting balance", p.startingCents], ["At current pace", result.baselineCents], ["Extra set aside", result.extraCents]]
    : [["Starting balance", p.retirementCents], ["Your deposits", result.contributionCents], ...(p.accountType !== "roth" ? [["Employer deposits", result.matchCents]] : []), ["Investment growth", result.growthCents]];
  let advice;
  if (savings && result.extraCents) {
    advice = `Setting aside <strong>${money(p.cutCents)} a ${p.cutFrequency}</strong> could leave you with <strong>${money(result.extraCents)} more</strong> by year end.`;
  } else if (savings && result.monthlyNetCents < 0) {
    advice = `Usual spending exceeds take-home income by <strong>${money(-result.monthlyNetCents)} per month</strong>. Try a smaller spending target to see the effect.`;
  } else if (savings) {
    advice = "Try one small change, such as the price of a coffee each week, and see its year-end value.";
  } else if (p.contributionCents || p.retirementCents || result.matchCents) {
    advice = `Your ${p.accountType === "roth" ? "Roth IRA" : "401(k)"} model assumes <strong>${p.annualRate}% annual return</strong>. Try another rate to see how the outcome changes.`;
  } else {
    advice = "Try a monthly contribution you could keep up with, then change the time horizon to compare the results.";
  }
  return `<article class="pl-projection">
    <p class="pl-projection-label">${savings ? "Projected savings" : "Estimated retirement balance"}</p>
    <strong class="pl-big-amount">${money(result.projectedCents)}</strong>
    <p class="pl-period">${savings ? "By " : ""}${period}</p>
    ${drawChart(result.points, label, baselineLabel)}
    <div class="pl-legend" aria-hidden="true"><span>${label}</span><span>${baselineLabel}</span></div>
    ${savings ? `<div class="pl-delta"><span>Year-end difference</span><strong>+${money(result.extraCents)}</strong></div>` : ""}
  </article>
  <div class="pl-card pl-breakdown"><h2>What makes up the estimate</h2>${metrics(group)}
    <p class="pl-advice">${advice}</p>
    <details class="pl-method"><summary>How this is calculated</summary><p>${savings
      ? `We spread monthly income, spending, and monthly cutbacks evenly across each calendar month. Weekly cutbacks accrue daily at one seventh of the weekly amount. This estimate covers ${result.days} ${result.days === 1 ? "day" : "days"}, from the start of ${shortDate(calendarDate(result.startDate))} through December 31, and assumes cash earns no interest.`
      : `The starting balance earns the annual rate divided by 12 each month. Deposits arrive at month end. Returns can vary. This illustration uses nominal dollars and excludes fees, taxes, eligibility rules, and contribution limits.`}</p></details>
  </div>`;
}

export function mountPlanner(container, { client, notify = () => {}, periodState, initialFilter }) {
  const day = localDay(new Date());
  let state = client.snapshot();
  let savedPlan = normalizedPlan(state.plan);
  let draft = { ...savedPlan };
  let version = state.planVersion;
  let mode = "savings", dirty = false, stale = false, saving = false;
  let previousMonth, closeBudgets;
  let active = true;
  container.innerHTML = `<div class="pl-page">
    <header class="pl-header"><h1>Planner</h1><p>Change an amount to preview its effect, then save the plan you want to keep.</p></header>
    <div class="pl-tabs" role="group" aria-label="Projection type">
      <button type="button" data-mode="savings" aria-pressed="true">${savingsIcon} Year-end savings</button>
      <button type="button" data-mode="retirement" aria-pressed="false">${accountIcon} Retirement</button>
      <button type="button" data-mode="budgets" aria-pressed="false">${budgetIcon} Monthly budgets</button>
    </div>
    <div class="pl-budgets" hidden></div><div class="pl-layout"><form class="pl-form"><div class="pl-live-estimate" aria-label="Live estimate while editing"></div><div data-fields></div>
      <div class="pl-save-row"><button type="submit" class="pl-save">Save plan</button><span data-save-status role="status"></span></div>
      <p class="pl-error" data-error role="alert"></p>
    </form><section class="pl-results" aria-label="Live estimate"></section></div></div>`;
  const page = container.querySelector(".pl-page");
  const form = page.querySelector("form"), fields = page.querySelector("[data-fields]");
  const results = page.querySelector(".pl-results"), status = page.querySelector("[data-save-status]");
  const error = page.querySelector("[data-error]");
  const saveButton = page.querySelector(".pl-save");
  const live = page.querySelector(".pl-live-estimate");
  const layout = page.querySelector(".pl-layout"), budgets = page.querySelector(".pl-budgets");

  function statusText() {
    saveButton.disabled = saving || !dirty || stale;
    status.textContent = saving ? "Saving…" : stale ? "Newer plan available." : dirty ? "Unsaved changes" : "Up to date";
    if (stale) {
      const reload = document.createElement("button");
      reload.type = "button";
      reload.className = "pl-text-action";
      reload.textContent = "Discard edits and reload";
      reload.onclick = () => { dirty = stale = false; applySnapshot(client.snapshot()); };
      status.append(" ", reload);
    }
  }
  function updateResult() {
    if (mode === "budgets") return;
    const match = fields.querySelector("[data-match]");
    if (match) {
      match.hidden = draft.accountType === "roth";
      match.querySelector("input").disabled = match.hidden;
    }
    const invalid = [...form.elements].find(el => el.willValidate && !el.validity.valid);
    if (invalid) {
      live.textContent = "Check the highlighted value";
      results.innerHTML = '<div class="pl-card pl-outside"><h2>Check the highlighted value</h2><p>The estimate will update when the value is in range.</p></div>';
      invalid.setAttribute("aria-invalid", "true");
    } else {
      const tooMuch = mode === "savings" && draft.monthlyExpenseCents > 0 && (draft.cutFrequency === "week" ? draft.cutCents * 52 / 12 : draft.cutCents) > draft.monthlyExpenseCents;
      results.innerHTML = resultHTML(mode, draft);
      const estimate = mode === "savings" ? forecast(draft) : retirementEstimate(draft);
      live.innerHTML = `<span>${mode === "savings" ? "Year-end estimate" : "Retirement estimate"}</span><strong>${Number.isSafeInteger(estimate.projectedCents) ? money(estimate.projectedCents) : "Outside range"}</strong>`;
      const pastYear = mode === "savings" && calendarDate(draft.savingsStartDate)?.getUTCFullYear() < day.getUTCFullYear();
      if (tooMuch || pastYear) {
        const warning = document.createElement("p");
        warning.className = "pl-warning";
        warning.textContent = pastYear ? "This estimate is for a previous year. Update your balance and its date for a current projection." : "This cutback is larger than your usual spending. A smaller amount will give you a more realistic estimate.";
        results.prepend(warning);
      }
    }
    statusText();
  }
  function renderFields() {
    if (mode === "budgets") return;
    previousMonth = ledgerTotals(state.entries || [], day);
    fields.innerHTML = formFields(mode, previousMonth);
    for (const control of fields.querySelectorAll("[name]")) {
      const key = control.name;
      if (key === "savingsStartDate") { control.max = iso(day); control.value = draft[key] || iso(day); }
      else if (key.endsWith("Cents")) control.value = draft[key] === 0 ? "" : String(draft[key] / 100);
      else control.value = String(draft[key]);
    }
    error.textContent = "";
    updateResult();
  }
  function applySnapshot(next) {
    state = next;
    version = next.planVersion;
    savedPlan = normalizedPlan(next.plan);
    draft = { ...savedPlan };
    renderFields();
  }
  page.querySelectorAll("[data-mode]").forEach(button => {
    button.onclick = () => {
      if (button.dataset.mode === mode || saving || (mode !== "budgets" && !form.reportValidity())) return;
      mode = button.dataset.mode;
      page.querySelectorAll("[data-mode]").forEach(tab => tab.setAttribute("aria-pressed", String(tab === button)));
      closeBudgets?.(); closeBudgets = null;
      budgets.hidden = mode !== "budgets";
      layout.hidden = mode === "budgets";
      if (mode === "budgets") closeBudgets = mountMonthlyBudgets(budgets,{client,notify,anchor:periodState?.anchor});
      else renderFields();
    };
  });
  form.addEventListener("input", event => {
    const control = event.target, key = control.name;
    if (!Object.hasOwn(defaults, key)) return;
    dirty = true;
    error.textContent = "";
    control.removeAttribute("aria-invalid");
    if (key.endsWith("Cents")) draft[key] = Math.round((control.valueAsNumber || 0) * 100);
    else if (key === "years" || key === "annualRate") draft[key] = control.valueAsNumber;
    else draft[key] = control.value;
    if (mode === "savings" && key !== "savingsStartDate" && !draft.savingsStartDate) draft.savingsStartDate = iso(day);
    updateResult();
  });
  form.addEventListener("click", event => {
    if (event.target.closest("[data-act='ledger']") && previousMonth) {
      draft.monthlyIncomeCents = previousMonth.income;
      draft.monthlyExpenseCents = previousMonth.expense;
      draft.savingsStartDate ||= iso(day);
      dirty = true;
      renderFields();
      notify("Monthly amounts filled from " + previousMonth.name + ".");
    }
  });
  form.onsubmit = async event => {
    event.preventDefault();
    if (saving || stale || !dirty || !form.reportValidity()) return;
    saving = true;
    form.inert = true;
    statusText();
    try {
      await client.savePlan({ ...draft }, version);
      if (!active) return;
      dirty = stale = false;
      applySnapshot(client.snapshot());
      notify("Plan saved.");
    } catch (e) {
      if (!active) return;
      error.textContent = e?.message || "Couldn’t save the plan. Your edits are still here.";
      stale = client.snapshot().planVersion !== version;
    } finally {
      if (active) {
        form.inert = false;
        saving = false;
        statusText();
      }
    }
  };
  renderFields();
  const unsubscribe = client.subscribe?.(next => {
    if (!active || saving) return;
    state = next;
    if (JSON.stringify(normalizedPlan(next.plan)) === JSON.stringify(savedPlan)) {
      version = next.planVersion;
      return;
    }
    // Budget edits and reminder settings can change while a forecast draft is
    // open. Carry them forward when the actual forecasting fields still agree.
    const updated = normalizedPlan(next.plan);
    const previousForecast = { ...savedPlan, monthlyLimits:null, recurringEntries:null };
    const currentForecast = { ...updated, monthlyLimits:null, recurringEntries:null };
    if (dirty && JSON.stringify(previousForecast) === JSON.stringify(currentForecast)) {
      savedPlan = updated;
      draft.monthlyLimits = updated.monthlyLimits; draft.recurringEntries = updated.recurringEntries;
      version = next.planVersion;
      return;
    }
    if (dirty) { stale = true; statusText(); }
    else applySnapshot(next);
  });
  if (initialFilter?.tab === "budgets") page.querySelector('[data-mode="budgets"]').click();
  return () => { active = false; closeBudgets?.(); unsubscribe?.(); };
}
