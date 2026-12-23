import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Avatar } from "../src/dashboard/components/ui";

// The image a website sends with identify() can be any https address. Loading it in the dashboard would tell that
// address's server when a member looks at the visitor, and from which IP address.
describe("visitor avatars", () => {
  it("shows initials and never loads the identify image", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { name: "Jane Doe", image: "https://tracker.example/pixel.png?member" }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("tracker.example");
    expect(html).toContain("JD");
  });

  it("keeps an emoji at the start of a name whole", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { name: "😀 Smith" }));
    expect(html).toContain("😀S");
    expect(html).not.toContain("\ufffd");
    expect(html).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});
