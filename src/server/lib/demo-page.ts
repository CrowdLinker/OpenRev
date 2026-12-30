/**
 * What a demo instance (DEMO_MODE) adds to the dashboard's HTML: a slim bar that says the data is made up, with up to
 * two links, and a title, description and picture for shared links. The server writes them into the page, so the bar is
 * there from the first moment and nothing moves down for it. Without DEMO_MODE the page stays as it was built.
 */

export interface DemoPage {
  links: { text: string; url: string }[];
  title: string;
  description: string;
  /** An http(s) address, or undefined for OpenRev's own picture. */
  image?: string;
}

type Env = Record<string, string | undefined>;
const LINKS = ["DEMO_LINK", "DEMO_LINK_2"] as const;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function webAddress(value: string | undefined): string | null {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** "Text | https://example.com" */
function link(value: string | undefined): { text: string; url: string } | null {
  const at = value?.lastIndexOf("|") ?? -1;
  if (at < 0) return null;
  const text = value!.slice(0, at).trim();
  const url = webAddress(value!.slice(at + 1));
  return text && url ? { text, url } : null;
}

/** The demo's settings, or undefined when this isn't a demo instance. */
export function demoPageFromEnv(env: Env): DemoPage | undefined {
  if (env.DEMO_MODE !== "true") return undefined;
  return {
    links: LINKS.map((name) => link(env[name])).filter((l) => l !== null),
    title: env.DEMO_TITLE?.trim() || "OpenRev demo",
    description: env.DEMO_DESCRIPTION?.trim() || "Look around a dashboard with made-up data: visitors, revenue and where it comes from.",
    image: webAddress(env.DEMO_IMAGE) ?? undefined,
  };
}

/** What's wrong with the settings, for the log. They're ignored then. */
export function demoPageProblems(env: Env): string[] {
  if (env.DEMO_MODE !== "true") return [];
  return [
    ...LINKS.filter((name) => env[name]?.trim() && !link(env[name])).map((name) => `${name} must be a text and an address, like "Our website | https://example.com": it is ignored`),
    ...(env.DEMO_IMAGE?.trim() && !webAddress(env.DEMO_IMAGE) ? ["DEMO_IMAGE must be an http(s) address: it is ignored"] : []),
  ];
}

const STYLE = `<style>
      #demo-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0 1rem; padding: 0.25rem 1rem; font-size: 0.8125rem; line-height: 1.25rem; text-align: center; background: #ede9fe; color: #2e1065; }
      #demo-bar p { margin: 0; padding: 0.125rem 0; }
      #demo-bar a { padding: 0.125rem 0.25rem; border-radius: 0.25rem; color: inherit; font-weight: 600; text-decoration: underline; text-underline-offset: 2px; }
      #demo-bar a:focus-visible { outline: 2px solid currentColor; }
      .dark #demo-bar { background: #2e1065; color: #ede9fe; }
      @media print { #demo-bar { display: none; } }
    </style>`;

/**
 * The dashboard's HTML with the demo's bar, title and picture. `base` is the instance's public address, its path
 * included: pictures of shared links need a whole address.
 */
export function withDemoPage(html: string, demo: DemoPage | undefined, base: string): string {
  if (!demo) return html;
  const [title, description, image] = [escape(demo.title), escape(demo.description), escape(demo.image ?? `${base}/demo-card.png`)];
  const head = [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:image" content="${image}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    STYLE,
  ].join("\n    ");
  // A share page can be in another website's frame, where these should leave the frame.
  const links = demo.links.map((l) => `<a href="${escape(l.url)}" target="_top">${escape(l.text)}</a>`).join("");
  const bar = `<aside id="demo-bar" aria-label="About this demo"><p>This is a demo with made-up data.</p>${links}</aside>`;
  // Functions, since "$&" in a replacement text has a meaning.
  return html
    .replace(/\s*<title>[^<]*<\/title>/i, "")
    .replace(/<\/head>/i, () => `  ${head}\n  </head>`)
    .replace(/<body(\s[^>]*)?>/i, (body) => `${body}\n    ${bar}`);
}
