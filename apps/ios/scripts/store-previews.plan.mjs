// What the App Store's videos show, for store-previews.mjs. The names are those of UITests/PreviewUITests.swift: a scene
// begins at its name, and a tap is at the moment the screen answered it. "sale+1.5" is a second and a half later.
const signIn = "Sign in to your own OpenRev, or try the demo.";
// Without another choice the store shows a video's fifth second as its still picture: the first text is on the screen then.
/** Scrolling speaks for itself. A dot is for what's tapped. */
const hidden = ["to the sale", "read on", "to the sources", "further", "to profit", "to the new version"];

const iphone = {
  money: {
    hidden,
    cuts: [
      ["today", "today+5.5"],
      ["to the sale-0.2", "to the sale+1.4"],
      ["sale-1", "sale+0.35"],
      ["journey+0.5", "journey+3"],
      ["read on-0.2", "read on+2.8"],
      ["to the sources-0.2", "to the sources+2.4"],
      ["sources+1", "sources+5.5"],
    ],
    captions: [
      { text: "Know what made<br>you money today", to: "today+5.3" },
      { text: "See what came<br>before a sale", from: "journey+0.8", to: "read on+2.4" },
      { text: "Know which<br>source pays", from: "sources+1.3", small: signIn },
    ],
  },
  earns: {
    hidden,
    rests: { days: 0.3 },
    cuts: [
      ["revenue", "revenue+3"],
      ["days-0.5", "days+4.5"],
      ["period-0.8", "period+1.2"],
      ["quarter-0.6", "quarter+0.45"],
      ["90 days+1", "90 days+3.2"],
      ["profit-0.8", "profit+0.35"],
      ["channels", "channels+3.5"],
      ["test-0.8", "test+2"],
      ["to the new version-0.2", "to the new version+5"],
    ],
    captions: [
      { text: "See what earns,<br>and what doesn’t", to: "days+4" },
      { text: "Profit,<br>by channel", from: "channels+0.3", to: "channels+3.2" },
      { text: "Know which<br>version won", from: "test+0.8", small: signIn },
    ],
  },
  stuck: {
    hidden,
    cuts: [
      ["recording-1.5", "recording+0.35"],
      ["plays+7.75", "plays+11.45"],
      ["plays+12.05", "plays+16.4"],
      ["plays+20.7", "plays+22.55"],
      ["heatmap-0.8", "heatmap+0.35"],
      ["clicks", "clicks+3.8"],
      ["form-0.8", "form+0.35"],
      ["answers", "answers+4.5"],
    ],
    captions: [
      { text: "Watch where<br>visitors get stuck", to: "plays+22.4" },
      { text: "See where<br>people click", from: "clicks+0.3", to: "clicks+3.5" },
      { text: "Ask how they<br>heard about you", from: "answers+0.3", small: signIn },
    ],
  },
};

const ipad = {
  money: {
    hidden,
    cuts: [
      ["today", "today+5.5"],
      ["sale-1", "sale+0.35"],
      ["journey+0.5", "journey+6"],
      ["sources+1", "sources+6.5"],
    ],
    captions: [{ ...iphone.money.captions[0], to: "today+5.3" }, { ...iphone.money.captions[1], to: "journey+5.7" }, iphone.money.captions[2]],
  },
  earns: {
    hidden,
    rests: { days: 0.45 },
    cuts: [...iphone.earns.cuts.slice(0, 7), ["test-0.8", "test+5.5"]],
    captions: iphone.earns.captions,
  },
  stuck: {
    hidden,
    cuts: [iphone.stuck.cuts[0], ["plays+10.5", "plays+15.9"], ["plays+20.5", "plays+26.6"], ...iphone.stuck.cuts.slice(4)],
    captions: [{ ...iphone.stuck.captions[0], to: "plays+26.3" }, ...iphone.stuck.captions.slice(1)],
  },
};

export default { iphone, ipad };
