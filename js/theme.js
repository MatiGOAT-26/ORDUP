import { toMin } from "./time.js";
import { GOOGLE_FONTS } from "./google-fonts.js";

export { GOOGLE_FONTS };

export const DEFAULT_APPEARANCE = {
  color: "#6246EA",
  mode: "light",
  font: "Arial",
};

const FONT_SET = new Set(GOOGLE_FONTS);

export function appearanceOf(user) {
  const look = user?.appearance || {};
  const color = /^#[0-9a-fA-F]{6}$/.test(look.color || "") ? look.color.toLowerCase() : DEFAULT_APPEARANCE.color.toLowerCase();
  const mode = look.mode === "dark" || look.mode === "auto" ? look.mode : "light";
  const font = look.font === "Arial" || FONT_SET.has(look.font) ? look.font : "Arial";
  return { color, mode, font };
}

export function isDarkNow(user, nowMin) {
  const { mode } = appearanceOf(user);
  if (mode === "dark") return true;
  if (mode === "light") return false;
  const bed = toMin(user?.routine?.bed || "22:00");
  const wake = toMin(user?.routine?.wake || "07:00");
  if (bed > wake) return nowMin >= bed || nowMin < wake;
  if (bed < wake) return nowMin >= bed && nowMin < wake;
  return nowMin >= 21 * 60 || nowMin < 7 * 60;
}

export function applyAppearance(user, nowMin, override = {}) {
  const look = { ...appearanceOf(user), ...override };
  const dark = isDarkNow({ ...user, appearance: { ...appearanceOf(user), mode: look.mode } }, nowMin);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  const colors = themePalette(look.color, dark);
  for (const [name, value] of Object.entries(colors)) {
    root.style.setProperty(name, value);
  }
  const stack = `"${look.font}", "Avenir Next", "Segoe UI", sans-serif`;
  root.style.setProperty("--font", stack);
  root.style.fontFamily = stack;
  loadGoogleFont(look.font);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", colors["--bg"]);
  return { ...look, dark };
}

export function fillFontList(container, query, current) {
  const needle = String(query || "").trim().toLowerCase();
  const names = needle ? GOOGLE_FONTS.filter((name) => name.toLowerCase().includes(needle)) : GOOGLE_FONTS;
  const selected = names.includes(current) ? current : container.dataset.selected && names.includes(container.dataset.selected) ? container.dataset.selected : "";
  container.dataset.selected = selected;
  const fragment = document.createDocumentFragment();
  for (const name of names) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `font-choice${name === selected ? " on" : ""}`;
    button.dataset.font = name;
    button.textContent = name;
    button.style.fontFamily = `"${name}", sans-serif`;
    fragment.append(button);
  }
  container.replaceChildren(fragment);
  watchFontSamples(container);
  if (names.length <= 24) names.forEach(loadPreviewFont);
}

function watchFontSamples(container) {
  container._fontWatch?.disconnect();
  const watch = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const name = entry.target.dataset.font;
      if (name) loadPreviewFont(name);
      watch.unobserve(entry.target);
    }
  }, { root: container, rootMargin: "160px" });
  container._fontWatch = watch;
  for (const button of container.querySelectorAll("[data-font]")) watch.observe(button);
}

function loadPreviewFont(name) {
  if (!name || !FONT_SET.has(name)) return;
  const id = `ordup-sample-${sampleId(name)}`;
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  const family = encodeURIComponent(name).replace(/%20/g, "+");
  const text = encodeURIComponent(name);
  link.href = `https://fonts.googleapis.com/css2?family=${family}&text=${text}&display=swap`;
  document.head.appendChild(link);
}

function sampleId(name) {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) hash = (hash * 33 + name.charCodeAt(index)) >>> 0;
  return hash.toString(36);
}

function loadGoogleFont(name) {
  const id = "ordup-user-font";
  if (!name || !FONT_SET.has(name)) {
    document.getElementById(id)?.remove();
    return;
  }
  let link = document.getElementById(id);
  if (!link) {
    link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    document.head.appendChild(link);
  }
  const family = encodeURIComponent(name).replace(/%20/g, "+");
  const href = `https://fonts.googleapis.com/css2?family=${family}&display=swap`;
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}

