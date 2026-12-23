// Writes OpenRev/World.json: the land of the dashboard's map (Natural Earth, public domain) in the Equal Earth
// projection, as rings of x, y, x, y… in thousandths. Run it only to change the map: node apps/ios/scripts/world-map.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { geoEqualEarthRaw } from "d3-geo";
import { feature } from "topojson-client";

const atlas = JSON.parse(readFileSync(createRequire(import.meta.url).resolve("world-atlas/land-110m.json"), "utf8"));
const rings = [];
for (const { geometry } of feature(atlas, atlas.objects.land).features) {
  for (const polygon of geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates) {
    // Without Antarctica, where nobody browses.
    if (polygon[0].every(([, latitude]) => latitude < -58)) continue;
    for (const ring of polygon) {
      rings.push(ring.flatMap(([longitude, latitude]) => geoEqualEarthRaw((longitude * Math.PI) / 180, (latitude * Math.PI) / 180).map((v) => Math.round(v * 1000))));
    }
  }
}
writeFileSync(new URL("../OpenRev/World.json", import.meta.url), JSON.stringify(rings) + "\n");
console.log(`${rings.length} rings`);
