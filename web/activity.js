import { mountRegulars } from "./regulars.js";
import { icon, cat, categories, categoryOptions, esc, entryRows, localDate, dateLabel, money } from "./ledger-ui.js";

const pageSize = 40;
const monthFormat = { month: "long", year: "numeric" };
const dayFormat = { weekday: "short", month: "long", day: "numeric" };
const dateKey = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
const dayOne = day => new Date(day.getFullYear(), day.getMonth(), 1);
const pluralEntries = n => n.toLocaleString("en-US") + (n === 1 ? " entry" : " entries");

function periodBounds(mode, anchor, range) {
  const y = anchor.getFullYear(), m = anchor.getMonth();
  if (mode === "month") return { from: localDate(new Date(y, m, 1)), to: localDate(new Date(y, m + 1, 0)) };
  if (mode === "year") return { from: localDate(new Date(y, 0, 1)), to: localDate(new Date(y, 11, 31)) };
  return mode === "range" ? range : { from: "", to: "" };
}
function rangeTitle({ from, to }) {
  const opts = { month: "short", day: "numeric", year: "numeric" };
  if (from && !to) return "From " + dateLabel(from, opts);
  if (!from && to) return "Through " + dateLabel(to, opts);
  if (from === to) return dateLabel(from, opts);
  return dateLabel(from, opts) + " – " + dateLabel(to, opts);
}
function sameRows(a, b) {
  return a.length === b.length && a.every((left, i) => {
    const right = b[i];
    return left.id === right.id && left.version === right.version && left.date === right.date
      && left.amountCents === right.amountCents && left.kind === right.kind && left.category === right.category
      && left.label === right.label && left.note === right.note;
  });
}

export function filterActivity(entries, { from = "", to = "", type = "", category = "", query = "" } = {}) {
  const needle = query.trim().toLocaleLowerCase("en-US");
  const matched = [];
  let income = 0, spending = 0;
  for (const entry of entries) {
    if (from && entry.date < from || to && entry.date > to) continue;
    if (type && entry.kind !== type || category && entry.category !== category) continue;
    if (needle && ![entry.label, entry.note, cat(entry.category)[0], entry.date].some(text => String(text || "").toLocaleLowerCase("en-US").includes(needle))) continue;
    matched.push(entry);
    if (entry.kind === "income") income += entry.amountCents;
    else spending += entry.amountCents;
  }
  return { matched, income, spending, net: income - spending };
}

