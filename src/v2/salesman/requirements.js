import { roomLabel, roomLayers } from "../guidelines.js";
import { NEEDS } from "../schemas/common.js";
import { TASTE_AXES, axisValues, mentionsPrice, opacityClass } from "./axes.js";
import { preparePalette } from "../scoring.js";

// Requirements are filters, never experiments. They come from the Brief (room type
// → allowed categories, needs at `high`, colours to avoid). The salesman picks one
// covering per window from the union of the room's layers, and every high need must
// be met by that covering on its own.

/** The requirements a Brief implies, each with where it came from (for the chips). */
export function requirementsFromBrief(brief) {
  const roomType = brief.roomType.value;
  const layers = roomLayers(roomType);
  const categories = [...new Set([...(layers?.visual || []), ...(layers?.functional || [])])].sort();

  const needs = {};
  for (const need of NEEDS) {
    const field = brief.needs[need];
    needs[need] = { level: field.value, source: field.source };
  }

  return {
    roomType: { value: roomType, label: roomLabel(roomType), source: brief.roomType.source },
    categories,
    needs,
    avoidColours: { value: [...brief.preferences.avoidColours.value], source: brief.preferences.avoidColours.source },
    price: { requested: mentionsPrice(brief.preferences.text.value) }
  };
}

/** Why a variant fails the requirements (empty = eligible). */
export function ineligibleReasons(variant, requirements) {
  const reasons = [];
  if (!requirements.categories.includes(variant.category)) reasons.push(`category ${variant.category} is not used in a ${requirements.roomType.label}`);
  if (!variant.lab) reasons.push("no swatch colour");
  const opacity = opacityClass(variant);
  const rules = TASTE_AXES.needs;

  if (requirements.needs.blackout?.level === "high" && !rules.blackout.allowedOpacity.includes(opacity)) {
    reasons.push(`blackout is required and ${opacity} does not darken the room`);
  }
  if (requirements.needs.privacy?.level === "high" && rules.privacy.excludedOpacity.includes(opacity)) {
    reasons.push(`privacy is required and ${opacity} does not give it`);
  }
  if (requirements.needs.moisture?.level === "high" && !rules.moisture.allowedCategories.includes(variant.category)) {
    reasons.push(`moisture resistance is required and ${variant.category} is not moisture-safe`);
  }
  if (requirements.avoidColours.value.includes(variant.colorFamily)) reasons.push(`${variant.colorFamily} is a colour to avoid`);
  return reasons;
}

/**
 * Filters the catalog to the eligible variants. Never relaxes a requirement: an
 * unmet or uncheckable one is a warning, and a pool too small to duel is a warning.
 */
export function filterEligible(catalog, requirements, brief) {
  const palette = preparePalette(brief.palette.value);
  const eligible = [];
  const removed = {};
  for (const variant of [...catalog.variants.values()].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    const reasons = ineligibleReasons(variant, requirements);
    if (reasons.length === 0 && !axisValues(variant, palette)) reasons.push("no axis values (unknown category or opacity)");
    if (reasons.length === 0) eligible.push(variant);
    for (const reason of reasons) removed[reasonKey(reason)] = (removed[reasonKey(reason)] || 0) + 1;
  }

  const warnings = [];
  if (requirements.needs.safety?.level === "high") {
    warnings.push({ code: "safety-unverifiable", message: `Child safety is marked high, but the catalog has no lift or cord data, so no covering was filtered for it. Check cordless options before buying.` });
  }
  if (requirements.price.requested) {
    warnings.push({ code: "price-unavailable", message: "You mentioned price, but the catalog has no prices, so price is not one of the things I can compare." });
  }
  const products = new Set(eligible.map((v) => v.productId));
  if (products.size < 2) {
    warnings.push({ code: "requirements-too-strict", message: `Only ${eligible.length} covering(s) from ${products.size} product(s) meet the requirements; there is nothing to compare. Edit a requirement to widen the choice.` });
  }
  return { eligible, removed, warnings };
}

function reasonKey(reason) {
  if (reason.startsWith("category")) return "category";
  if (reason.startsWith("blackout")) return "needs.blackout";
  if (reason.startsWith("privacy")) return "needs.privacy";
  if (reason.startsWith("moisture")) return "needs.moisture";
  if (reason.endsWith("colour to avoid")) return "avoidColours";
  if (reason === "no swatch colour") return "noSwatch";
  return "noAxisValues";
}
