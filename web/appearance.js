import { icon } from "./ledger-ui.js";

const settings = [
  ["mode", "Theme", [["system","System"],["light","Light"],["dark","Dark"]]],
  ["palette", "Accent color", [["forest","Forest"],["berry","Berry"],["ocean","Ocean"],["amber","Amber"],["custom","Custom"]]],
  ["textSize","Text size",[["normal","Normal"],["large","Large"],["larger","Larger"]]],
  ["density","Spacing",[["comfortable","Comfortable"],["compact","Compact"]]],
  ["dashboard","Dashboard order",[["summary","Summary first"],["chart","Chart first"]]],
  ["art","Landscape artwork",[["show","Show"],["hide","Hide"]]]
];

function group(name, label, choices, palettes) {
  const opts = choices.map(([value,caption]) => {
    let mark = "";
    if (name === "mode") mark = `<span aria-hidden="true" class="ap-theme-picture ap-picture-${value}"><i></i><i></i><i></i></span>`;
    if (name === "palette") mark = `<span aria-hidden="true" class="ap-swatch" style="--swatch:${palettes[value] || "var(--ap-custom)"}"><span>✓</span></span>`;
    return `<label class="ap-choice"><input type="radio" name="${name}" value="${value}"><span class="ap-choice-body">${mark}<span>${caption}</span></span></label>`;
  }).join("");
  return `<fieldset class="ap-group ap-${name}"><legend>${label}</legend><div class="ap-options">${opts}</div></fieldset>`;
}

export function openAppearance({ openDialog, closeDialog, notify }) {
  const controller = window.DaymarkAppearance;
  if (!controller) throw new Error("The appearance controls could not load. Reopen Daymark to try again.");
  const form = document.createElement("form");
  form.className = "ap-dialog";
  form.innerHTML = `<p class="ap-intro">Changes appear immediately and are saved on this device.</p>
    ${group(...settings[0],controller.palettes)}
    ${group(...settings[1],controller.palettes)}
    <div class="ap-custom-controls" hidden>
      <label class="ap-picker-label">Custom accent color<input name="customPicker" aria-label="Custom accent color" type="color"></label>
      <label class="ap-hex-label">Hex color<input name="hex" type="text" maxlength="7" pattern="#?[0-9a-fA-F]{6}" placeholder="#806196" spellcheck="false" autocomplete="off" aria-describedby="ap-hex-help"></label>
      <small id="ap-hex-help">Use six hex digits. Daymark adjusts shades for readable text.</small>
    </div>
    <div class="ap-reading">${group(...settings[2],controller.palettes)}${group(...settings[3],controller.palettes)}</div>
    <div class="ap-preview"><span class="ap-preview-icon">${icon("coffee",18)}</span><span><b>Café visit</b><small>Example entry</small></span><strong>−$6.00</strong></div>
    <div class="ap-layout-options">${group(...settings[4],controller.palettes)}${group(...settings[5],controller.palettes)}</div>
    <p class="ap-save-error" role="status" hidden></p>
    <div class="ap-footer"><button type="button" class="ap-reset">Reset to defaults</button><button type="submit" class="primary">Done</button></div>`;
  const custom = form.querySelector(".ap-custom-controls");
  const picker = form.elements.customPicker, hex = form.elements.hex;
  const issue = form.querySelector(".ap-save-error");
  function draw() {
    const current = controller.get();
    for (const control of form.querySelectorAll("input[type=radio]")) control.checked = current[control.name] === control.value;
    custom.hidden = current.palette !== "custom";
    hex.disabled = picker.disabled = custom.hidden;
    form.style.setProperty("--ap-custom", current.custom);
    picker.value = current.custom;
    if (document.activeElement !== hex) hex.value = current.custom.toUpperCase();
    if (custom.hidden) {
      hex.setCustomValidity("");
      hex.removeAttribute("aria-invalid");
    }
  }
  function change(values) {
    const saved = controller.set(values);
    issue.hidden = saved;
    if (!saved) issue.textContent = "Appearance changed for this session. Device storage is unavailable.";
  }
  form.addEventListener("change", event => {
    const el = event.target;
    if (el.type === "radio") change({ [el.name]: el.value });
  });
  picker.addEventListener("input", () => {
    hex.setCustomValidity("");
    hex.removeAttribute("aria-invalid");
    hex.value = picker.value.toUpperCase();
    change({ custom:picker.value });
  });
  hex.addEventListener("input", () => {
    const value = hex.value.replace(/^#/,"");
    const valid = /^[a-fA-F0-9]{6}$/.test(value);
    hex.setCustomValidity(valid ? "" : "Enter six hex digits, for example #806196.");
    if (valid) { hex.removeAttribute("aria-invalid"); change({ custom:"#"+value }); }
  });
  hex.addEventListener("blur", () => {
    if (!hex.checkValidity()) hex.setAttribute("aria-invalid","true");
    else hex.value = controller.get().custom.toUpperCase();
  });
  form.querySelector(".ap-reset").onclick = () => {
    const saved = controller.reset();
    issue.hidden = saved;
    if (!saved) issue.textContent = "Defaults are active for this session. Device storage is unavailable.";
    notify?.("Default appearance restored");
  };
  form.onsubmit = event => { event.preventDefault(); closeDialog(); };
  draw();
  openDialog("Appearance", form, { wide:true });
  window.addEventListener("daymark-appearance",draw);
  form.closest("dialog")?.addEventListener("close", () => window.removeEventListener("daymark-appearance",draw), { once:true });
}
