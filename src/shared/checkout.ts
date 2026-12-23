/**
 * How to pass the visitor's id at checkout, for each payment provider and framework. Used by the dashboard, and plain
 * data without imports, so that the server can use it too.
 */

export const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs";

type Lang = "js" | "php" | "python" | "ruby";

/** What the checkout is built with, and how it reads the visitor's cookie. */
export const FRAMEWORKS = [
  { id: "nextjs", name: "Next.js", lang: "js", read: `import { cookies } from "next/headers";\n\nconst visitorId = (await cookies()).get("openrev_visitor_id")?.value ?? "";` },
  { id: "node", name: "Node / Express", lang: "js", read: `// Needs the cookie-parser middleware\nconst visitorId = req.cookies.openrev_visitor_id ?? "";` },
  { id: "nuxt", name: "Nuxt", lang: "js", read: `const visitorId = getCookie(event, "openrev_visitor_id") ?? "";` },
  { id: "sveltekit", name: "SvelteKit", lang: "js", read: `const visitorId = cookies.get("openrev_visitor_id") ?? "";` },
  { id: "astro", name: "Astro", lang: "js", read: `const visitorId = Astro.cookies.get("openrev_visitor_id")?.value ?? "";` },
  {
    id: "request",
    name: "Remix, Hono, Workers",
    lang: "js",
    read: `const visitorId = request.headers.get("cookie")?.match(/(?:^|; )openrev_visitor_id=([^;]+)/)?.[1] ?? "";`,
  },
  // Not Laravel's request()->cookie(): it returns null for cookies that Laravel didn't encrypt itself.
  { id: "php", name: "PHP / Laravel", lang: "php", read: `$visitorId = $_COOKIE['openrev_visitor_id'] ?? '';` },
  { id: "django", name: "Django", lang: "python", read: `visitor_id = request.COOKIES.get("openrev_visitor_id", "")` },
  { id: "flask", name: "Flask", lang: "python", read: `visitor_id = request.cookies.get("openrev_visitor_id", "")` },
  { id: "rails", name: "Rails", lang: "ruby", read: `visitor_id = cookies[:openrev_visitor_id].to_s` },
  { id: "browser", name: "In the browser", lang: "js", read: `const visitorId = window.openrev?.visitorId?.() ?? "";` },
] as const satisfies readonly { id: string; name: string; lang: Lang; read: string }[];
export type Framework = (typeof FRAMEWORKS)[number]["id"];

interface CheckoutField {
  /** Where the id goes, from the outside in. */
  path: string[];
  /** Said above it, when it isn't always needed. */
  note?: string;
}

interface ProviderCheckout {
  name: string;
  /** What the code creates: "Add this to …". */
  target: string;
  /** Null: no code is needed or possible, and `plain` says what to do. */
  fields: CheckoutField[] | null;
  /** The same for Paddle.js, whose names differ from the API's. */
  browser?: { target: string; fields: CheckoutField[] };
  /** What works without code. */
  plain?: string;
}

const METADATA: CheckoutField[] = [{ path: ["metadata"] }];

export const CHECKOUTS: Record<string, ProviderCheckout> = {
  stripe: {
    name: "Stripe",
    target: "the Checkout Session you create",
    fields: [{ path: ["metadata"] }, { path: ["subscription_data", "metadata"], note: "Only for subscriptions, so that renewals are traced too" }],
    plain: "Without code: use a Stripe Payment Link on your website, or end your success URL with ?session_id={CHECKOUT_SESSION_ID}. OpenRev does the rest.",
  },
  polar: {
    name: "Polar",
    target: "the checkout you create",
    fields: METADATA,
    plain: "Without code: end the success URL of your checkout link with ?checkout_id={CHECKOUT_ID}. The page has to run the OpenRev script.",
  },
  dodo: { name: "Dodo Payments", target: "the checkout session you create", fields: METADATA, plain: "Without code: send buyers back to a page that runs the OpenRev script." },
  creem: { name: "Creem", target: "the checkout you create", fields: METADATA, plain: "Without code: send buyers back to a page that runs the OpenRev script." },
  lemonsqueezy: {
    name: "Lemon Squeezy",
    target: "the attributes of the checkout you create",
    fields: [{ path: ["checkout_data", "custom"] }],
    plain: "Links to lemonsqueezy.com checkouts on your website need no code: OpenRev adds the id when they're clicked.",
  },
  paddle: {
    name: "Paddle",
    target: "the transaction you create",
    fields: [{ path: ["custom_data"] }],
    browser: { target: "Paddle.Checkout.open()", fields: [{ path: ["customData"] }] },
  },
  razorpay: { name: "Razorpay", target: "the order or subscription you create", fields: [{ path: ["notes"] }] },
  paystack: { name: "Paystack", target: "the transaction you initialize", fields: METADATA },
  shopify: {
    name: "Shopify",
    target: "",
    fields: null,
    plain: "Check that the OpenRev script is in your theme (layout/theme.liquid). It then adds the visitor to the cart by itself.",
  },
  woocommerce: { name: "WooCommerce", target: "", fields: null, plain: "Add the PHP snippet from the WooCommerce guide. It saves the visitor's id on each order." },
  gumroad: {
    name: "Gumroad",
    target: "",
    fields: null,
    plain: "Link to your product with its gumroad.com address on a page that runs the OpenRev script. On a custom domain, add the id to the link yourself.",
  },
  api: { name: "Payments API", target: "the payment you send to OpenRev", fields: [{ path: [] }] },
  custom: { name: "your payment provider", target: "the checkout you create", fields: METADATA },
};

export function checkoutFor(provider: string): ProviderCheckout {
  return Object.hasOwn(CHECKOUTS, provider) ? CHECKOUTS[provider] : CHECKOUTS.custom;
}

/** The guide for a provider in the docs. */
export function checkoutGuide(provider: string): string {
  if (provider === "api") return `${DOCS}/api/README.md#post-payments`;
  return `${DOCS}/revenue/${Object.hasOwn(CHECKOUTS, provider) ? provider : "custom"}.md`;
}

function literal(lang: Lang, path: string[], key: string): string {
  const value = lang === "js" ? "visitorId" : lang === "php" ? "$visitorId" : "visitor_id";
  const pair = (k: string, v: string) => (lang === "php" ? `'${k}' => ${v}` : lang === "python" ? `"${k}": ${v}` : `${k}: ${v}`);
  const wrap = (inner: string) => (lang === "php" ? `[${inner}]` : lang === "python" ? `{${inner}}` : `{ ${inner} }`);
  return [...path].reverse().reduce((inner, k) => pair(k, wrap(inner)), pair(key, value));
}

/** The code that passes the visitor's id, or null for providers that need none. */
export function checkoutCode(provider: string, framework: Framework): string | null {
  const checkout = checkoutFor(provider);
  const { target, fields } = framework === "browser" && checkout.browser ? checkout.browser : checkout;
  if (!fields) return null;
  const f = FRAMEWORKS.find((x) => x.id === framework) ?? FRAMEWORKS[0];
  const comment = f.lang === "python" || f.lang === "ruby" ? "#" : "//";
  const key = provider === "api" ? "visitor_id" : "openrev_visitor_id";
  const lines = fields.flatMap((x) => [...(x.note ? [`${comment} ${x.note}:`] : []), `${literal(f.lang, x.path, key)},`]);
  return `${f.read}\n\n${comment} Add this to ${target}:\n${lines.join("\n")}`;
}