export function mountActivity(container, {
  client, editEntry, addEntry, importStatement, openDialog, closeDialog, notify, initialFilter = {}, periodState = {}
}) {
  initialFilter ||= {};
  periodState ||= {};
  const today = new Date();
  const fallbackAnchor = periodState.anchor instanceof Date ? periodState.anchor : new Date(periodState.anchor || today);
  let anchor = dayOne(Number.isNaN(+fallbackAnchor) ? today : fallbackAnchor);
  const range = { from: dateKey(initialFilter.from), to: dateKey(initialFilter.to) };
  const preferredUnit = periodState.unit || periodState.mode;
  let mode = ["all","month","year"].includes(preferredUnit) ? preferredUnit : "all";
  if (range.from || range.to) {
    anchor = dayOne(new Date((range.from || range.to) + "T12:00:00"));
    mode = ["month", "year"].find(value => {
      const bounds = periodBounds(value, anchor, range);
      return bounds.from === range.from && bounds.to === range.to;
    }) || "range";
  }
  let category = typeof initialFilter.category === "string" ? initialFilter.category : "";
  let type = "", query = "", limit = pageSize, active = true, entries;
  container.innerHTML = `<div class="ac-page">
    <header class="ac-header"><h1>Activity</h1><div class="ac-actions">
      <button class="ac-secondary" data-action="import" type="button">${icon("import", 17)} Import statement</button>
      <button class="ac-primary" data-action="add" type="button">${icon("plus",17)} Add entry</button></div></header>
    <div class="ac-time">
      <div class="ac-tabs" role="group" aria-label="Activity period">
        <button type="button" data-mode="month">Month</button><button type="button" data-mode="year">Year</button><button type="button" data-mode="all">All time</button>
      </div>
      <div class="ac-when"></div>
    </div>
    <div class="regular-slot"></div>
    <dl class="ac-summary" aria-label="Totals for matching entries"></dl>
    <section class="ac-ledger" aria-labelledby="activity-transactions-title">
      <header class="ac-ledger-head"><h2 id="activity-transactions-title">Transactions</h2><span class="ac-count" role="status"></span></header>
      <div class="ac-filters">
        <label class="ac-search">${icon("search", 18)}<input type="search" aria-label="Search entries" placeholder="Search entries" autocomplete="off"></label>
        <select aria-label="Filter by category" name="category"><option value="">All categories</option>${categoryOptions(category,true)}</select>
        <select aria-label="Filter by type" name="type"><option value="">All types</option><option value="expense">Expenses</option><option value="income">Income</option></select>
      </div>
      <div class="ac-tools" hidden><button type="button" data-action="reset">Clear filters</button></div>
      <div class="ac-list"></div>
      <div class="ac-pagination" hidden><button class="ac-secondary" type="button" data-action="more"></button></div>
    </section></div>`;
  const page = container.querySelector(".ac-page");
  const when = page.querySelector(".ac-when"), summary = page.querySelector(".ac-summary"), list = page.querySelector(".ac-list");
  const search = page.querySelector("input[type=search]"), categoryInput = page.querySelector("[name=category]"), typeInput = page.querySelector("[name=type]");
  const pagination = page.querySelector(".ac-pagination"), more = pagination.querySelector("button");
  const count = page.querySelector(".ac-count"), tools = page.querySelector(".ac-tools");
  categoryInput.value = category;
  const stopRegulars = mountRegulars(page.querySelector(".regular-slot"),{client,openDialog,closeDialog,notify});

  function updateDateControls() {
    for (const btn of page.querySelectorAll("[data-mode]")) btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
    if (mode === "all") { when.replaceChildren(); return; }
    if (mode === "range") {
      when.innerHTML = `<span class="ac-range">${icon("calendar", 16)} ${esc(rangeTitle(range))}</span>`;
      return;
    }
    const year = anchor.getFullYear();
    const key = localDate(anchor);
    let picker;
    if (mode === "month") {
      picker = `<label class="ac-picker">${icon("calendar",16)}<span>${esc(dateLabel(key, monthFormat))}</span>
        <input type="month" aria-label="Choose month" value="${key.slice(0,7)}"></label>`;
    } else {
      const years = new Set([today.getFullYear(), year, ...entries.map(e => Number(e.date.slice(0,4)))]);
      picker = `<label class="ac-picker">${icon("calendar",16)}<span>${year}</span><select aria-label="Choose year">${[...years].sort((a,b) => b-a).map(y => `<option ${y === year ? "selected" : ""}>${y}</option>`).join("")}</select></label>`;
    }
    when.innerHTML = `<button class="ac-nav" type="button" data-action="prev" aria-label="Previous ${mode}">${icon("prev",16)}</button>${picker}<button class="ac-nav" type="button" data-action="next" aria-label="Next ${mode}">${icon("next",16)}</button>`;
  }
  function setEntries(rows) {
    entries = [...rows].sort((a,b) => b.date.localeCompare(a.date) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
    const customCategories = new Set(rows.map(row => row.category).filter(key => !Object.hasOwn(categories,key)));
    for (const key of customCategories) {
      if (![...categoryInput.options].some(option => option.value === key)) categoryInput.add(new Option(key,key));
    }
    categoryInput.value = category;
  }
  function summaryItem(label, value, iconName, extra = "") {
    return `<div class="${extra}"><dt>${icon(iconName,16)} ${label}</dt><dd>${esc(money(value))}</dd></div>`;
  }
  function drawList() {
    const focusId = list.contains(document.activeElement) ? document.activeElement.closest("[data-edit]")?.dataset.edit : null;
    const result = filterActivity(entries, { ...periodBounds(mode,anchor,range), type, category, query });
    summary.innerHTML = summaryItem("Spending", result.spending, "expense") + summaryItem("Income", result.income, "income") + summaryItem("Net cash flow", result.net, "flow", "ac-net");
    count.textContent = pluralEntries(result.matched.length);
    tools.hidden = !(query || category || type || mode === "range");
    pagination.hidden = result.matched.length <= limit;
    if (!pagination.hidden) more.textContent = "Show " + Math.min(pageSize, result.matched.length - limit) + " more";
    if (!result.matched.length) {
      const any = entries.length > 0;
      list.innerHTML = `<div class="ac-empty"><span>${icon(any ? "search" : "book",23)}</span>
        <h3>${any ? "No matching entries" : "Your ledger is ready"}</h3>
        <p>${any ? "Try another search, category, or date range." : "Add your first purchase or import a statement to start tracking your spending."}</p>
        ${any ? '<button class="ac-secondary" type="button" data-action="show-all">Show all activity</button>' : ""}</div>`;
      return;
    }
    const grouped = new Map();
    for (const row of result.matched.slice(0,limit)) {
      if (!grouped.has(row.date)) grouped.set(row.date, []);
      grouped.get(row.date).push(row);
    }
    const lastDate = result.matched[Math.min(limit,result.matched.length)-1].date;
    const netByDate = new Map();
    for (const row of result.matched) {
      if (row.date < lastDate) break;
      netByDate.set(row.date, (netByDate.get(row.date) || 0) + (row.kind === "income" ? row.amountCents : -row.amountCents));
    }
    list.innerHTML = [...grouped].map(([date, rows]) => {
      const options = date.slice(0,4) === String(today.getFullYear()) ? dayFormat : { ...dayFormat, year:"numeric" };
      return `<section class="ac-day"><header><h3>${esc(dateLabel(date,options))}</h3><span>Net ${esc(money(netByDate.get(date)))}</span></header>${entryRows(rows,{includeDate:false})}</section>`;
    }).join("");
    if (focusId) [...list.querySelectorAll("[data-edit]")].find(el=>el.dataset.edit===focusId)?.focus({ preventScroll:true });
  }
  function clearFilters(allTime) {
    query = category = type = "";
    search.value = categoryInput.value = typeInput.value = "";
    if (allTime || mode === "range") mode = "all";
    limit = pageSize;
    updateDateControls();
    drawList();
  }
  function changePeriod() {
    limit = pageSize;
    updateDateControls();
    drawList();
  }
  page.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.hasAttribute("data-edit")) {
      const entry = entries.find(e => e.id === button.dataset.edit);
      if (entry) editEntry(entry);
      return;
    }
    if (button.dataset.mode) { mode = button.dataset.mode; changePeriod(); return; }
    const action = button.dataset.action;
    if (action === "prev" || action === "next") {
      const delta = action === "next" ? 1 : -1;
      anchor = new Date(anchor.getFullYear() + (mode === "year" ? delta : 0), anchor.getMonth() + (mode === "month" ? delta : 0), 1);
      changePeriod();
      when.querySelector(`[data-action="${action}"]`).focus({ preventScroll: true });
    } else if (action === "reset" || action === "show-all") { clearFilters(action === "show-all"); search.focus({ preventScroll: true }); }
    else if (action === "more") {
      const index = list.querySelectorAll("[data-edit]").length;
      limit += pageSize; drawList();
      list.querySelectorAll("[data-edit]")[index]?.focus({ preventScroll:true });
    }
    else if (action === "add") addEntry();
    else if (action === "import") importStatement();
  });
  page.addEventListener("change", event => {
    const el = event.target;
    if (el === categoryInput || el === typeInput) { category = categoryInput.value; type = typeInput.value; limit = pageSize; drawList(); }
    else if (when.contains(el) && el.value) {
      const next = new Date(el.value + (mode === "year" ? "-01-01" : "-01") + "T12:00:00");
      if (Number.isNaN(+next)) return;
      anchor = dayOne(next);
      changePeriod();
      when.querySelector("input,select")?.focus({ preventScroll: true });
    }
  });
  search.addEventListener("input", () => { query = search.value; limit = pageSize; drawList(); });
  let rawRows = client.snapshot().entries || [];
  setEntries(rawRows); updateDateControls(); drawList();
  const unsubscribe = client.subscribe?.(next => {
    if (!active || sameRows(rawRows,next.entries)) return;
    rawRows = next.entries;
    setEntries(rawRows);
    if (mode === "year" && !when.contains(document.activeElement)) updateDateControls();
    drawList();
  });
  return () => { active = false; stopRegulars(); unsubscribe?.(); };
}
