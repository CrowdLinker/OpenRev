// Drives the app of create.sh, installed on a simulator or emulator, and checks what OpenRev recorded.
//
//   node drive.mjs android <folder for screenshots>
//   node drive.mjs ios <folder for screenshots> <simulator id>
//
// OPENREV_E2E_URL is the address of scripts/sdk-e2e.mjs, already running. The app asks this script what to do next, at
// port 3998: that isn't OpenRev's address, so it also works while the app's connection to OpenRev is cut.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { placeOf } from "../tests.js";

const [platform, shots, device] = process.argv.slice(2);
const base = process.env.OPENREV_E2E_URL ?? "http://localhost:3999";
const APP = "com.example.openrev.sample";
const VISITOR = `web-${platform}-${Date.now()}`;
const USER = `usr-${platform}`;
mkdirSync(shots, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (...cmd) => execFileSync(cmd[0], cmd.slice(1), { stdio: ["ignore", "pipe", "inherit"], timeout: 120_000 });

/**
 * A simulator says an app is installed seconds before its home screen knows it, and refuses links to the app until then
 * (error 115). A refused link never reaches the app, so trying again doesn't open it twice. Other errors are real.
 */
async function openOnSimulator(url) {
  for (let tries = 1; ; tries++) {
    const { status, stderr } = spawnSync("xcrun", ["simctl", "openurl", device, url], { encoding: "utf8", timeout: 120_000 });
    if (status === 0) return;
    if (tries === 10 || !/code=115\b/.test(stderr)) throw new Error(`the simulator didn't open the link: ${stderr}`);
    await sleep(2000);
  }
}

const phone =
  platform === "ios"
    ? {
        open: openOnSimulator,
        launch: () => run("xcrun", "simctl", "launch", device, APP),
        leave: () => run("xcrun", "simctl", "launch", device, "com.apple.Preferences"),
        kill: () => run("xcrun", "simctl", "terminate", device, APP),
        shot: (name) => run("xcrun", "simctl", "io", device, "screenshot", join(shots, `${name}.png`)),
      }
    : {
        // adb hands the command to the device's shell, which needs its own quotes.
        open: (url) => run("adb", "shell", `am start -W -a android.intent.action.VIEW -d '${url}' ${APP}`),
        launch: () => run("adb", "shell", `am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${APP}/.MainActivity`),
        leave: () => run("adb", "shell", "input keyevent KEYCODE_HOME"),
        kill: () => run("adb", "shell", `am force-stop ${APP}`),
        shot: (name) => execFileSync("bash", ["-c", `adb exec-out screencap -p > '${join(shots, `${name}.png`)}'`]),
      };

// The remote control.
let launch = null; // the app process that asks
let asking = null; // its open request
let id = 0;
const answers = new Map();
createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/next") {
    launch = url.searchParams.get("launch");
    asking?.end("{}");
    asking = res;
    res.on("close", () => asking === res && (asking = null));
    return;
  }
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    answers.get(url.searchParams.get("id"))?.(JSON.parse(body));
    res.end("{}");
  });
}).listen(3998, "0.0.0.0");

async function until(what, check, seconds = 30) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) {
    try {
      last = await check();
      if (last) return last;
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`${what}: not after ${seconds} s${last instanceof Error ? ` (${last.message})` : ""}`);
}

/** Calls the app's `name` and gives back its answer. */
async function app(name, ...args) {
  await until(`the app asks what to do (${name})`, () => asking);
  const call = String(++id);
  const answer = new Promise((resolve) => answers.set(call, resolve));
  asking.end(JSON.stringify({ id: call, call: name, args }));
  asking = null;
  const { value, error } = await Promise.race([answer, sleep(20_000).then(() => ({ error: "no answer" }))]);
  if (error) throw new Error(`${name}: ${error}`);
  return value;
}

/** Starts the app with `start`, once the last process is gone, and waits until it asks. */
async function started(start) {
  const before = launch;
  await start();
  await until("the app starts", () => launch !== before && asking, 90);
}

const e2e = async (path) => {
  // Again if the connection failed: while this script waits for a screenshot, the server closes the idle one.
  const res = await fetch(`${base}/e2e/${path}`).catch(() => fetch(`${base}/e2e/${path}`));
  if (!res.ok) throw new Error(`${path}: ${await res.text()}`);
  return res.json();
};
/** Records a payment as a backend does, with an API key of the test website. */
async function pay(payment) {
  const site = await e2e("site");
  const { origin } = new URL(site.dashboard);
  const post = async (path, body, headers) => {
    const res = await fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res;
  };
  const login = await post("/api/auth/login", { email: site.email, password: site.password });
  const Cookie = login.headers.get("set-cookie").split(";")[0];
  const { key } = await (await post(`/api/sites/${site.websiteId}/keys`, { name: `e2e ${VISITOR}` }, { Cookie })).json();
  await post("/api/v1/payments", payment, { Authorization: `Bearer ${key}` });
}
const recorded = () => e2e(`visitor?id=${VISITOR}`);
const goal = (name) => until(`goal ${name}`, async () => (await recorded()).goals.includes(name));
/** The website's report of app installs: how many so far, and how many of them came from a visit to the website. */
const installs = async () => {
  const { installs, reinstalls, rows } = await e2e("installs");
  return { installs, reinstalls, fromWebsite: rows.filter((r) => r.basis === "website").reduce((sum, r) => sum + r.installs, 0) };
};
const inApp = (seen) => seen.sessions.filter((s) => s.hostname === APP);

