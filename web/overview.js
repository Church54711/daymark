import {
  icon,
  cat,
  chartSwatches,
  categories,
  esc,
  money,
  localDate,
  dateLabel,
  bucket,
  entryRows,
} from "./ledger-ui.js";
import { annualChart } from "./annual.js";
import { monthlyBudgetProgress } from "./monthly-budgets.js";
import { mountBackupReminder } from "./connections.js";
import { forecast } from "./planner.js";

function bounds(anchor, unit, offset = 0) {
  const y = anchor.getFullYear(),
    m = anchor.getMonth();
  const start =
    unit === "year" ? new Date(y + offset, 0, 1) : new Date(y, m + offset, 1);
  const end =
    unit === "year"
      ? new Date(y + offset, 11, 31)
      : new Date(y, m + offset + 1, 0);
  return { from: localDate(start), to: localDate(end), start };
}
function headingActions() {
  return (
    '<div class="page-actions"><button class="secondary" data-action="import">' +
    icon("import", 17) +
    'Import statement</button><button class="primary" data-action="add">' +
    icon("plus", 18) +
    "Add entry</button></div>"
  );
}
function metrics(rows) {
  const income = rows.filter((e) => e.kind === "income"),
    expenses = rows.filter((e) => e.kind === "expense");
  const sum = (arr) => arr.reduce((a, e) => a + e.amountCents, 0),
    received = sum(income),
    spent = sum(expenses);
  function tile(label, key, value, caption) {
    return (
      '<div class="metric"><div class="metric-label"><span class="metric-symbol ' +
      key +
      '">' +
      icon(key, 16) +
      "</span>" +
      label +
      "</div><strong>" +
      money(value) +
      "</strong><small>" +
      esc(caption) +
      "</small></div>"
    );
  }
  const count = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  return (
    '<div class="metrics">' +
    tile(
      "Income",
      "income",
      received,
      count(income.length, "income entry").replace("entrys", "entries"),
    ) +
    tile("Spending", "expense", spent, count(expenses.length, "expense")) +
    tile("Cash flow", "flow", received - spent, "Income minus spending") +
    "</div>"
  );
}
function spending(rows, excludeHousing) {
  if (excludeHousing)
    rows = rows.filter((entry) => entry.category !== "housing");
  const groups = bucket(rows),
    total = groups.reduce((a, g) => a + g[1], 0);
  const center =
    '<div class="donut-center"><small>' +
    (excludeHousing ? "Without housing" : "Total spent") +
    "</small><strong>" +
    money(total) +
    "</strong></div>";
  if (!total)
    return (
      '<div class="empty-ring-wrap"><div class="donut blank">' +
      center +
      '</div><div><h3>Where your money goes</h3><p>Log an expense to see its share of your spending.</p><button class="inline-link" data-action="add">Add an expense ' +
      icon("arrow", 15) +
      "</button></div></div>"
    );
  const radius = 76,
    length = 2 * Math.PI * radius;
  const swatches = chartSwatches(groups.map(([key]) => key));
  let offset = 0;
  const segments = groups
    .map(([key, amount]) => {
      const fraction = (amount / total) * length,
        gap = groups.length === 1 ? 0 : Math.min(3, fraction * 0.15);
      const path =
        '<circle cx="90" cy="90" r="' +
        radius +
        '" fill="none" stroke="' +
        swatches.get(key) +
        '" stroke-width="22" stroke-dasharray="' +
        Math.max(0.01, fraction - gap) +
        " " +
        (length - Math.max(0.01, fraction - gap)) +
        '" stroke-dashoffset="' +
        -offset +
        '" transform="rotate(-90 90 90)" data-category="' +
        esc(key) +
        '"><title>' +
        esc(cat(key)[0]) +
        " · " +
        money(amount) +
        "</title></circle>";
      offset += fraction;
      return path;
    })
    .join("");
  const legend = ([key, amount]) =>
    '<button class="legend-row" data-category="' +
    esc(key) +
    '"><i style="--dot:' +
    swatches.get(key) +
    '"></i><span>' +
    esc(cat(key)[0]) +
    "</span><b>" +
    money(amount) +
    "</b><small>" +
    (amount / total < 0.005 ? "&lt;1" : Math.round((amount / total) * 100)) +
    "%</small></button>";
  return (
    '<div class="chart-content"><div class="donut"><svg viewBox="0 0 180 180" role="img" aria-label="Spending by category. Amounts are listed alongside the chart.">' +
    segments +
    "</svg>" +
    center +
    '</div><div class="legend">' +
    groups.slice(0, 5).map(legend).join("") +
    (groups.length > 5
      ? '<details class="more-categories"><summary>Show ' +
        (groups.length - 5) +
        " more</summary>" +
        groups.slice(5).map(legend).join("") +
        "</details>"
      : "") +
    "</div></div>"
  );
}
function budgetSummary(snapshot, month) {
  const targets = monthlyBudgetProgress(snapshot.plan, snapshot.entries, month);
  if (!targets.length) return "";
  const { category, spentCents, limitCents, remainingCents, percent } =
    targets[0];
  const label = esc(cat(category)[0]);
  const balance =
    money(Math.abs(remainingCents)) +
    (remainingCents < 0 ? " over target" : " left");
  return (
    '<div class="budget-glance" data-state="' +
    (remainingCents < 0 ? "over" : "under") +
    '"><div><strong>' +
    label +
    "</strong><span>" +
    balance +
    '</span></div><progress aria-label="' +
    label +
    ' monthly target" aria-valuetext="' +
    money(spentCents) +
    " of " +
    money(limitCents) +
    '" value="' +
    Math.min(percent, 100) +
    '" max="100"></progress><button class="inline-link" data-action="budgets">View monthly targets ' +
    icon("arrow", 14) +
    "</button></div>"
  );
}
function hero(snapshot, firstRun) {
  const p = snapshot.plan || {},
    f = forecast(p);
  const archived = Number(f.endDate.slice(0, 4)) < new Date().getFullYear();
  const set = Boolean(
    p.startingCents ||
    p.cutCents ||
    p.monthlyIncomeCents ||
    p.monthlyExpenseCents ||
    p.savingsStartDate,
  );
  return (
    '<section class="hero" aria-labelledby="outlook-title"><div class="hero-art" aria-hidden="true"></div><div class="hero-text"><div class="hero-label">' +
    icon("sun", 19) +
    (archived ? "Previous year’s forecast" : "Year-end outlook") +
    '</div><h2 id="outlook-title">' +
    (set ? money(f.projectedCents) : "See your year-end savings") +
    "</h2><p>" +
    (set
      ? archived
        ? "December 31, " +
          esc(f.endDate.slice(0, 4)) +
          " estimate. Update your balance and date for this year."
        : "Estimated savings by December 31, " +
          esc(f.endDate.slice(0, 4)) +
          "."
      : "Start with your balance and see where this year could take you.") +
    '</p><button class="hero-button" data-action="plan">' +
    (archived ? "Update forecast" : set ? "View forecast" : "Set up forecast") +
    icon("arrow", 16) +
    "</button>" +
    (firstRun
      ? '<button class="hero-sample" data-action="sample">Explore sample ledger</button>'
      : "") +
    "</div></section>"
  );
}
function insight(rows) {
  const flexible = ["coffee", "dining", "shopping", "fun"];
  const relevant = rows.filter(
    (e) => e.kind === "expense" && flexible.includes(e.category),
  );
  const key =
    flexible.find(
      (k) => relevant.filter((e) => e.category === k).length >= 2,
    ) || relevant[0]?.category;
  if (!key) return "";
  const purchases = relevant.filter((e) => e.category === key);
  const average = Math.round(
    purchases.reduce((sum, entry) => sum + entry.amountCents, 0) /
      purchases.length,
  );
  return (
    '<aside class="insight"><span class="insight-icon">' +
    icon("leaf", 21) +
    "</span><div><h3>A small savings idea</h3><p>Your average " +
    esc(cat(key)[0].toLowerCase()) +
    " purchase was " +
    money(average) +
    ". One fewer each month would free up <b>" +
    money(average * 12) +
    '</b> over a year.</p></div><button class="inline-link" data-action="plan">Try a scenario ' +
    icon("arrow", 15) +
    "</button></aside>"
  );
}
export function mountOverview(container, ctx) {
  const {
    client,
    periodState,
    addEntry,
    editEntry,
    importStatement,
    navigate,
    openDialog,
    closeDialog,
    exploreSample,
  } = ctx;
  let currentRows = [],
    currentRange;
  let excludeHousing = false,
    showingWithoutHousing = false;
  const phone = matchMedia("(max-width:760px)");
  const reminder = document.createElement("div");
  let stopReminder;
  function draw() {
    const s = client.snapshot(),
      today = new Date();
    const range = bounds(periodState.anchor, periodState.unit);
    currentRange = range;
    const rows = s.entries
      .filter((e) => e.date >= range.from && e.date <= range.to)
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    currentRows = rows;
    const canExcludeHousing =
      rows.some((e) => e.kind === "expense" && e.category === "housing") &&
      rows.some((e) => e.kind === "expense" && e.category !== "housing");
    showingWithoutHousing = excludeHousing && canExcludeHousing;
    const month = periodState.unit === "month",
      period = range.start.toLocaleDateString(
        "en-US",
        month ? { month: "long", year: "numeric" } : { year: "numeric" },
      );
    const firstRun = s.entries.length === 0 && !s.demo;
    container.innerHTML =
      '<header class="page-head"><div><h1>Overview</h1><p>' +
      esc(
        today.toLocaleDateString("en-US", {
          weekday: "long",
          month: "long",
          day: "numeric",
          year: "numeric",
        }),
      ) +
      "</p></div>" +
      headingActions() +
      "</header>" +
      hero(s, firstRun) +
      '<section class="summary" aria-labelledby="summary-title"><div class="section-bar"><div><h2 id="summary-title">' +
      (month ? "Monthly summary" : "Yearly summary") +
      '</h2><div class="period-line"><button class="period-arrow" data-page="-1" aria-label="Previous period">' +
      icon("prev", 15) +
      "</button><span>" +
      esc(period) +
      '</span><button class="period-arrow" data-page="1" aria-label="Next period">' +
      icon("next", 15) +
      "</button></div></div>" +
      '<div class="segmented" role="group" aria-label="Overview period"><button data-unit="month" aria-pressed="' +
      month +
      '">Month</button><button data-unit="year" aria-pressed="' +
      !month +
      '">Year</button></div></div>' +
      metrics(rows) +
      (month ? "" : annualChart(rows, range.start.getFullYear())) +
      "</section>" +
      '<div class="overview-grid"><section class="panel spend-panel"><div class="panel-head"><h2>Spending breakdown</h2></div>' +
      (canExcludeHousing
        ? '<div class="spend-switch" role="group" aria-label="Spending chart scope"><button data-housing="include" aria-pressed="' +
          !excludeHousing +
          '">All spending</button><button data-housing="exclude" aria-pressed="' +
          excludeHousing +
          '">Without housing</button></div>'
        : "") +
      spending(rows, showingWithoutHousing) +
      (month ? budgetSummary(s, range.from.slice(0, 7)) : "") +
      "</section>" +
      '<section class="panel recent-panel"><div class="panel-head"><h2>Recent activity</h2><button class="inline-link" data-action="activity">View all ' +
      icon("arrow", 14) +
      "</button></div>" +
      (rows.length
        ? '<div class="recent-rows">' + entryRows(rows.slice(0, 4)) + "</div>"
        : '<div class="empty-activity"><span class="empty-glyph">' +
          icon("book", 24) +
          "</span><div><h3>No entries this " +
          (month ? "month" : "year") +
          "</h3><p>" +
          (firstRun
            ? "Add a purchase or bring in a statement to get started."
            : "Choose another period to see earlier activity.") +
          "</p></div></div>") +
      "</section></div>" +
      insight(rows);
    if (document.documentElement.dataset.dashboard === "chart") {
      const summary = container.querySelector(".summary");
      const charts = container.querySelector(".overview-grid");
      summary.querySelector(".metrics").before(charts);
      summary.after(container.querySelector(".hero"));
    } else if (phone.matches && !firstRun) {
      container
        .querySelector(".overview-grid")
        .after(container.querySelector(".hero"));
    }
    container.append(reminder);
  }
  function categoryDetails(key) {
    const rows = currentRows.filter(
      (e) => e.kind === "expense" && e.category === key,
    );
    const spent = currentRows
      .filter(
        (e) =>
          e.kind === "expense" &&
          (!showingWithoutHousing || e.category !== "housing"),
      )
      .reduce((n, e) => n + e.amountCents, 0);
    const share = spent
      ? (rows.reduce((n, e) => n + e.amountCents, 0) / spent) * 100
      : 0;
    const merchants = new Map();
    for (const e of rows)
      merchants.set(e.label, (merchants.get(e.label) || 0) + e.amountCents);
    const box = document.createElement("div");
    box.className = "category-detail";
    box.innerHTML =
      '<p class="detail-total">' +
      money(rows.reduce((sum, e) => sum + e.amountCents, 0)) +
      "</p><p>" +
      share.toLocaleString("en-US", { maximumFractionDigits: 1 }) +
      "% of " +
      (showingWithoutHousing ? "non-housing spending" : "spending") +
      " · " +
      rows.length +
      " " +
      (rows.length === 1 ? "expense" : "expenses") +
      " · " +
      dateLabel(currentRange.from) +
      " – " +
      dateLabel(currentRange.to, {
        month: "short",
        day: "numeric",
        year: "numeric",
      }) +
      "</p><ul>" +
      [...merchants]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(
          ([label, amount]) =>
            "<li><span>" +
            esc(label) +
            "</span><b>" +
            money(amount) +
            "</b></li>",
        )
        .join("") +
      '</ul><button class="primary" data-view>View matching entries ' +
      icon("arrow", 16) +
      "</button>";
    box.querySelector("[data-view]").onclick = () => {
      closeDialog();
      navigate("activity", {
        category: key,
        from: currentRange.from,
        to: currentRange.to,
      });
    };
    openDialog(cat(key)[0], box);
  }
  const actions = {
    import: importStatement,
    add: addEntry,
    plan: () => navigate("planner"),
    budgets: () => navigate("planner", { tab: "budgets" }),
    activity: () =>
      navigate("activity", { from: currentRange.from, to: currentRange.to }),
    sample: exploreSample,
  };
  function click(e) {
    const b = e.target.closest(
      "[data-action],[data-page],[data-unit],[data-edit],[data-category],[data-month],[data-housing]",
    );
    if (!b) return;
    if (b.hasAttribute("data-month")) {
      periodState.anchor = new Date(
        currentRange.start.getFullYear(),
        Number(b.dataset.month),
        1,
      );
      periodState.unit = "month";
      draw();
      container
        .querySelector("#summary-title")
        ?.scrollIntoView({ block: "center" });
      return;
    }
    if (b.hasAttribute("data-housing")) {
      excludeHousing = b.dataset.housing === "exclude";
      draw();
      container
        .querySelector('[data-housing="' + b.dataset.housing + '"]')
        ?.focus({ preventScroll: true });
      return;
    }
    if (b.dataset.action) {
      actions[b.dataset.action]?.();
      return;
    }
    if (b.dataset.edit) {
      const entry = client
        .snapshot()
        .entries.find((entry) => entry.id === b.dataset.edit);
      if (entry) editEntry(entry);
      return;
    }
    if (b.dataset.category) {
      categoryDetails(b.dataset.category);
      return;
    }
    if (b.dataset.unit) periodState.unit = b.dataset.unit;
    else
      periodState.anchor = bounds(
        periodState.anchor,
        periodState.unit,
        Number(b.dataset.page),
      ).start;
    draw();
    const selector = b.dataset.unit
      ? '[data-unit="' + b.dataset.unit + '"]'
      : '[data-page="' + b.dataset.page + '"]';
    container.querySelector(selector)?.focus({ preventScroll: true });
  }
  let fingerprint = "";
  function update() {
    const s = client.snapshot(),
      key = JSON.stringify([s.entries, s.plan]);
    if (key !== fingerprint) {
      fingerprint = key;
      draw();
    }
  }
  container.addEventListener("click", click);
  update();
  const layoutObserver = new MutationObserver(draw);
  layoutObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-dashboard"],
  });
  stopReminder = mountBackupReminder(reminder, ctx);
  phone.addEventListener("change", draw);
  const unsub = client.subscribe(update);
  return () => {
    layoutObserver.disconnect();
    phone.removeEventListener("change", draw);
    stopReminder?.();
    container.removeEventListener("click", click);
    unsub?.();
  };
}
