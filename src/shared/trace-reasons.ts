import { checkoutFor, checkoutGuide, DOCS } from "./checkout";

/**
 * Why a sale has no source, in plain words, and what fixes it. The reasons are those of
 * src/server/services/match.ts; a test checks that each has its words here.
 */
export interface TraceReason {
  /** Shown beside the sale. */
  label: string;
  /** What happened. */
  why: string;
  /** What to do about the next sales. */
  fix: string;
  /** Passing the visitor's id at checkout fixes it: show the code for the provider. */
  checkout?: "checkout" | "subscription";
  link?: { text: string; href: string };
}

export function traceReason(reason: string | null | undefined, provider: string): TraceReason {
  const r = words(reason, provider);
  const { fields, plain } = checkoutFor(provider);
  // Shopify, WooCommerce and Gumroad: there's no checkout code of your own to change.
  return r.checkout && !fields && plain ? { ...r, fix: plain, checkout: undefined } : r;
}

function words(reason: string | null | undefined, provider: string): TraceReason {
  const { name, imports } = checkoutFor(provider);
  const guide = { text: `${name === "your payment provider" ? "Custom provider" : name} guide`, href: checkoutGuide(provider) };
  switch (reason) {
    case "erased":
      return {
        label: "Erased person",
        why: "You erased this customer. The amount still counts, without their name or visits.",
        fix: "Nothing to fix.",
      };
    case "before_script":
      return {
        label: "Before OpenRev",
        why: "OpenRev hadn't seen any visit to your website yet when this customer first bought.",
        fix: "Nothing to fix for older sales. If the sale is new, check that the script is on your website.",
        link: { text: "Check the script", href: `${DOCS}/guides/troubleshooting.md#no-data-at-all` },
      };
    case "no_visitor_id":
      return {
        label: "Checkout didn't say who bought",
        why: `${name} sent the sale without a visitor id, so OpenRev can't tell which visit led to it.`,
        fix: "Pass the visitor's id when you create the checkout.",
        checkout: "checkout",
        link: guide,
      };
    case "script_blocked":
      return {
        label: "Script probably blocked",
        why: "Most of your other recent sales carry a visitor id, so your checkout works. This buyer's browser probably blocked the script.",
        fix: "Serve the script from your own domain: ad blockers then leave it alone.",
        link: { text: "Set up a proxy", href: `${DOCS}/tracking/proxy.md` },
      };
    case "unknown_visitor_id":
      return {
        label: "Checkout sent another id",
        why: "The checkout sent an id that isn't a visitor of this website. Often it's your app's own user id.",
        fix: "Send the value of the openrev_visitor_id cookie. You can keep your own id beside it.",
        checkout: "checkout",
        link: guide,
      };
    case "no_visit":
      return {
        label: "No visit before the sale",
        why: "OpenRev knows this customer, but saw no visit before they paid.",
        fix: "Check that the script is on every page people see before they pay.",
        link: { text: "Install the script", href: `${DOCS}/tracking/install.md` },
      };
    case "visit_deleted":
      return {
        label: "Visit deleted",
        why: "OpenRev had the visit, and deleted it since because it was old.",
        fix: "Keep visits for longer with RETENTION_DAYS.",
        link: { text: "Settings of your instance", href: `${DOCS}/self-hosting/configuration.md` },
      };
    case "shared_email":
      return {
        label: "Several visitors share the email",
        why: "More than one visitor has this buyer's email, and OpenRev doesn't guess which one paid.",
        fix: "Pass the visitor's id when you create the checkout.",
        checkout: "checkout",
        link: guide,
      };
    case "outside_website":
      return { label: "Not sold on your website", why: `${name} says this was an invoice, a point-of-sale order or an order made by hand.`, fix: "Nothing to fix: no visit led to it." };
    case "no_checkout":
      return {
        label: "Subscription made without a checkout",
        why: "Your code created this subscription itself, without Stripe Checkout, and it carries no visitor id.",
        fix: "Add the id to the metadata of the subscription you create.",
        checkout: "subscription",
        link: guide,
      };
    case "earlier_sale_untraced":
      return { label: "First sale has no source", why: "This renewal or refund belongs to a sale that has no source itself.", fix: "Look at that customer's first sale: what fixes it fixes the next ones." };
    case "earlier_sale_missing":
      return {
        label: "First sale unknown",
        why: "OpenRev doesn't have the sale this belongs to. It's from before you connected the provider, or the customer started with a free trial.",
        fix: `${imports ? "For older customers, import your payment history in Settings → Revenue. " : ""}For new ones, pass the visitor's id when you create the checkout.`,
        checkout: "checkout",
        link: guide,
      };
    case "cookieless":
      return {
        label: "Cookieless mode",
        why: "Without cookies there's no visitor id to pass at checkout, and nothing else told who paid.",
        fix: "Send buyers back to a success page that runs the script, or tell OpenRev their email.",
        link: { text: "What works without cookies", href: `${DOCS}/guides/troubleshooting.md#payments-appear-as-unattributed` },
      };
    case null:
    case undefined:
      return { label: "Not checked yet", why: "OpenRev is still looking at older payments.", fix: "Come back in a while." };
    default:
      return {
        label: "Reason unknown",
        why: "What OpenRev has stored about this sale doesn't say why.",
        fix: "New sales tell more. Passing the visitor's id at checkout prevents most cases.",
        checkout: "checkout",
        link: guide,
      };
  }
}
