// The lean bond form. A person can record a bond with only a name, its units
// and what they paid. The coupon, maturity and frequency are terms that a later
// report or the card's pencil can fill. A bond belongs to a demat; the page that
// adds one passes that account id to the store.
//
// A standalone bond portfolio held outside a demat is an existing case only.
// Creating a new one is deferred with the folio case, so there is no save path
// here that invents a container.

import { bondLabelText } from "./bond-holding.js";
import { bondDateLabel } from "./bond-book.js";

export const BOND_FORM_FREQUENCIES = Object.freeze(
  ["Monthly", "Quarterly", "Half-yearly", "Yearly", "At maturity", "Other"]);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function validBondDay(value) {
  const text = String(value || "").trim();
  if (!DAY.test(text)) return false;
  const day = new Date(text + "T00:00:00Z");
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}

const numberOrNull = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  // A decimal comma is a rate; a grouped thousands separator is a quantity or
  // a rupee figure. The page hands money in paise, so commas here are grouping.
  const number = Number(/^\d{1,3}(,\d{2,3})+$/.test(text)
    ? text.replace(/,/g, "") : text.replace(",", "."));
  return Number.isFinite(number) ? number : null;
};

// A label keeps the terms it was given, and never invents the ones it was not.
// The card parses this label as a fallback only; the stored columns are the
// facts once a term is present.
export function bondFormLabel({ name = "", coupon = null, maturity = "" } = {}) {
  const clean = String(name || "").trim();
  const rate = numberOrNull(coupon);
  const day = String(maturity || "").slice(0, 10);
  if (rate !== null && rate > 0 && validBondDay(day)) {
    return bondLabelText(clean, rate, day);
  }
  if (rate !== null && rate > 0) return `${rate}% ${clean}`.trim();
  if (validBondDay(day)) return `${clean} ${bondDateLabel(day)}`.trim();
  return clean;
}

export function bondFrequencyValue(frequency = "", other = "") {
  const raw = String(frequency || "").trim();
  if (raw === "Other") return String(other || "").trim();
  return raw;
}

// The stored spellings are older than the binder's list. A value outside the
// list opens Other with the stored text, so choosing it again is a no-op.
export function bondFrequencyOption(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/month/i.test(text)) return "Monthly";
  if (/quarter/i.test(text)) return "Quarterly";
  if (/half|semi/i.test(text)) return "Half-yearly";
  if (/annual|year/i.test(text)) return "Yearly";
  if (/cumul|matur|bullet/i.test(text)) return "At maturity";
  return "Other";
}

// True only when a typed inline value differs from the fact that was there.
// A focus and blur with no typing must never rewrite provenance.
export function bondFactChanged({ kind = "text", value = null, original = "",
  selected = "" } = {}) {
  const before = String(original ?? "");
  if (kind === "money" || kind === "number" || kind === "percent") {
    const was = before === "" ? null : Number(before);
    return String(value ?? "") !== String(was ?? "");
  }
  if (kind === "frequency") {
    return String(selected || "") === "Other"
      ? String(value || "").trim() !== before.trim()
      : String(selected || "") !== bondFrequencyOption(before);
  }
  return String(value ?? "").trim() !== before.trim();
}

/**
 * Validate and normalise what the lean bond form carries.
 *
 * `cost` is paise, already parsed by the page. Required: name, units and what
 * was paid. A coupon or maturity, when given, comes with its Manual source and
 * today's date, so an edit never borrows a report's provenance.
 *
 * @param {object} input
 * @param {string} [today]
 * @returns {{errors: string[], holding: object, name: string}}
 */
export function bondFormPlan(input = {}, today = new Date().toISOString().slice(0, 10)) {
  const errors = [];
  const name = String(input.name || "").trim();
  if (!name) errors.push("Give the bond a name.");
  const units = numberOrNull(input.units);
  if (units === null || units <= 0) errors.push("Enter the units.");
  const cost = numberOrNull(input.cost);
  if (cost === null || cost <= 0) errors.push("Enter what you paid.");
  if (cost !== null && !Number.isInteger(cost)) errors.push("What you paid must be in paise.");
  const coupon = numberOrNull(input.coupon);
  if (coupon !== null && (coupon <= 0 || coupon > 100)) {
    errors.push("The coupon should be a percentage between 0 and 100.");
  }
  const maturity = String(input.maturity || "").trim().slice(0, 10);
  if (maturity && !validBondDay(maturity)) errors.push("Pick a real maturity date.");
  const buyDate = String(input.buyDate || "").trim().slice(0, 10);
  if (buyDate && !validBondDay(buyDate)) errors.push("Pick a real buy date.");
  if (maturity && buyDate && maturity <= buyDate) {
    errors.push("Maturity must be after the buy date.");
  }
  const frequency = bondFrequencyValue(input.frequency, input.frequencyOther);
  const holding = {
    label: bondFormLabel({ name, coupon, maturity }),
    category: "bond",
    quantity: units,
    cost_paise: cost,
    purchase_date: buyDate,
    security_id: String(input.isin || "").trim().toUpperCase(),
  };
  if (coupon !== null) {
    holding.coupon_pct = coupon;
    holding.coupon_source = "Manual";
    holding.coupon_as_of = today;
  }
  if (maturity) {
    holding.maturity = maturity;
    holding.maturity_source = "Manual";
    holding.maturity_as_of = today;
  }
  if (frequency) holding.frequency = frequency;
  return { errors, holding, name };
}

/**
 * The columns one inline pencil writes. The page validates the typed value;
 * this function decides the column and the provenance that must travel with it.
 *
 * @param {string} field a holding column
 * @param {*} value parsed value, or null to clear
 * @param {string} [today]
 * @returns {object|null}
 */
export function bondFactPatch(field, value, today = new Date().toISOString().slice(0, 10)) {
  const clear = value === null || value === undefined || value === "";
  switch (field) {
    case "label":
      return { label: String(value || "").trim() };
    case "security_id":
      return { security_id: String(value || "").trim().toUpperCase() };
    case "issuer":
      return { issuer: String(value || "").trim() };
    case "quantity":
      return { quantity: clear ? null : Number(value) };
    case "cost_paise":
      return { cost_paise: clear ? null : Math.round(Number(value)) };
    case "face_paise":
      return clear
        ? { face_paise: null, face_source: "", face_as_of: "" }
        : { face_paise: Math.round(Number(value)), face_source: "Manual",
          face_as_of: today };
    case "purchase_date":
      return { purchase_date: clear ? "" : String(value).slice(0, 10) };
    case "rating":
      return { rating: String(value || "").trim() };
    case "frequency":
      return { frequency: String(value || "").trim() };
    case "coupon_pct":
      return clear
        ? { coupon_pct: null, coupon_source: "cleared", coupon_as_of: today }
        : { coupon_pct: Number(value), coupon_source: "Manual", coupon_as_of: today };
    case "maturity":
      return clear
        ? { maturity: "", maturity_source: "cleared", maturity_as_of: today }
        : { maturity: String(value).slice(0, 10), maturity_source: "Manual",
          maturity_as_of: today };
    case "value_paise":
      return clear
        ? { value_paise: null, value_source: "", as_of: "" }
        : { value_paise: Math.round(Number(value)), value_source: "Manual", as_of: today };
    default:
      return null;
  }
}
