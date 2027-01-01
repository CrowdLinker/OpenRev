// Google Play's texts and pictures: checks them against Google's limits.
//
//   node apps/android/scripts/store-texts.mjs        counts, and fails when something doesn't fit
//   node apps/android/scripts/store-texts.mjs page   puts the texts into submit.md, the page to paste from
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folder = join(import.meta.dirname, "../PlayStore");
const texts = JSON.parse(readFileSync(join(folder, "texts.json"), "utf8"));
const values = Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, Array.isArray(text) ? text.join("\n") : text]));
const characters = (text) => [...text].length;
const problems = [];

function count(name, text, limit, loud = true) {
  if (loud) console.log(`${name.padEnd(30)}${String(characters(text)).padStart(5)} of ${limit}`);
  if (!text.trim() || characters(text) > limit) problems.push(`${name}: ${characters(text)} characters, 1 to ${limit} fit`);
}

// support.google.com/googleplay/android-developer/answer/9859152, 9859348 and 9866151. Google's pages name no limit for the
// sign-in instructions: 500 is what the field has taken.
count("App name", values.name, 30);
count("Short description", values.shortDescription, 80);
count("Full description", values.description, 4000);
count("Release notes", values.releaseNotes, 500);
count("Sign-in, demo", values.signInDemo, 500);
count("Sign-in, real OpenRev", values.signInServer, 500);

/** Words that Google's rules on metadata forbid, or that would be wrong in this app's listing. */
const forbidden = /\b(best|top|#1|new app|free|discount|sale now|download now|install now|try now|open[- ]source|github|iphone|ipad|siri)\b/i;
for (const name of ["name", "shortDescription", "description", "releaseNotes"]) {
  const found = forbidden.exec(values[name]);
  if (found) problems.push(`${name} says "${found[0]}"`);
}

/** Width, height, and for a PNG its depth and kind of color. */
function look(data) {
  if (data.readUInt32BE(0) === 0x89504e47) return { kind: "png", width: data.readUInt32BE(16), height: data.readUInt32BE(20), depth: data[24], color: data[25] };
  for (let at = 2; at < data.length; ) {
    const marker = data[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { kind: "jpeg", width: data.readUInt16BE(at + 7), height: data.readUInt16BE(at + 5) };
    at += 2 + data.readUInt16BE(at + 2);
  }
  throw new Error("Not a picture");
}

const files = readdirSync(join(folder, "screenshots")).sort();
for (const name of files) {
  const data = readFileSync(join(folder, "screenshots", name));
  const { kind, width, height, depth, color } = look(data);
  const fits = name.startsWith("phone-")
    ? kind === "jpeg" && width >= 1080 && height <= 3840 && width * 16 === height * 9 && data.length <= 8e6
    : name.startsWith("tablet-")
      ? kind === "jpeg" && height >= 1080 && width <= 3840 && width * 9 === height * 16 && data.length <= 8e6
      : name.startsWith("feature-")
        ? kind === "jpeg" && width === 1024 && height === 500
        : name === "icon-512.png" && kind === "png" && width === 512 && height === 512 && depth === 8 && color === 6 && data.length <= 1024 * 1024;
  if (!fits) problems.push(`${name} isn't what Google asks for: ${kind}, ${width} x ${height}, ${data.length} bytes`);
  if (name !== "icon-512.png") count(`Alt text of ${name}`, texts.alt[name] ?? "", 140, false);
}
for (const [kind, least] of [["phone-", 4], ["tablet-", 4], ["feature-", 1], ["icon-", 1]]) {
  const found = files.filter((name) => name.startsWith(kind)).length;
  console.log(`${`Pictures ${kind}*`.padEnd(30)}${String(found).padStart(5)} of 8`);
  if (found < least || found > 8) problems.push(`${kind}* has ${found} pictures, ${least} to 8 fit`);
}
for (const name of Object.keys(texts.alt)) if (!files.includes(name)) problems.push(`There's an alt text, but no picture: ${name}`);

values.alt = Object.entries(texts.alt).map(([name, text]) => `${name}\n${text}`).join("\n\n");
const page = join(folder, "submit.md");
const old = readFileSync(page, "utf8");
const filled = old.replace(/<!-- (\w+) -->\n(?:\n?```\n[\s\S]*?\n```\n)?/g, (_, name) => {
  if (!values[name]) throw new Error(`submit.md asks for ${name}, which isn't in texts.json`);
  return `<!-- ${name} -->\n\n\`\`\`\n${values[name]}\n\`\`\`\n`;
});
if (process.argv[2] === "page") writeFileSync(page, filled);
else if (filled !== old) problems.push("submit.md has older texts: run store-texts.mjs page");

for (const problem of problems) console.error(`::error::${problem}`);
if (problems.length) process.exit(1);
