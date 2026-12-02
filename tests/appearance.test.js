import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const bootstrap = readFileSync(new URL("../web/theme-bootstrap.js", import.meta.url), "utf8");
const key = "daymark.appearance.v1";

function harness(stored, initialDark = false) {
  const listeners = {}, colors = new Map(), dataset = {}, store = new Map();
  if (stored !== undefined) store.set(key,stored);
  const media = { matches:initialDark, addEventListener(_,fn) { this.notify = fn; } };
  const window = { matchMedia:()=>media, dispatchEvent(){}, addEventListener(name,fn){listeners[name] = fn;} };
  const localStorage = { getItem:k=>store.get(k) || null, setItem:(k,v)=>store.set(k,v) };
  const document = { documentElement:{ dataset,style:{ setProperty:(k,v)=>colors.set(k,v) } }, querySelector:()=>null };
  const runtime = { window, localStorage, document, CustomEvent:class {} };
  vm.runInNewContext(bootstrap,runtime);
  return { api:window.DaymarkAppearance, media, dataset, colors, store, listeners, window, localStorage };
}

function ratio(a,b) {
  function light(v) {
    return [1,3,5].map(i => parseInt(v.slice(i,i+2),16)/255)
      .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
      .reduce((sum,c,i)=>sum + c*[.2126,.7152,.0722][i],0);
  }
  const [lo,hi] = [light(a),light(b)].sort((x,y)=>x-y);
  return (hi+.05)/(lo+.05);
}

test("bootstrap applies validated device preferences immediately and follows only System changes", () => {
  const s = harness(JSON.stringify({textSize:"larger",custom:"red",palette:"bad",art:"hide"}),true);
  assert.equal(s.dataset.theme,"dark");
  assert.equal(s.dataset.textSize,"larger");
  assert.equal(s.dataset.art,"hide");
  assert.equal(s.dataset.palette,"forest");
  assert.equal(s.api.get().custom,"#806196");
  s.media.matches = false;
  s.media.notify();
  assert.equal(s.dataset.theme,"light");
  s.api.set({ mode:"dark", density:"compact" });
  s.media.notify();
  assert.equal(s.dataset.theme,"dark");
  assert.equal(JSON.parse(s.store.get(key)).density,"compact");
  s.api.reset();
  assert.equal(s.dataset.density,"comfortable");
  assert.equal(s.dataset.themeMode,"system");
});

test("handles corrupt or unavailable device storage and observes storage changes from another window", () => {
  const s = harness("{broken");
  assert.equal(s.dataset.dashboard,"summary");
  s.store.set(key,JSON.stringify({ mode:"light", dashboard:"chart", palette:"ocean" }));
  s.listeners.storage({key});
  assert.equal(s.dataset.dashboard,"chart");
  assert.equal(s.dataset.palette,"ocean");
  s.store.delete(key);
  s.listeners.storage({key:null});
  assert.equal(s.dataset.dashboard,"summary");
  s.localStorage.setItem = () => { throw new Error("Unavailable"); };
  assert.equal(s.api.set({ mode:"dark" }),false);
  assert.equal(s.dataset.theme,"dark");
});

test("native Android system theme updates the shell and Android receives the selected theme preference", () => {
  const s = harness(undefined,false);
  let pref;
  s.window.PocketAndroid = { systemDark:()=>true, setAppearance:v=>{pref=v;} };
  s.listeners["daymark-system-appearance"]();
  assert.equal(s.dataset.theme,"dark");
  assert.equal(pref,"system");
  s.api.set({mode:"light"});
  assert.equal(pref,"light");
  assert.equal(s.dataset.theme,"light");
});

test("custom and preset accents keep action, hover, link, chart and selected-state text readable", () => {
  const s = harness();
  const samples = Object.values(s.api.palettes);
  for (const red of ["00","33","66","99","cc","ff"]) {
    for (const green of ["00","33","66","99","cc","ff"]) {
      for (const blue of ["00","55","aa","ff"]) samples.push("#"+red+green+blue);
    }
  }
  for (const mode of ["light","dark"]) {
    for (const custom of samples) {
      s.api.set({ palette:"custom", custom, mode });
      const c = token => s.colors.get("--"+token);
      const background = mode === "dark" ? "#222c28" : "#fffefa";
      assert.ok(ratio(c("accent"),background)>=3,mode+" "+custom+" control boundary");
      assert.ok(ratio(c("on-accent"),c("accent"))>=4.5,mode+" "+custom+" action");
      assert.ok(ratio(c("on-accent"),c("accent-hover"))>=4.5,mode+" "+custom+" hover");
      assert.ok(ratio(c("accent-text"),background)>=4.5,mode+" "+custom+" accent text");
      assert.ok(ratio(c("accent-soft-ink"),c("accent-soft"))>=4.5,mode+" "+custom+" selection");
      assert.ok(ratio(c("chart-line"),c("inverse-bg"))>=3,mode+" "+custom+" chart");
    }
  }
});
