import { checkoutCode, checkoutFor, checkoutGuide, DOCS, frameworksFor, type Framework } from "./checkout";

export interface AiMessage {
  domain: string;
  websiteId: string;
  /** The script's address; the events go to the same server. */
  scriptUrl: string;
  /** Ask for the script. Without it, the message is only about the checkout. */
  script: boolean;
  /** Ask for the checkout, for this provider. */
  checkout: { provider: string; framework: Framework; what?: "checkout" | "subscription" } | null;
  cookieless: boolean;
  /** Where the person sees whether it works. */
  dashboardUrl: string;
}

const block = (code: string, lang = "") => `\`\`\`${lang}\n${code}\n\`\`\``;

/** What a person pastes into an AI coding tool (Claude Code, Cursor, Lovable …), which then does the set-up in their project. */
export function aiMessage(m: AiMessage): string {
  const tasks: string[] = [];
  const checks: string[] = [];
  const server = new URL(m.scriptUrl).origin;

  if (m.script) {
    tasks.push(`Load the OpenRev script once on every page of the website, in the <head>:

${block(`<script defer data-website-id="${m.websiteId}" data-domain="${m.domain}" src="${m.scriptUrl}"></script>`, "html")}

Use the way this project adds scripts (in Next.js, next/script in the root layout) and keep the attributes as they are. If it is there already, don't add it again. If the project sets a Content-Security-Policy, allow ${server} in script-src and connect-src.`);
    checks.push("The script tag is in the HTML of the home page and of the page people see after paying.");
  }

  if (m.checkout) {
    const { provider, framework, what } = m.checkout;
    const c = checkoutFor(provider);
    const code = m.cookieless ? null : checkoutCode(provider, framework, what);
    const guide = `Guide: ${checkoutGuide(provider)}`;
    if (m.cookieless) {
      tasks.push(`This website uses OpenRev without cookies, so there is no visitor id to pass at checkout. Send buyers back to a page of the website after they pay, and make sure that page loads the OpenRev script. What works without cookies: ${DOCS}/guides/troubleshooting.md#payments-appear-as-unattributed`);
    } else if (code) {
      const known = frameworksFor(provider);
      const f = known.find((x) => x.id === framework) ?? known[0];
      const inBrowser = f.id === "browser";
      tasks.push(`Pass the visitor's id to ${c.name} when a buyer checks out. The OpenRev script keeps it in the cookie "openrev_visitor_id". Find every place where this project ${what === "subscription" ? "creates a subscription" : "starts a payment"} and add the id there. ${inBrowser ? "This is how it looks" : `This is how it looks in ${f.name}; in another framework, do the same its way`}:

${block(code, f.lang)}

${inBrowser ? "This runs in the buyer's browser, where the checkout is opened." : "Read the cookie in the request that starts the checkout, not in a webhook: a webhook has no buyer's cookies."} Keep everything that is passed already, such as other metadata.
${guide}`);
      checks.push(`Start a checkout in ${c.name}'s test mode, if it has one, from a page that loads the script. The value sent as ${provider === "api" ? "visitor_id" : "openrev_visitor_id"} must be the same as in the browser's openrev_visitor_id cookie, not "none".`);
    } else {
      tasks.push(`Make sure ${c.name} tells OpenRev which visitor bought. ${c.plain}\n${guide}`);
    }
  }

  checks.push(`Then I look at ${m.dashboardUrl}, which shows whether it arrived.`);
  return `Set up OpenRev (web analytics that shows which visits lead to sales) in this project, for ${m.domain}.

${tasks.map((t, i) => (tasks.length > 1 ? `${i + 1}. ${t}` : t)).join("\n\n")}

Change nothing else, add no packages, and don't put any secret key in code that runs in the browser. If you can't find where something belongs, ask me.

How to check it:
${checks.map((c) => `- ${c}`).join("\n")}

When you're done, tell me which files you changed and what I still have to do myself.`;
}

