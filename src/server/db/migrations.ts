import { splitSql, unlimitedReads, type Database } from "./types";

/**
 * Schema migrations. Every statement must be valid on both SQLite (D1 / node:sqlite)
 * and PostgreSQL. SQLite happily accepts BIGINT and DOUBLE PRECISION as type names.
 *
 * Migrations are applied automatically on startup (or on the first request on
 * Cloudflare Workers) so self-hosters never have to run a migration command.
 * Never edit a migration that has shipped: append a new one instead.
 * On D1 they run in batches, sometimes several in one, so each is only SQL that can run in a transaction.
 */
export const migrations: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "initial",
    sql: `
CREATE TABLE IF NOT EXISTS instance (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);

CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  currency TEXT NOT NULL DEFAULT 'USD',
  settings TEXT NOT NULL DEFAULT '{}',
  share_token TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS sites_domain ON sites (domain);
CREATE UNIQUE INDEX IF NOT EXISTS sites_share_token ON sites (share_token);

CREATE TABLE IF NOT EXISTS site_members (
  site_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, user_id)
);
CREATE INDEX IF NOT EXISTS site_members_user ON site_members (user_id);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS invites_site ON invites (site_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  name TEXT NOT NULL,
  user_id TEXT NOT NULL,
  site_id TEXT,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys (user_id);
CREATE INDEX IF NOT EXISTS api_keys_site ON api_keys (site_id);

CREATE TABLE IF NOT EXISTS visitors (
  site_id TEXT NOT NULL,
  id TEXT NOT NULL,
  first_seen BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  sessions INTEGER NOT NULL DEFAULT 0,
  user_id TEXT,
  name TEXT,
  email TEXT,
  image TEXT,
  props TEXT,
  PRIMARY KEY (site_id, id)
);
CREATE INDEX IF NOT EXISTS visitors_last_seen ON visitors (site_id, last_seen);
CREATE INDEX IF NOT EXISTS visitors_user ON visitors (site_id, user_id);
CREATE INDEX IF NOT EXISTS visitors_email ON visitors (site_id, email);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  duration BIGINT NOT NULL DEFAULT 0,
  pageviews INTEGER NOT NULL DEFAULT 0,
  goals INTEGER NOT NULL DEFAULT 0,
  is_new INTEGER NOT NULL DEFAULT 0,
  entry_page TEXT,
  exit_page TEXT,
  hostname TEXT,
  referrer TEXT,
  referrer_domain TEXT,
  source TEXT,
  channel TEXT NOT NULL,
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  utm_term TEXT,
  utm_content TEXT,
  ref TEXT,
  country TEXT,
  region TEXT,
  city TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  browser TEXT,
  browser_version TEXT,
  os TEXT,
  os_version TEXT,
  device TEXT,
  language TEXT
);
CREATE INDEX IF NOT EXISTS sessions_site_started ON sessions (site_id, started_at);
CREATE INDEX IF NOT EXISTS sessions_site_last_seen ON sessions (site_id, last_seen_at);
CREATE INDEX IF NOT EXISTS sessions_visitor ON sessions (site_id, visitor_id, started_at);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  type TEXT NOT NULL,
  name TEXT,
  path TEXT,
  hostname TEXT,
  props TEXT
);
CREATE INDEX IF NOT EXISTS events_site_ts ON events (site_id, ts);
CREATE INDEX IF NOT EXISTS events_site_type_ts ON events (site_id, type, ts);
CREATE INDEX IF NOT EXISTS events_session ON events (session_id);
CREATE INDEX IF NOT EXISTS events_visitor ON events (site_id, visitor_id, ts);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  type TEXT NOT NULL,
  amount BIGINT NOT NULL,
  currency TEXT NOT NULL,
  revenue BIGINT NOT NULL,
  revenue_currency TEXT NOT NULL,
  ts BIGINT NOT NULL,
  visitor_id TEXT,
  first_session_id TEXT,
  last_session_id TEXT,
  touch_session_id TEXT,
  customer_id TEXT,
  email TEXT,
  name TEXT,
  ref TEXT,
  subscription_id TEXT,
  description TEXT,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS payments_unique_tx ON payments (site_id, provider, transaction_id);
CREATE INDEX IF NOT EXISTS payments_site_ts ON payments (site_id, ts);
CREATE INDEX IF NOT EXISTS payments_visitor ON payments (site_id, visitor_id);
CREATE INDEX IF NOT EXISTS payments_ref ON payments (site_id, ref);
CREATE INDEX IF NOT EXISTS payments_customer ON payments (site_id, customer_id);

CREATE TABLE IF NOT EXISTS customers (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  visitor_id TEXT,
  email TEXT,
  name TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, provider, customer_id)
);

CREATE TABLE IF NOT EXISTS checkout_refs (
  site_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  session_id TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, ref)
);

CREATE TABLE IF NOT EXISTS integrations (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  name TEXT,
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  last_event_at BIGINT,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS integrations_site ON integrations (site_id);

CREATE TABLE IF NOT EXISTS funnels (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL,
  steps TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS funnels_site ON funnels (site_id);

CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  text TEXT NOT NULL,
  url TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_site_ts ON notes (site_id, ts);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  type TEXT NOT NULL,
  channel TEXT NOT NULL,
  config TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  last_triggered_at BIGINT
);
CREATE INDEX IF NOT EXISTS alerts_site ON alerts (site_id);

CREATE TABLE IF NOT EXISTS alert_history (
  id TEXT PRIMARY KEY,
  alert_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  status TEXT NOT NULL,
  message TEXT
);
CREATE INDEX IF NOT EXISTS alert_history_site ON alert_history (site_id, ts);

CREATE TABLE IF NOT EXISTS fx_rates (
  day TEXT PRIMARY KEY,
  base TEXT NOT NULL,
  rates TEXT NOT NULL,
  fetched_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  name TEXT PRIMARY KEY,
  last_run_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL
);
`,
  },
  {
    id: 2,
    name: "subscription billing interval",
    // How often a subscription payment recurs, when the provider says so. MRR uses it to spread a payment over
    // its period; for payments without it the interval is inferred from the gaps between renewals.
    sql: `
ALTER TABLE payments ADD COLUMN billing_interval TEXT;
ALTER TABLE payments ADD COLUMN billing_interval_count INTEGER;
CREATE INDEX IF NOT EXISTS payments_subscription ON payments (site_id, subscription_id);
`,
  },
  {
    id: 3,
    name: "imported history",
    // Daily totals imported from Plausible or Google Analytics, for the time before OpenRev. `dim` is '' for a day's
    // totals, else the dimension (source, page, country…) that `value` belongs to; `ts` is the start of that day in the
    // website's timezone. Each chunk of rows is recorded in import_chunks so a retried upload isn't counted twice.
    sql: `
CREATE TABLE IF NOT EXISTS imports (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  date_from TEXT NOT NULL,
  date_to TEXT NOT NULL,
  config TEXT,
  cursor TEXT,
  imported_rows INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS imports_site ON imports (site_id);
CREATE TABLE IF NOT EXISTS imported_stats (
  site_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  dim TEXT NOT NULL,
  value TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '',
  visitors INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  pageviews INTEGER NOT NULL DEFAULT 0,
  bounces INTEGER NOT NULL DEFAULT 0,
  duration BIGINT NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (import_id, ts, dim, value, meta)
);
CREATE INDEX IF NOT EXISTS imported_stats_site ON imported_stats (site_id, dim, ts);
CREATE TABLE IF NOT EXISTS import_chunks (
  import_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (import_id, seq)
);
`,
  },
  {
    id: 4,
    name: "google search console",
    // A website's Search Console connection (the property and an encrypted service account key) and the clicks,
    // impressions and positions it reports per day, query and landing page. `position` is a sum weighted by
    // impressions, so averages can be taken over any range. `oldest`/`newest` are the days synced so far.
    sql: `
CREATE TABLE IF NOT EXISTS search_console (
  site_id TEXT PRIMARY KEY,
  property TEXT NOT NULL,
  config TEXT NOT NULL,
  oldest TEXT,
  newest TEXT,
  recent_synced_at BIGINT,
  last_error TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_stats (
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  query TEXT NOT NULL,
  page TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, ts, query, page)
);
`,
  },
  {
    id: 5,
    name: "crawler hits",
    // Requests from known crawlers (AI crawlers and search engines), reported by the website's server, counted per
    // day, crawler and path. `ts` is the start of the day in the website's timezone.
    sql: `
CREATE TABLE IF NOT EXISTS crawler_stats (
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  bot TEXT NOT NULL,
  path TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, ts, bot, path)
);
`,
  },
  {
    id: 6,
    name: "social",
    sql: `
-- Posts that mention or link to the website (X, Hacker News), and the account handles whose profile links to it.
CREATE TABLE IF NOT EXISTS social_config (
  site_id TEXT PRIMARY KEY,
  config TEXT,
  keywords TEXT,
  handles TEXT,
  x_since_id TEXT,
  x_checked_at BIGINT,
  x_users_checked_at BIGINT,
  x_reads_month TEXT,
  x_reads INTEGER NOT NULL DEFAULT 0,
  x_monthly_cap INTEGER NOT NULL DEFAULT 2000,
  hn INTEGER NOT NULL DEFAULT 1,
  hn_checked_at BIGINT,
  last_error TEXT,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS social_posts (
  site_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  author TEXT,
  author_name TEXT,
  author_image TEXT,
  text TEXT,
  created_at BIGINT NOT NULL,
  likes INTEGER NOT NULL DEFAULT 0,
  reposts INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0,
  views INTEGER,
  links TEXT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, platform, id)
);
CREATE INDEX IF NOT EXISTS social_posts_created ON social_posts (site_id, created_at);
-- One row per page of the website a post (or a profile, kind 'bio') links to, to match visits by landing page.
CREATE TABLE IF NOT EXISTS social_links (
  site_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  post_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, platform, post_id, path)
);
CREATE INDEX IF NOT EXISTS social_links_path ON social_links (site_id, platform, path, created_at);
`,
  },
  {
    id: 7,
    name: "can see revenue",
    // Which members see revenue. Owners always do; everyone else starts without it, including members who saw it
    // before, until an owner or admin turns it on. Invitations carry the choice made when inviting. `revenue_notice`
    // marks the owners and admins of websites whose members lost revenue here: Settings → Team tells each of them once.
    sql: `
ALTER TABLE site_members ADD COLUMN can_see_revenue INTEGER NOT NULL DEFAULT 0;
ALTER TABLE site_members ADD COLUMN revenue_notice INTEGER NOT NULL DEFAULT 0;
ALTER TABLE invites ADD COLUMN can_see_revenue INTEGER NOT NULL DEFAULT 0;
UPDATE site_members SET can_see_revenue = 1 WHERE role = 'owner';
UPDATE site_members SET revenue_notice = 1
  WHERE role IN ('owner', 'admin') AND site_id IN (SELECT site_id FROM site_members WHERE role <> 'owner');
`,
  },
  {
    id: 8,
    name: "social exclusions",
    // Words or phrases that rule out a post that matched a keyword (a JSON list, like `keywords`).
    sql: `ALTER TABLE social_config ADD COLUMN exclude TEXT;`,
  },
  {
    id: 9,
    name: "connect with google",
    // "Connect with Google": a website's OAuth connection per purpose ('ga4' or 'search-console'), whose `config` is
    // the refresh token and its scopes, encrypted like provider keys. A Search Console connection made with it has
    // `search_console.config` = 'google-oauth' instead of an encrypted key, and a GA4 import's config says `oauth`.
    // google_oauth_states holds each sign-in that's under way, for 10 minutes and one use: `id` is the SHA-256 of the
    // state sent to Google, `verifier` the encrypted PKCE code verifier.
    sql: `
CREATE TABLE IF NOT EXISTS google_connections (
  site_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  config TEXT NOT NULL,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, purpose)
);
CREATE TABLE IF NOT EXISTS google_oauth_states (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  verifier TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS google_oauth_states_user ON google_oauth_states (user_id);
`,
  },
  {
    id: 10,
    name: "invites need an email",
    // Every invitation is now for one address: only that address can sign up or accept with it. Links created without
    // an email can't be bound to anyone, so they're removed; admins invite those people again by email.
    sql: `
DELETE FROM invites WHERE email IS NULL OR TRIM(email) = '';
`,
  },
  {
    id: 11,
    name: "password reset links",
    // One-time links to set a password: "Forgot password?" emails (1 hour), links admins copy (24 hours) and the owner
    // link from POST /api/setup/owner (7 days). `id` is the SHA-256 of the token in the link; the token isn't stored.
    // Each user has at most one (the unique user_id): a new link replaces the older one. `stamp` is the SHA-256 of
    // the account's address and password hash when the link was made: the link works only while both are unchanged.
    sql: `
CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  stamp TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
`,
  },
  {
    id: 12,
    name: "proxy sign-in",
    // Trusted proxy sign-in (PROXY_AUTH_SECRET). `external_id` is the proxy's id for the person (the token's `sub`):
    // it links a token to one local user, and stays NULL for everyone else. `proxy_role` is their role in the proxy
    // (owner, admin, member, or removed once the proxy says they left), and `proxy_revenue` whether a member sees
    // revenue on sites where no site_members row says otherwise. Unused when proxy sign-in is off.
    sql: `
ALTER TABLE users ADD COLUMN external_id TEXT;
ALTER TABLE users ADD COLUMN proxy_role TEXT;
ALTER TABLE users ADD COLUMN proxy_revenue INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS users_external_id ON users (external_id);
`,
  },
  {
    id: 13,
    name: "proxy removals",
    // People the sign-in proxy removed before OpenRev had an account for them (`sub` is the proxy's id for them), so a
    // token signed before the removal can't create one. A later sync with a role deletes the row. Removed people who
    // have an account are marked in users.proxy_role instead.
    sql: `
CREATE TABLE IF NOT EXISTS proxy_removals (
  sub TEXT PRIMARY KEY,
  removed_at BIGINT NOT NULL
);
`,
  },
  {
    id: 14,
    name: "proxy versions",
    // The highest `version` the sign-in proxy's sync has applied for each person (`sub`), whatever their account's
    // state: linked, removed, or never known. A sync with a lower version changes nothing. Every write for a sync or
    // token with a version takes this row first, so writes for one person happen one at a time. 0 means no sync with a
    // version has been applied yet (the row was made to take it).
    sql: `
CREATE TABLE IF NOT EXISTS proxy_versions (
  sub TEXT PRIMARY KEY,
  version BIGINT NOT NULL
);
`,
  },
  {
    id: 15,
    name: "invite sends",
    // One row per invitation a member created, for the hourly limit on invitation emails (routes/sites.ts). Kept in
    // the database so the limit holds across processes, Workers isolates and serverless instances; the daily cleanup
    // removes rows older than a day.
    sql: `
CREATE TABLE IF NOT EXISTS invite_sends (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  ts BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS invite_sends_user_ts ON invite_sends (user_id, ts);
`,
  },
  {
    id: 16,
    name: "payment links",
    // The subscription a payment belongs to, when the provider says so in an event of its own instead of on the
    // payment (Lemon Squeezy's `subscription_created` names the order), with how often that subscription bills when the
    // event tells. Kept so that it doesn't matter which of the two events arrives first (services/payments.ts).
    sql: `
CREATE TABLE IF NOT EXISTS payment_links (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  billing_interval TEXT,
  billing_interval_count INTEGER,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, provider, transaction_id)
);
CREATE INDEX IF NOT EXISTS payment_links_subscription ON payment_links (site_id, provider, subscription_id);
`,
  },
  {
    id: 17,
    name: "daily totals",
    // Totals per website and day, for websites too big to keep every visit for ever (services/rollups.ts). A row of
    // rollup_days is written last, once the day's totals were checked against the raw rows. rollup_hours has the same
    // totals per hour, and rollup_stats per value of a dimension (source, page, country...). g1 to g8 say how long ago
    // the day's visitors came before, so visitors can be counted over many days without counting anyone twice.
    // sites.rolled_until: every day before it has totals. sites.raw_from: raw rows before it may be gone.
    // sites.rollup_version changes when a day that's being added up is out of date. rollup_days.redo: to be added up again.
    // Rows are kept in the order of their key alone (WITHOUT ROWID), which halves their size; PostgreSQL has no such
    // tables, so migrationSql leaves those words out there.
    sql: `
ALTER TABLE sites ADD COLUMN rolled_until BIGINT;
ALTER TABLE sites ADD COLUMN raw_from BIGINT;
ALTER TABLE sites ADD COLUMN rollup_version TEXT;
CREATE TABLE IF NOT EXISTS rollup_days (
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  ts_end BIGINT NOT NULL,
  visitors INTEGER NOT NULL,
  new_visitors INTEGER NOT NULL,
  visits INTEGER NOT NULL,
  pageviews INTEGER NOT NULL,
  bounces INTEGER NOT NULL,
  duration BIGINT NOT NULL,
  views INTEGER NOT NULL,
  goals INTEGER NOT NULL,
  outbounds INTEGER NOT NULL,
  g1 INTEGER NOT NULL DEFAULT 0,
  g2 INTEGER NOT NULL DEFAULT 0,
  g3 INTEGER NOT NULL DEFAULT 0,
  g4 INTEGER NOT NULL DEFAULT 0,
  g5 INTEGER NOT NULL DEFAULT 0,
  g6 INTEGER NOT NULL DEFAULT 0,
  g7 INTEGER NOT NULL DEFAULT 0,
  g8 INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  redo INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rollup_hours (
  site_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  visitors INTEGER NOT NULL DEFAULT 0,
  new_visitors INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  pageviews INTEGER NOT NULL DEFAULT 0,
  bounces INTEGER NOT NULL DEFAULT 0,
  duration BIGINT NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rollup_stats (
  site_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  ts BIGINT NOT NULL,
  value TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '',
  visitors INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  pageviews INTEGER NOT NULL DEFAULT 0,
  bounces INTEGER NOT NULL DEFAULT 0,
  duration BIGINT NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0,
  g1 INTEGER NOT NULL DEFAULT 0,
  g2 INTEGER NOT NULL DEFAULT 0,
  g3 INTEGER NOT NULL DEFAULT 0,
  g4 INTEGER NOT NULL DEFAULT 0,
  g5 INTEGER NOT NULL DEFAULT 0,
  g6 INTEGER NOT NULL DEFAULT 0,
  g7 INTEGER NOT NULL DEFAULT 0,
  g8 INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, dim, ts, value, meta)
) WITHOUT ROWID;
`,
  },
  {
    id: 18,
    name: "deleting raw rows",
    // cleared_at: when a day's raw rows were deleted, after sites.raw_from moved past it (services/raw-rows.ts).
    // erased: a person's rows were taken out of the day, so adding it up again may give fewer (eraseStatements). The index finds out whether a visitor is a customer.
    sql: `
ALTER TABLE rollup_days ADD COLUMN cleared_at BIGINT;
ALTER TABLE rollup_days ADD COLUMN erased INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS customers_visitor ON customers (site_id, visitor_id);
`,
  },
  {
    id: 19,
    name: "why a payment has no source",
    // match_method: how a payment found its visitor. match_reason: why it isn't credited to a visit. origin: where the
    // provider says it was sold. Their values are in services/match.ts. The index holds the payments stored before
    // this, until explainOldPayments has filled them in, so it's empty most of the time.
    sql: `
ALTER TABLE payments ADD COLUMN match_method TEXT;
ALTER TABLE payments ADD COLUMN match_reason TEXT;
ALTER TABLE payments ADD COLUMN origin TEXT;
CREATE INDEX IF NOT EXISTS payments_unexplained ON payments (site_id, ts, id)
  WHERE match_reason IS NULL AND (last_session_id IS NULL OR match_method IS NULL);
`,
  },
  {
    id: 20,
    name: "link payments later and by hand",
    // match_set_by: the payment whose source the owner set by hand, on it and on those of the same customer that followed.
    // match_before: how it was linked until then, for undoing it. The reasons are worked out again, since a payment
    // now follows its customer's others (services/link.ts).
    sql: `
ALTER TABLE payments ADD COLUMN match_set_by TEXT;
ALTER TABLE payments ADD COLUMN match_before TEXT;
CREATE INDEX IF NOT EXISTS payments_set_by ON payments (match_set_by) WHERE match_set_by IS NOT NULL;
UPDATE payments SET match_reason = NULL WHERE last_session_id IS NULL AND match_reason IN ('earlier_sale_missing', 'earlier_sale_untraced', 'unknown');
`,
  },
  {
    id: 21,
    name: "test payments",
    // See services/test-payments.ts. test_mode: the owner says that this connection is to a test or sandbox account.
    sql: `
ALTER TABLE integrations ADD COLUMN test_mode INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS test_payments (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  type TEXT NOT NULL,
  ts BIGINT NOT NULL,
  received_at BIGINT NOT NULL,
  ref TEXT,
  customer_id TEXT,
  visitor_id TEXT,
  session_id TEXT,
  match_method TEXT,
  match_reason TEXT,
  PRIMARY KEY (site_id, provider, transaction_id)
);
CREATE INDEX IF NOT EXISTS test_payments_last ON test_payments (site_id, integration_id, received_at);
CREATE INDEX IF NOT EXISTS test_payments_old ON test_payments (received_at);
`,
  },
  {
    id: 22,
    name: "connected assistants",
    // Assistants (ChatGPT, Claude...) that people connect to the MCP server by signing in (services/assistants.ts).
    // assistant_clients: apps that can ask. `id` is their client ID: made up here for apps that register themselves,
    // or the address of the app's own description (`fetched_at` says when it was read). `opened_at`: someone signed in
    // opened its consent page. `used_at`: someone allowed it.
    // assistants: one row each time a person allows an app. It's connected once the app has exchanged its code.
    // `resource` is the MCP server's address its tokens are for. `ended_at`: OpenRev ended the connection because a code
    // or refresh token was used twice; the row stays a while to tell the person.
    // assistant_sites: the websites the person picked, and whether they allowed (and had) revenue there.
    // assistant_codes and assistant_tokens: `id` is the SHA-256 of the code or token, which isn't stored. `used_at` is
    // when a code or refresh token was exchanged: a second try with it means that someone copied it. `claim` is which
    // request exchanged it last. `parent` is the refresh token a token came from, and `reuses` how often a used one
    // gave new tokens again.
    sql: `
CREATE TABLE IF NOT EXISTS assistant_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  fetched_at BIGINT,
  opened_at BIGINT,
  used_at BIGINT
);
CREATE INDEX IF NOT EXISTS assistant_clients_unused ON assistant_clients (created_at) WHERE used_at IS NULL AND opened_at IS NULL;
CREATE TABLE IF NOT EXISTS assistants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  connected_at BIGINT,
  last_used_at BIGINT,
  ended_at BIGINT
);
CREATE INDEX IF NOT EXISTS assistants_user ON assistants (user_id);
CREATE INDEX IF NOT EXISTS assistants_client ON assistants (client_id);
CREATE TABLE IF NOT EXISTS assistant_sites (
  assistant_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  revenue INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (assistant_id, site_id)
);
CREATE INDEX IF NOT EXISTS assistant_sites_site ON assistant_sites (site_id);
CREATE TABLE IF NOT EXISTS assistant_codes (
  id TEXT PRIMARY KEY,
  assistant_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  claim TEXT
);
CREATE INDEX IF NOT EXISTS assistant_codes_assistant ON assistant_codes (assistant_id);
CREATE TABLE IF NOT EXISTS assistant_tokens (
  id TEXT PRIMARY KEY,
  assistant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  claim TEXT,
  parent TEXT,
  reuses INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS assistant_tokens_assistant ON assistant_tokens (assistant_id);
CREATE INDEX IF NOT EXISTS assistant_tokens_parent ON assistant_tokens (parent);
`,
  },
  {
    id: 23,
    name: "who ended or opened an assistant",
    // assistants.ended_by: 'app' when the app ended its own connection, 'openrev' when a code or refresh token was used
    // twice. Empty on rows that ended before this, all of them by OpenRev. assistant_clients.opened_by: who last
    // opened the app's consent page, so that only the last few they never allowed are kept. assistant_tokens_recent: for
    // counting a connection's latest refreshes.
    sql: `
ALTER TABLE assistants ADD COLUMN ended_by TEXT;
ALTER TABLE assistant_clients ADD COLUMN opened_by TEXT;
CREATE INDEX IF NOT EXISTS assistant_clients_opened ON assistant_clients (opened_by, opened_at) WHERE used_at IS NULL AND opened_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS assistant_tokens_recent ON assistant_tokens (assistant_id, kind, expires_at);
`,
  },
  {
    id: 24,
    name: "costs",
    // What was spent on marketing, typed in, uploaded, or sent with the API or by an assistant. Days are dates in the
    // website's timezone: `day_from` to `day_to` (inclusive), or with `monthly` one `amount` for every month that
    // starts on `day_from`, until `day_to` if there is one. `cost` is the amount in the website's currency, at the rate
    // of its first day. `channel_auto`: nobody chose the channel, it was taken from the visits. `cost_key` is what makes a
    // cost the same one when it arrives again: the sender's own id, or what it was for and when (services/costs.ts).
    // `cost_currency` is empty while the rate of its first day couldn't be fetched. cost_versions changes with every
    // save, so that two at once can't both miss the other's costs.
    sql: `
CREATE TABLE IF NOT EXISTS costs (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  cost_key TEXT NOT NULL,
  external_id TEXT,
  day_from TEXT NOT NULL,
  day_to TEXT,
  monthly INTEGER NOT NULL DEFAULT 0,
  amount BIGINT NOT NULL,
  currency TEXT NOT NULL,
  cost BIGINT NOT NULL,
  cost_currency TEXT NOT NULL,
  channel TEXT,
  channel_auto INTEGER NOT NULL DEFAULT 0,
  source TEXT,
  campaign TEXT,
  name TEXT,
  clicks BIGINT,
  impressions BIGINT,
  origin TEXT NOT NULL,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS costs_key ON costs (site_id, cost_key);
CREATE INDEX IF NOT EXISTS costs_site_day ON costs (site_id, day_from);

CREATE TABLE IF NOT EXISTS cost_versions (
  site_id TEXT PRIMARY KEY,
  version TEXT NOT NULL
);
`,
  },
  {
    id: 25,
    name: "ad accounts",
    // ad_accounts: the ad account a website reads, one per platform (services/ads.ts). ad_costs: what each campaign and
    // ad group or ad cost per day of the website; '' where the platform has none. `amount` is in the account's
    // currency, `cost` in the website's. ad_names: their latest names. ad_tags: the utm_campaign visits of a campaign
    // carried, '' for none. ad_accounts.version changes with every write, so that a slow sync can't undo a later one. On visits:
    // which ad they came from, by the platform's own ids (lib/ad-ids.ts).
    sql: `
CREATE TABLE IF NOT EXISTS ad_accounts (
  site_id TEXT NOT NULL,
  ad_platform TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT,
  login_id TEXT,
  currency TEXT NOT NULL,
  timezone TEXT NOT NULL,
  config TEXT NOT NULL,
  auto_tagging INTEGER,
  oldest TEXT,
  newest TEXT,
  recent_synced_at BIGINT,
  settled_at BIGINT,
  last_error TEXT,
  retry_at BIGINT,
  version TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, ad_platform)
);
CREATE TABLE IF NOT EXISTS ad_costs (
  site_id TEXT NOT NULL,
  ad_platform TEXT NOT NULL,
  day TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  ad_group_id TEXT NOT NULL DEFAULT '',
  ad_id TEXT NOT NULL DEFAULT '',
  amount BIGINT NOT NULL,
  currency TEXT NOT NULL,
  cost BIGINT NOT NULL,
  clicks BIGINT NOT NULL DEFAULT 0,
  impressions BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, ad_platform, day, campaign_id, ad_group_id, ad_id)
);
CREATE TABLE IF NOT EXISTS ad_names (
  site_id TEXT NOT NULL,
  ad_platform TEXT NOT NULL,
  level TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (site_id, ad_platform, level, id)
);
CREATE TABLE IF NOT EXISTS ad_tags (
  site_id TEXT NOT NULL,
  ad_platform TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (site_id, ad_platform, campaign_id, tag)
);
ALTER TABLE sessions ADD COLUMN ad_platform TEXT;
ALTER TABLE sessions ADD COLUMN campaign_id TEXT;
ALTER TABLE sessions ADD COLUMN ad_group_id TEXT;
ALTER TABLE sessions ADD COLUMN ad_id TEXT;
`,
  },
  {
    id: 27,
    name: "how payments came in",
    // How a payment reached OpenRev: 'webhook' (signed), 'webhook_token' (only a secret address), 'import' or 'api'.
    // NULL for payments recorded before this, until they come in again (services/payments.ts).
    sql: "ALTER TABLE payments ADD COLUMN received_via TEXT;",
  },
  {
    id: 28,
    name: "page speed",
    // How fast pages load for visitors (services/speed.ts), when a website measures it. speed_stats has a row per day
    // (`ts` is its start in the website's timezone), page, country or browser (`dim` and `value`) and device, with twelve
    // counters per metric: l0 to l11 count the largest contentful paint by how long it took, i the interaction to next
    // paint, c the layout shift, f the first contentful paint and t the time to first byte (limits in lib/speed.ts).
    // events.lcp is a pageview's own largest contentful paint in ms, to compare fast and slow visits.
    // sites.speed_rate: the share of visits measured on a busy website (NULL: all).
    sql: `
ALTER TABLE events ADD COLUMN lcp INTEGER;
ALTER TABLE sites ADD COLUMN speed_rate DOUBLE PRECISION;
CREATE TABLE IF NOT EXISTS speed_stats (
  site_id TEXT NOT NULL,
  dim TEXT NOT NULL,
  ts BIGINT NOT NULL,
  value TEXT NOT NULL,
  device TEXT NOT NULL,
${["l", "i", "c", "f", "t"].flatMap((m) => Array.from({ length: 12 }, (_, i) => `  ${m}${i} INTEGER NOT NULL DEFAULT 0,`)).join("\n")}
  PRIMARY KEY (site_id, dim, ts, value, device)
) WITHOUT ROWID;
`,
  },
  {
    id: 29,
    name: "site health",
    // events.status: the HTTP status of a pageview's page, when the browser tells it (NULL otherwise).
    // health_problems: what's wrong with a website, from when to when (services/health.ts). `target` is a page's path
    // or a reason; an open problem has no ended_at.
    // health_runs: when each kind of check last ran for a website, and what it needs to remember (JSON).
    sql: `
ALTER TABLE events ADD COLUMN status INTEGER;
CREATE TABLE IF NOT EXISTS health_problems (
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  ended_at BIGINT,
  level TEXT NOT NULL,
  visits INTEGER NOT NULL DEFAULT 0,
  revenue BIGINT NOT NULL DEFAULT 0,
  detail TEXT NOT NULL,
  ignored INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, kind, target, started_at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS health_runs (
  site_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ran_at BIGINT NOT NULL,
  result TEXT,
  PRIMARY KEY (site_id, kind)
) WITHOUT ROWID;
`,
  },
  {
    id: 30,
    name: "trials and plan prices on payment links",
    // What a provider's events say about a payment besides the payment itself. trial_ended_at: when the subscription's free
    // trial ended. plan_amount: the plan's full price per billing period, before tax, in the payment's minor units.
    // plan_interval: how often it bills. partial_tax: only set when the payment is for just part of a billing period, its
    // total divided by its total before tax.
    sql: `
ALTER TABLE payment_links ADD COLUMN trial_ended_at BIGINT;
ALTER TABLE payment_links ADD COLUMN plan_amount BIGINT;
ALTER TABLE payment_links ADD COLUMN partial_tax DOUBLE PRECISION;
ALTER TABLE payment_links ADD COLUMN plan_interval TEXT;
ALTER TABLE payment_links ADD COLUMN plan_interval_count INTEGER;
`,
  },
  {
    id: 31,
    name: "other ids of payments",
    // Another id that a provider's refunds use for a payment: a Stripe invoice's PaymentIntent.
    sql: `
CREATE TABLE IF NOT EXISTS payment_refs (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  ref TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, provider, ref)
);
`,
  },
  {
    id: 32,
    name: "session recordings",
    // One row per recorded visit; the recording itself is in object storage, in `parts` files (services/replay.ts).
    // `goals`, `checkout` and `paid` are kept up to date by a scheduled job. A row with `deleted_at` is hidden, and goes
    // a day after its files. replay_days counts the recordings started per day (UTC), for the limits: `matters` those
    // of visits that had reached a goal or a checkout, `ordinary` the others, and `removed` those that no longer count
    // towards the month. `bytes` is what was uploaded that day.
    sql: `
CREATE TABLE IF NOT EXISTS replay_recordings (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  last_at BIGINT NOT NULL,
  entry_page TEXT,
  parts INTEGER NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL DEFAULT 0,
  pages INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  rage INTEGER NOT NULL DEFAULT 0,
  dead INTEGER NOT NULL DEFAULT 0,
  goals INTEGER NOT NULL DEFAULT 0,
  checkout INTEGER NOT NULL DEFAULT 0,
  paid INTEGER NOT NULL DEFAULT 0,
  deleted_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS replay_recordings_session ON replay_recordings (site_id, session_id);
CREATE INDEX IF NOT EXISTS replay_recordings_started ON replay_recordings (site_id, started_at);
CREATE INDEX IF NOT EXISTS replay_recordings_visitor ON replay_recordings (site_id, visitor_id);
CREATE INDEX IF NOT EXISTS replay_recordings_deleted ON replay_recordings (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS replay_days (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  ordinary INTEGER NOT NULL DEFAULT 0,
  matters INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day)
);
`,
  },
  {
    id: 33,
    name: "heatmaps",
    // heat_views: what one page view did, for a week, until it's known who bought. Then it goes into heat_totals, which
    // names nobody: per day (its start in the website's timezone), page, device, `kind` (view, depth, click, rage, dead)
    // and `target` (a place on the page, or a tenth of its height), how many by buyers and by others. heat_days: page views
    // taken in per day, the share of visits asked (percent), and when the day was full. heat_pictures: the pages they're
    // drawn on, kept in object storage; `taken_at` is 0 until the picture has arrived, `rules` says under which privacy
    // settings it was asked for (services/heat-pictures.ts).
    sql: `
CREATE TABLE IF NOT EXISTS heat_views (
  session_id TEXT NOT NULL,
  view_id TEXT NOT NULL,
  site_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  day BIGINT NOT NULL,
  path TEXT NOT NULL,
  device TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (session_id, view_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS heat_views_ts ON heat_views (ts);
CREATE INDEX IF NOT EXISTS heat_views_page ON heat_views (site_id, day, path);
CREATE INDEX IF NOT EXISTS heat_views_visitor ON heat_views (site_id, visitor_id);
CREATE TABLE IF NOT EXISTS heat_totals (
  site_id TEXT NOT NULL,
  day BIGINT NOT NULL,
  path TEXT NOT NULL,
  device TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  buyers INTEGER NOT NULL DEFAULT 0,
  others INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, path, device, kind, target)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS heat_totals_page ON heat_totals (site_id, path, day);
CREATE TABLE IF NOT EXISTS heat_days (
  site_id TEXT NOT NULL,
  day BIGINT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  rate DOUBLE PRECISION NOT NULL DEFAULT 100,
  full_at BIGINT,
  PRIMARY KEY (site_id, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS heat_pictures (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  path TEXT NOT NULL,
  device TEXT NOT NULL,
  session_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  asked_at BIGINT NOT NULL,
  taken_at BIGINT NOT NULL DEFAULT 0,
  bytes BIGINT NOT NULL DEFAULT 0,
  rules TEXT NOT NULL DEFAULT '',
  deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS heat_pictures_page ON heat_pictures (site_id, path, device);
`,
  },
  {
    id: 34,
    name: "app_installs",
    // installs: one row per install of an app, and what is known about where it came from (services/installs.ts).
    // kind: 'install' or 'reinstall'. basis: what the source rests on: 'play' (Google Play's referrer), 'meta' (the
    // part of it that Meta encrypts), 'meta_sealed' (the same, without a key that opens it), 'apple_ads' (Apple's
    // answer), 'website' (the visit whose link carried the visitor into the app) or 'none'. interaction: 'click' or
    // 'view' of the ad. clicked_at: when. apple_token: asked about until Apple answers, then deleted. sealed: Meta's
    // encrypted part, kept until a key opens it. try_at: when to try either again. app_visitor_id: the app's own visitor
    // id, from before a link said who the visitor is; what they paid until then stays under it.
    // payments.refund_of: for a refund, the provider's id of the payment it's for, which can arrive after it.
    // install_settings: config holds Meta's decryption keys, encrypted; hints their last characters; app_store_ids the
    // apps whose postbacks count.
    sql: `
CREATE TABLE IF NOT EXISTS installs (
  site_id TEXT NOT NULL,
  id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  app_visitor_id TEXT,
  session_id TEXT,
  ts BIGINT NOT NULL,
  app_id TEXT NOT NULL,
  os TEXT,
  kind TEXT NOT NULL,
  basis TEXT NOT NULL,
  source TEXT,
  ad_platform TEXT,
  campaign_id TEXT,
  campaign TEXT,
  ad_group_id TEXT,
  ad_group TEXT,
  ad_id TEXT,
  ad TEXT,
  interaction TEXT,
  clicked_at BIGINT,
  apple_token TEXT,
  sealed TEXT,
  try_at BIGINT,
  PRIMARY KEY (site_id, id)
);
CREATE INDEX IF NOT EXISTS installs_site_ts ON installs (site_id, ts);
CREATE INDEX IF NOT EXISTS installs_visitor ON installs (site_id, visitor_id);
CREATE INDEX IF NOT EXISTS installs_try ON installs (try_at) WHERE try_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS install_settings (
  site_id TEXT PRIMARY KEY,
  config TEXT,
  hints TEXT NOT NULL DEFAULT '[]',
  app_store_ids TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL
);
ALTER TABLE payments ADD COLUMN refund_of TEXT;
`,
  },
  {
    id: 35,
    name: "ad_postbacks",
    // What Apple's devices report about ads (lib/apple-postbacks.ts), each once. They name no person, so they are never
    // added to installs. sequence: 0 for the install itself, 1 and 2 for later updates of the same one. conversion:
    // 'download', 'redownload' or 're-engagement'.
    sql: `
CREATE TABLE IF NOT EXISTS ad_postbacks (
  site_id TEXT NOT NULL,
  id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  ts BIGINT NOT NULL,
  kind TEXT NOT NULL,
  app_store_id TEXT NOT NULL,
  network TEXT NOT NULL,
  source_identifier TEXT,
  conversion TEXT NOT NULL,
  interaction TEXT,
  PRIMARY KEY (site_id, id, sequence)
);
CREATE INDEX IF NOT EXISTS ad_postbacks_site_ts ON ad_postbacks (site_id, ts);
`,
  },
  {
    id: 36,
    name: "seller reports",
    // Reports for someone who may buy the business (services/seller-report.ts). `data` is the frozen report, kept as
    // the exact text its fingerprint (SHA-256) was taken from; NULL until it's made. `checks` is how far each look-up
    // at a provider got. payments.checked_at: when the provider last listed the same payment, amount and date.
    // checked_as: 'different' when it wasn't the same, 'test' in the provider's test mode, 'unknown' when it doesn't tell, 'link' when it held the same visitor id too, else 'plain'.
    sql: `
CREATE TABLE IF NOT EXISTS seller_reports (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  month_from TEXT NOT NULL,
  month_to TEXT NOT NULL,
  sections TEXT NOT NULL,
  checks TEXT NOT NULL,
  data TEXT,
  fingerprint TEXT,
  made_at BIGINT,
  shared INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT,
  expires_at BIGINT,
  opens INTEGER NOT NULL DEFAULT 0,
  last_opened_at BIGINT,
  created_by TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS seller_reports_site ON seller_reports (site_id, created_at);
ALTER TABLE payments ADD COLUMN checked_at BIGINT;
ALTER TABLE payments ADD COLUMN checked_as TEXT;
`,
  },
  {
    id: 37,
    name: "erased people",
    // Who was erased, so that a later webhook, import or identify call can't bring them back (services/erase.ts).
    // `hash` is a scrambled visitor id, email, user id, customer, payment or subscription. `token` stands in for the
    // person's customer id on their payments.
    sql: `
CREATE TABLE IF NOT EXISTS erased (
  site_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  token TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, hash)
);
CREATE INDEX IF NOT EXISTS erased_created ON erased (site_id, created_at);
`,
  },
  {
    id: 38,
    name: "plan changes on payment links",
    // How much more or less a subscription costs per month since the payment, tax included, in the payment's minor units:
    // for providers whose invoice of a mid-cycle change lists only what changed. billed_at: when a bill came to nothing (a
    // downgrade, or credit paid for all of it). There's no payment then, but MRR needs it.
    // paid_until: when the period that the bill belongs to ends.
    sql: `
ALTER TABLE payment_links ADD COLUMN plan_change BIGINT;
ALTER TABLE payment_links ADD COLUMN billed_at BIGINT;
ALTER TABLE payment_links ADD COLUMN paid_until BIGINT;
CREATE INDEX IF NOT EXISTS payment_links_billed ON payment_links (site_id, billed_at) WHERE billed_at IS NOT NULL;
`,
  },
  {
    id: 39,
    name: "days a report may read visits for",
    // Set on D1 only, from how busy the website is (services/rollups.ts). NULL: no limit of its own.
    sql: `
ALTER TABLE sites ADD COLUMN raw_days INTEGER;
`,
  },
  {
    id: 40,
    name: "forms",
    // Questions on the website, and what visitors answered (services/forms.ts, services/form-answers.ts).
    // forms.version goes up when the questions change. `gone`: questions and options that were removed, for the names in
    // the report.
    // form_responses.id is made from the form and the visitor (or the visit), so nobody answers twice. `source` and
    // `channel` are copied from the visit, which can be deleted before the answer. `request_id` is the request that wrote
    // it: the answers in the same batch are only stored when that one did. `has_text`: someone wrote something.
    // form_answers.choice is the option's id. `n` counts the options that were picked.
    // form_days: how often a form was shown and answered on a day of the website, also for the daily limit.
    sql: `
CREATE TABLE IF NOT EXISTS forms (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  config TEXT NOT NULL,
  gone TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS forms_site ON forms (site_id);

CREATE TABLE IF NOT EXISTS form_responses (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  form_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  visitor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  completed INTEGER NOT NULL,
  has_text INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  path TEXT,
  source TEXT,
  channel TEXT
);
CREATE INDEX IF NOT EXISTS form_responses_form ON form_responses (site_id, form_id, ts);
CREATE INDEX IF NOT EXISTS form_responses_visitor ON form_responses (site_id, visitor_id, form_id, ts);
CREATE INDEX IF NOT EXISTS form_responses_ts ON form_responses (ts);
CREATE INDEX IF NOT EXISTS form_responses_text ON form_responses (site_id, ts) WHERE has_text = 1;

CREATE TABLE IF NOT EXISTS form_answers (
  response_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  site_id TEXT NOT NULL,
  form_id TEXT NOT NULL,
  choice TEXT,
  score INTEGER,
  text TEXT,
  PRIMARY KEY (response_id, question_id, n)
);
CREATE INDEX IF NOT EXISTS form_answers_form ON form_answers (site_id, form_id, question_id);

CREATE TABLE IF NOT EXISTS form_days (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  form_id TEXT NOT NULL,
  shown INTEGER NOT NULL,
  responses INTEGER NOT NULL,
  PRIMARY KEY (site_id, day, form_id)
);
`,
  },
  {
    id: 41,
    name: "errors on pages",
    // What fails on the website's pages, for Site Health (services/page-errors.ts). error_days has each error's text and
    // the page loads that had it, by day of the website, page and browser. Its row without an error has the day's sums:
    // `loads` and `different` errors, for the limits, and what was `left_out`. `shared`: more than one visitor had it.
    // error_visits says which visits had which error, for a week.
    sql: `
CREATE TABLE IF NOT EXISTS error_days (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  error TEXT NOT NULL,
  page TEXT NOT NULL,
  browser TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER,
  loads INTEGER NOT NULL,
  left_out INTEGER NOT NULL,
  different INTEGER NOT NULL,
  shared INTEGER NOT NULL,
  PRIMARY KEY (site_id, day, error, page, browser)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS error_visits (
  site_id TEXT NOT NULL,
  error TEXT NOT NULL,
  session_id TEXT NOT NULL,
  page TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  ts BIGINT NOT NULL,
  PRIMARY KEY (site_id, error, session_id, page)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS error_visits_visitor ON error_visits (site_id, visitor_id);
CREATE INDEX IF NOT EXISTS error_visits_ts ON error_visits (ts);
`,
  },
  {
    id: 42,
    name: "real and fake crawlers",
    // What the crawler's address said, when the website's server sent it (services/crawler-lists.ts). `hits` stays what
    // is counted: `verified_hits` are the ones of them from an address of the operator. `fake_hits` aren't in `hits`.
    sql: `
ALTER TABLE crawler_stats ADD COLUMN verified_hits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE crawler_stats ADD COLUMN fake_hits INTEGER NOT NULL DEFAULT 0;
-- When a website last had a real one, before another is called fake.
CREATE INDEX IF NOT EXISTS crawler_stats_verified ON crawler_stats (site_id, ts) WHERE verified_hits > 0;
`,
  },
  {
    id: 43,
    name: "failed payments",
    // Payments that failed (services/failed-payments.ts), one row for each invoice or one-time payment, however often it
    // was tried. Never in `payments`: they aren't revenue.
    // payment_id: the provider's id, which a later payment is recognized by. kind: 'renewal' or 'first'. status: 'open',
    // 'paid', 'voided' or 'given_up'. counts: 0 until it's known that the payment is this website's.
    // customer_id and subscription_id: only of someone who has paid here before. For anyone else, forget_at is when
    // payment_id, visitor_id and the visits go. channel, source and campaign stay, as the visit they come from can be
    // deleted before the row. look_at: when to look whether it's still a problem. alerted_at: when an alert was sent.
    // failed_payment_days: how many failed first purchases came in on a day (UTC), for the limit on their rows.
    sql: `
CREATE TABLE IF NOT EXISTS failed_payments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  integration_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  payment_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  counts INTEGER NOT NULL,
  amount BIGINT NOT NULL,
  currency TEXT NOT NULL,
  value BIGINT NOT NULL,
  value_currency TEXT NOT NULL,
  reason TEXT,
  attempts INTEGER NOT NULL,
  first_failed_at BIGINT NOT NULL,
  last_failed_at BIGINT NOT NULL,
  next_try_at BIGINT,
  closed_at BIGINT,
  customer_id TEXT,
  subscription_id TEXT,
  visitor_id TEXT,
  first_session_id TEXT,
  last_session_id TEXT,
  touch_session_id TEXT,
  channel TEXT,
  source TEXT,
  campaign TEXT,
  look_at BIGINT,
  looks INTEGER NOT NULL DEFAULT 0,
  forget_at BIGINT,
  alerted_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS failed_payments_payment ON failed_payments (site_id, provider, payment_id);
CREATE INDEX IF NOT EXISTS failed_payments_ts ON failed_payments (site_id, first_failed_at);
CREATE INDEX IF NOT EXISTS failed_payments_visitor ON failed_payments (site_id, visitor_id);
CREATE INDEX IF NOT EXISTS failed_payments_customer ON failed_payments (site_id, customer_id);
CREATE INDEX IF NOT EXISTS failed_payments_old ON failed_payments (first_failed_at);
CREATE INDEX IF NOT EXISTS failed_payments_look ON failed_payments (look_at) WHERE look_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS failed_payments_forget ON failed_payments (forget_at) WHERE forget_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS failed_payment_days (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  seen INTEGER NOT NULL,
  PRIMARY KEY (site_id, day)
);
`,
  },
  {
    id: 44,
    name: "share links for clients",
    // More share links for a website, next to the one in sites.share_token, which stays where it is (services/share-links.ts).
    // sections: the tabs, as a JSON list. show_revenue and show_costs: 0 or 1. active: 0 while it's switched off.
    // share_opens: how often a link was opened and when last, and nothing about who did. link_id is '' for the website's
    // own link. On its own, because a link's cached answers are kept until its row changes.
    sql: `
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  token TEXT NOT NULL,
  name TEXT NOT NULL,
  sections TEXT NOT NULL,
  show_revenue INTEGER NOT NULL DEFAULT 0,
  show_costs INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  password_hash TEXT,
  expires_at BIGINT,
  created_by TEXT,
  created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS share_links_token ON share_links (token);
CREATE INDEX IF NOT EXISTS share_links_site ON share_links (site_id);

CREATE TABLE IF NOT EXISTS share_opens (
  site_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  opens BIGINT NOT NULL,
  last_opened_at BIGINT NOT NULL,
  PRIMARY KEY (site_id, link_id)
);
`,
  },
  {
    id: 45,
    name: "the part of a payment that counts",
    // Of a sale stored without the app store's share: which part of the price it is, for its refund. NULL: all of it.
    sql: `
ALTER TABLE payments ADD COLUMN counted_share DOUBLE PRECISION;
`,
  },
  {
    id: 46,
    name: "public numbers",
    // Revenue an owner shows in public (services/public-numbers.ts). enabled: it's read once a day. shared: anyone with
    // the token sees it. settings: what's shown. look: what the last look that worked found. tried_at: when the last look
    // began, NULL for now. problem: why it failed. connections: a hash of the connected providers it was done with.
    sql: `
CREATE TABLE IF NOT EXISTS public_numbers (
  site_id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 0,
  shared INTEGER NOT NULL DEFAULT 0,
  settings TEXT NOT NULL,
  look TEXT,
  tried_at BIGINT,
  problem TEXT,
  connections TEXT,
  created_at BIGINT NOT NULL
);
`,
  },
  {
    id: 47,
    name: "whether the website is up",
    // Site Health's look every few minutes (services/uptime-state.ts). uptime_days: for how long a day it was seen up and
    // down; the rest wasn't measured. uptime_outages: an open one has no ended_at. sure: 0 when nobody saw it end.
    sql: `
CREATE TABLE IF NOT EXISTS uptime_days (
  site_id TEXT NOT NULL,
  day TEXT NOT NULL,
  up_ms BIGINT NOT NULL DEFAULT 0,
  down_ms BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS uptime_outages (
  site_id TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  ended_at BIGINT,
  reason TEXT NOT NULL,
  sure INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (site_id, started_at)
) WITHOUT ROWID;
`,
  },
  {
    id: 48,
    name: "assistants and names",
    // Names, emails and single visitors have a permission of their own (lib/assistants.ts). Assistants connected before
    // could read them, and keep that. They don't get what visitors wrote in forms.
    sql: `
UPDATE assistants SET scope = 'analytics:read people:read' WHERE scope = 'analytics:read';
`,
  },
  {
    id: 49,
    name: "tests and flags",
    // tests.key: what the version is calculated from (shared/tests.ts). `kind`: test or flag. `status`: draft, live, ended,
    // or kept, when everyone gets the new version. `config`: versions, pages, goal and rules. `preview`: the secret in a
    // draft's preview link. `kept_at`: since when everyone gets the new version, to remind the owner to build it in.
    // `wrong`: how often a page said it showed another version than the calculated one. `late`: in how many visits the
    // versions came too late to show one. `result`: what was decided, and the totals once the visitors' rows are gone.
    // tests_ends: to find the ones that are over, on every website.
    // test_visitors.unit: who saw it, by their id, or by their visit's where there are no cookies. `version`: its place in
    // the list, from 0. The first row stays: whoever comes back counts once, from the first time. `goal_at`: when they
    // reached the goal after that. Purchases aren't here: they're read from payments. No other index: each one would make
    // every visitor cost another write.
    sql: `
CREATE TABLE IF NOT EXISTS tests (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  config TEXT NOT NULL,
  preview TEXT,
  started_at BIGINT,
  ends_at BIGINT,
  ended_at BIGINT,
  end_reason TEXT,
  kept_at BIGINT,
  wrong INTEGER NOT NULL DEFAULT 0,
  late INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tests_key ON tests (site_id, key);
CREATE INDEX IF NOT EXISTS tests_ends ON tests (status, ends_at);
CREATE TABLE IF NOT EXISTS test_visitors (
  test_id TEXT NOT NULL,
  unit TEXT NOT NULL,
  version INTEGER NOT NULL,
  first_at BIGINT NOT NULL,
  goal_at BIGINT,
  PRIMARY KEY (test_id, unit)
) WITHOUT ROWID;
`,
  },
  {
    id: 50,
    name: "assistants and tests",
    // assistant_sites.tests: what the assistant may do with A/B tests on the website (lib/test-limits.ts). NULL: nothing.
    // tests.app: the assistant that made or started it, as JSON. NULL: a person did.
    sql: `
ALTER TABLE assistant_sites ADD COLUMN tests TEXT;
ALTER TABLE tests ADD COLUMN app TEXT;
`,
  },
  {
    id: 51,
    name: "phones and tests",
    // api_keys.tests: 1 when a phone may stop tests and turn flags on or off (services/auth.ts). NULL: it may not.
    sql: `
ALTER TABLE api_keys ADD COLUMN tests INTEGER;
`,
  },
];