/** Until the app has its answers too: OpenRev has an event slightly before the app knows. */
const settled = () => sleep(1_500);

async function step(name, check) {
  try {
    await check();
    console.log(`ok   ${name}`);
  } catch (err) {
    console.log(`FAIL ${name}\n     ${err.message.replace(/\n/g, "\n     ")}`);
    process.exitCode = 1;
  }
  // A step that failed halfway must not take the next ones with it.
  await e2e("network?mode=ok");
}

await e2e("network?mode=ok");
await e2e(`web-visit?visitor=${VISITOR}`);
// A simulator may have had the app before.
const before = await installs();

await step("a link opens the closed app: the website's visitor and the campaign", async () => {
  await started(() => phone.open(`example-library://welcome?_or_vid=${VISITOR}&utm_source=newsletter&utm_campaign=spring%20sale`));
  assert.equal(await app("visitorId"), VISITOR);
  await until("the first screen", async () => (await recorded()).pages.includes("/Welcome"));
  const [session] = inApp(await recorded());
  assert.equal(session.campaign, "spring sale");
  assert.equal(session.browser, "App");
  assert.equal(session.version, "1.4.0");
  assert.equal(session.os, platform === "ios" ? "iOS" : "Android");
  assert.equal(session.device, "mobile");
  phone.shot("1-welcome");
});

await step("the native part reports the install, with the website visit whose link opened the app", async () => {
  const seen = await until("the install", async () => {
    const now = await installs();
    return now.installs > before.installs && now;
  });
  assert.deepEqual(seen, { installs: before.installs + 1, reinstalls: 0, fromWebsite: before.fromWebsite + 1 });
});

await step("React Navigation: each screen once, also after a render and new params", async () => {
  await app("navigate", "Library");
  await app("render");
  await app("setParams", { sort: "title" });
  await app("navigate", "Book", { id: 3 });
  await until("the book", async () => (await recorded()).pages.includes("/Book"));
  assert.deepEqual((await recorded()).pages, ["/", "/download", "/Welcome", "/Library", "/Book"]);
});

await step("a screen by name, a goal with properties, and identify", async () => {
  await app("screen", "What's new?");
  await app("track", "signed_up", { plan: "pro", seats: 3, trial: true });
  await app("identify", { user_id: USER, email: "ada@example.com", name: "Ada", plan: "pro" });
  await goal("signed_up");
  const seen = await until("the user", async () => {
    const now = await recorded();
    return now.user === USER && now;
  });
  assert.equal(seen.email, "ada@example.com");
  assert.ok(seen.pages.includes("/What's new?"), seen.pages.join(" "));
  const { props } = seen.events.find((e) => e.name === "signed_up");
  // OpenRev keeps every property as text.
  assert.deepEqual(typeof props === "string" ? JSON.parse(props) : props, { plan: "pro", seats: "3", trial: "true" });
});

await step("an A/B test and a flag: the version that the server calculates, counted once it's shown", async () => {
  const version = placeOf("paywall", VISITOR) < 5000 ? "original" : "new";
  const before = await e2e("tests");
  await app("testsReady");
  assert.equal(await app("version", "paywall"), version);
  await app("showPaywall");
  assert.deepEqual(await until("the paywall", () => app("paywall")), { version, books: true });
  await until("somebody who saw it", async () => (await e2e("tests"))[version] === before[version] + 1);
  // Shown a second time: the same person.
  await app("render");
  await settled();
  assert.deepEqual(await e2e("tests"), { ...before, [version]: before[version] + 1 });
});

await step("a form: in a sheet when the app asks for it, answered once", async () => {
  const before = await e2e("form");
  const count = async (shown, responses) => {
    const now = await e2e("form");
    return now.shown === before.shown + shown && now.responses === before.responses + responses;
  };
  await app("askForm", before.id);
  await until("the sheet", () => count(1, 0));
  await sleep(2_000); // it slides in
  phone.shot("2-form");
  if (platform === "android") {
    run("adb", "shell", "input keyevent KEYCODE_BACK");
    await until("the back button closes it", async () => (await app("formResult")) === "closed");
  } else await app("askForm", null);
  const form = await app("getForm", before.id);
  await sleep(1_000);
  const [heard, stars] = form.questions;
  const answers = [{ q: heard.id, choices: ["other"], text: "A bus" }, { q: stars.id, score: 4 }];
  assert.equal(await app("sendAnswers", form.id, answers), true);
  await until("the answer", () => count(2, 1));
  // The same person again.
  assert.equal(await app("sendAnswers", form.id, answers), false);
  await app("askForm", form.id);
  await until("nothing to ask", async () => (await app("formResult")) === "already-answered");
  await settled();
  assert.ok(await count(2, 1));
});

