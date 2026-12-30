/** A provider's webhook API, made up, for connecting with one key. No test calls a real one. */
export interface FakeHook {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  /** Where the provider lets OpenRev leave its marker. */
  text: string;
  secret: string;
  /** Which of the provider's two worlds it's in. */
  test: boolean;
}
export interface FakeKey {
  test: boolean;
  can: string[];
  expired?: boolean;
}

export abstract class FakeApi {
  hooks: FakeHook[] = [];
  keys: Record<string, FakeKey> = {};
  calls: string[] = [];
  max = Infinity;
  before: (what: string) => Response | void | Promise<Response | void> = () => {};
  /** The provider did it, and nobody heard. */
  after: (what: string) => void = () => {};
  private n = 0;

  /** The hosts it answers at, and whether they're for tests. */
  abstract hosts: Record<string, boolean>;
  abstract answer(method: string, url: URL, key: FakeKey | null, raw: string, init: RequestInit): Response | Promise<Response>;

  add(h: Partial<FakeHook> & { url: string }): FakeHook {
    const n = ++this.n;
    const hook: FakeHook = { id: this.newId(n), events: [], enabled: true, text: "", secret: this.newSecret(n), test: false, ...h };
    this.hooks.push(hook);
    return hook;
  }
  newId(n: number) {
    return `hook_${n}`;
  }
  newSecret(n: number) {
    return `whsec_${btoa(`secret-number-${n}-of-this-fake`)}`;
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    if (!(url.host in this.hosts)) throw new Error(`A test tried to reach ${url.host}`);
    const what = `${init.method ?? "GET"} ${url.pathname}`;
    this.calls.push(what);
    const early = await this.before(what);
    if (early) return early;
    const raw = String((init.headers as Record<string, string>).Authorization).replace("Bearer ", "");
    const key = this.keys[raw];
    const res = await this.answer(init.method ?? "GET", url, key && key.test === this.hosts[url.host] ? key : null, raw, init);
    this.after(what);
    return res;
  };
}

export class FakePolar extends FakeApi {
  hosts = { "api.polar.sh": false, "sandbox-api.polar.sh": true };

  answer(method: string, url: URL, key: FakeKey | null, raw: string, init: RequestInit) {
    const no = (status: number, error: string) => Response.json({ error, detail: `${error}: ${raw}` }, { status });
    if (!key || key.expired) return no(401, "invalid_token");
    if (url.pathname === "/v1/orders/") return key.can.includes("orders:read") ? Response.json({ items: [], pagination: { total_count: 0, max_page: 1 } }) : no(403, "insufficient_scope");
    const [, id] = /^\/v1\/webhooks\/endpoints(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
    if (!key.can.includes("webhooks:write") && !(method === "GET" && key.can.includes("webhooks:read"))) return no(403, "insufficient_scope");
    const shown = (h: FakeHook) => ({ id: h.id, url: h.url, name: h.text || null, events: h.events, enabled: h.enabled, format: "raw", api_version: "2026-10" });
    const mine = this.hooks.filter((h) => h.test === key.test);
    if (method === "GET") return Response.json({ items: mine.map(shown), pagination: { total_count: mine.length, max_page: 1 } });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST") {
      if (body.format !== "raw" || "organization_id" in body) return no(422, "RequestValidationError");
      const made = this.add({ url: body.url, events: body.events, text: body.name, test: key.test });
      return Response.json({ ...shown(made), secret: made.secret }, { status: 201 });
    }
    const hook = mine.find((h) => h.id === id);
    if (!hook) return no(404, "ResourceNotFound");
    if (method === "DELETE") {
      this.hooks = this.hooks.filter((h) => h !== hook);
      return new Response(null, { status: 204 });
    }
    Object.assign(hook, body);
    return Response.json(shown(hook));
  }
}

export class FakePaddle extends FakeApi {
  hosts = { "api.paddle.com": false, "sandbox-api.paddle.com": true };
  max = 10;

