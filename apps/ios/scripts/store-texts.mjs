// The App Store's texts: counts them against Apple's limits, or sends them to App Store Connect.
//
//   node apps/ios/scripts/store-texts.mjs            counts, and fails when something doesn't fit
//   node apps/ios/scripts/store-texts.mjs page       puts them into submit.md, the page to paste from
//   node apps/ios/scripts/store-texts.mjs upload     fills in the texts and pictures of the version that isn't submitted yet
//
// "upload" needs KEY, KEY_ID, ISSUER_ID and BUNDLE_ID. It never submits anything, and never changes a version that is in
// review or on sale: it only takes one that is being prepared.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folder = join(import.meta.dirname, "../AppStore");
const texts = JSON.parse(readFileSync(join(folder, "texts.json"), "utf8"));
const description = texts.description.join("\n");
const notes = readFileSync(join(folder, "review-notes.txt"), "utf8").trim();
const locale = "en-US";

const characters = (text) => [...text].length;
const bytes = (text) => Buffer.byteLength(text);

// https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information/
const limits = [
  ["Name", texts.name, 30, characters],
  ["Subtitle", texts.subtitle, 30, characters],
  ["Promotional text", texts.promotionalText, 170, characters],
  ["Description", description, 4000, characters],
  ["Keywords", texts.keywords, 100, bytes],
  ["Review notes", notes, 4000, bytes],
];

/** A JPEG's or PNG's width and height. */
function size(data) {
  if (data.readUInt32BE(0) === 0x89504e47) return [data.readUInt32BE(16), data.readUInt32BE(20)];
  for (let at = 2; at < data.length; ) {
    const marker = data[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)];
    at += 2 + data.readUInt16BE(at + 2);
  }
  throw new Error("Not a picture");
}

const sets = [
  {
    display: "IPHONE_DYNAMIC_ISLAND_MEDIUM_DISPLAY",
    prefix: "iphone-medium-",
    width: 1206,
    height: 2622,
  },
  {
    display: "IPHONE_DYNAMIC_ISLAND_LARGE_DISPLAY",
    prefix: "iphone-large-",
    width: 1320,
    height: 2868,
  },
  { display: "IPAD_13_DISPLAY", prefix: "ipad-13-", width: 2752, height: 2064 },
].map((set) => ({
  ...set,
  files: readdirSync(join(folder, "screenshots"))
    .filter((name) => name.startsWith(set.prefix))
    .sort(),
}));

const page = join(folder, "submit.md");

/** The page to paste from, with today's texts in it. */
function filled() {
  const values = { ...texts, description, notes };
  return readFileSync(page, "utf8").replace(
    /<!-- (\w+) -->\n(?:\n?```\n[\s\S]*?\n```\n)?/g,
    (_, name) => `<!-- ${name} -->\n\n\`\`\`\n${values[name]}\n\`\`\`\n`,
  );
}

function check() {
  const problems = [];
  if (filled() !== readFileSync(page, "utf8")) problems.push("submit.md has older texts: run store-texts.mjs page");
  for (const [name, text, limit, count] of limits) {
    console.log(`${name.padEnd(18)}${String(count(text)).padStart(5)} of ${limit}${count === bytes ? " bytes" : ""}`);
    if (count(text) > limit) problems.push(`${name} is too long`);
  }
  const words = texts.keywords.split(",");
  for (const word of words) if (word !== word.trim() || characters(word) < 3) problems.push(`Keyword "${word}" has spaces or fewer than three letters`);
  const shown = `${texts.name} ${texts.subtitle}`.toLowerCase().match(/[a-z]+/g);
  for (const word of words) if (shown.includes(word) || words.indexOf(word) !== words.lastIndexOf(word)) problems.push(`Keyword "${word}" counts already`);
  for (const set of sets) {
    console.log(`${set.prefix.padEnd(18)}${String(set.files.length).padStart(5)} of 10 pictures`);
    if (set.files.length < 1 || set.files.length > 10) problems.push(`${set.prefix}: one to ten pictures`);
    for (const name of set.files) {
      const found = size(readFileSync(join(folder, "screenshots", name))).join("x");
      if (found !== `${set.width}x${set.height}`) problems.push(`${name} is ${found}`);
    }
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length) process.exit(1);
}

// MARK: App Store Connect

const address = process.env.APP_STORE_CONNECT_URL ?? "https://api.appstoreconnect.apple.com";

