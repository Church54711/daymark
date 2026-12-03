import { client as live } from "./client.js";
import { icon, esc } from "./ledger-ui.js";
import { openEntry } from "./entry-form.js";
import { mountOverview } from "./overview.js";
import { sampleClient } from "./sample.js";
import { openImport } from "./imports.js";
const pages = {
  overview: "Overview",
  activity: "Activity",
  planner: "Planner",
  assistant: "Ask AI",
  connections: "Connections",
};
const content = document.querySelector("#content"),
  dialog = document.querySelector("#dialog"),
  status = document.querySelector("#status");
const periodState = { unit: "month", anchor: new Date() };
let active = live,
  unsubStatus,
  cleanup,
  current,
  routeFilter = null,
  routeEpoch = 0,
  notifyTimer,
  savedPeriod;
function navHtml() {
  return Object.entries(pages)
    .map(
      ([key, title]) =>
        '<a href="#' +
        key +
        '" data-route="' +
        key +
        '">' +
        icon(key, 20) +
        "<span>" +
        title +
        "</span></a>",
    )
    .join("");
}
document
  .querySelectorAll(".primary-nav,.mobile-nav")
  .forEach((el) => (el.innerHTML = navHtml()));
document.querySelector(".workspace-mark").innerHTML = icon("book", 20);
function notify(message, action) {
  const el = document.querySelector("#notice");
  el.onfocusout = null;
  el.textContent = message;
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.onclick = async () => {
      button.disabled = true;
      try {
        await action.run();
      } catch (error) {
        notify(error.message);
      }
    };
    el.append(button);
  }
  el.classList.add("shown");
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(
    () => {
      function dismiss() {
        el.onfocusout = null;
        el.classList.remove("shown");
        el.replaceChildren();
      }
      if (el.contains(document.activeElement)) {
        el.onfocusout = (event) => {
          if (!el.contains(event.relatedTarget)) dismiss();
        };
      } else dismiss();
    },
    action ? 15000 : 3500,
  );
}
function openDialog(title, body, options = {}) {
  document.querySelector("#dialog-title").textContent = title;
  document.querySelector("#dialog-content").replaceChildren(body);
  dialog.classList.toggle("wide", !!options.wide);
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
function closeDialog() {
  if (dialog.open) dialog.close();
}
dialog.addEventListener("close", () => {
  if (!dialog.open) document.querySelector("#dialog-content").replaceChildren();
});
document.querySelector("#dialog-close").onclick = closeDialog;
dialog.addEventListener("click", (e) => {
  if (e.target === dialog) {
    const b = dialog.getBoundingClientRect();
    if (
      e.clientX < b.left ||
      e.clientX > b.right ||
      e.clientY < b.top ||
      e.clientY > b.bottom
    )
      closeDialog();
  }
});
function statusUpdate(state = active.snapshot()) {
  const words = {
    local: "On this device",
    loading: "Opening ledger",
    syncing: "Syncing",
    synced:
      state.platform === "android" ? "Synced to Windows" : "Saved on this PC",
    offline: "Offline",
    locked: "Connection needed",
    conflict: "Review " + state.conflicts.length + (state.conflicts.length === 1 ? " change" : " changes"),
    error: "Check connection",
    sample: "Sample ledger",
  };
  const flagged = state.pending > 0 && state.status !== "local" && state.status !== "conflict";
  status.className = "sync-pill " + state.status;
  status.innerHTML =
    "<i></i>" +
    esc(words[state.status] || state.status) +
    (flagged ? " · " + state.pending + " pending" : "");
}
function useClient(chosen) {
  unsubStatus?.();
  active = chosen;
  unsubStatus = chosen.subscribe(statusUpdate);
  statusUpdate();
}
function enterSample() {
  if (active !== live) return;
  savedPeriod = { ...periodState };
  const sample = sampleClient(live.snapshot().platform);
  useClient(sample);
  periodState.unit = "month";
  periodState.anchor = sample.anchor;
  navigate("overview");
}
function exitSample() {
  useClient(live);
  Object.assign(periodState, savedPeriod);
  navigate("overview");
}
function navigate(key, filter = null) {
  routeFilter = filter;
  if (location.hash === "#" + key) render(key);
  else location.hash = key;
}
window.addEventListener("hashchange", () => render());
status.onclick = () => navigate("connections");
document.querySelector("#appearance").onclick = async () => {
  try {
    const { openAppearance } = await import("./appearance.js");
    openAppearance({ openDialog, closeDialog, notify });
  } catch (error) {
    notify(error.message);
  }
};
function options() {
  const client = active,
    base = { client, notify, openDialog, closeDialog };
  return {
    ...base,
    periodState,
    navigate,
    exploreSample: enterSample,
    isDemo: client !== live,
    initialFilter: routeFilter || {},
    editEntry: (entry) => openEntry(base, entry),
    addEntry: () => openEntry(base),
    importStatement: () =>
      openImport({
        ...base,
        onDone: (result) =>
          notify(
            typeof result === "number"
              ? result +
                  (result === 1 ? " entry imported" : " entries imported")
              : "Import complete",
          ),
      }),
  };
}
async function render(forced) {
  const key = forced || location.hash.slice(1) || "overview",
    k = Object.hasOwn(pages, key) ? key : "overview";
  const epoch = ++routeEpoch;
  cleanup?.();
  cleanup = null;
  current = k;
  document.querySelector(".current-name").textContent = pages[k];
  document.title = pages[k] + " · Daymark";
  document.querySelectorAll("[data-route]").forEach((a) => {
    if (a.dataset.route === k) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  const mode = document.querySelector("#mode-note");
  document.querySelector(".rail-footer b").textContent =
    active === live ? "Your ledger" : "Sample ledger";
  mode.innerHTML =
    active === live
      ? ""
      : '<div class="sample-note"><span>' +
        icon("book", 16) +
        ' <b>Sample ledger</b><span class="sample-explain"> · Fictional entries to explore</span></span><button class="inline-link" id="exit-sample">Exit sample</button></div>';
  mode.querySelector("button")?.addEventListener("click", exitSample);
  const ctx = options();
  routeFilter = null;
  content.replaceChildren();
  content.setAttribute("aria-busy", "true");
  window.scrollTo(0, 0);
  try {
    let mount = mountOverview;
    if (k === "activity") mount = (await import("./activity.js")).mountActivity;
    if (k === "planner") mount = (await import("./planner.js")).mountPlanner;
    if (k === "assistant")
      mount = (await import("./assistant.js")).mountAssistant;
    if (k === "connections")
      mount = (await import("./connections.js")).mountConnections;
    if (epoch !== routeEpoch) return;
    cleanup = mount(content, ctx);
    if (typeof cleanup !== "function") cleanup = null;
    content.setAttribute("aria-busy", "false");
  } catch (error) {
    if (epoch !== routeEpoch) return;
    content.innerHTML =
      '<section class="panel load-error"><h1>Couldn’t open ' +
      esc(pages[k]) +
      "</h1><p>" +
      esc(error.message) +
      '</p><button class="primary">Try again</button></section>';
    content.querySelector("button").onclick = () => render(k);
    content.setAttribute("aria-busy", "false");
  }
}
async function start() {
  try {
    await live.init();
    useClient(live);
    await render();
    if (live.snapshot().platform === "android") {
      const pending = await live
        .request("GET", "/native/pair-intent")
        .catch(() => null);
      if (pending?.url) navigate("connections");
    }
  } catch (error) {
    content.innerHTML =
      '<section class="panel"><h1>Couldn’t open your ledger</h1><p>' +
      esc(error.message) +
      '</p><button class="secondary" id="retry">Try again</button></section>';
    content.setAttribute("aria-busy", "false");
    document.querySelector("#retry").onclick = () => location.reload();
  }
}
window.addEventListener("daymark-pair-intent", () => navigate("connections"));
start();
