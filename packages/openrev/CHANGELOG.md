# Changelog of openrev-cli

## Not released yet

- `openrev live` and `openrev payments` tell ads from free visits of the same source: "Google · ad". For the payments in
  `openrev live` it needs an OpenRev newer than 0.5.0.

## 0.4.0

- `openrev crawls send --ip` also sends the addresses in your access log, so that OpenRev can tell real crawlers from
  fake ones. It needs OpenRev 0.5.0 or later; an older server ignores the addresses. Use it only if the first field of
  your log is the visitor's address: behind a proxy it's often the proxy's.
- `openrev crawlers` shows how many requests of each crawler were real, once your server sends addresses.
- Sales from RevenueCat are shown with its name.

## 0.3.0

New commands. They need OpenRev 0.3.0 or later, and say so on an older server:

- `openrev profit`: costs next to the revenue they brought in, by channel, source, campaign, ad group or ad.
- `openrev traced`: how much of your revenue has a source, and why the rest has none.
- `openrev installs`: app installs by campaign, ad group or ad, and what those people paid since.
- `openrev speed`: how fast your pages load for visitors, which to fix first, and whether slow visits buy less.
- `openrev health`: what's wrong with your website and what to do about it, the worst first.

Changed:

- Text from your server is printed without terminal control characters. Campaign names and visitors' names come from
  anyone, and such characters could have changed what your terminal shows. `--json` writes them as `\u` escapes.
- Reports say when older days only have daily totals left.

## 0.2.0

The first version.
