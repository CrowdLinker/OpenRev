// What a test may change on a page, and that nothing else gets through.
import { describe, expect, it } from "vitest";
import { startPage, whyNotHere } from "../src/dashboard/lib/tests";
import { ChangeError, cleanChanges, codeIn, hasCode, isOwnPath, isPlace, needsOf, pictureAddress } from "../src/shared/test-changes";
import { withLink } from "../src/shared/tests-edit";
import { testsLine } from "../src/shared/tests-line";

const AT = ["#hero>h1:nth-of-type(1)"];
const text = (extra: object = {}) => ({ is: "text", at: AT, was: "Old", to: "New", ...extra });
const refused = (input: unknown) => expect(() => cleanChanges(input), JSON.stringify(input)).toThrow(ChangeError);

describe("the changes of a test", () => {
  it("keeps what may be changed", () => {
    const parts = [text({ was: " Old\n text ", to: "New & <3", n: 1 }), { is: "picture", at: AT, was: "/a.png", to: "https://cdn.example/b.png?w=1" }, { is: "hide", at: [...AT, ...AT], was: "" }, { is: "show", at: ["body>div:nth-of-type(2)"], was: "Free returns" }];
    const clean = cleanChanges({ parts });
    expect(clean).toEqual({ parts: [{ is: "text", at: AT, was: "Old text", to: "New & <3", n: 1 }, parts[1], { is: "hide", at: AT, was: "" }, parts[3]] });
    expect(cleanChanges(clean)).toEqual(clean);
    expect(needsOf(clean)).toEqual(["hide", "picture", "show", "text"]);
    expect(needsOf(cleanChanges({ page: "/pricing-b" }))).toEqual(["page"]);
  });

  it("refuses everything else", () => {
    for (const input of [null, [], "x", {}, { parts: [] }, { parts: {} }, { parts: [null] }, { page: "/b", parts: [text()] }, { parts: [text()], script: "x" }]) refused(input);
    for (const part of [text({ is: "html" }), text({ href: "/x" }), text({ to: "" }), text({ was: " " }), text({ to: 1 }), text({ to: "x".repeat(1001) }), text({ n: -1 }), text({ n: 1.5 }), text({ at: [] }), text({ at: "body" }), text({ at: Array(11).fill(AT[0]) })]) refused({ parts: [part] });
    refused({ parts: Array(21).fill(text()) });
    // Two changes for the same part.
    refused({ parts: [text(), text({ to: "Newer" })] });
    refused({ parts: [{ is: "hide", at: AT, was: "x" }, { is: "show", at: [...AT, "#a"], was: "x" }] });
    expect(cleanChanges({ parts: [text(), text({ n: 1 }), { is: "hide", at: AT, was: "x" }] })).toBeTruthy();
    refused({ parts: [{ is: "hide", at: ["body"], was: "" }] });
    refused({ parts: [{ is: "hide", at: AT, was: "x".repeat(61) }] });
    for (const to of ["javascript:alert(1)", "data:image/png;base64,AA", "http://example.com/a.png", "//evil.example/a.png", "/\\evil.example/a.png", "https:///x", "/a b.png"]) refused({ parts: [{ is: "picture", at: AT, was: "/a.png", to }] });
  });

  it("refuses what a website could read as code, and nothing else", () => {
    for (const to of ["{{ a }}", "a {", "} a", "{a}", "${a}", "#{a}", "{% a %}", "[[ a ]]", "a ]]", "<% a", "<?a", "[% a %]", "(( a ))", "%% a %%", "<[ a ]>", "<b>New", "</b", "<!--", "a <", "&lt;b&gt;", "&#60;b", "&lcub;", "&LT"]) {
      expect(codeIn(to), to).not.toBeNull();
      refused({ parts: [text({ to })] });
      // What's there now may have it: it's only compared.
      expect(cleanChanges({ parts: [text({ was: to })] }), to).toBeTruthy();
    }
    for (const to of ["Save 50% (today)", "I <3 bikes", "< 5 minutes", "a -> b", "R&D & more", "AT&T, Q&A", "[New] Bikes (up to (5))", "$49/month", "#1", "“Great”", "50%!", "1 > 0", ":("]) expect([codeIn(to), cleanChanges({ parts: [text({ to })] }).valueOf()], to).toMatchObject([null, { parts: [{ to }] }]);
    for (const to of ["/b.png?{{a}}", "/b[[a]].png", "https://cdn.example/{b}.png"]) refused({ parts: [{ is: "picture", at: AT, was: "/a.png", to }] });
    expect(pictureAddress("/b.png?{{a}}", "/a.png", "https://shop.example/")).toBeNull();
    expect([hasCode({ parts: [text()] }), hasCode({ page: "/b" }), hasCode(undefined), hasCode({ parts: [text(), text({ to: "{" })] })]).toEqual([false, false, false, true]);
  });

  it("knows places only as ids and steps, and never in code or fields", () => {
    for (const place of ["body", "#hero", "body>main:nth-of-type(1)>my-card:nth-of-type(12)", "#a_b-C>p:nth-of-type(9999)"]) expect(isPlace(place), place).toBe(true);
    for (const place of ["", "main", "body>p", "body p:nth-of-type(1)", "#1a", "body>p:nth-of-type(0)", "body>p:nth-of-type(1),script", "body>*:nth-of-type(1)", "body>input[value^=a]:nth-of-type(1)", "body>script:nth-of-type(1)", "#x>div:nth-of-type(1)>style:nth-of-type(1)", "body>textarea:nth-of-type(1)", "body>svg:nth-of-type(1)>a:nth-of-type(1)", "body" + ">p:nth-of-type(1)".repeat(26)])
      expect(isPlace(place), place).toBe(false);
  });

  it("stays on the website", () => {
    for (const path of ["/", "/pricing-b", "/a/b.html", "/caf%C3%A9"]) expect(isOwnPath(path), path).toBe(true);
    for (const path of ["", "b", "//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example", "javascript:alert(1)", "/b?x=1", "/b#x"]) expect(isOwnPath(path), path).toBe(false);
    const page = "https://shop.example/pricing";
    expect(pictureAddress("/b.png", "/a.png", page)).toBe("https://shop.example/b.png");
    expect(pictureAddress("https://cdn.example/b.png", "https://cdn.example/a.png", page)).toBe("https://cdn.example/b.png");
    for (const to of ["https://evil.example/b.png", "http://cdn.example/b.png", "http://shop.example/b.png", "//evil.example/b.png", "https://me:pw@cdn.example/b.png", "javascript:alert(1)", "data:image/svg+xml,x"]) expect(pictureAddress(to, "https://cdn.example/a.png", page), to).toBeNull();
  });
});

