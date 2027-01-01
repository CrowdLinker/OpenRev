// What the player lets through of a recording. Everything in one can be made up by whoever sends it.
import { describe, expect, it } from "vitest";
import { clockDifference, idleTimes, nothingKnown, placeOf, readPart, safeCss, safeEvent, safeSrcset, safeUrl, toPlayable, type PlayEvent } from "../src/dashboard/lib/recording";

const bytes = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const gzip = async (data: Uint8Array) => new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip") as never)).arrayBuffer());
let id = 1;
const el = (tagName: string, attributes: Record<string, unknown> = {}, childNodes: unknown[] = [], more = {}) => ({ type: 2, id: ++id, tagName, attributes, childNodes, ...more });
const text = (textContent: string) => ({ type: 3, id: ++id, textContent });
const page = (body: unknown[], at = 1000): PlayEvent => ({ type: 2, timestamp: at, data: { node: { type: 0, id: 1, childNodes: [el("html", {}, [el("body", {}, body)])] }, initialOffset: { top: 0, left: 0 } } });
const change = (data: Record<string, unknown>, at = 2000): PlayEvent => ({ type: 3, timestamp: at, data });
const shown = (node: unknown) => JSON.stringify(safeEvent(page([node]), nothingKnown()));

describe("reading a part", () => {
  it("reads zipped and plain parts, and drops what isn't an event", async () => {
    const part = { v: 1, page: "p", n: 3, events: [change({ source: 1 }), null, "x", { type: 3 }, { type: "3", timestamp: 1, data: {} }, { type: 3, timestamp: -1, data: {} }] };
    for (const data of [bytes(part), await gzip(bytes(part))]) expect(await readPart(data)).toMatchObject({ page: "p", n: 3, events: [{ type: 3 }] });
  });

  it("refuses junk, broken files, and small files that unzip to huge ones", async () => {
    const bomb = await gzip(new Uint8Array(30_000_000));
    expect(bomb.length).toBeLessThan(100_000);
    for (const data of [new Uint8Array(), bytes("nonsense"), bytes([]), bytes({ v: 2, page: "p", events: [] }), bytes({ v: 1, page: "p" }), new Uint8Array([0x1f, 0x8b, 1, 2, 3]), (await gzip(bytes({ v: 1 }))).slice(0, 15), bomb]) {
      expect(await readPart(data)).toBeNull();
    }
  });
});

