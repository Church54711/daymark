// A classic head script applies the saved design before stylesheets paint. The
// appearance dialog uses this same controller, so startup and live preview agree.
(function () {
  "use strict";
  const key = "daymark.appearance.v1";
  const palettes = Object.freeze({ forest: "#28563f", berry: "#974566", ocean: "#286b84", amber: "#a86a1e" });
  const defaults = Object.freeze({
    mode: "system", palette: "forest", custom: "#806196", density: "comfortable",
    textSize: "normal", dashboard: "summary", art: "show"
  });
  const allowed = {
    mode: ["system", "light", "dark"], palette: [...Object.keys(palettes), "custom"],
    density: ["comfortable", "compact"], textSize: ["normal", "large", "larger"],
    dashboard: ["summary", "chart"], art: ["show", "hide"]
  };
  function normalize(value) {
    const clean = { ...defaults };
    if (!value || typeof value !== "object") return clean;
    for (const name of Object.keys(allowed)) {
      if (allowed[name].includes(value[name])) clean[name] = value[name];
    }
    if (typeof value.custom === "string" && /^#[a-fA-F0-9]{6}$/.test(value.custom)) clean.custom = value.custom.toLowerCase();
    return clean;
  }
  function unpack(value) {
    return [1,3,5].map(i => parseInt(value.slice(i, i+2), 16));
  }
  function mix(a, b, fraction) {
    const base = unpack(a), target = unpack(b);
    return "#" + base.map((v,i) => Math.round(v + (target[i] - v) * fraction).toString(16).padStart(2,"0")).join("");
  }
  function luminance(color) {
    const [r,g,b] = unpack(color).map(n => {
      const v = n / 255;
      return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    });
    return .2126*r + .7152*g + .0722*b;
  }
  function contrast(a, b) {
    const values = [luminance(a), luminance(b)];
    return (Math.max(...values)+.05)/(Math.min(...values)+.05);
  }
  function against(source, background, toward, minimum) {
    let current = source;
    for (let step = 1; contrast(current, background) < minimum && step <= 100; step++) {
      current = mix(source, toward, step / 100);
    }
    return current;
  }
  function colors(prefs, theme) {
    const raw = palettes[prefs.palette] || prefs.custom;
    const dark = theme === "dark";
    const panel = dark ? "#222c28" : "#fffefa";
    const toward = dark ? "#ffffff" : "#000000";
    // Enforce contrast after rounding to the exact 8-bit sRGB colors CSS uses.
    const action = against(raw, panel, toward, 3.3);
    const onAction = contrast(action,"#ffffff") >= contrast(action,"#000000") ? "#ffffff" : "#000000";
    const hover = mix(action, onAction === "#ffffff" ? "#000000" : "#ffffff", .16);
    const soft = mix(panel, raw, dark ? .28 : .135);
    const inverse = prefs.palette === "forest" ? "#1c4839" : mix(raw,"#10221d",.72);
    return {
      "--accent": action, "--on-accent": onAction, "--accent-hover": hover,
      "--accent-text": against(raw, dark ? "#303b36" : "#e6ebe2", toward, 4.7),
      "--accent-soft": soft, "--accent-soft-ink": against(raw,soft,toward,5),
      "--focus": against(raw, panel, toward,4.5), "--inverse-bg": inverse,
      "--chart-line": mix(raw, "#f0ffd0", .83)
    };
  }
  function read() {
    try { return normalize(JSON.parse(localStorage.getItem(key))); }
    catch { return { ...defaults }; }
  }
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let prefs = read();
  function systemIsDark() {
    try {
      if (typeof window.PocketAndroid?.systemDark === "function") return !!window.PocketAndroid.systemDark();
    } catch { /* A desktop or older shell can use the media query. */ }
    return media.matches;
  }
  function apply() {
    const theme = prefs.mode === "system" ? systemIsDark() ? "dark" : "light" : prefs.mode;
    const html = document.documentElement;
    Object.assign(html.dataset, {
      theme, themeMode:prefs.mode, palette:prefs.palette, density:prefs.density,
      textSize:prefs.textSize, dashboard:prefs.dashboard, art:prefs.art
    });
    for (const [token,value] of Object.entries(colors(prefs, theme))) html.style.setProperty(token,value);
    html.style.colorScheme = theme;
    try { window.PocketAndroid?.setAppearance?.(prefs.mode); } catch { /* WebView can still apply the CSS theme. */ }
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#19211e" : "#fbfaf7");
    document.querySelector('meta[name="color-scheme"]')?.setAttribute("content",theme);
    window.dispatchEvent(new CustomEvent("daymark-appearance", { detail: { ...prefs, theme } }));
  }
  function set(next) {
    prefs = normalize({ ...prefs, ...next });
    apply();
    try { localStorage.setItem(key, JSON.stringify(prefs)); return true; }
    catch { return false; }
  }
  window.DaymarkAppearance = Object.freeze({
    get: () => ({ ...prefs }), set, reset: () => set(defaults), defaults, palettes
  });
  apply();
  const onSystem = () => { if (prefs.mode === "system") apply(); };
  if (media.addEventListener) media.addEventListener("change",onSystem);
  else media.addListener(onSystem);
  window.addEventListener("daymark-system-appearance",onSystem);
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) { prefs = read(); apply(); }
  });
})();
