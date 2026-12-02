import { localDate } from "./ledger-ui.js";
export function sampleClient(platform) {
  const today = new Date();
  const recipes = [
    ["Paycheck", "income", 242000, 1],
    ["Apartment rent", "housing", 106000, 1],
    ["Sunday market", "groceries", 6840, 3],
    ["Bluebird Café", "coffee", 575, 4],
    ["Bus pass", "transport", 6000, 5],
    ["Juniper Kitchen", "dining", 3420, 7],
    ["Corner Bookshop", "shopping", 2850, 8],
    ["Fresh Market", "groceries", 8260, 9],
    ["Mango milk tea", "coffee", 675, 10],
    ["Home internet", "bills", 5500, 11],
    ["Matinee tickets", "fun", 2900, 12],
    ["Paycheck", "income", 242000, 15],
    ["Parkside Market", "groceries", 9645, 16],
    ["Dinner with friends", "dining", 4950, 18],
    ["Bluebird Café", "coffee", 575, 19],
    ["Weekend groceries", "groceries", 7240, 20],
    ["City transit", "transport", 275, 21],
    ["Studio pottery", "shopping", 4200, 22],
    ["Riverside Ramen", "dining", 2580, 23],
    ["Family groceries", "groceries", 6380, 24],
    ["Tea Garden", "coffee", 625, 25],
  ];
  const anchor = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const entries = [];
  for (let offset = 0; offset < 6; offset++) {
    for (const [i, [label, category, amount, day]] of recipes.entries()) {
      entries.push({
        id: "sample-" + offset + "-" + i,
        kind: category === "income" ? "income" : "expense",
        label,
        category,
        amountCents: Math.round(
          amount *
            (offset && category !== "income" && category !== "housing"
              ? 1 + 0.023 * offset
              : 1),
        ),
        date: localDate(
          new Date(anchor.getFullYear(), anchor.getMonth() - offset, day),
        ),
        note: "",
        version: 1,
      });
    }
  }
  const state = {
    entries,
    plan: {
      startingCents: 854000,
      monthlyIncomeCents: 484000,
      monthlyExpenseCents: 361500,
      cutCents: 1500,
      cutFrequency: "week",
      retirementCents: 1250000,
      contributionCents: 15000,
      matchCents: 7500,
      annualRate: 5,
      years: 20,
      savingsStartDate: localDate(today),
      accountType: "401k",
      monthlyLimits: { groceries: 40000, dining: 15000, coffee: 5000 },
      recurringEntries: [],
    },
    planVersion: 1,
    platform,
    status: "sample",
    pending: 0,
    conflicts: [],
    manuallyDeletedIds: [],
    blockedEntryIds: [],
    demo: true,
    paired: false,
  };
  let receiptEntries = [];
  function snapshot() {
    const cloned = structuredClone(state);
    if (cloned.lastImport && !cloned.lastImport.undoRequested)
      cloned.lastImport.eligible = receiptEntries.filter((id) =>
        state.entries.some((e) => e.id === id && e.version === 1),
      ).length;
    return cloned;
  }
  function appendEntries(inputs) {
    const existing = new Set(state.entries.map((e) => e.id));
    const added = [];
    for (const entry of inputs) {
      if (existing.has(entry.id)) continue;
      existing.add(entry.id);
      state.entries.push({ ...entry, version: 1 });
      added.push(entry.id);
    }
    return added;
  }
  const listeners = new Set(),
    broadcast = () => listeners.forEach((fn) => fn(snapshot()));
  return {
    anchor,
    snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async saveEntry(entry) {
      const i = state.entries.findIndex((e) => e.id === entry.id);
      const saved = {
        ...entry,
        id: entry.id || crypto.randomUUID(),
        version: (entry.version || 0) + 1,
      };
      if (i === -1) state.entries.push(saved);
      else state.entries[i] = saved;
      broadcast();
      return saved;
    },
    async importEntries(entries, options = {}) {
      const added = appendEntries(
        entries.filter((row) => !state.manuallyDeletedIds.includes(row.id)),
      );
      if (added.length && options.name) {
        receiptEntries = added;
        state.lastImport = {
          id: crypto.randomUUID(),
          name: options.name,
          count: added.length,
          createdAt: new Date().toISOString(),
          saved: added.length,
          eligible: added.length,
          queued: 0,
          conflicts: 0,
          undoQueued: 0,
          undone: 0,
          skipped: 0,
          undoRequested: false,
        };
      }
      broadcast();
      return added.length;
    },
    async restoreEntries(entries) {
      const accepted = appendEntries(entries);
      const restored = accepted.filter((id) =>
        state.manuallyDeletedIds.includes(id),
      ).length;
      state.manuallyDeletedIds = state.manuallyDeletedIds.filter(
        (id) => !accepted.includes(id),
      );
      broadcast();
      return {
        added: accepted.length - restored,
        restored,
        skipped: entries.length - accepted.length,
      };
    },
    async undoLastImport(id) {
      if (state.lastImport?.id !== id || state.lastImport.undoRequested)
        throw Error("This import has already changed.");
      const ids = new Set(receiptEntries);
      const removed = state.entries.filter(
        (e) => ids.has(e.id) && e.version === 1,
      );
      const toRemove = new Set(removed.map((e) => e.id));
      state.entries = state.entries.filter((e) => !toRemove.has(e.id));
      const skipped = receiptEntries.length - removed.length;
      Object.assign(state.lastImport, {
        undoRequested: true,
        undone: removed.length,
        skipped,
        eligible: 0,
      });
      broadcast();
      return { removed: removed.length, skipped };
    },
    async deleteEntry(id) {
      if (state.entries.some((row) => row.id === id))
        state.manuallyDeletedIds.push(id);
      state.entries = state.entries.filter((e) => e.id !== id);
      broadcast();
    },
    async savePlan(plan) {
      state.plan = { ...plan };
      state.planVersion++;
      broadcast();
    },
    async sync() {},
    async request() {
      throw Error("Exit the sample ledger to connect a service.");
    },
  };
}