describe("what may be drawn", () => {
  it("draws nothing that runs or loads a page", () => {
    for (const tag of ["script", "SCRIPT", "iframe", "object", "embed", "frame", "noscript", "template", "applet", "x y", "", "img onerror=alert(1)"]) {
      const out = shown(el(tag, { src: "https://evil.example/", srcdoc: "<script>alert(1)</script>", class: "box" }, [text("inside")]));
      expect([tag, out.includes('"tagName":"div"'), /evil|alert|inside/.test(out)]).toEqual([tag, true, false]);
    }
    for (const tag of ["base", "meta", "set", "animate"]) expect(shown(el(tag, { href: "https://evil.example/", "http-equiv": "refresh", content: "0;url=https://evil.example", attributeName: "href" }))).not.toMatch(/evil|refresh/);
  });

  it("asks the dashboard for nothing, also not from styles", () => {
    const HERE = "https://stats.example";
    const bad = ["/api/x", "api/x", "//stats.example/api/x", "https://stats.example/api/x", "HTTPS://STATS.example/api/x", "https://stats.example", "\\2f api/x", "../api/x", "?api"];
    for (const url of bad) {
      for (const css of [`a{background:url(${url})}`, `a{background:url("${url}")}`, `a{background:URL( '${url}' )}`, `a{background:u\\72l(${url})}`, `a{background:u\\000052 L(${url})}`, `@import "${url}";`, `@import url(${url});`, `@font-face{font-family:x;src:url('${url}') format("woff2")}`, `a{background:url(${url}`]) {
        expect([css, /api|stats/i.test(safeCss(css, "", HERE))]).toEqual([css, false]);
      }
      expect([url, safeSrcset(`https://shop.example/a.png 1x, ${url} 2x`, HERE)]).toEqual([url, false]);
    }
    expect(safeCss('a{background:image-set("/api/x" 1x, url(/api/y) 2x)}', "", HERE)).not.toContain("api");
    // rrweb cuts it at the marks and puts the pieces after each other.
    for (const css of ["a{b:u/* rr_split */rl(/api/x)}", "a{b:url(/* rr_split */'/api/x')}", '@import /* rr_split */"/api/x";']) {
      expect([css, /url\(\s*["']?\/|import\s*["']\//.test(safeCss(css, "", HERE).split("/* rr_split */").join(""))]).toEqual([css, false]);
    }
    // What pages have stays.
    for (const css of ["a{color:red;margin:0 4px}", 'a{background:url("https://shop.example/a.png")}', '@import "https://fonts.example/css?a=1";', 'a::before{content:"/";font:12px "My Font"}', 'a{background:url("data:image/png;base64,AAAA")}', "a{mask:url(\"#m\")}"]) expect(safeCss(css, "", HERE)).toBe(css);
    expect(safeCss("a{b:c}/* rr_split */d{e:f}", "", HERE)).toBe("a{b:c}/**//* rr_split */d{e:f}");
    expect(safeSrcset("https://shop.example/a.png 1x, https://shop.example/b.png 2x,https://shop.example/c,d.png", HERE)).toBe(true);
    expect(safeSrcset("https://shop.example/a.png 1x,/api/x 2x", HERE)).toBe(false);
  });

  it("cleans styles wherever a recording has them", () => {
    const url = "url(/api/x)";
    const style = el("style", { _cssText: `a{b:${url}}` }, [{ ...text(`a{b:${url}}`), id: 900 }]);
    const parts = [el("p", { style: `background:${url}` }), el("img", { srcset: "/api/x 1x" }), el("rect", { fill: url, transform: "rotate(45)" }, [], { isSVG: true }), style];
    const known = nothingKnown();
    const first = JSON.stringify(safeEvent(page([...parts, el("p", {}, [text("read /api/y")])]), known));
    expect(first).not.toContain("/api/x");
    expect(first).toContain("rotate(45)");
    expect(first).toContain("read /api/y");
    const p = parts[0].id;
    const changes = [
      { source: 0, texts: [{ id: 900, value: `a{b:${url}}` }], attributes: [{ id: p, attributes: { style: { background: url, color: [url, "important"] } } }], adds: [{ parentId: style.id, nextId: null, node: text(`a{b:${url}}`) }], removes: [] },
      { source: 8, id: style.id, adds: [{ rule: `a{b:${url}}`, index: 0 }], replace: url, replaceSync: url },
      { source: 13, id: style.id, index: [0], set: { property: "background", value: url } },
      { source: 15, id: p, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule: `a{b:${url}}`, index: 0 }] }] },
    ];
    for (const data of changes) expect([data.source, JSON.stringify(safeEvent({ type: 3, timestamp: 2, data }, known))]).toEqual([data.source, expect.not.stringContaining("/api/x")]);
  });

  it("keeps no attribute that runs, submits, takes the keyboard or leads elsewhere", () => {
    const bad = { onclick: "alert(1)", ONERROR: "alert(1)", "on x": "alert(1)", srcdoc: "alert(1)", autofocus: "", accesskey: "x", formaction: "https://evil.example", action: "https://evil.example", ping: "https://evil.example", is: "evil-x", sandbox: "evil", "a b": "evil", target: "evil", autoplay: true, rr_mediaState: "played", nested: { evil: 1 } };
    expect(shown(el("button", { ...bad, class: "ok", title: "fine" }))).toMatch(/"attributes":\{"class":"ok","title":"fine"\}/);
    expect(shown(el("a", { href: "https://evil.example" }))).not.toContain("evil");
    expect(shown(el("link", { rel: "preload", href: "https://evil.example" }))).not.toContain("evil");
    expect(shown(el("link", { rel: "stylesheet", href: "https://shop.example/a.css" }))).toContain("a.css");
    expect(shown(el("img", { src: "java\nscript:alert(1)" }))).not.toContain("alert");
    expect(shown(el("img", { src: "https://shop.example/a.png", rr_dataURL: "data:text/html,alert(1)" }))).toMatch(/a\.png(?![^]*alert)/);
  });

  it("knows an address by its scheme, also with spaces in it", () => {
    for (const ok of ["https://a.example/x.png", "http://a.example/", "#a", "data:image/png;base64,AA", "blob:https://a.example/1"]) expect([ok, safeUrl(ok)]).toEqual([ok, true]);
    for (const bad of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "\u0001javascript:alert(1)", "vbscript:x", "data:text/html,x", "data:application/xhtml+xml,x", "file:///etc/passwd", "view-source:x", "/x.png", "x.png", "//a.example/x.png"]) expect([bad, safeUrl(bad)]).toEqual([bad, false]);
    // Nothing from the dashboard itself: that request would carry the viewer's cookies.
    for (const own of ["https://stats.example/api/x", "HTTPS://Stats.example", "https://stats.example?x", "https:///stats.example/api/x", "https://stats.example:443/api/x", "https://user@stats.example/api/x", "https://stats.example\\api/x", "blob:https://stats.example/1"]) expect([own, safeUrl(own, "https://stats.example")]).toEqual([own, false]);
    expect(safeUrl("https://stats.example.org/x.png", "https://stats.example")).toBe(true);
  });

  it("asks nothing on the network the viewer is on", () => {
    const local = ["localhost", "localhost:3000", "app.localhost", "127.0.0.1", "2130706433", "0x7f.1", "0.0.0.0", "10.0.0.5", "172.16.0.1", "192.168.1.1:8080", "169.254.169.254", "100.64.0.1", "[::1]", "[fe80::1]", "[fd00::1]", "[::ffff:192.168.1.1]", "printer", "router.local", "ROUTER.LOCAL.", "db.internal", "nas.lan"];
    for (const host of local) {
      for (const scheme of ["http", "https"]) expect([host, safeUrl(`${scheme}://${host}/x.png`)]).toEqual([host, false]);
      expect([host, safeSrcset(`https://shop.example/a.png 1x, http://${host}/x.png 2x`)]).toEqual([host, false]);
      expect([host, safeCss(`a{background:url(http://${host}/secret.png)}`).includes("secret")]).toEqual([host, false]);
    }
    for (const host of ["shop.example", "8.8.8.8", "172.32.0.1", "192.169.1.1", "[2606:4700::1]", "localhost.example", "internal.example"]) expect([host, safeUrl(`https://${host}/x.png`)]).toEqual([host, true]);
    expect(shown(el("img", { src: "http://192.168.1.1/login.png" }))).not.toContain("login");
    expect(shown(el("link", { rel: "stylesheet", href: "https://nas.local/a.css" }))).not.toContain("nas");
  });

  it("tells no server where the viewer is, and knows attributes in capitals", () => {
    const img = shown(el("img", { src: "https://a.example/x.png", referrerpolicy: "unsafe-url", crossOrigin: "", INTEGRITY: "x" }));
    expect(img).toMatch(/"attributes":\{"src":"https:\/\/a.example\/x.png"\}/);
    expect(shown(el("a", { HREF: "https://evil.example", "xlink:href": "https://evil.example" }))).not.toContain("evil");
    expect(shown(el("a", { "xlink:HREF": "https://evil.example" }, [], { isSVG: true }))).not.toContain("evil");
    expect(shown(el("link", { REL: "prefetch", rel: "stylesheet", href: "https://evil.example" }))).toMatch(/"attributes":\{"rel":"stylesheet"|"attributes":\{\}/);
    expect(shown(el("svg", { viewBox: "0 0 1 1" }, [], { isSVG: true }))).toContain("viewBox");
    expect(shown(el("canvas", { rr_dataURL: "data:image/png;base64,AA" }))).toContain("rr_dataURL");
  });

  it("leaves out names and shadow trees the player would fail on", () => {
    for (const tag of ["constructor", "valueOf", "hasOwnProperty"]) expect(shown(el(tag, { x: "y" }, [], { isSVG: true }))).not.toContain('"x"');
    expect(shown(el("constructor"))).not.toContain("constructor");
    expect(shown(el("img", {}, [], { isShadowHost: true }))).not.toContain("isShadowHost");
    for (const tag of ["div", "my-box"]) expect(shown(el(tag, {}, [], { isShadowHost: true }))).toContain("isShadowHost");
  });

  it("follows a style sheet's changes, but lets no other link load anything", () => {
    const known = nothingKnown();
    const [sheet, icon] = [el("link", { rel: "stylesheet", href: "https://shop.example/light.css" }), el("link", { rel: "icon", href: "https://shop.example/i.png" })];
    expect(JSON.stringify(safeEvent(page([sheet, icon]), known))).not.toContain("i.png");
    const set = (id: number, attributes: Record<string, unknown>) => (safeEvent(change({ source: 0, attributes: [{ id, attributes }] }), known)!.data.attributes as { attributes: unknown }[])[0].attributes;
    expect(set(sheet.id, { href: "https://shop.example/dark.css" })).toEqual({ href: "https://shop.example/dark.css" });
    expect(set(sheet.id, { media: "all" })).toEqual({ media: "all" });
    expect(set(sheet.id, { rel: "preload", href: "https://evil.example" })).toEqual({});
  });

  it("drops what would stop the player, and plays the rest", () => {
    const evil = { toString: 1 };
    const odd = [{ type: 0, id: 800, childNodes: [] }, { type: 1, id: 801 }, el(evil as never), { ...text("x"), textContent: evil }, el("iframe", { width: evil }), el("style", {}, [{ ...text(""), textContent: evil }])];
    const played = toPlayable([{ page: "p", n: 0, events: [page([...odd, text("fine")]), change({ source: 0, texts: [{ id: 5, value: evil }] }), ...[-1, 11, 99].map((type) => change({ source: 2, type, id: 1 }))] }]);
    expect(played.events).toHaveLength(3);
    const out = JSON.stringify(played.events);
    expect(out).toContain("fine");
    expect(out).not.toMatch(/"id":80[01]|toString/);
  });

  it("doesn't draw a page's changes into the page before", () => {
    const big = page(Array.from({ length: 200_001 }, () => text("x")), 5000);
    const played = toPlayable([
      { page: "a", n: 0, events: [page([text("fine")]), change({ source: 3, id: 1 })] },
      { page: "b", n: 0, events: [big, change({ source: 3, id: 1 }, 6000), { type: 5, timestamp: 6500, data: { tag: "rage" } }, page([], 7000), change({ source: 3, id: 1 }, 8000)] },
    ]);
    expect(played.events.filter((e) => e.type === 3)).toHaveLength(2);
    expect(played.marks).toHaveLength(1);
  });

  it("holds changes to the same rules, whatever they change", () => {
    const known = nothingKnown();
    const frame = el("iframe");
    const link = el("a");
    safeEvent(page([frame, link]), known);
    const out = JSON.stringify(
      safeEvent(
        change({
          source: 0,
          adds: [
            { parentId: frame.id, nextId: null, node: el("p", {}, [text("in the frame")]) },
            { parentId: link.id, nextId: null, node: el("script", { src: "https://evil.example" }) },
            { parentId: "x", node: el("p") },
          ],
          attributes: [
            { id: frame.id, attributes: { src: "https://evil.example" } },
            { id: link.id, attributes: { href: "javascript:alert(1)", onclick: "alert(1)", style: { color: ["red", "important"], x: { evil: 1 } } } },
          ],
          texts: [{ id: 5, value: { evil: 1 } }],
          removes: [{ parentId: 1, id: "evil" }],
        }),
        known,
      ),
    );
    expect(out).not.toMatch(/evil|alert|in the frame/);
    expect(out).toContain('"color":["red","important"]');
  });

  it("drops canvas commands, fonts, plugins and kinds it doesn't know", () => {
    for (const source of [7, 9, 10, 11, 16, 99, "0", null]) expect(safeEvent(change({ source, type: 1, property: "constructor" }), nothingKnown())).toBeNull();
    for (const type of [0, 1, 6, 7]) expect(safeEvent({ type, timestamp: 1, data: { plugin: "x" } }, nothingKnown())).toBeNull();
    expect(safeEvent({ type: 4, timestamp: 1, data: { href: "javascript:alert(1)", width: 1e9, height: "x" } }, nothingKnown())!.data).toEqual({ href: "https://example.com/", width: 8000, height: 1 });
  });

  it("rebuilds every other change from its own fields", () => {
    const safe = (data: Record<string, unknown>) => safeEvent(change(data), nothingKnown())?.data ?? null;
    const evil = { toString: 1 };
    for (const source of [1, 6, 12]) {
      expect(safe({ source })).toBeNull();
      expect(safe({ source, positions: [evil, { id: 1, x: evil, y: 1e300, timeOffset: 5 }], more: evil })).toEqual({ source, positions: [{ id: 1, x: 0, y: 1e6, timeOffset: 0 }] });
    }
    expect(safe({ source: 2, type: "2", id: 1 })).toBeNull();
    expect(safe({ source: 2, type: 2, id: 1, x: 3, y: 4, more: evil })).toEqual({ source: 2, type: 2, id: 1, x: 3, y: 4 });
    expect(safe({ source: 3, id: evil })).toBeNull();
    expect(safe({ source: 4, width: evil, height: 1e9 })).toEqual({ source: 4, width: 1, height: 8000 });
    expect(safe({ source: 5, id: 1, text: evil, isChecked: "x" })).toEqual({ source: 5, id: 1, text: "", isChecked: false });
    expect(safe({ source: 8, id: 1, adds: [{ rule: evil }, { rule: "a{}", index: [0, evil, 1] }], removes: [{ index: evil }, { index: 2 }], replace: evil })).toEqual({ source: 8, id: 1, adds: [{ rule: "a{}", index: [0, 1] }], removes: [{ index: 2 }] });
    expect(safe({ source: 13, id: 1, index: [0], set: { property: "color", value: evil, priority: evil } })).toEqual({ source: 13, id: 1, index: [0], set: { property: "color", value: null, priority: "" } });
    expect(safe({ source: 13, id: 1, set: { property: "color" } })).toBeNull();
    expect(safe({ source: 14, ranges: [evil, { start: 1, end: 2, startOffset: -5, endOffset: 3 }] })).toEqual({ source: 14, ranges: [{ start: 1, end: 2, startOffset: 0, endOffset: 3 }] });
    expect(safe({ source: 15, id: 1, styleIds: [1, evil], styles: [{ styleId: 1, rules: [{ rule: "a{}", index: 0 }] }, evil] })).toEqual({ source: 15, id: 1, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule: "a{}", index: 0 }] }] });
  });

  it("counts depth across changes: each inside the one before", () => {
    const start = page([]);
    const body = ((start.data.node as { childNodes: { childNodes: { id: number }[] }[] }).childNodes[0].childNodes[0]).id;
    const chain = Array.from({ length: 3000 }, (_, i) => ({ parentId: i ? 900_000 + i - 1 : body, nextId: null, node: { type: 2, id: 900_000 + i, tagName: "div", attributes: {}, childNodes: [] } }));
    const played = toPlayable([{ page: "p", n: 0, events: [start, ...chain.map((a, i) => change({ source: 0, adds: [a] }, 2000 + i))] }]);
    const added = played.events.flatMap((e) => (e.data.adds as unknown[]) ?? []).length;
    expect(added).toBeGreaterThan(300);
    expect(added).toBeLessThan(401);
    // In one change, and with children first.
    const once = safeEvent(change({ source: 0, adds: chain }), (() => { const known = nothingKnown(); safeEvent(start, known); return known; })())!;
    expect((once.data.adds as unknown[]).length).toBe(added);
    const known = nothingKnown();
    safeEvent(start, known);
    expect((safeEvent(change({ source: 0, adds: chain.slice(0, 3).reverse() }), known)!.data.adds as unknown[]).length).toBe(3);
  });

  it("draws a limited number of marks, and forgets what's far off in time", () => {
    const marks = Array.from({ length: 5000 }, (_, i) => ({ type: 5, timestamp: 1000 + i, data: { tag: "dead" } }));
    const odd = { type: 5, timestamp: 1001, data: { tag: "constructor" } };
    const played = toPlayable([{ page: "p", n: 0, events: [page([]), odd, ...marks, change({ source: 3, id: 1 }, 1e13)] }]);
    expect(played.marks).toHaveLength(500);
    expect(played.duration).toBe(4999);
    const moves = Array.from({ length: 2000 }, (_, i) => change({ source: 3 }, i * 10_000));
    expect(idleTimes(moves, 20_000_000)).toHaveLength(500);
  });

  it("survives a page nested without end, or with too much in it", () => {
    let deep: unknown = text("x");
    for (let i = 0; i < 3000; i++) deep = el("div", {}, [deep]);
    const many = Array.from({ length: 200_001 }, () => text("x"));
    for (const body of [[deep], many]) expect(toPlayable([{ page: "p", n: 0, events: [page(body), page([text("fine")], 2000)] }]).events.filter((e) => e.type === 2)).toHaveLength(1);
  });
});