export function themePalette(hex, dark) {
  const chosen = hexToRgb(hex);
  const black = [12, 12, 16];
  const white = [255, 255, 255];
  const bg = dark ? mix(chosen, [8, 8, 12], 0.88) : mix(chosen, white, 0.86);
  const card = dark ? mix(chosen, [18, 18, 24], 0.8) : white;
  let soft = dark ? mix(chosen, card, 0.55) : mix(chosen, white, 0.9);
  const line = dark ? mix(chosen, card, 0.4) : mix(chosen, white, 0.76);
  let ink = dark ? mix(chosen, white, 0.92) : mix(chosen, [16, 14, 24], 0.8);
  ink = untilContrast(ink, [bg, card], 7);
  let muted = dark ? mix(chosen, [186, 186, 198], 0.75) : mix(chosen, [64, 58, 82], 0.45);
  muted = untilContrast(muted, [bg, card], 4.5);
  let primary = chosen.slice();
  const onPrimary = pickInk(primary);
  primary = awayFrom(primary, onPrimary, 4.5);
  let deep = mix(primary, dark ? white : black, dark ? 0.35 : 0.32);
  deep = untilContrast(deep, [card, bg], 4.5);
  soft = groundFor(deep, soft, 4.5);
  let press = mix(primary, relLuminance(onPrimary) > 0.5 ? black : white, 0.2);
  press = awayFrom(press, onPrimary, 4.5);
  const onInk = pickInk(ink);
  const shadow = dark ? "0 14px 40px rgba(0, 0, 0, 0.4)" : `0 14px 40px rgba(${primary.join(", ")}, 0.14)`;
  let danger = dark ? [255, 154, 154] : [156, 36, 36];
  danger = untilContrast(danger, [card, bg], 4.5);
  let good = dark ? [126, 214, 194] : [12, 108, 92];
  good = untilContrast(good, [card, bg], 4.5);
  let warn = dark ? [244, 204, 112] : [122, 78, 8];
  warn = untilContrast(warn, [card, bg], 4.5);
  return {
    "--bg": toHex(bg),
    "--ink": toHex(ink),
    "--muted": toHex(muted),
    "--line": toHex(line),
    "--card": toHex(card),
    "--primary": toHex(primary),
    "--primary-deep": toHex(deep),
    "--primary-press": toHex(press),
    "--on-primary": toHex(onPrimary),
    "--on-ink": toHex(onInk),
    "--soft": toHex(soft),
    "--shadow": shadow,
    "--good": toHex(good),
    "--warn": toHex(warn),
    "--danger": toHex(danger),
    "--on-danger": toHex(pickInk(danger)),
  };
}

function untilContrast(color, grounds, min) {
  let current = color.slice();
  for (let round = 0; round < 8; round += 1) {
    let done = true;
    for (const ground of grounds) {
      if (contrast(current, ground) >= min) continue;
      current = towardContrast(current, ground, min);
      done = false;
    }
    if (done) break;
  }
  return current;
}

function towardContrast(color, against, min) {
  let current = color.slice();
  const to = relLuminance(against) > 0.45 ? [10, 10, 14] : [255, 255, 255];
  for (let step = 0; step < 16 && contrast(current, against) < min; step += 1) {
    current = mix(current, to, 0.18);
  }
  return current;
}

function groundFor(text, fill, min) {
  let current = fill.slice();
  for (let step = 0; step < 20 && contrast(text, current) < min; step += 1) {
    const darker = mix(current, [8, 8, 12], 0.22);
    const lighter = mix(current, [255, 255, 255], 0.22);
    current = contrast(text, darker) >= contrast(text, lighter) ? darker : lighter;
  }
  return current;
}

function awayFrom(color, other, min) {
  let current = color.slice();
  const to = relLuminance(other) > 0.5 ? [8, 8, 12] : [255, 255, 255];
  for (let step = 0; step < 16 && contrast(current, other) < min; step += 1) {
    current = mix(current, to, 0.18);
  }
  return current;
}

function pickInk(bg) {
  const white = [255, 255, 255];
  const black = [16, 16, 20];
  return contrast(bg, white) >= contrast(bg, black) ? white : black;
}

function relLuminance(rgb) {
  const channels = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const left = relLuminance(a);
  const right = relLuminance(b);
  const [high, low] = left > right ? [left, right] : [right, left];
  return (high + 0.05) / (low + 0.05);
}

function hexToRgb(hex) {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((start) => Number.parseInt(value.slice(start, start + 2), 16));
}

function mix(from, to, amount) {
  return from.map((channel, index) => Math.round(channel + (to[index] - channel) * amount));
}

function toHex(rgb) {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}
