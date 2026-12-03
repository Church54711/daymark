import { cat, categoryOptions, esc, expenseCategoryKeys, icon, localDate, money } from "./ledger-ui.js";

// Show all active category targets, including categories with no transactions.
// Positive remainingCents is money available; negative is the overage.
export function monthlyBudgetProgress(plan, entries, monthKey) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) return [];
  const spent = new Map();
  for (const row of entries || []) {
    if (row.kind === "expense" && row.date.slice(0,7) === monthKey) {
      spent.set(row.category,(spent.get(row.category) || 0) + row.amountCents);
    }
  }
  return Object.entries(plan?.monthlyLimits || {}).filter(([,limit]) => Number.isSafeInteger(limit) && limit > 0)
    .map(([category,limitCents]) => {
      const spentCents = spent.get(category) || 0;
      return { category, limitCents, spentCents, remainingCents:limitCents-spentCents, percent:spentCents/limitCents*100 };
    }).sort((a,b) => b.percent-a.percent || a.category.localeCompare(b.category));
}

function targetRow(row, confirmKey) {
  const { category,limitCents,spentCents,remainingCents,percent } = row;
  const label = esc(cat(category)[0]), key = esc(category), over = remainingCents < 0;
  return `<article class="bg-target" data-state="${over ? "over" : "under"}">
      <div class="bg-row-head"><h3>${label}</h3><strong>${money(Math.abs(remainingCents))} ${over ? "over" : "left"}</strong></div>
      <progress aria-label="${label} target used" max="100" value="${Math.min(100,percent)}" aria-valuetext="${money(spentCents)} spent of ${money(limitCents)}"></progress>
      <p>${money(spentCents)} spent of ${money(limitCents)}</p>
      ${confirmKey === category
        ? `<div class="bg-confirm"><span>Remove this monthly target?</span><button data-keep type="button">Keep</button><button data-confirm="${key}" type="button">Remove target</button></div>`
        : `<div class="bg-row-actions"><button data-edit-target="${key}" aria-label="Edit ${label} target" type="button">Edit</button><button data-remove="${key}" aria-label="Remove ${label} target" type="button">Remove</button></div>`}
    </article>`;
}

