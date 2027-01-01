export interface Options {
  /** The address of your OpenRev, such as https://openrev.example.com. */
  url: string;
  /** Your website's id, as in the tracking script. */
  website: string;
  /**
   * On a server: gives a visitor without an id one at once, so that a first visit counts too. `cookie` then has what to
   * send back. Only where you may set the visitor's cookie without asking first.
   */
  setCookie?: boolean;
  /** How long a page waits for OpenRev, in milliseconds. After that, everyone gets the original. Default: 1000. */
  timeout?: number;
  /**
   * On a server only: an API key of your website. It's needed for flags with a list of people. Never put it in code that
   * runs in a browser: `forPage` refuses to work with it.
   */
  serverKey?: string;
}

export interface Who {
  /** The id of whoever is signed in, as you give it to `identify`. Take it from your own session, never from the address. */
  user?: string | number | null;
}

/**
 * What a server knows of a request. `path` is the page the visitor sees, when the request's own address is another one.
 * `query` is what comes after the `?`, when `url` or `path` doesn't have it: links that show a version need it.
 */
export interface RequestLike {
  headers: Headers | Record<string, string | string[] | undefined>;
  url?: string;
  originalUrl?: string;
  path?: string;
  query?: unknown;
}

export interface Versions {
  /** Whether this visitor gets the new version of a test, or has a flag on. False when no such test or flag is on. */
  on(key: string): boolean;
  /**
   * For the attribute `data-openrev-test`, on the part of the page that differs. Set it in both versions: it's how a
   * visitor counts. Empty for whoever doesn't count.
   */
  mark(key: string): string;
  /** With `setCookie`: the value for a `Set-Cookie` header, or null when there's nothing to send. */
  cookie: string | null;
}

export function openrevTests(options: Options): {
  /** On a server or at the edge: the versions for whoever sent this request. */
  forRequest(request: Request | RequestLike, who?: Who): Promise<Versions>;
  /** In the browser: the versions for whoever has this page open. */
  forPage(): Promise<Versions>;
};
