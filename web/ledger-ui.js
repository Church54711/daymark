const lines = {
  overview:
    '<rect x="3" y="3" width="7" height="7" rx="1.4"/><rect x="14" y="3" width="7" height="7" rx="1.4"/><rect x="3" y="14" width="7" height="7" rx="1.4"/><rect x="14" y="14" width="7" height="7" rx="1.4"/>',
  activity:
    '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M8 8h8M8 12h8m-8 4h5"/>',
  planner: '<path d="M3 20V5m0 15h18M6 15l4-5 4 2 6-8m-4 0h4v4"/>',
  assistant:
    '<path d="m11 3 2.2 6.3 6.3 2.2-6.3 2.2L11 20l-2.2-6.3-6.3-2.2 6.3-2.2L11 3Zm8 12 1.1 2.9L23 19l-2.9 1.1L19 23l-1.1-2.9L15 19l2.9-1.1L19 15Z"/>',
  connections:
    '<rect x="2" y="4" width="14" height="12" rx="2"/><path d="M5 20h7m-4-4v4"/><rect x="15" y="10" width="7" height="11" rx="1.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  import: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/>',
  next: '<path d="m9 6 6 6-6 6"/>',
  prev: '<path d="m15 6-6 6 6 6"/>',
  arrow: '<path d="M4 12h15m-5-5 5 5-5 5"/>',
  calendar:
    '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  income: '<path d="M18 6 6 18M6 9v9h9"/>',
  expense: '<path d="M6 18 18 6M9 6h9v9"/>',
  flow: '<path d="M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4"/>',
  housing: '<path d="m2 11 10-8 10 8m-17 0v10h14V11M10 21v-7h4v7"/>',
  groceries: '<path d="m3 9 2 11h14l2-11H3Zm4 0 4-6m6 6-4-6m-4 10v3m6-3v3"/>',
  dining: '<path d="M5 3v6a3 3 0 0 0 6 0V3M8 3v18m11 0V3c-3 2-5 6-5 10h5"/>',
  coffee:
    '<path d="M3 8h13v5a6.5 6.5 0 0 1-13 0V8Zm13 0h2a3 3 0 0 1 0 6h-2M3 21h15M7 3v2m5-2v2"/>',
  shopping: '<path d="M4 8h16l1 13H3L4 8Zm4 1V7a4 4 0 1 1 8 0v2"/>',
  transport:
    '<path d="m3 12 3-7h12l3 7v6H3v-6Zm0 0h18M6 18v3m12-3v3M6 15h2m8 0h2"/>',
  health: '<path d="m12 21-8-8C-2 6 6-1 12 6c6-7 14 0 8 7l-8 8Z"/>',
  fun: '<path d="m12 2 2.6 6.5 7 .5-5.3 4.5 1.6 7-5.9-3.8-5.9 3.8 1.6-7L2.4 9l7-.5L12 2Z"/>',
  bills: '<path d="M5 3h14v18l-3-2-4 2-4-2-3 2V3Zm4 5h6m-6 4h6"/>',
  travel: '<path d="m2 14 8-2 7-8c2-2 5-1 4 2l-6 8 1 7-3-1-2-5-5 2-4-3Z"/>',
  other:
    '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  search: '<circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/>',
  leaf: '<path d="M20 3C9 3 3 6 4 13c1 9 14 8 16-10ZM4 21 15 10"/>',
  shield:
    '<path d="m12 2 8 3v7c0 5-4 8-8 10-4-2-8-5-8-10V5l8-3Z"/><path d="m8 12 3 3 5-6"/>',
  book: '<path d="M4 3h13a2 2 0 0 1 2 2v15H6a2 2 0 0 1-2-2V3Zm0 14h15M8 7h7"/>',
  sun: '<path d="M3 18h18m-14-1a5 5 0 0 1 10 0M12 3v4M3 10l3 2m15-2-3 2"/>',
  filter: '<path d="M3 6h18M6 12h12m-9 6h6"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
};
export function icon(name, size = 20) {
  return (
    '<svg width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (Object.hasOwn(lines, name) ? lines[name] : lines.other) +
    "</svg>"
  );
}
export const categories = {
  housing: ["Housing", "var(--swatch-housing, #45745d)"],
  groceries: ["Groceries", "var(--swatch-groceries, #a3ba76)"],
  dining: ["Dining out", "var(--swatch-dining, #d5a15e)"],
  coffee: ["Coffee & tea", "var(--swatch-coffee, #b78474)"],
  shopping: ["Shopping", "var(--swatch-shopping, #a59cc4)"],
  transport: ["Transport", "var(--swatch-transport, #789eae)"],
  health: ["Health", "var(--swatch-health, #c27f91)"],
  fun: ["Entertainment", "var(--swatch-fun, #758e71)"],
  bills: ["Bills", "var(--swatch-bills, #bcad7e)"],
  travel: ["Travel", "var(--swatch-travel, #719e99)"],
  other: ["Other", "var(--swatch-other, #a6a8a0)"],
  income: ["Income", "var(--swatch-income, #46785d)"],
};
function categoryHue(name) {
  let hash = 2166136261;
  for (const letter of name.toLowerCase())
    hash = Math.imul(hash ^ letter.codePointAt(0), 16777619);
  return (hash >>> 0) % 360;
}
function customSwatch(hue) {
  return `hsl(${hue} var(--custom-saturation,36%) var(--custom-lightness,43%))`;
}
export function cat(key) {
  if (Object.hasOwn(categories, key)) return categories[key];
  if (!key) return categories.other;
  const name = String(key);
  return [name, customSwatch(categoryHue(name))];
}
export function chartSwatches(keys) {
  const colors = new Map();
  const custom = [];
  for (const key of new Set(keys)) {
    if (Object.hasOwn(categories, key)) colors.set(key, categories[key][1]);
    else custom.push(key);
  }
  // Keep colors stable when spending ranks change. Reserve nearby hues so two
  // custom categories are distinguishable even if their names hash alike.
  const reserved = new Set();
  const spacing = Math.max(1, Math.min(32, Math.floor(180 / custom.length)));
  for (const key of custom.sort()) {
    let hue = categoryHue(key);
    for (let tries = 0; reserved.has(hue) && tries < 359; tries++)
      hue = (hue + 137) % 360;
    colors.set(key, customSwatch(hue));
    for (let delta = 1 - spacing; delta < spacing; delta++)
      reserved.add((hue + delta + 360) % 360);
  }
  return colors;
}
export function esc(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
export const money = (cents) => usd.format(cents / 100);
export function localDate(day = new Date()) {
  return [
    day.getFullYear(),
    String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0"),
  ].join("-");
}
export const dateLabel = (iso, opts = { month: "short", day: "numeric" }) =>
  new Date(iso + "T12:00:00").toLocaleDateString("en-US", opts);
export function expenseCategoryKeys(entries = [], plan = {}) {
  const keys = new Set(
    Object.keys(categories).filter((key) => key !== "income"),
  );
  for (const row of [...entries, ...(plan?.recurringEntries || [])]) {
    if (row.kind === "expense" && row.category) keys.add(row.category);
  }
  for (const key of Object.keys(plan?.monthlyLimits || {})) keys.add(key);
  return [...keys];
}
export function expenseCategoryName(value, choices) {
  const name = value.trim();
  const normalized = name.toLowerCase();
  if (
    !name ||
    [...name].length > 80 ||
    ["income", "__proto__", "constructor", "prototype"].includes(normalized)
  )
    return null;
  return (
    choices.find(
      (key) =>
        key.toLowerCase() === normalized ||
        cat(key)[0].toLowerCase() === normalized,
    ) || name
  );
}
export function categoryOptions(
  selected,
  includeIncome = false,
  customKeys = [],
) {
  const keys = new Set([...Object.keys(categories), ...customKeys]);
  if (selected) keys.add(selected);
  return [...keys]
    .filter((key) => includeIncome || key !== "income")
    .map(
      (key) =>
        '<option value="' +
        esc(key) +
        '" ' +
        (key === selected ? "selected" : "") +
        ">" +
        esc(cat(key)[0]) +
        "</option>",
    )
    .join("");
}
export function bucket(entries) {
  const groups = new Map();
  for (const e of entries.filter((e) => e.kind === "expense"))
    groups.set(e.category, (groups.get(e.category) || 0) + e.amountCents);
  return [...groups].sort((a, b) => b[1] - a[1]);
}
export function entryRows(entries, { includeDate = true } = {}) {
  return entries
    .map(
      (e) =>
        '<button class="entry-row" data-edit="' +
        esc(e.id) +
        '"><span class="category-icon cat-' +
        esc(Object.hasOwn(categories, e.category) ? e.category : "other") +
        '">' +
        icon(e.kind === "income" ? "income" : e.category, 18) +
        '</span><span class="entry-name"><b>' +
        esc(e.label) +
        "</b><small>" +
        esc(cat(e.category)[0]) +
        (includeDate
          ? ' <span aria-hidden="true">·</span> ' + esc(dateLabel(e.date))
          : "") +
        '</small></span><strong class="entry-money ' +
        (e.kind === "income" ? "positive" : "") +
        '">' +
        (e.kind === "income" ? "+" : "−") +
        money(e.amountCents) +
        "</strong></button>",
    )
    .join("");
}
