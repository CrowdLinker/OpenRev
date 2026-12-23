import { describe, expect, it } from "vitest";
import { aiMessage, type AiMessage } from "../src/shared/ai-message";
import { FRAMEWORKS } from "../src/shared/checkout";
import { PROVIDERS } from "../src/server/providers";

const base: AiMessage = {
  domain: "example.com",
  websiteId: "site_1",
  scriptUrl: "https://stats.example.com/js/script.js",
  script: true,
  checkout: { provider: "stripe", framework: FRAMEWORKS[0].id },
  cookieless: false,
  dashboardUrl: "https://stats.example.com/sites/site_1",
};

describe("the message for AI coding tools", () => {
  it("has this website's script, the checkout's code and how to check it", () => {
    const text = aiMessage(base);
    expect(text).toContain('data-website-id="site_1" data-domain="example.com" src="https://stats.example.com/js/script.js"');
    expect(text).toContain("allow https://stats.example.com in script-src and connect-src");
    expect(text).toContain("openrev_visitor_id");
    expect(text).toContain("How to check it:");
    expect(text).toContain(base.dashboardUrl);
  });

  it("asks only for what's missing", () => {
    expect(aiMessage({ ...base, checkout: null })).not.toContain("Stripe");
    expect(aiMessage({ ...base, script: false })).not.toContain("<script");
  });

  it("doesn't ask for a cookie in cookieless mode", () => {
    const text = aiMessage({ ...base, cookieless: true });
    expect(text).not.toContain('cookie "openrev_visitor_id"');
    expect(text).toContain("without cookies");
  });

  it("doesn't send a checkout in the browser to the server", () => {
    const text = aiMessage({ ...base, checkout: { provider: "paddle", framework: "browser" } });
    expect(text).toContain("window.openrev");
    expect(text).not.toContain("Read the cookie in the request");
  });

  it("reads well for every provider and framework", () => {
    for (const provider of [...PROVIDERS.map((p) => p.id), "api"])
      for (const { id: framework } of FRAMEWORKS)
        for (const what of ["checkout", "subscription"] as const) {
          const text = aiMessage({ ...base, checkout: { provider, framework, what } });
          expect(text, `${provider} ${framework}`).not.toMatch(/undefined|null|\[object|\n\n\n| {2}\n/);
        }
  });
});
