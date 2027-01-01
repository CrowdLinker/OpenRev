// Writes OpenRev/World.json: the countries of the dashboard's map (Natural Earth, public domain) in the Equal Earth
// projection. For each country's code, its rings of x, y, x, y… in thousandths; "" has the land without a code.
// Run it only to change the map: node apps/ios/scripts/world-map.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { geoEqualEarth, geoPath } from "d3-geo";
import { feature } from "topojson-client";

const atlas = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("world-atlas/countries-110m.json"), "utf8"));
// The atlas numbers countries; the dashboard has the list of their codes.
const list = readFileSync(new URL("../../../src/dashboard/components/WorldMap.tsx", import.meta.url), "utf8").match(/const ISO = "([^"]+)"/)[1];
const codes = new Map(list.split(",").map((entry) => [entry.slice(0, 3), entry.slice(3)]));

const countries = {};
let rings;
const pen = {
  // geoPath cuts shapes at the date line, which would otherwise be drawn right across the map.
  moveTo: (x, y) => rings.push([x, -y]),
  lineTo: (x, y) => rings.at(-1).push(x, -y),
  closePath() {},
  beginPath() {},
  arc() {},
};
const draw = geoPath(geoEqualEarth().scale(1000).translate([0, 0]).precision(0), pen);
for (const country of feature(atlas, atlas.objects.countries).features) {
  // Nobody browses there.
  if (country.properties.name === "Antarctica") continue;
  rings = [];
  draw(country);
  (countries[codes.get(String(country.id ?? "").padStart(3, "0")) ?? ""] ??= []).push(...rings.map((ring) => ring.map(Math.round)));
}
writeFileSync(new URL("../OpenRev/World.json", import.meta.url), JSON.stringify(countries) + "\n");
console.log(`${Object.keys(countries).length} countries`);
