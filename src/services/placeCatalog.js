import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('../data/uzbekistan-places.json', import.meta.url), 'utf8'));

function aliasesFor(name, english) {
  const ascii = name.replace(/[‘’]/g, "'");
  return Object.freeze([...new Set([english, ...(ascii !== name ? [ascii] : [])])]);
}

const regionById = new Map();
const placeById = new Map();
const placesByRegion = new Map();
const allIds = new Set();

function registerId(id) {
  if (allIds.has(id)) throw new Error(`Duplicate place catalog ID: ${id}`);
  allIds.add(id);
}

export const regions = Object.freeze(data.regions.map(([id, name, english]) => {
  registerId(id);
  const region = Object.freeze({ id, name, aliases: aliasesFor(name, english) });
  regionById.set(id, region);
  placesByRegion.set(id, []);
  return Object.freeze({ id, name });
}));

for (const [id, name, english] of data.places) {
  registerId(id);
  // The first four digits of each table code identify its top-level geography.
  const regionId = `r${id.slice(1, 5)}`;
  const regionPlaces = placesByRegion.get(regionId);
  if (!regionPlaces) throw new Error(`Unknown region for place catalog ID: ${id}`);
  const place = Object.freeze({ id, name, regionId, aliases: aliasesFor(name, english) });
  placeById.set(id, place);
  regionPlaces.push(Object.freeze({ id, name, regionId }));
}

for (const places of placesByRegion.values()) Object.freeze(places);
const emptyPlaces = Object.freeze([]);

export function getRegion(id) {
  return regionById.get(id);
}

export function getPlaces(regionId) {
  return placesByRegion.get(regionId) ?? emptyPlaces;
}

export function getPlace(id) {
  return placeById.get(id);
}