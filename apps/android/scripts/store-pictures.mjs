// Makes Google Play's pictures of the screens that StoreTest drew (screenshots/jvm/store-*.png):
//
//   DEMO_GOOD_DAY=1 ./gradlew :app:recordRoborazziDebug --tests '*StoreTest*'
//   node scripts/store-pictures.mjs [<only this number>]
//
// Phones get a calm background and a headline, without a picture of a device. Tablets get the screen as it is: that's what Google
// asks for there. The feature graphic is made here as well. Needs Playwright's Chromium and the font Inter.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const app = join(import.meta.dirname, "..");
const shots = join(app, "screenshots/jvm");
const to = join(app, "PlayStore/screenshots");
const demo = join(app, "kit/src/main/resources/openrev-player-demo/demo-lumen");
const only = Number(process.argv[2]) || null;

// The strongest first: search results show no more than three. The same words as in the App Store.
const pictures = [
  ["1-today", "1-today", "Today’s revenue,<br>at a glance"],
  ["2-journey", "2-journey", "See where each<br>sale came from"],
  ["3-test", "3-test", "Know which<br>version won"],
  ["4-recording", "4-recording", "Watch where<br>visitors get stuck"],
  ["5-revenue", "5-revenue", "Revenue and MRR,<br>day by day"],
  ["6-profit", "6-profit", "What your ads<br>really earn"],
  ["7-visitors", "7-visitors", "Who’s on your<br>website right now"],
  ["8-health", "8-health", "Hear about problems<br>before customers do"],
];
/** Every screen that has no player in it. */
const tablets = ["1-today", "2-journey", "3-test", "5-revenue", "6-profit", "7-visitors", "8-health"];

const PHONE = { width: 1350, height: 2400 };
const picture = (data, type = "png") => `data:image/${type};base64,${data.toString("base64")}`;
const FONT = `font-family: 'Inter Display', Inter, sans-serif; letter-spacing: -.025em; font-weight: 700; color: #1b1338`;
const BACKGROUND = "radial-gradient(120% 70% at 50% 0, #ffffff, #ece8ff 70%)";

const browser = await chromium.launch();

/** The player with the demo's recording in it, after some seconds, as large as its place in the app. */
async function player(recording, seconds, [, , width, height]) {
  const scale = 3;
  const context = await browser.newContext({ viewport: { width: Math.round(width / scale), height: Math.round(height / scale) }, deviceScaleFactor: scale, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const { data } = JSON.parse(readFileSync(join(demo, `recordings/${recording}.json`), "utf8"));
  await page.exposeFunction("openrevSaid", (text) => {
    const message = JSON.parse(text);
    if (message.type === "ready") return page.evaluate((what) => openrevPlayer.open(what), { kind: "recording", data, currency: "USD", theme: "light", address: "https://openrev.example" });
    if (message.type === "file") return page.evaluate(([name, bytes]) => openrevPlayer.file(name, bytes), [message.name, readFileSync(join(demo, `recordings/${recording}-${message.name}.gz`)).toString("base64")]);
  });
  await page.addInitScript(() => (window.openrevApp = { postMessage: (text) => openrevSaid(text) }));
  await page.goto(`file://${join(app, "app/src/main/assets/openrev-player.html")}`);
  await page.waitForTimeout(seconds * 1000);
  const shot = await page.screenshot();
  await context.close();
  return shot;
}

async function draw({ width, height }, html) {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.setContent(`<!doctype html><meta charset="utf-8"><style>* { margin: 0; box-sizing: border-box } body { width: ${width}px; height: ${height}px; overflow: hidden }</style>${html}`);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((image) => image.decode()));
  });
  // Google takes pictures without transparency only, which a JPEG never has.
  const made = await page.screenshot({ type: "jpeg", quality: 92 });
  await page.close();
  return made;
}

mkdirSync(to, { recursive: true });
const save = (name, data) => {
  writeFileSync(join(to, name), data);
  console.log(name, `${Math.round(data.length / 1024)} KB`);
};

for (const [index, [shot, name, title]] of pictures.entries()) {
  if (only && only !== index + 1) continue;
  const screen = readFileSync(join(shots, `store-phone-${shot}.png`));
  const scale = 1050 / screen.readUInt32BE(16);
  let inside = "";
  if (shot === "4-recording") {
    const frame = JSON.parse(readFileSync(join(shots, "store-phone-4-recording.json"), "utf8"));
    const [x, y, width, height] = frame.map((length) => length * scale);
    inside = `<img src="${picture(await player("demo-recording-3", 14, frame))}" style="position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px">`;
  }
  save(
    `phone-${name}.jpg`,
    await draw(
      PHONE,
      `<body style="background:${BACKGROUND};text-align:center"><h1 style="${FONT};font-size:106px;line-height:1.08;padding-top:112px;height:426px">${title}</h1>
      <div style="display:inline-block;position:relative;width:1050px;border-radius:72px;overflow:hidden;box-shadow:0 0 0 3px #d9d3f2"><img src="${picture(screen)}" style="display:block;width:1050px">${inside}</div>`,
    ),
  );
}
if (!only) {
  for (const name of tablets) {
    const screen = picture(readFileSync(join(shots, `store-tablet-${name}.png`)));
    save(`tablet-${name}.jpg`, await draw({ width: 2560, height: 1440 }, `<img src="${screen}" style="display:block;width:2560px">`));
  }
  const today = picture(readFileSync(join(shots, "store-phone-1-today.png")));
  const test = picture(readFileSync(join(shots, "store-phone-3-test.png")));
  // Without the icon, a name or a device, and with what matters in the middle: Google shows its own icon beside it, and cuts the edges.
  save(
    "feature-1024x500.jpg",
    await draw(
      { width: 1024, height: 500 },
      `<body style="background:${BACKGROUND};position:relative"><h1 style="${FONT};position:absolute;left:104px;top:182px;font-size:62px;line-height:1.1">See what makes<br>you money</h1>
      <img src="${test}" style="position:absolute;left:790px;top:130px;width:236px;border-radius:20px;box-shadow:0 0 0 2px #d9d3f2">
      <img src="${today}" style="position:absolute;left:616px;top:52px;width:262px;border-radius:22px;box-shadow:0 0 0 2px #d9d3f2,0 20px 50px rgba(76,56,160,.25)">`,
    ),
  );
}
await browser.close();
