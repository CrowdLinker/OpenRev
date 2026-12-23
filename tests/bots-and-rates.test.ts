import { afterEach, describe, expect, it, vi } from "vitest";
import { isBot } from "../src/server/lib/bots";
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