it("writes a line that nothing can break out of", () => {
  const line = testsLine("https://stats.example", 'a"</script><script>alert(1)//', ["/a</script>", "/caf\u00e9/", "/blog/*/x"]);
  expect(line.match(/<\/script>/g)).toHaveLength(1);
  expect(line).toContain('["/a%3C/script%3E","/caf%C3%A9","/blog/*"]');
  expect(testsLine("", "a", [])).toContain('["*"]');
});

describe("the link to the editor", () => {
  const go = (address: string, pages: string[] = [], not: string[] = []) => whyNotHere(address, "www.example.com", { pages, not });

  it("leaves a page out in every spelling, like the test itself", () => {
    for (const path of ["/checkout", "/Checkout", "/checkout/", "/CHECKOUT/pay"]) expect(go(`https://example.com${path}`, [], ["/checkout*"]), path).toContain("isn't one of the test's pages");
    expect(go("https://example.com/cart", [], ["/checkout*"])).toBeNull();
  });

  it("only opens the website's own pages: it has a key in it", () => {
    for (const address of ["https://example.com/", "https://www.example.com/a?b=c", "https://shop.example.com/a#b"]) expect(go(address), address).toBeNull();
    for (const address of ["https://example.com.evil.test/", "https://evil-example.com/", "https://example.com@evil.test/", "https://a:b@example.com/", "https://evil.test/#example.com"]) expect(go(address), address).toBe("The page must be on example.com");
    expect(go("http://example.com/")).toMatch(/https/);
    expect(go("javascript:alert(1)//example.com")).toMatch(/https/);
    expect(go("example.com/pricing")).toMatch(/Enter the address/);
  });

  it("only opens pages of the test", () => {
    expect(go("https://example.com/pricing/", ["/pricing"])).toBeNull();
    expect(go("https://example.com/blog/a", ["/blog/*"])).toBeNull();
    expect(go("https://example.com/app#/pricing?a=b", ["/app#/pricing"])).toBeNull();
    expect(go("https://example.com/kav%C3%A1rna", ["/kavárna"])).toBeNull();
    expect(go("https://example.com/", ["/pricing"])).toMatch(/isn't one of the test's pages/);
    expect(go("https://example.com/blog/b", ["/blog/*"], ["/blog/b"])).toMatch(/isn't one/);
  });

  it("begins with the test's first page, and keeps what's after a # in the address", () => {
    expect([["/pricing"], ["/blog/*"], [], ["*/a"], ["/app#/x"]].map((pages) => startPage("example.com", { pages }))).toEqual(["https://example.com/pricing", "https://example.com/blog/", "https://example.com/", "https://example.com/", "https://example.com/app#/x"]);
    expect(withLink(new URL("https://example.com/a"), "openrev_edit=k")).toBe("https://example.com/a#openrev_edit=k");
    expect(withLink(new URL("https://example.com/a#/b"), "openrev_edit=k")).toBe("https://example.com/a#/b&openrev_edit=k");
  });
});
