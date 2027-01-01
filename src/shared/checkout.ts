/**
 * How to pass the visitor's id at checkout, for each payment provider and framework. Used by the dashboard, and plain
 * data without imports, so that the server can use it too.
 */

export const DOCS = "https://github.com/CrowdLinker/OpenRev/blob/main/docs";

type Lang = "js" | "php" | "python" | "ruby";

/**
 * What the checkout is built with, and how it reads the visitor's cookie. "none" when a buyer blocks the script: some
 * providers refuse a checkout with an empty value (Polar), and OpenRev never takes it for an id.
 */
export const FRAMEWORKS = [
  { id: "nextjs", name: "Next.js", lang: "js", read: `import { cookies } from "next/headers";\n\nconst visitorId = (await cookies()).get("openrev_visitor_id")?.value ?? "none";` },
  { id: "node", name: "Node / Express", lang: "js", read: `// Needs the cookie-parser middleware\nconst visitorId = req.cookies.openrev_visitor_id ?? "none";` },
  { id: "nuxt", name: "Nuxt", lang: "js", read: `const visitorId = getCookie(event, "openrev_visitor_id") ?? "none";` },
  { id: "sveltekit", name: "SvelteKit", lang: "js", read: `const visitorId = cookies.get("openrev_visitor_id") ?? "none";` },
  { id: "astro", name: "Astro", lang: "js", read: `const visitorId = Astro.cookies.get("openrev_visitor_id")?.value ?? "none";` },
  {
    id: "request",
    name: "Remix, Workers",
    lang: "js",
    read: `const visitorId = request.headers.get("cookie")?.match(/(?:^|; )openrev_visitor_id=([^;]+)/)?.[1] ?? "none";`,
  },
  { id: "hono", name: "Hono", lang: "js", read: `import { getCookie } from "hono/cookie";\n\nconst visitorId = getCookie(c, "openrev_visitor_id") ?? "none";` },
  // Not Laravel's request()->cookie(): it returns null for cookies that Laravel didn't encrypt itself.
  { id: "php", name: "PHP / Laravel", lang: "php", read: `$visitorId = $_COOKIE['openrev_visitor_id'] ?? 'none';` },
  { id: "django", name: "Django", lang: "python", read: `visitor_id = request.COOKIES.get("openrev_visitor_id", "none")` },
  { id: "flask", name: "Flask", lang: "python", read: `visitor_id = request.cookies.get("openrev_visitor_id", "none")` },
  { id: "rails", name: "Rails", lang: "ruby", read: `visitor_id = cookies[:openrev_visitor_id] || "none"` },
  { id: "browser", name: "In the browser", lang: "js", read: `const visitorId = window.openrev?.visitorId?.() ?? "none";` },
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
  /** For a checkout opened by code on the page itself. The others need a secret key, so their code runs on a server. */
  browser?: { target: string; fields: CheckoutField[] };
  /** What works without code. */
  plain?: string;
  /** Said below the code. */
  hint?: string;
  /** Sold in an app, which has no cookies and no checkout page. */
  app?: boolean;
  /** Whether Settings → Revenue can import the payment history. */
  imports?: boolean;
}

const METADATA: CheckoutField[] = [{ path: ["metadata"] }];

export const CHECKOUTS: Record<string, ProviderCheckout> = {
  stripe: {
    name: "Stripe",
    imports: true,
    target: "the Checkout Session you create",
    fields: [{ path: ["metadata"] }, { path: ["subscription_data", "metadata"], note: "Only for subscriptions, so that renewals are traced too" }],
    plain: "Without code: use a Stripe Payment Link on your website, or end your success URL with ?session_id={CHECKOUT_SESSION_ID}. OpenRev does the rest.",
  },
  polar: {
    name: "Polar",
    imports: true,
    target: "the checkout you create",
    fields: METADATA,
    plain: "Without code: end the success URL of your checkout link with ?checkout_id={CHECKOUT_ID}. The page has to run the OpenRev script.",
  },
  dodo: { name: "Dodo Payments", imports: true, target: "the checkout session you create", fields: METADATA, plain: "Without code: send buyers back to a page that runs the OpenRev script." },
  creem: { name: "Creem", target: "the checkout you create", fields: METADATA, plain: "Without code: send buyers back to a page that runs the OpenRev script." },
  lemonsqueezy: {
    name: "Lemon Squeezy",
    imports: true,
    target: "the attributes of the checkout you create",
    fields: [{ path: ["checkout_data", "custom"] }],
    plain: "Links to lemonsqueezy.com checkouts on your website need no code: OpenRev adds the id when they're clicked.",
  },
  paddle: {
    name: "Paddle",
    imports: true,
    target: "the transaction you create",
    fields: [{ path: ["custom_data"] }],
    browser: { target: "Paddle.Checkout.open()", fields: [{ path: ["customData"] }] },
  },
  razorpay: { name: "Razorpay", target: "the order or subscription you create", fields: [{ path: ["notes"] }] },
  paystack: {
    name: "Paystack",
    imports: true,
    target: "the transaction you initialize",
    fields: METADATA,
    browser: { target: "the transaction you start with Paystack's popup", fields: METADATA },
  },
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
  revenuecat: {
    name: "RevenueCat",
    target: "",
    fields: null,
    app: true,
    plain: "Add one line to your app that gives RevenueCat the visitor's id, as in the RevenueCat guide. It comes after the lines that start OpenRev and RevenueCat.",
  },
  api: { name: "Payments API", target: "the payment you send to OpenRev", fields: [{ path: [] }], hint: "Read the id when the buyer checks out and keep it with the order: a webhook from your payment provider doesn't have the buyer's cookies." },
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

/** The frameworks a provider's checkout can be made with. */
export function frameworksFor(provider: string) {
  return FRAMEWORKS.filter((f) => f.id !== "browser" || checkoutFor(provider).browser);
}

/** A subscription created without a checkout. */
const SUBSCRIPTION = { target: "the subscription you create", fields: METADATA };

/** The code that passes the visitor's id, or null for providers that need none. `what` is what the person's code creates. */
export function checkoutCode(provider: string, framework: Framework, what: "checkout" | "subscription" = "checkout"): string | null {
  const checkout = checkoutFor(provider);
  const frameworks = frameworksFor(provider);
  const f = frameworks.find((x) => x.id === framework) ?? frameworks[0];
  const { target, fields } = what === "subscription" ? SUBSCRIPTION : (f.id === "browser" && checkout.browser) || checkout;
  if (!fields) return null;
  const comment = f.lang === "python" || f.lang === "ruby" ? "#" : "//";
  const key = provider === "api" ? "visitor_id" : "openrev_visitor_id";
  const lines = fields.flatMap((x) => [...(x.note ? [`${comment} ${x.note}:`] : []), `${literal(f.lang, x.path, key)},`]);
  return `${f.read}\n\n${comment} Add this to ${target}:\n${lines.join("\n")}`;
}
