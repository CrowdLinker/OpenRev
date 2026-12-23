// The parts of the recorder's masking that need no browser: styles, and words typed before.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanCss } from "../src/tracker/mask-css";
import { typedWords } from "../src/tracker/typed";

beforeAll(() => void vi.stubGlobal("CSS", { supports: (_: string, word: string) => /^(red|white|tomato|transparent)$/i.test(word) }));
afterAll(() => void vi.unstubAllGlobals());

const stars = (text: string) => text.replace(/\S/g, "*");
const css = (text: string, all = false, property = "") =>
  cleanCss(text, { all, text: (t) => t.replace(/\S+@\S+/g, stars).replace(/\d/g, "*"), word: (w) => (w.indexOf("@") > 0 || w === "typed" ? stars(w) : w), url: (u) => u.split("?")[0] }, property);

describe("styles in a recording", () => {
  it("leaves what a page needs as it is", () => {
    for (const same of [
      '.a{grid-template-areas:"col1 col2" "foot9 foot9";font-feature-settings:"ss01","cv11"}',
      '@font-face{font-family:"Source Sans 3";src:local("Source Sans 3"),url("/x.woff2") format("woff2")}',
      '.before\\:content-\\[\\\'\\\'\\]:before{--tw-content:"";content:var(--tw-content)}',
      ":root{--gap:12px;--c:#a1b2c3;--f:Inter,sans-serif;--s:0 1px 2px rgb(0 0 0/.5)}",
      '.breadcrumb::before{content:"/"} .i::before{content:"\\f101"} [type="text"]{color:red}',
      '.\\@container{color:red} @media (min-width:100px){.a:hover{color:red}}',
    ])
      expect(css(same)).toBe(same);
    expect(css(`a{background:url('data:image/svg+xml,<svg xmlns="http://x"/>')}`)).toBe('a{background:url("data:image/svg+xml,<svg xmlns=%22http://x%22/>")}');
  });

  it("hides text and what follows the ? of addresses, however it's written", () => {
    for (const secret of [
      '.a::after{content:"jane@example.com 48151"}',
      '.a\\"b{color:red} .c::after{content:"jane@example.com 48151"}',
      '--n:"jane@example.com 48151',
      '.a{quotes:"48151" "jane@example.com"}',
      ".a{--who: jane@example.com typed}",
      '[data-x="jane@example.com"]{color:red}',
      "/* jane 48151 */.a{color:red}",
      ".a{background:url(/x.png?48151)}",
      ".a{background:u\\72l(/x.png?token=48151)}",
      ".a{background:URL( '/x.png?48151' )}",
      ".a{background:url(/x.png?48151",
      '.a{background:image-set("/x.png?48151" 1x)}',
      '@import "/x.css?48151";',
      '.a::after{content:"\\34 8151 \\6aane"}'.replace("8151", "48151"),
    ])
      expect(css(secret)).not.toMatch(/48151|jane|typed/);
    expect(css("48151 typed", false, "--v")).toBe("48151 *****");
    expect(css('"Hi 48151"', false, "content")).toBe('"Hi *****"');
  });

  it("hides every word with all text hidden, and keeps sizes, colours and functions", () => {
    expect(css(".a{--a: Jane Doe; --b: 12px solid red; --c: var(--x) calc(1px + 2px); --d: Berlin}", true)).toBe(".a{--a: **** ***; --b: 12px solid red; --c: var(--x) calc(1px + 2px); --d: ******}");
    expect(css('.a{font-family:"Inter";content:"Hi Jane" "\\f101"}', true)).toBe('.a{font-family:"Inter";content:"** ****" "\\f101"}');
  });

  it("is quick with big and odd styles", () => {
    const usual = '.card-title:hover{color:#112233;margin:0 1px;background:url("/a.png?x=1")} .b::after{content:"x 1"}\n'.repeat(6000);
    for (const text of [usual, "url(".repeat(40_000), `url(${" ".repeat(50_000)}`, 'url("'.repeat(40_000), `"${"\\".repeat(99_999)}`, "a".repeat(300_000), "/*".repeat(50_000), "--a:".repeat(50_000)]) {
      const start = performance.now();
      css(text, true);
      expect(performance.now() - start, text.slice(0, 20)).toBeLessThan(1000);
    }
  });
});

describe("typed words", () => {
  it("are hidden for good, but not the syllables on the way to them", () => {
    let now = 0;
    const words = typedWords(() => now);
    const field = {};
    const type = (text: string, from = 1) => {
      for (let i = from; i <= text.length; i++) words.saw(field, text.slice(0, i)), (now += 100);
    };
    type("my name is secretlast");
    words.saw(field, "");
    now += 500;
    type("next message");
    now += 60_000;
    expect(words.hide("SecretLast wrote: a sec, mess and message", "•")).toBe("• wrote: a sec, mess and •");
  });

  it("are found without spaces between them", () => {
    const words = typedWords(() => 0);
    words.saw({}, "王小明");
    words.saw({}, "張偉");
    words.saw({}, "ジェーン・ドウ");
    expect(words.hide("没有找到王小明的结果, 張偉さん, ジェーンさん, 王先生", "•")).toBe("没有找到•的结果, •さん, •さん, 王先生");
  });
});
