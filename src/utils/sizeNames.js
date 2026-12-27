// One spelling per size and colour, as category.js has one per category. They're
// typed by hand, so "xl " was saved next to "XL", and the shop's filter, the CSV
// import and the size guide took them for two different sizes.

const spaced = (value) => String(value ?? '').trim().replace(/\s+/g, ' ');

/** Whether two sizes, or two colours, are the same one: "xl " is "XL". */
export const sameName = (a, b) => spaced(a).toLowerCase() === spaced(b).toLowerCase();

// XS, M, XXL and 2XL, also as a part of a name: "S/M", "XL Tall".
const LETTER_SIZE = /(?<=^|[\s/-])(\d?x+[sml]|[sml])(?=$|[\s/-])/gi;

/** A size as it's saved: letter sizes in capitals, and words with a capital first ("One size"). Null for an empty one. */
export const tidySize = (value) => spaced(value)
  .replace(LETTER_SIZE, (letters) => letters.toUpperCase())
  .replace(/^\p{Ll}(?=\p{L}{2})/u, (first) => first.toUpperCase()) || null;

/** A colour as it's saved: each word with a capital first ("Jet Black"). Null for an empty one. */
export const tidyColor = (value) => spaced(value)
  .replace(/(?<=^|[\s/&-])\p{Ll}/gu, (first) => first.toUpperCase()) || null;

/**
 * One of a product's variants, with its size and colour as they're saved. If
 * another one has the same names, only spelled differently, both stay as they
 * were typed: under one name, the shop would sell just the first of them.
 */
export function tidyVariant(variant, all) {
  const twin = all.some((other) => other !== variant
    && sameName(other.size, variant.size) && sameName(other.color, variant.color));
  return twin
    ? { ...variant, size: variant.size || null, color: variant.color || null }
    : { ...variant, size: tidySize(variant.size), color: tidyColor(variant.color) };
}

// Each name once, in the spelling that comes first.
function once(names) {
  const kept = new Map();
  for (const name of names) {
    if (name && !kept.has(name.toLowerCase())) kept.set(name.toLowerCase(), name);
  }
  return [...kept.values()];
}

// Where a letter size comes: XXS, XS, S, M, L, XL, 2XL. Infinity for the others.
function letterRank(size) {
  const [, times, xs, letter] = /^(\d)?(X*)([SML])(?![\p{L}\d])/u.exec(size) ?? [];
  if (!letter) return Infinity;
  const steps = Number(times ?? xs.length);
  return { S: -steps, M: 1, L: 2 + steps }[letter];
}

/** These sizes for a customer to choose from: letter sizes from small to large, then numbers, then the others. */
export const listSizes = (sizes) => once(sizes.map(tidySize)).sort((a, b) => {
  const [rankA, rankB] = [letterRank(a), letterRank(b)];
  return rankA === rankB ? a.localeCompare(b, 'en', { numeric: true }) : rankA - rankB;
});

/** These colours for a customer to choose from, by name. */
export const listColors = (colors) => once(colors.map(tidyColor)).sort((a, b) => a.localeCompare(b, 'en'));