/** A migration's SQL for the database it runs on. */
export function migrationSql(migration: { sql: string }, dialect: Database["dialect"]): string {
  return dialect === "postgres" ? migration.sql.replaceAll(") WITHOUT ROWID;", ");") : migration.sql;
}

export const LATEST_MIGRATION = migrations[migrations.length - 1].id;

/** The check of each connection, running or finished. It doesn't reject when the check fails: it says why. */
const migrated = new WeakMap<object, Promise<{ error?: unknown }>>();

/**
 * Applies pending migrations once per process / isolate. Safe to call on every request.
 * `key` identifies the underlying connection (e.g. the D1 binding) so the check is cached.
 */
export async function ensureMigrated(db: Database, key: object = db): Promise<void> {
  for (;;) {
    let check = migrated.get(key);
    if (!check) {
      check = migrate(db).then(
        () => ({}),
        (error: unknown) => {
          migrated.delete(key);
          return { error };
        },
      );
      migrated.set(key, check);
    }
    let result: { error?: unknown };
    try {
      result = await check;
    } catch {
      // Only on Workers: the request that started the check has ended (its visitor left), so the check never will, and
      // waiting for it fails. Without a new one, every later request of the isolate would fail too.
      if (migrated.get(key) === check) migrated.delete(key);
      continue;
    }
    if ("error" in result) throw result.error;
    return;
  }
}

