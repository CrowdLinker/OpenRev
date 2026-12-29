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