function token() {
  const now = Math.floor(Date.now() / 1000);
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "ES256", kid: process.env.KEY_ID, typ: "JWT" })}.${part({ iss: process.env.ISSUER_ID, iat: now, exp: now + 900, aud: "appstoreconnect-v1" })}`;
  return `${body}.${sign("sha256", Buffer.from(body), { key: createPrivateKey(process.env.KEY), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function call(method, path, data) {
  const response = await fetch(path.startsWith("http") ? path : `${address}/v1/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token()}`,
      ...(data && { "content-type": "application/json" }),
    },
    body: data && JSON.stringify({ data }),
  });
  const text = await response.text();
  if (!response.ok) {
    const errors = text.startsWith("{") ? JSON.parse(text).errors : undefined;
    throw new Error(`${method} ${path}: ${response.status} ${errors?.map((e) => e.detail ?? e.title).join(" ") ?? ""}`);
  }
  return text ? JSON.parse(text) : {};
}

const change = (type, id, attributes, relationships) => call("PATCH", `${type}/${id}`, { type, id, attributes, relationships });
const wait = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
// https://developer.apple.com/documentation/appstoreconnectapi/appversionstate
const preparing = ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY"];

/** The text of a language, made when App Store Connect doesn't have it yet. */
async function localized(owner, ownerType, ownerID, type, attributes) {
  const found = (await call("GET", `${ownerType}/${ownerID}/${type}?limit=50`)).data.find((item) => item.attributes.locale === locale);
  if (found) return (await change(type, found.id, attributes)).data.id;
  const made = {
    type,
    attributes: { ...attributes, locale },
    relationships: { [owner]: { data: { type: ownerType, id: ownerID } } },
  };
  return (await call("POST", type, made)).data.id;
}

/** Where pictures of this size go. Apple wants this looked up each time, because new devices change it. */
function placementGroup(reference, set) {
  const fits = ({ dimensions: d }) => d.minWidth <= set.width && set.width <= d.maxWidth && d.minHeight <= set.height && set.height <= d.maxHeight;
  const specs = reference.imageSpecs.filter(fits).map((spec) => spec.specId);
  const ofDisplay = reference.placementProfileGroups.filter((group) => group.displayClassId === set.display).map((group) => group.placementProfileGroupId);
  const found = reference.placementTypes
    .find((type) => type.placementTypeId === "APP_SCREENSHOT")
    ?.specMappings.find((group) => ofDisplay.includes(group.placementGroupId) && group.specs.some((spec) => specs.includes(spec)));
  if (!found) throw new Error(`App Store Connect no longer takes ${set.width} × ${set.height} for ${set.display}`);
  return found.placementGroupId;
}

/** The picture in the app's library: the one that's there from an earlier run, or a new one. */
async function picture(library, name) {
  const data = readFileSync(join(folder, "screenshots", name));
  const referenceName = `${name} ${createHash("sha256").update(data).digest("hex").slice(0, 12)}`;
  const known = (await call("GET", `appAssetLibraries/${library}/images?filter[referenceName]=${encodeURIComponent(referenceName)}&limit=50`)).data;
  const usable = known.find(
    (item) => item.attributes.referenceName === referenceName && !["AWAITING_UPLOAD", "FAILED", "ARCHIVED"].includes(item.attributes.state),
  );
  if (usable) return processed(usable, name);
  const reserved = (
    await call("POST", "appAssetLibraryImages", {
      type: "appAssetLibraryImages",
      attributes: {
        fileName: name,
        fileSize: data.length,
        category: "APP_SCREENSHOTS_AND_PREVIEWS",
        referenceName,
      },
      relationships: {
        assetLibrary: { data: { type: "appAssetLibraries", id: library } },
      },
    })
  ).data;
  for (const part of reserved.attributes.uploadOperations) {
    const response = await fetch(part.url, {
      method: part.method,
      headers: Object.fromEntries(part.requestHeaders.map((header) => [header.name, header.value])),
      body: data.subarray(part.offset, part.offset + part.length),
    });
    if (!response.ok) throw new Error(`${name}: the upload was refused with ${response.status}`);
  }
  return processed((await change("appAssetLibraryImages", reserved.id, { uploaded: true })).data, name);
}

async function processed(image, name) {
  for (let tries = 0; tries < 60; tries++) {
    if (image.attributes.state === "FAILED") throw new Error(`${name}: ${JSON.stringify(image.attributes.stateDetails)}`);
    if (!["AWAITING_UPLOAD", "UPLOAD_COMPLETE"].includes(image.attributes.state)) return image.id;
    await wait(Number(process.env.WAIT ?? 5));
    image = (await call("GET", `appAssetLibraryImages/${image.id}`)).data;
  }
  throw new Error(`${name}: App Store Connect is still working on it after five minutes. Run this again later.`);
}

async function upload() {
  for (const name of ["KEY", "KEY_ID", "ISSUER_ID", "BUNDLE_ID"]) if (!process.env[name]) throw new Error(`${name} is missing`);
  const app = (await call("GET", `apps?filter[bundleId]=${process.env.BUNDLE_ID}`)).data.find((item) => item.attributes.bundleId === process.env.BUNDLE_ID);
  if (!app) throw new Error(`There is no app ${process.env.BUNDLE_ID} in App Store Connect, or the key can't see it.`);
  const versions = (await call("GET", `apps/${app.id}/appStoreVersions?filter[platform]=IOS&limit=50`)).data;
  const version = versions.find((item) => preparing.includes(item.attributes.appVersionState));
  if (!version) throw new Error("No version is being prepared. Nothing was changed.");
  const info = (await call("GET", `apps/${app.id}/appInfos`)).data.find((item) => preparing.includes(item.attributes.state));
  if (!info) throw new Error("The app's information can't be changed now. Nothing was changed.");
  console.log(`Version ${version.attributes.versionString}`);
  // Before anything is changed: does App Store Connect still take all of our sizes?
  const reference = (await call("GET", "appAssetLibraryRefData?filter[features]=APP_STORE_VERSIONS")).data[0].attributes;
  const groups = sets.map((set) => placementGroup(reference, set));

  await localized("appInfo", "appInfos", info.id, "appInfoLocalizations", {
    name: texts.name,
    subtitle: texts.subtitle,
    privacyPolicyUrl: texts.privacyUrl,
  });
  await change("appInfos", info.id, undefined, {
    primaryCategory: {
      data: { type: "appCategories", id: texts.primaryCategory },
    },
    secondaryCategory: {
      data: { type: "appCategories", id: texts.secondaryCategory },
    },
  });
  await change("appStoreVersions", version.id, { copyright: texts.copyright });
  const id = await localized("appStoreVersion", "appStoreVersions", version.id, "appStoreVersionLocalizations", {
    description,
    keywords: texts.keywords,
    promotionalText: texts.promotionalText,
    supportUrl: texts.supportUrl,
    marketingUrl: texts.marketingUrl,
  });
  console.log("Texts are in.");

  const library = (await call("GET", `apps/${app.id}/assetLibrary`)).data.id;
  const surface = {
    appStoreVersionLocalization: {
      data: { type: "appStoreVersionLocalizations", id },
    },
  };
  for (const [index, set] of sets.entries()) {
    const group = groups[index];
    // All pictures are there before the old ones leave the page.
    const images = [];
    for (const name of set.files) images.push(await picture(library, name));
    const old = await call(
      "GET",
      `appStoreVersionLocalizations/${id}/placements?filter[placementType]=APP_SCREENSHOT&filter[placementGroup]=${group}&limit=50`,
    );
    for (const placement of old.data) await call("DELETE", `appAssetLibraryPlacements/${placement.id}`);
    const ordered = [];
    for (const image of images) {
      const placed = await call("POST", "appAssetLibraryPlacements", {
        type: "appAssetLibraryPlacements",
        attributes: { placementType: "APP_SCREENSHOT", placementGroup: group },
        relationships: {
          image: { data: { type: "appAssetLibraryImages", id: image } },
          ...surface,
        },
      });
      ordered.push({ type: "appAssetLibraryPlacements", id: placed.data.id });
    }
    await call("POST", "appAssetLibraryPlacementOrderingRequests", {
      type: "appAssetLibraryPlacementOrderingRequests",
      attributes: { placementGroup: group },
      relationships: { orderedPlacements: { data: ordered }, ...surface },
    });
    console.log(`${images.length} pictures for ${group} are in.`);
  }
  console.log("Nothing was submitted. The review notes, contact, age rating and privacy answers are still yours to fill in.");
}

if (process.argv[2] === "page") writeFileSync(page, filled());
check();
if (process.argv[2] === "upload") await upload();
