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
    },
    planVersion: 1,
    platform,
    status: "sample",
    pending: 0,
    conflicts: [],
    demo: true,
    paired: false,
  };
  const listeners = new Set(),
    snapshot = () => structuredClone(state),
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
    async importEntries(entries) {
      const ids = new Set(state.entries.map((e) => e.id));
      let count = 0;
      for (const entry of entries) {
        if (ids.has(entry.id)) continue;
        ids.add(entry.id);
        state.entries.push({ ...entry, version: 1 });
        count++;
      }
      broadcast();
      return count;
    },
    async deleteEntry(id) {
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