export function mountMonthlyBudgets(container,{client,notify,anchor}) {
  const first = anchor instanceof Date && Number.isFinite(+anchor) ? anchor : new Date();
  let month = localDate(first).slice(0,7), snapshot = client.snapshot();
  let original, pending = false, active = true, confirmKey = null, confirmLimit, knownCategories = "";
  let targetsAtCreation = new Set();
  container.innerHTML = `<div class="bg-page"><section class="pl-card bg-tracking">
      <div class="bg-title"><div><h2>Monthly spending targets</h2><p>Targets repeat each month. Spending comes from your recorded expenses.</p></div>
      <label class="pl-field"><span>Budget month</span><input type="month" name="budgetMonth" required></label></div>
      <div class="bg-summary"></div><div class="bg-targets"></div></section>
      <form class="pl-card pl-form-section bg-editor"><h2>Set a category target</h2>
      <label class="pl-field"><span>Category</span><select name="category" aria-label="Category" required></select></label>
      <label class="pl-field" data-custom hidden><span>New category name</span><input name="custom" maxlength="80" placeholder="e.g. Art supplies"></label>
      <label class="pl-field"><span>Monthly limit</span><span class="pl-input"><span aria-hidden="true">$</span><input type="number" name="amount" min=".01" max="1000000000000" step=".01" inputmode="decimal" required placeholder="0.00"></span></label>
      <button type="submit" class="primary">Set target</button><p role="alert" class="pl-error" hidden></p>
    </form></div>`;
  const monthInput = container.querySelector("[name=budgetMonth]");
  monthInput.value = month;
  const form = container.querySelector("form"), category = form.elements.category, custom = form.elements.custom;
  const amount = form.elements.amount, error = form.querySelector("[role=alert]");
  const summary = container.querySelector(".bg-summary"), list = container.querySelector(".bg-targets");
  const newCategory = "__daymark_new_target__";
  function keys() { return expenseCategoryKeys(snapshot.entries, snapshot.plan); }
  function selectedCategory() {
    if (category.selectedOptions[0]?.hasAttribute("data-new")) {
      const value = custom.value.trim();
      const normalized = value.toLocaleLowerCase("en-US");
      return keys().find(k => k.toLocaleLowerCase("en-US") === normalized || cat(k)[0].toLocaleLowerCase("en-US") === normalized) || value;
    }
    return category.value;
  }
  function options() {
    const available = keys(), signature = JSON.stringify(available);
    if (signature === knownCategories) return;
    knownCategories = signature;
    const selected = category.value, wasNew = category.selectedOptions[0]?.hasAttribute("data-new");
    category.innerHTML = '<option value="">Choose a category</option>' + categoryOptions(selected && !wasNew ? selected : "",false,available)
      + `<option value="${newCategory}" data-new>Create a category…</option>`;
    if (wasNew) category.selectedIndex = category.options.length-1;
    else category.value = selected;
  }
  function showError(message) { error.textContent = message; error.hidden = !message; }
  function loadEditor(moveFocus = false) {
    const adding = category.selectedOptions[0]?.hasAttribute("data-new");
    form.querySelector("[data-custom]").hidden = !adding;
    custom.required = !!adding;
    custom.disabled = !adding;
    const key = selectedCategory();
    const limits = snapshot.plan?.monthlyLimits || {};
    if (adding) targetsAtCreation = new Set(Object.keys(limits));
    original = !adding && Object.hasOwn(limits,key) ? limits[key] : undefined;
    amount.value = original ? String(original / 100) : "";
    form.querySelector("h2").textContent = original ? "Edit category target" : "Set a category target";
    form.querySelector("[type=submit]").textContent = original ? "Update target" : "Set target";
    showError("");
    if (moveFocus) (adding ? custom : amount).focus();
  }
  function render() {
    options();
    const rows = monthlyBudgetProgress(snapshot.plan,snapshot.entries,month);
    const total = rows.reduce((sum,r)=>sum+r.limitCents,0);
    const spent = rows.reduce((sum,r)=>sum+r.spentCents,0);
    summary.innerHTML = rows.length ? `<div><small>Total targeted</small><b>${money(total)}</b></div><div><small>Spent in these categories</small><b>${money(spent)}</b></div>` : "";
    summary.hidden = !rows.length;
    list.innerHTML = rows.length ? rows.map(r=>targetRow(r,confirmKey)).join("") : `<div class="bg-empty">${icon("planner",25)}<h3>No spending targets yet</h3><p>Start with one category you want to keep an eye on.</p><button class="pl-text-action" type="button" data-start>Choose a category</button></div>`;
  }
  async function storeTarget(key, cents, expected) {
    if (pending) return;
    const current = client.snapshot(), limits = { ...(current.plan.monthlyLimits || {}) };
    if ((Object.hasOwn(limits,key) ? limits[key] : undefined) !== expected) {
      snapshot = current;
      confirmKey = null;
      render();
      loadEditor();
      showError("This target changed on another device. Review the latest amount and try again.");
      return;
    }
    if (cents === null) delete limits[key];
    else limits[key] = cents;
    pending = true;
    form.inert = true;
    try {
      await client.savePlan({ ...current.plan, monthlyLimits:limits }, current.planVersion);
      if (!active) return;
      snapshot = client.snapshot();
      confirmKey = null;
      render();
      custom.value = "";
      category.value = cents === null ? "" : key;
      loadEditor();
      notify?.(cents === null ? "Monthly target removed" : "Monthly target saved");
    } catch (e) {
      if (active) showError(e?.message || "Couldn’t save the monthly target.");
    } finally { pending = false; form.inert = false; }
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const key = selectedCategory();
    if (!key || [...key].length > 80 || ["income","constructor","prototype","__proto__"].includes(key.toLowerCase())) {
      showError("Choose another expense category name.");
      return;
    }
    if (!custom.disabled && targetsAtCreation.has(key) && Object.hasOwn(client.snapshot().plan?.monthlyLimits || {},key)) {
      showError("A monthly target already exists for " + cat(key)[0] + ". Choose the existing target to edit it.");
      return;
    }
    const cents = Math.round(amount.valueAsNumber * 100);
    void storeTarget(key,cents,original);
  };
  category.onchange = () => {
    if (category.selectedOptions[0]?.hasAttribute("data-new")) custom.value = "";
    loadEditor(true);
  };
  custom.addEventListener("input", () => {
    // Typing the name of an existing target must not overwrite it silently.
    original = undefined;
    showError("");
  });
  monthInput.onchange = () => {
    if (!monthInput.validity.valid || !monthInput.value) return;
    month = monthInput.value; confirmKey = null; render();
  };
  list.onclick = event => {
    const b = event.target.closest("button");
    if (!b || pending) return;
    if (b.hasAttribute("data-start")) { category.focus(); return; }
    if (b.hasAttribute("data-edit-target")) {
      category.value = b.dataset.editTarget; loadEditor(true); return;
    }
    if (b.hasAttribute("data-remove")) {
      confirmKey = b.dataset.remove; confirmLimit = snapshot.plan.monthlyLimits[confirmKey]; render();
      list.querySelector("[data-keep]")?.focus({preventScroll:true});
    } else if (b.hasAttribute("data-keep")) {
      const key = confirmKey; confirmKey = null; render();
      [...list.querySelectorAll("[data-remove]")].find(el=>el.dataset.remove===key)?.focus({preventScroll:true});
    } else if (b.hasAttribute("data-confirm")) void storeTarget(b.dataset.confirm,null,confirmLimit);
  };
  render(); loadEditor();
  let fingerprint = JSON.stringify([snapshot.entries,snapshot.plan?.monthlyLimits,snapshot.plan?.recurringEntries]);
  const unsubscribe = client.subscribe?.(next => {
    snapshot = next;
    const nextKey = JSON.stringify([next.entries,next.plan?.monthlyLimits,next.plan?.recurringEntries]);
    if (!active || pending || fingerprint === nextKey) return;
    fingerprint = nextKey;
    render();
  });
  return () => { active = false; unsubscribe?.(); };
}