/** Identifies OpenRev's migrations among the database's advisory locks (any constant works; this one is arbitrary). */
export const MIGRATION_LOCK = 4_170_301_990;

/**
 * Runs `fn` so that processes migrating the same database take turns. On PostgreSQL several can start at once (serverless
 * instances, replicas), so each step runs in a transaction that first takes a transaction-level advisory lock: the
 * others wait for it, and it's released at commit or rollback, or when the connection drops, so a crash can't leave it
 * held. A transaction-level lock also works through PgBouncer's transaction pooling, where a session lock would not.
 * Elsewhere `fn` runs directly: SQLite has one writer. D1 can't hold a transaction open across calls, so there `migrate`
 * sends migrations as batches.
 */
function migrationStep<T>(db: Database, fn: (db: Database) => Promise<T>): Promise<T> {
  if (db.dialect !== "postgres" || !db.transaction) return fn(db);
  return db.transaction(async (tx) => {
    await tx.exec(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`);
    return fn(tx);
  });
}

/**
 * How many batches `migrate` plans on D1 at most. The Free plan allows 50 queries per request, a batch counts as one, and
 * the request needs some for itself. A batch has several migrations only when more than these are missing, so that a big
 * database has little to do in each.
 */
const MAX_BATCHES = 30;

export async function migrate(db: Database): Promise<void> {
  // Like every migration statement, not under DATABASE_STATEMENT_TIMEOUT.
  const readApplied = async () => new Set((await unlimitedReads(db).all<{ id: number }>("SELECT id FROM _migrations")).map((r) => Number(r.id)));
  const create = async () => {
    await migrationStep(db, (tx) =>
      tx.exec("CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)"),
    );
  };
  let applied: Set<number>;
  if (db.limitedQueries) {
    // Nearly always there, so it's read first: every new isolate does this, and each query takes computing time.
    // When it can't be read, none counts as applied: one that was fails on its key below, and then they're read again.
    applied = await readApplied().catch(() => create().then(() => new Set<number>()));
  } else {
    await create();
    applied = await readApplied();
  }
  const missing = () => migrations.filter((m) => !applied.has(m.id));
  if (db.limitedQueries) {
    const size = Math.ceil(missing().length / MAX_BATCHES);
    for (let next = missing().slice(0, size); next.length; next = missing().slice(0, size)) {
      // Each change and its row together or not at all. If only the change was saved, every later start would fail on it.
      // A query above D1's limit, a busy D1 or a lost connection could do that.
      try {
        // The row comes first: if another isolate applied it meanwhile, this fails on its key before anything changes.
        await db.batch(
          next.flatMap((m) => [
            { sql: "INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)", params: [m.id, m.name, Date.now()] },
            ...splitSql(migrationSql(m, db.dialect)).map((sql) => ({ sql })),
          ]),
        );
        for (const m of next) applied.add(m.id);
      } catch (err) {
        applied = await readApplied().catch(() => applied);
        // Another isolate may have applied only some of them. Then the others are still missing, and come next.
        if (!next.some((m) => applied.has(m.id))) throw err;
      }
    }
    return;
  }
  for (const m of missing()) {
    await migrationStep(db, async (tx) => {
      // Another process may have applied it while this one waited for the lock.
      if (await tx.first("SELECT id FROM _migrations WHERE id = ?", [m.id])) return;
      await tx.exec(migrationSql(m, db.dialect));
      await tx.run("INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING", [
        m.id,
        m.name,
        Date.now(),
      ]);
    });
  }
}
