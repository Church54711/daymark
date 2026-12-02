import {
  cat,
  categoryOptions,
  expenseCategoryName,
  esc,
  expenseCategoryKeys,
  icon,
  localDate,
  money,
} from "./ledger-ui.js";

export function occurrence(rule, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < rule.startMonth)
    return null;
  const [year, m] = month.split("-").map(Number);
  const day = Math.min(rule.day, new Date(year, m, 0).getDate());
  return {
    id: "reg-" + rule.id + "-" + month,
    label: rule.label,
    kind: rule.kind,
    amountCents: rule.amountCents,
    category: rule.category,
    date: month + "-" + String(day).padStart(2, "0"),
    note: "",
  };
}
function monthName(key) {
  return new Date(key + "-01T12:00:00").toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
}
function element(tag, text, cls) {
  const out = document.createElement(tag);
  if (text !== null) out.textContent = text;
  if (cls) out.className = cls;
  return out;
}
export function mountRegulars(
  slot,
  { client, openDialog, closeDialog, notify },
) {
  let active = true,
    month = localDate().slice(0, 7);
  const button = (label, action, cls = "secondary") => {
    const b = element("button", label, cls);
    b.type = "button";
    b.onclick = async () => {
      b.disabled = true;
      try {
        await action();
      } catch (err) {
        notify(err.message);
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  async function changeRule(previous, next) {
    const snapshot = client.snapshot(),
      rules = snapshot.plan.recurringEntries || [];
    if (
      previous &&
      JSON.stringify(rules.find((r) => r.id === previous.id)) !==
        JSON.stringify(previous)
    )
      throw Error(
        "This regular entry changed. Reopen it to use the latest version.",
      );
    if (next && !previous && rules.length >= 100)
      throw Error("This ledger already has 100 regular entries.");
    const updated = rules.filter((r) => r.id !== previous?.id);
    if (next) updated.push(next);
    await client.savePlan(
      { ...snapshot.plan, recurringEntries: updated },
      snapshot.planVersion,
    );
  }
  function edit(rule = null) {
    const form = element("form", null, "entry-form regular-form");
    const state = client.snapshot(),
      keys = expenseCategoryKeys(state.entries, state.plan);
    form.innerHTML =
      '<label>Description<input required maxlength="180" name="label" placeholder="e.g. Rent" value="' +
      esc(rule?.label) +
      '"></label>' +
      '<div class="field-grid"><label>Amount ($)<input type="number" inputmode="decimal" step=".01" min=".01" max="1000000000000" name="amount" required value="' +
      (rule ? (rule.amountCents / 100).toFixed(2) : "") +
      '"></label>' +
      '<label>Type<select name="kind"><option value="expense">Expense</option><option value="income">Income</option></select></label></div>' +
      '<label>Category<select name="category"></select></label><label data-new-category-name hidden>New category name<input name="newCategoryName" maxlength="80" placeholder="e.g. Art supplies"></label><div class="field-grid"><label>Day of month<input type="number" name="day" min="1" max="31" required value="' +
      (rule?.day || new Date().getDate()) +
      '"></label>' +
      '<label>Starting month<input type="month" name="startMonth" min="1000-01" max="9999-12" required value="' +
      esc(rule?.startMonth || month) +
      '"></label></div>' +
      '<p class="regular-help">Daymark waits for you to record each payment. Days 29–31 fall on the last day of shorter months.</p><p class="form-error" role="alert" hidden></p><div class="form-actions"></div>';
    const f = form.elements;
    f.kind.value = rule?.kind || "expense";
    const custom = form.querySelector("[data-new-category-name]");
    f.category.onchange = () => {
      const creating =
        !!f.category.selectedOptions[0]?.hasAttribute("data-new-category");
      custom.hidden = !creating;
      f.newCategoryName.required = creating;
      if (creating) f.newCategoryName.focus();
    };
    function chooseCategory() {
      f.category.innerHTML =
        f.kind.value === "income"
          ? '<option value="income">Income</option>'
          : categoryOptions(
              rule?.category === "income"
                ? "housing"
                : rule?.category || "housing",
              false,
              keys,
            ) + '<option data-new-category value="">Create category…</option>';
      f.category.onchange();
      f.category.disabled = f.kind.value === "income";
    }
    chooseCategory();
    f.kind.onchange = chooseCategory;
    const actions = form.querySelector(".form-actions");
    if (rule)
      actions.append(
        button(
          "Remove",
          () => {
            const question = element("div", null, "confirm"),
              row = element("div", null, "form-actions");
            question.append(
              element(
                "p",
                "Remove the monthly reminder for " +
                  rule.label +
                  "? Recorded entries stay in the ledger.",
              ),
              row,
            );
            row.append(
              button("Keep reminder", () => edit(rule)),
              button(
                "Remove reminder",
                async () => {
                  await changeRule(rule, null);
                  manage();
                  notify("Reminder removed");
                },
                "danger-solid",
              ),
            );
            openDialog("Remove regular entry?", question);
          },
          "text-button danger",
        ),
      );
    actions.append(button("Back", manage));
    const save = element("button", "Save regular entry", "primary");
    save.type = "submit";
    actions.append(save);
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      if (save.disabled) return;
      const err = form.querySelector(".form-error");
      err.hidden = true;
      save.disabled = true;
      try {
        const category = custom.hidden
          ? f.category.value
          : expenseCategoryName(f.newCategoryName.value, keys);
        if (!category) throw Error("Choose another expense category name.");
        const next = {
          id: rule?.id || crypto.randomUUID(),
          kind: f.kind.value,
          category,
          label: f.label.value.trim(),
          amountCents: Math.round(f.amount.valueAsNumber * 100),
          day: f.day.valueAsNumber,
          startMonth: f.startMonth.value,
        };
        if (!next.label) throw Error("Enter a description.");
        await changeRule(rule, next);
        manage();
        notify("Regular entry saved");
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      } finally {
        save.disabled = false;
      }
    };
    openDialog(rule ? "Edit regular entry" : "Add regular entry", form);
    f.label.focus();
  }
  function manage() {
    if (!active) return;
    const box = element("div", null, "regular-manager"),
      state = client.snapshot(),
      rules = state.plan.recurringEntries || [];
    const tools = element("div", null, "regular-tools"),
      label = element("label", "Month"),
      picker = element("input", null);
    picker.type = "month";
    picker.value = month;
    picker.setAttribute("aria-label", "Regular entries month");
    picker.onchange = () => {
      if (picker.value) {
        month = picker.value;
        manage();
      }
    };
    label.append(picker);
    tools.append(
      label,
      button("Add regular entry", () => edit(), "primary"),
    );
    box.append(tools);
    if (!rules.length)
      box.append(
        element(
          "p",
          "Save rent, a paycheck, or another monthly payment here. You decide when each one enters the ledger.",
          "regular-help",
        ),
      );
    for (const rule of [...rules].sort(
      (a, b) => a.day - b.day || a.label.localeCompare(b.label),
    )) {
      const entry = occurrence(rule, month),
        exists = entry && state.entries.some((e) => e.id === entry.id);
      const possible =
        entry &&
        !exists &&
        state.entries.some(
          (e) =>
            e.kind === entry.kind &&
            e.amountCents === entry.amountCents &&
            e.date.startsWith(month) &&
            e.label.trim().toLowerCase() === entry.label.toLowerCase(),
        );
      const row = element("div", null, "regular-item"),
        description = element("div", null),
        links = element("div", null, "regular-item-actions");
      description.append(
        element("strong", rule.label),
        element(
          "small",
          (rule.kind === "income" ? "+" : "−") +
            money(rule.amountCents) +
            " · " +
            cat(rule.category)[0] +
            " · " +
            (entry
              ? "Due " + entry.date
              : "Starts " + monthName(rule.startMonth)),
        ),
      );
      row.append(description, links);
      box.append(row);
      if (exists) links.append(element("small", "Recorded", "regular-state"));
      else if (entry) {
        async function record() {
          const latest = client.snapshot();
          if (
            !latest.plan.recurringEntries?.some(
              (current) => JSON.stringify(current) === JSON.stringify(rule),
            )
          )
            throw Error("This reminder changed. Open it again.");
          const receipt = await client.restoreEntries([entry]);
          manage();
          notify(receipt.skipped ? "Already recorded" : "Entry recorded");
        }
        links.append(
          button(
            possible ? "Review possible match" : "Record",
            possible
              ? () => {
                  const check = element("div", null, "confirm"),
                    choices = element("div", null, "form-actions");
                  check.append(
                    element(
                      "p",
                      "The ledger already has " +
                        rule.label +
                        " for " +
                        money(rule.amountCents) +
                        " in " +
                        monthName(month) +
                        ". Add a separate entry only if this is a different payment.",
                    ),
                    choices,
                  );
                  choices.append(
                    button("Back", manage),
                    button("Record separately", record, "primary"),
                  );
                  openDialog("Similar payment found", check);
                }
              : record,
            "secondary",
          ),
        );
      }
      links.append(button("Edit", () => edit(rule), "inline-link"));
    }
    openDialog("Monthly regulars", box);
  }
  function draw(state) {
    const rules = state.plan?.recurringEntries || [];
    const today = localDate(),
      entries = new Set(state.entries.map((e) => e.id));
    const due = rules
      .map((rule) => occurrence(rule, today.slice(0, 7)))
      .filter(
        (entry) => entry && entry.date <= today && !entries.has(entry.id),
      ).length;
    const trigger = element("button", null, "regular-trigger");
    trigger.innerHTML =
      icon("calendar", 16) +
      "<span>Monthly regulars</span>" +
      (due ? "<strong>" + due + " due</strong>" : "") +
      icon("next", 13);
    trigger.type = "button";
    trigger.onclick = manage;
    slot.replaceChildren(trigger);
  }
  draw(client.snapshot());
  const unsub = client.subscribe(draw);
  return () => {
    active = false;
    unsub?.();
  };
}