  answer(method: string, url: URL, key: FakeKey | null, raw: string, init: RequestInit) {
    const no = (status: number, code: string) => Response.json({ error: { type: "request_error", code, detail: `${code}: ${raw}` } }, { status });
    if (!key || key.expired) return no(403, "invalid_token");
    const read = { "/transactions": "transaction.read", "/adjustments": "adjustment.read", "/customers": "customer.read" }[url.pathname];
    if (read) return key.can.includes(read) ? Response.json({ data: [], meta: { pagination: { has_more: false } } }) : no(403, "forbidden");
    if (!key.can.includes("notification_setting.write") && !(method === "GET" && key.can.includes("notification_setting.read"))) return no(403, "forbidden");
    const id = url.pathname.split("/")[2];
    const shown = (h: FakeHook) => ({ id: h.id, description: h.text || "Mine", type: "url", destination: h.url, active: h.enabled, subscribed_events: h.events.map((name) => ({ name, group: "x" })), endpoint_secret_key: h.secret });
    const mine = this.hooks.filter((h) => h.test === key.test);
    if (method === "GET") return Response.json({ data: mine.map(shown), meta: { pagination: { has_more: false } } });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const hook = mine.find((h) => h.id === id);
    if (mine.some((h) => h !== hook && h.url === body.destination)) return no(409, "notification_setting_cannot_be_duplicate");
    const active = mine.filter((h) => h.enabled && h !== hook).length;
    if (active >= this.max && (method === "POST" || body.active)) return no(400, "notification_maximum_active_settings_reached");
    if (method === "POST") {
      const made = this.add({ url: body.destination, events: body.subscribed_events, text: body.description, test: key.test });
      return Response.json({ data: shown(made) }, { status: 201 });
    }
    if (!hook) return no(404, "not_found");
    if (method === "DELETE") {
      this.hooks = this.hooks.filter((h) => h !== hook);
      return new Response(null, { status: 204 });
    }
    if (body.destination) hook.url = body.destination;
    if (body.subscribed_events) hook.events = body.subscribed_events;
    if ("active" in body) hook.enabled = body.active;
    return Response.json({ data: shown(hook) });
  }
}

export class FakeDodo extends FakeApi {
  hosts = { "live.dodopayments.com": false, "test.dodopayments.com": true };

  answer(method: string, url: URL, key: FakeKey | null, raw: string, init: RequestInit) {
    const no = (status: number, code: string) => Response.json({ code, message: `${code} ${raw}` }, { status });
    if (!key) return no(401, "UNAUTHORIZED");
    if (key.expired) return no(401, "API_KEY_EXPIRED");
    if (key.can.includes("ip")) return no(403, "IP_ADDRESS_NOT_ALLOWED");
    if (url.pathname === "/me") return Response.json({ business_id: "bus_1", live_mode: !key.test, credential: { type: "api_key", scopes: key.can, allowed_cidrs: [] } });
    const [, resource, id, secret] = url.pathname.split("/");
    if (resource !== "webhooks") return key.can.includes(`${resource}:read`) ? Response.json({ items: [] }) : no(403, "INSUFFICIENT_PERMISSION");
    if (!key.can.includes("webhooks:write") && !(method === "GET" && key.can.includes("webhooks:read"))) return no(403, "INSUFFICIENT_PERMISSION");
    const shown = (h: FakeHook) => ({ id: h.id, url: h.url, description: "", metadata: h.text ? { openrev_setup: h.text } : {}, filter_types: h.events, disabled: !h.enabled });
    const mine = this.hooks.filter((h) => h.test === key.test);
    const hook = mine.find((h) => h.id === id);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (!id && method === "GET") return Response.json({ data: mine.map(shown), done: true, iterator: null });
    if (method === "POST") return Response.json(shown(this.add({ url: body.url, events: body.filter_types, text: body.metadata.openrev_setup, test: key.test })));
    if (!hook) return no(404, "NOT_FOUND");
    if (secret) return Response.json({ secret: hook.secret });
    if (method === "DELETE") {
      this.hooks = this.hooks.filter((h) => h !== hook);
      return new Response(null, { status: 200 });
    }
    if (body.url) hook.url = body.url;
    if (body.filter_types) hook.events = body.filter_types;
    if ("disabled" in body) hook.enabled = !body.disabled;
    return Response.json(shown(hook));
  }
}
