import {
  cat,
  esc,
  categoryOptions,
  expenseCategoryKeys,
  localDate,
  money,
} from "./ledger-ui.js";
export function openEntry(
  { client, openDialog, closeDialog, notify },
  entry,
  initialKind = "expense",
) {
  let kind = entry?.kind || initialKind;
  const state = client.snapshot();
  const available = expenseCategoryKeys(state.entries, state.plan);
  const choicesFor = (category) =>
    categoryOptions(category, false, available) +
    '<option data-new-category value="">Create category…</option>';
  const form = document.createElement("form");
  form.className = "entry-form";
  form.innerHTML =
    '<div class="segmented kind-switch" role="group" aria-label="Entry type"><button type="button" data-kind="expense">Expense</button><button type="button" data-kind="income">Income</button></div>' +
    '<label>Amount<div class="money-input"><span>$</span><input name="amount" aria-label="Amount" type="text" inputmode="decimal" autocomplete="off" placeholder="0.00" maxlength="18" required value="' +
    (entry ? (entry.amountCents / 100).toFixed(2) : "") +
    '"></div></label>' +
    '<label>Description<input name="label" required maxlength="180" value="' +
    esc(entry?.label) +
    '" placeholder="e.g. Groceries at the market"></label>' +
    '<div class="field-grid"><label>Category<select name="category">' +
    choicesFor(entry?.category || "groceries") +
    '</select></label><label>Date<input type="date" name="date" required value="' +
    esc(entry?.date || localDate()) +
    '"></label></div>' +
    '<label data-category-label hidden>New category name<input name="customCategory" maxlength="80" placeholder="e.g. Art supplies"></label>' +
    '<label>Note <span class="optional">(optional)</span><input maxlength="2000" name="note" value="' +
    esc(entry?.note) +
    '" placeholder="Add a detail"></label>' +
    '<p class="form-error" role="alert" hidden></p>' +
    '<div class="form-actions">' +
    (entry
      ? '<button type="button" class="text-button danger" data-delete>Delete entry</button>'
      : "") +
    '<button type="button" class="secondary" data-cancel>Cancel</button><button class="primary" type="submit">' +
    (entry ? "Save changes" : "Save entry") +
    "</button></div>";
  const f = form.elements,
    err = form.querySelector(".form-error");
  const fail = (message) => {
    err.textContent = message;
    err.hidden = false;
  };
  const customLabel = form.querySelector("[data-category-label]");
  function categoryChanged() {
    const creating =
      kind === "expense" &&
      f.category.selectedOptions[0]?.hasAttribute("data-new-category");
    customLabel.hidden = !creating;
    f.customCategory.required = creating;
    if (creating) f.customCategory.focus();
  }
  f.category.onchange = categoryChanged;
  function showKind() {
    form
      .querySelectorAll("[data-kind]")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.kind === kind)),
      );
    const sel = f.category;
    const old = sel.value;
    sel.innerHTML =
      kind === "income"
        ? '<option value="income">Income</option>'
        : choicesFor(old === "income" ? entry?.category || "groceries" : old);
    sel.disabled = kind === "income";
    categoryChanged();
    f.label.placeholder =
      kind === "income" ? "e.g. Paycheck" : "e.g. Groceries at the market";
  }
  form.querySelectorAll("[data-kind]").forEach(
    (b) =>
      (b.onclick = () => {
        kind = b.dataset.kind;
        showKind();
      }),
  );
  if (!entry) {
    const choices = new Map();
    const recent = [...client.snapshot().entries].sort((a, b) =>
      b.date.localeCompare(a.date),
    );
    for (const previous of recent) {
      const key = JSON.stringify([
        previous.kind,
        previous.label.trim().toLowerCase(),
        previous.category,
      ]);
      if (!choices.has(key)) choices.set(key, previous);
      if (choices.size === 5) break;
    }
    if (choices.size) {
      const repeat = document.createElement("details");
      repeat.className = "recent-entry-choices";
      const heading = document.createElement("summary");
      heading.textContent = "Use a recent entry";
      repeat.append(heading);
      for (const previous of choices.values()) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent =
          previous.label + " · " + money(previous.amountCents);
        button.onclick = () => {
          kind = previous.kind;
          showKind();
          if (kind === "expense")
            f.category.innerHTML = choicesFor(previous.category);
          categoryChanged();
          f.label.value = previous.label;
          f.amount.value = (previous.amountCents / 100).toFixed(2);
          repeat.open = false;
          f.amount.focus();
          f.amount.select();
        };
        repeat.append(button);
      }
      form.querySelector(".kind-switch").after(repeat);
    }
  }
  form.querySelector("[data-cancel]").onclick = closeDialog;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.dataset.busy) return;
    const raw = f.amount.value.trim().replace(/^\$/, "");
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$|^\.\d{1,2}$/.test(raw))
      return fail("Enter a dollar amount with up to two decimal places.");
    const cents = Math.round(Number(raw.replaceAll(",", "")) * 100);
    if (!Number.isSafeInteger(cents) || cents <= 0 || cents > 100000000000000)
      return fail("Enter an amount between $0.01 and $1 trillion.");
    if (!f.label.value.trim()) return fail("Give this entry a description.");
    let category = f.category.value;
    if (!customLabel.hidden) {
      const name = f.customCategory.value.trim();
      if (
        !name ||
        name.toLowerCase() === "income" ||
        name === "__proto__" ||
        name === "constructor" ||
        name === "prototype"
      )
        return fail("Choose another expense category name.");
      category =
        available.find(
          (key) =>
            cat(key)[0].toLowerCase() === name.toLowerCase() ||
            key.toLowerCase() === name.toLowerCase(),
        ) || name;
    }
    form.dataset.busy = "1";
    try {
      await client.saveEntry({
        ...entry,
        kind,
        label: f.label.value.trim(),
        category,
        amountCents: cents,
        date: f.date.value,
        note: f.note.value.trim(),
      });
      closeDialog();
      notify(entry ? "Changes saved" : "Entry saved");
    } catch (error) {
      fail(error.message);
    } finally {
      delete form.dataset.busy;
    }
  };
  const del = form.querySelector("[data-delete]");
  if (del)
    del.onclick = () => {
      const confirm = document.createElement("div");
      confirm.className = "confirm";
      confirm.innerHTML =
        "<p>Remove <strong>" +
        esc(entry.label) +
        '</strong> from this ledger?</p><p class="form-error" role="alert" hidden></p><div class="form-actions"><button class="secondary" data-keep>Keep entry</button><button class="danger-solid" data-remove>Delete entry</button></div>';
      confirm.querySelector("[data-keep]").onclick = () =>
        openEntry({ client, openDialog, closeDialog, notify }, entry);
      const remove = confirm.querySelector("[data-remove]");
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          await client.deleteEntry(entry.id, entry.version);
          closeDialog();
          notify("Entry deleted", {
            label: "Undo",
            run: async () => {
              const receipt = await client.restoreEntries([entry]);
              notify(
                receipt.skipped
                  ? "This entry is already in the ledger"
                  : "Entry restored on this device",
              );
            },
          });
        } catch (error) {
          const e = confirm.querySelector(".form-error");
          e.textContent = error.message;
          e.hidden = false;
          remove.disabled = false;
        }
      };
      openDialog("Delete entry?", confirm);
    };
  showKind();
  openDialog(entry ? "Edit entry" : "Add entry", form);
  f.amount.focus();
}
