import fs from "node:fs";
import path from "node:path";
import { deltaE2000 } from "../../baseline/color.js";
import { ROOT_DIR } from "../config.js";
import { preparePalette } from "../scoring.js";

// Taste axes for the salesman mode: a deterministic value in [-1, 1] per variant
// per axis, from catalog attributes and the Brief palette. Definitions and every
// threshold live in data/taste-axes.json, each with its reason.

export const TASTE_AXES = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data", "taste-axes.json"), "utf8"));
export const BASE_AXES = ["light", "form", "warmth", "depth", "presence"];

/** The opacity class a variant counts as: the catalog's own value, else its category's usual one. */
export function opacityClass(variant) {
  const { catalogValues, categoryDefault } = TASTE_AXES.opacity;
  return catalogValues[variant.opacity] ?? categoryDefault[variant.category]?.class ?? null;
}

/**
 * Axis values for one variant. `palette` is preparePalette(brief.palette.value).
 * Returns null for a variant without a swatch colour: no colour, no defensible
 * warmth, depth or presence.
 */
export function axisValues(variant, palette) {
  if (!variant.lab) return null;
  const opacity = opacityClass(variant);
  const form = TASTE_AXES.form.category[variant.category];
  if (opacity === null || form === undefined) return null;

  const { warmPoleDeg, fullChroma } = TASTE_AXES.warmth;
  const { midL, halfRange: depthRange } = TASTE_AXES.depth;
  const { midDeltaE, halfRange: presenceRange } = TASTE_AXES.presence;
  const { L, a, b } = variant.lab;
  const chroma = Math.hypot(a, b);
  const hue = Math.atan2(b, a);
  const dE = palette.entries.reduce((sum, c) => sum + c.w * deltaE2000(c.lab, variant.lab), 0);

  return {
    light: TASTE_AXES.opacity.classes[opacity],
    form,
    warmth: round(clip(Math.cos(hue - (warmPoleDeg * Math.PI) / 180) * Math.min(1, chroma / fullChroma))),
    depth: round(clip((midL - L) / depthRange)),
    presence: round(clip((dE - midDeltaE) / presenceRange))
  };
}

/**
 * The axis table for a set of variants under one Brief: values per variant, the
 * active axes (the set varies enough on them to experiment) and the spread of each.
 */
export function buildAxisTable(variants, brief, { axes = BASE_AXES } = {}) {
  const palette = preparePalette(brief.palette.value);
  const values = new Map();
  for (const variant of variants) {
    const x = axisValues(variant, palette);
    if (x) values.set(variant.variantId, x);
  }

  const spread = {};
  for (const axis of axes) {
    const column = [...values.values()].map((x) => x[axis]);
    spread[axis] = round(sd(column));
  }
  const active = axes.filter((axis) => spread[axis] >= TASTE_AXES.activation.minSpread);
  return { values, axes, active, spread };
}

/** Did the person raise price? Price only becomes an axis then (and only if the catalog has prices). */
export function mentionsPrice(text) {
  const t = ` ${String(text || "").toLowerCase()} `;
  return TASTE_AXES.price.words.some((word) => new RegExp(`\\b${word.replace(/ /g, "\\s+")}\\b`).test(t));
}

export function vector(x, axes) {
  return axes.map((axis) => x[axis]);
}

function sd(values) {
  if (values.length === 0) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
}

function clip(value) {
  return Math.max(-1, Math.min(1, value));
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
