// Writes OpenRev/World.json: the land of the dashboard's map (Natural Earth, public domain) in the Equal Earth
// projection, as rings of x, y, x, y… in thousandths. Run it only to change the map: node apps/ios/scripts/world-map.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { geoEqualEarth, geoPath } from "d3-geo";
import { feature } from "topojson-client";

const atlas = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("world-atlas/land-110m.json"), "utf8"));
const land = feature(atlas, atlas.objects.land);
// Without Antarctica, where nobody browses.
for (const { geometry } of land.features) geometry.coordinates = geometry.coordinates.filter(([outer]) => outer.some(([, latitude]) => latitude > -58));

// geoPath cuts shapes at the date line, which would otherwise be drawn right across the map.
const rings = [];
const pen = {
  moveTo: (x, y) => rings.push([x, -y]),
  lineTo: (x, y) => rings.at(-1).push(x, -y),
  closePath() {},
};
geoPath(geoEqualEarth().scale(1000).translate([0, 0]).precision(0), { ...pen, beginPath() {}, arc() {} })(land);
for (const ring of rings) ring.forEach((value, i) => (ring[i] = Math.round(value)));
writeFileSync(new URL("../OpenRev/World.json", import.meta.url), JSON.stringify(rings) + "\n");
console.log(`${rings.length} rings`);
