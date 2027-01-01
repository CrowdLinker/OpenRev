import { afterEach, describe, expect, it, vi } from "vitest";
import { isBot } from "../src/server/lib/bots";
import { CRAWLERS } from "../src/server/lib/crawlers";
import { convertMinor, FETCH_TIMEOUT_MS, getRates } from "../src/server/lib/currency";
import { testDb } from "./helpers";

describe("isBot", () => {
  it("counts people on CUBOT phones and in the Flipboard app as visitors", () => {
    for (const ua of [
      "Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG 9 Build/TP1A.220624.014) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (Linux; Android 11; CUBOT NOTE 20 PRO) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Flipboard/4.3.26",
    ]) {
      expect(isBot(ua), ua).toBe(false);
    }
  });

  it("still drops crawlers, Flipboard's and one that names a CUBOT phone included", () => {
    for (const ua of [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.11; rv:49.0) Gecko/20100101 Firefox/49.0 (FlipboardProxy/1.2; +http://flipboard.com/browserproxy)",
      "Mozilla/5.0 (compatible; FlipboardRSS/1.2; +http://flipboard.com/browserproxy)",
      "Mozilla/5.0 (Linux; Android 13; CUBOT P80) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 (compatible; AhrefsBot/7.0)",
    ]) {
      expect(isBot(ua), ua).toBe(true);
    }
  });

  it("knows every crawler that OpenRev counts, also one that looks like a browser", () => {
    for (const { name } of CRAWLERS) {
      for (const ua of [
        `${name}/1.0 (+/documentation)`,
        `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${name}/1.0) Chrome/131.0.0.0 Safari/537.36`,
      ])
        expect(isBot(ua), ua).toBe(true);
    }
  });

  it("takes no browser for a crawler, those of the crawlers' companies included", () => {
    for (const ua of [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/343.0 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (Linux; Android 11; KFTRWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/130.4.1 like Chrome/130.0.0.0 Safari/537.36",
      "Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/490.0.0.0;]",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 358.0.0.0 (iPhone15,2; iOS 18_1; en_US; scale=3.00)",
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile DuckDuckGo/5 Safari/537.36",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 YaBrowser/24.12.0 Safari/537.36",
      "Mozilla/5.0 (Linux; Android 13; V2230) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/97.0 Mobile Safari/537.36 baiduboxapp/13.70",
    ])
      expect(isBot(ua), ua).toBe(false);
  });
});

describe("exchange rates", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("converts Kuwaiti dinar (three decimals) without live rates", () => {
    // 10.000 KWD at 0.31 per dollar.
    expect(convertMinor(10_000, "KWD", "USD", {})).toBe(3226);
    expect(convertMinor(3100, "USD", "KWD", {})).toBe(9610);
  });

  it("gives each rate source a time limit, and uses the built-in rates when none answers in time", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: { signal?: AbortSignal }) => {
      signals.push(init?.signal);
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    // A day no other test uses: rates are cached per day in memory.
    const rates = await getRates(await testDb(), Date.UTC(2031, 2, 14));
    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
    expect(FETCH_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    expect(rates.EUR).toBe(0.92);
    expect(rates.KWD).toBe(0.31);
  });
});
