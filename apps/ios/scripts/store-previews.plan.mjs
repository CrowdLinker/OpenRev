// What the App Store's videos show, for store-previews.mjs. The names are those of UITests/PreviewUITests.swift: a scene
// begins at its name, and a tap is at the moment the screen answered it. "sale+1.5" is a second and a half later.
const signIn = "Sign in to your own OpenRev, or try the demo.";
/** Scrolling speaks for itself. A dot is for what's tapped. */
const hidden = ["to the sale", "read on", "to the sources", "further", "to profit", "to the new version"];

const iphone = {
  money: {
    hidden,
    cuts: [
      ["today", "today+4.5"],
      ["to the sale-0.3", "sale+4.5"],
      ["read on-0.3", "first visit+1.5"],
      ["to the sources-0.3", "sources+4.5"],
    ],
    captions: [
      { text: "Know what made<br>you money today", to: "today+4.2" },
      { text: "See what came<br>before a sale", from: "sale+1.2", to: "first visit+1.2" },
      { text: "Know which<br>source pays", from: "sources-0.5", small: signIn },
    ],
  },
  earns: {
    hidden,
    cuts: [
      ["revenue", "revenue+3"],
      ["days-0.5", "days+5"],
      ["period-0.8", "quarter+2.5"],
      ["profit-0.8", "profit+4.5"],
      ["test-0.8", "winner+1"],
      ["to the new version-0.2", "new version+4"],
    ],
    captions: [
      { text: "See what earns,<br>and what doesn’t", to: "days+4.5" },
      { text: "Profit,<br>by channel", from: "profit+0.8", to: "profit+4.2" },
      { text: "Know which<br>version won", from: "test+0.8", small: signIn },
    ],
  },
  stuck: {
    hidden,
    cuts: [
      ["recording-1", "recording+0.5"],
      ["plays", "plays+3"],
      ["error-4.5", "error+2.5"],
      ["heatmap-0.8", "heatmap+3.5"],
      ["scrolling-0.5", "scrolling+2.2"],
      ["form-0.8", "answers+4"],
    ],
    captions: [
      { text: "Watch where<br>visitors get stuck", to: "error+2.2" },
      { text: "See where<br>people click", from: "heatmap+0.8", to: "heatmap+3.2" },
      { text: "Ask how they<br>heard about you", from: "form+0.8", small: signIn },
    ],
  },
};

const ipad = {
  money: {
    hidden,
    cuts: [
      ["today", "today+5"],
      ["sale-0.8", "sale+6"],
      ["sources", "sources+6"],
    ],
    captions: iphone.money.captions.map((said, i) => [said, { ...said, to: "sale+5.7" }, { ...said, from: "sources+0.3" }][i]),
  },
  earns: {
    hidden,
    cuts: [...iphone.earns.cuts.slice(0, 4), ["test-0.8", "winner+4"]],
    captions: iphone.earns.captions,
  },
  stuck: iphone.stuck,
};

export default { iphone, ipad };
