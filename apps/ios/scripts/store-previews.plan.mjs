// What the App Store's videos show, for store-previews.mjs. The names are those of UITests/PreviewUITests.swift: a scene
// begins at its name, and a tap is at the moment the screen answered it. "sale+1.5" is a second and a half later.
const needs = "Sign in to your own OpenRev, or try the demo.";

const money = {
  cuts: [
    ["today", "sale+1.2"],
    ["journey", "journey+4.5"],
  ],
  captions: [
    { text: "Know what made<br>you money today", to: "today+4" },
    { text: "See what came<br>before a sale", from: "journey+0.3", to: "journey+4.2" },
  ],
};

export default { iphone: { money }, ipad: { money } };
