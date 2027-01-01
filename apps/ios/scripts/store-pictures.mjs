// Puts the pictures of UITests/StoreUITests.swift on a calm background with a headline, in the sizes the App Store takes.
//
//   node apps/ios/scripts/store-pictures.mjs <folder with store-*.jpg> <iphone|ipad> [<where to write>] [<only this number>]
//
// Needs Playwright's Chromium and the font Inter. Writes JPEG files without transparency, and sheet.png: all of them as
// small as in the search results, to check that the headlines can be read there.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const [from, device, to = join(import.meta.dirname, "../AppStore/screenshots"), only] = process.argv.slice(2);
const sizes = {
  // Apple wants the medium ones, and shows the large ones on large iPhones.
  iphone: [
    { width: 1206, height: 2622, name: "iphone-medium" },
    { width: 1320, height: 2868, name: "iphone-large" },
  ],
  ipad: [{ width: 2752, height: 2064, name: "ipad-13" }],
};
if (!from || !sizes[device]) throw new Error("Usage: store-pictures.mjs <folder> <iphone|ipad> [<where to write>] [<only this number>]");

// The strongest three first: search results show no more. Short enough to be read there.
const pictures = [
  {
    shot: "store-1-today",
    name: "today",
    title: "Today’s revenue,<br>at a glance",
  },
  {
    shot: "store-2-journey",
    name: "journey",
    title: "See where each<br>sale came from",
  },
  { shot: "store-3-test", name: "test", title: "Know which<br>version won" },
  {
    shot: "store-4-revenue",
    name: "revenue",
    title: "Revenue and MRR,<br>day by day",
  },
  {
    shot: "store-5-profit",
    name: "profit",
    title: "What your ads<br>really earn",
  },
  {
    shot: "store-6-recording",
    name: "recording",
    title: "Watch where<br>visitors get stuck",
  },
  {
    shot: "store-7-visitors",
    name: "visitors",
    title: "Who’s on your<br>website right now",
  },
  {
    shot: "store-8-health",
    name: "health",
    title: "Hear about problems<br>before customers do",
  },
  {
    shot: "store-9-forms",
    name: "forms",
    title: "Ask your visitors,<br>read the answers",
  },
  {
    shot: "store-10-dark",
    name: "dark",
    title: "At home<br>in the dark",
    dark: true,
  },
];

const image = (file) => `data:image/jpeg;base64,${readFileSync(file).toString("base64")}`;

function page({ title, dark }, picture, size) {
  const phone = device === "iphone";
  // The lengths are those of the large iPhone and of the iPad. Everything shrinks together for a smaller one.
  const zoom = size.width / (phone ? 1320 : 2752);
  const [width, height] = [size.width / zoom, size.height / zoom];
  const head = phone ? 132 : 128;
  const shown = phone ? 1092 : 2260;
  const bezel = phone ? 20 : 26;
  const round = phone ? 150 : 64;
  return `<!doctype html><meta charset="utf-8"><style>
    * { margin: 0; box-sizing: border-box }
    html { zoom: ${zoom} }
    body { width: ${width}px; height: ${height}px; overflow: hidden; text-align: center; font-family: "Inter Display", Inter, sans-serif;
      background: ${dark ? "radial-gradient(120% 70% at 50% 0, #2b2159, #120e24 70%)" : "radial-gradient(120% 70% at 50% 0, #ffffff, #ece8ff 70%)"} }
    h1 { padding-top: ${phone ? 170 : 110}px; font-size: ${head}px; line-height: 1.08; letter-spacing: -.025em; font-weight: 700; color: ${dark ? "#fff" : "#1b1338"} }
    .device { display: inline-block; margin-top: ${phone ? 130 : 100}px; padding: ${bezel}px; border-radius: ${round + bezel}px; background: #15131c;
      box-shadow: 0 0 0 3px ${dark ? "#4a4268" : "#c9c2e6"}, 0 60px 140px ${dark ? "rgba(0,0,0,.6)" : "rgba(76,56,160,.28)"} }
    /* The iPad's pictures are turned already, and still say that they aren't. */
    img { display: block; image-orientation: none; width: ${shown}px; border-radius: ${round}px }
  </style><h1>${phone ? title : title.replace("<br>", " ")}</h1><div class="device"><img src="${picture}"></div>`;
}

mkdirSync(to, { recursive: true });
const files = readdirSync(from);
const browser = await chromium.launch();
const tab = await browser.newPage();
for (const size of sizes[device]) {
  await tab.setViewportSize({ width: size.width, height: size.height });
  const made = [];
  for (const [index, picture] of pictures.entries()) {
    if (only && Number(only) !== index + 1) continue;
    const file = files.find((f) => f.startsWith(`${picture.shot}.`));
    if (!file) throw new Error(`${picture.shot} isn't in ${from}`);
    await tab.setContent(page(picture, image(join(from, file)), size));
    await tab.evaluate(async () => {
      await document.fonts.ready;
      await document.images[0].decode();
    });
    const path = resolve(to, `${size.name}-${String(index + 1).padStart(2, "0")}-${picture.name}.jpg`);
    await tab.screenshot({ path, type: "jpeg", quality: 92 });
    made.push(path);
    console.log(path);
  }
  // On a phone, search results show a portrait picture about 110 points wide.
  const small = device === "iphone" ? 110 : 340;
  await tab.setViewportSize({
    width: Math.min(5, made.length) * (small + 8) + 8,
    height: 400,
  });
  await tab.setContent(
    `<body style="margin:8px;display:flex;flex-wrap:wrap;gap:8px">${made.map((f) => `<img src="${image(f)}" width="${small}" style="border-radius:12px">`).join("")}`,
  );
  await tab.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  writeFileSync(join(to, "..", `sheet-${size.name}.png`), await tab.screenshot({ fullPage: true }));
}
await browser.close();
