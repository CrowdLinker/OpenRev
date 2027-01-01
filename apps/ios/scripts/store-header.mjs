// Makes the one picture for the App Store's "Header and Search Results", from the pictures of UITests/StoreUITests.swift.
//
//   node apps/ios/scripts/store-header.mjs <folder with the large iPhone's store-*.jpg> [<file to write>]
//
// The App Store crops it: wide for the header, 3:2 for the search results. So what matters, today's revenue and its curve,
// stands in Apple's safe area (1402 × 962 at 1921, 660), and around it are only more of the app's cards.
// No words: the App Store writes the app's name next to it, and prices and other companies' logos aren't allowed in it.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const [from, to = join(import.meta.dirname, "../AppStore/header.png")] = process.argv.slice(2);
if (!from) throw new Error("Usage: store-header.mjs <folder> [<file to write>]");

const [width, height] = [5244, 2950];
const [cardWidth, left] = [1224, 48];
/** A card of a screen: from which picture, its top and bottom there, how large, and where its left top corner goes. */
const cards = [
  { shot: "store-4-revenue", top: 350, bottom: 1818, scale: 0.98, x: 560, y: 560 },
  { shot: "store-3-test", top: 914, bottom: 1657, scale: 0.98, x: 3484, y: 500 },
  { shot: "store-3-test", top: 1709, bottom: 2458, scale: 0.98, x: 3484, y: 1300 },
  { shot: "store-5-profit", top: 457, bottom: 1172, scale: 0.98, x: 560, y: 2070, far: true },
  { shot: "store-7-visitors", top: 650, bottom: 1225, scale: 0.98, x: (width - cardWidth * 0.98) / 2, y: 2070, far: true },
  { shot: "store-3-test", top: 362, bottom: 862, scale: 0.98, x: 3484, y: 2106, far: true },
  { shot: "store-1-today", top: 350, bottom: 1505, scale: 1.1, x: (width - cardWidth * 1.1) / 2, y: 655, front: true },
];
const shot = (name) => `data:image/jpeg;base64,${readFileSync(join(from, `${name}.jpg`)).toString("base64")}`;
const html = `<!doctype html><meta charset="utf-8"><style>
  * { margin: 0 }
  body { width: ${width}px; height: ${height}px; overflow: hidden; position: relative;
    background: radial-gradient(65% 85% at 50% 40%, #ffffff, #dcd5ff 60%, #c3b8fb) }
  div { position: absolute; width: ${cardWidth}px; transform-origin: 0 0; border-radius: 72px; overflow: hidden; background-size: 1320px auto; background-color: #fff;
    box-shadow: 0 30px 90px rgba(50, 30, 140, .16) }
  div:not(.front)::after { content: ""; position: absolute; inset: 0; background: rgba(226, 220, 255, .5) }
  .far { opacity: .6 }
  .front { box-shadow: 0 60px 180px rgba(40, 20, 130, .38) }
</style>${cards
  .map(
    (c) =>
      `<div class="${c.front ? "front" : c.far ? "far" : ""}" style="left:${c.x}px;top:${c.y}px;transform:scale(${c.scale});height:${c.bottom - c.top}px;background-image:url(${shot(c.shot)});background-position:${-left}px ${-c.top}px"></div>`,
  )
  .join("")}`;
const browser = await chromium.launch();
const tab = await browser.newPage({ viewport: { width, height } });
await tab.setContent(html);
writeFileSync(to, await tab.screenshot({ type: "png" }));
await browser.close();
console.log(to);