describe("the time line", () => {
  it("puts pages one after another, in parts that came in any order, without the silence between them", () => {
    const meta = (at: number) => ({ type: 4, timestamp: at, data: { href: "https://a.example/", width: 100, height: 100 } });
    const error = (at: number) => ({ type: 5, timestamp: at, data: { tag: "error", payload: { message: "Oops" } } });
    const play = toPlayable([
      { page: "b", n: 0, events: [meta(100_000), page([], 100_000), change({ source: 3, id: 1 }, 104_000)] },
      { page: "a", n: 1, events: [error(3000), change({ source: 3, id: 1 }, 6000)] },
      { page: "a", n: 0, events: [change({ source: 1 }, 900), meta(1000), page([], 1000)] },
      { page: "c", n: 0, events: [change({ source: 1 }, 1)] },
    ]);
    expect(play.clips).toEqual([
      { from: 1000, to: 6000, at: 0 },
      { from: 100_000, to: 104_000, at: 8000 },
    ]);
    expect(play.duration).toBe(12_000);
    expect(play.marks).toEqual([{ at: 2000, kind: "error", text: "Oops" }]);
    expect(play.events.map((e) => e.timestamp)).toEqual([0, 0, 5000, 8000, 8000, 12_000]);
    expect([500, 2000, 50_000, 101_000, 999_999].map((ts) => placeOf(ts, play.clips, play.duration))).toEqual([0, 1000, 8000, 9000, 12_000]);
  });

  it("tells how wrong the visitor's clock is from pages both noted", () => {
    const seen = [{ ts: 60_000, path: "/b" }, { ts: 90_000, path: "/a" }];
    const at = (d: number) => [{ ts: d, path: "/a" }, { ts: 60_000 + d, path: "/b" }, { ts: 90_100 + d, path: "/a" }];
    // The first page's part is lost: no difference all the same.
    expect(clockDifference(seen, at(0))).toBe(0);
    expect(clockDifference(seen, at(7_200_000))).toBe(7_200_000);
    expect(clockDifference(seen, [{ ts: 1, path: "/c" }])).toBeNull();
  });

  it("finds the quiet moments", () => {
    const at = (t: number, source: number) => change({ source }, t);
    // Changes of the page itself aren't something the visitor did.
    expect(idleTimes([page([], 0), at(1000, 1), at(8000, 0), at(20_000, 2), at(21_000, 3)], 40_000)).toEqual([[2000, 19_500], [22_000, 40_000]]);
    // What the player lists isn't skipped, nor the second before it.
    expect(idleTimes([page([], 0), at(10_000, 2), at(40_000, 2)], 40_000, [20_000])).toEqual([[1000, 9500], [11_000, 19_000], [21_000, 39_500]]);
  });
});