await step("a payment hint: a payment that only has an email finds the visitor", async () => {
  const email = `buyer-${VISITOR}@example.com`;
  await pay({ amount: 29, currency: "USD", transaction_id: `txn_${VISITOR}`, email });
  assert.equal((await recorded()).payments.length, 0);
  await app("payment", { email });
  await until("the payment", async () => (await recorded()).payments.length === 1);
});

await step("a link while the app is open: a new visit from its campaign", async () => {
  const process = launch;
  await phone.open("example-library://open?utm_source=push&utm_campaign=friday");
  await until("the app is back", async () => (await app("appState")) === "active");
  await until("the new visit", async () => {
    await app("track", "from_push");
    return inApp(await recorded()).some((s) => s.campaign === "friday");
  });
  assert.equal(launch, process, "the same process");
  assert.equal(inApp(await recorded()).length, 2);
});

await step("to the background and back: the time in the app counts, the time away doesn't", async () => {
  const duration = async () => inApp(await recorded()).reduce((sum, s) => sum + s.duration, 0);
  await app("track", "before_leaving");
  await goal("before_leaving");
  const before = await duration();
  await sleep(6_000);
  phone.leave();
  // The app sends the time when it leaves the screen, which takes a slow simulator up to a minute. If iOS stops it before
  // that, the time comes after the return.
  for (let i = 0; i < 90 && (await duration()) < before + 6_000; i++) await sleep(1_000);
  await sleep(8_000);
  phone.launch();
  await until("the app is back", async () => (await app("appState")) === "active");
  const counted = (await until("the engaged time", async () => {
    const now = await duration();
    return now >= before + 6_000 && now;
  })) - before;
  const { started, left, back } = await app("times");
  const open = left - started;
  console.log(`     counted ${counted} ms of ${open}, then ${back - left} ms away`);
  assert.ok(back - left > 5_000, `only ${back - left} ms away proves nothing`);
  // At most everything from the app's start until it was in the background: the time away would be on top.
  assert.ok(counted < open + 500, `${counted} ms counted, but the app was open for ${open}`);
  phone.shot("3-back");
  await app("track", "back");
  await goal("back");
});

await step("closed while offline: the events arrive after the next start, once", async () => {
  await e2e("network?mode=down");
  await app("track", "offline_1");
  await app("track", "offline_2", { n: 2 });
  await sleep(1_000);
  assert.ok(!(await recorded()).goals.includes("offline_1"), "the network was cut");
  phone.kill();
  await e2e("network?mode=ok");
  await started(() => phone.launch());
  assert.equal(await app("visitorId"), VISITOR, "the same visitor after a restart");
  // They go out in order, so with the new start's own screen, nothing is left to send.
  await until("the first screen after them", async () => (await recorded()).pages.filter((p) => p === "/Welcome").length === 2);
  const { goals } = await recorded();
  assert.deepEqual(goals.filter((g) => g.startsWith("offline")), ["offline_1", "offline_2"]);
  await settled();
});

await step("an answer that gets lost doesn't count the event twice", async () => {
  await e2e("network?mode=lose");
  await app("track", "lost_answer");
  await goal("lost_answer"); // OpenRev has it, and the app doesn't know
  await app("track", "held_back");
  await sleep(1_000);
  assert.ok(!(await recorded()).goals.includes("held_back"), "events go out in order");
  await e2e("network?mode=ok");
  await app("track", "after_lost");
  await goal("after_lost");
  assert.deepEqual((await recorded()).goals.slice(-3), ["lost_answer", "held_back", "after_lost"]);
});

await step("Google Play's install referrer, encoded twice as some installs get it", async () => {
  await app("setInstallReferrer", "utm_source%3Dgoogle-play%26utm_campaign%3Dfirst%2520install");
  await app("track", "installed");
  await until("its visit", async () => inApp(await recorded()).some((s) => s.campaign === "first install"));
});

await step("opting out stops tracking, also after a restart, until opting in again", async () => {
  await app("optOut", true);
  await app("track", "secret");
  phone.kill();
  await started(() => phone.launch());
  await app("track", "secret");
  await app("optOut", false);
  await app("track", "opted_in");
  await goal("opted_in");
  assert.ok(!(await recorded()).goals.includes("secret"));
  assert.equal(await app("visitorId"), VISITOR);
});

await step("nothing was counted twice, and nothing is missing", async () => {
  assert.equal((await installs()).installs, before.installs + 1, "one install, after every restart");
  const { pages, goals } = await recorded();
  assert.deepEqual(pages, ["/", "/download", "/Welcome", "/Library", "/Book", "/What's new?", "/Welcome"]);
  const once = goals.filter((g) => g !== "from_push");
  assert.deepEqual(once, ["signed_up", "before_leaving", "back", "offline_1", "offline_2", "lost_answer", "held_back", "after_lost", "installed", "opted_in"]);
});

phone.shot("4-end");
console.log(JSON.stringify(await recorded(), null, 1));
process.exit();
