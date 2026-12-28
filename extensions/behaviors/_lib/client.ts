/**
 * A small client for the Fastly API, shared by the `@mimor/fastly/*` behaviors.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";

/** Where the API lives. */
export const API_URL = "https://api.fastly.com";

/** Where the real-time statistics live. */
export const REALTIME_URL = "https://rt.fastly.com";

/** The global arguments every Fastly behavior takes. */
export const FastlyCredentialsSchema = z.object({
  apiToken: z.string().min(1).meta({ sensitive: true })
    .describe("API token, e.g. ${{ vault.get(default, fastly-api-token) }}"),
});

/** The credentials, as the behaviors receive them. */
export type FastlyCredentials = z.infer<typeof FastlyCredentialsSchema>;

/** The HTTP methods the Fastly API accepts. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Values of a query string; undefined ones are left out. */
export type Query = Record<string, string | number | boolean | undefined>;

/** An error the Fastly API answered with, carrying its status and message. */
export class FastlyApiError extends Error {
  /** HTTP status of the failed call. */
  readonly status: number;

  constructor(method: string, path: string, status: number, message: string) {
    super(`Fastly ${method} ${path} failed with ${status}: ${message}`);
    this.name = "FastlyApiError";
    this.status = status;
  }
}

/** The part of `fetch` the client uses, so tests can stand in for the API. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Waits between tries; tests pass one that does not wait. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** How often a call is made in all before the client gives up on it. */
export const MAX_ATTEMPTS = 4;

/**
 * The longest wait before a retry. Fastly counts changes per hour, so a limit
 * that resets later than this fails the call instead of stalling the run.
 */
export const MAX_RETRY_WAIT_MS = 30_000;

/** Items asked for per page of a paged list. */
export const PAGE_SIZE = 100;

/** Pages read before a list is taken to be endless. */
const MAX_PAGES = 1000;

/**
 * How long to wait before the next try, or null when the limit resets too far
 * off. `Retry-After` is in seconds, `Fastly-RateLimit-Reset` a Unix time.
 */
export function retryWait(
  headers: Headers,
  attempt: number,
  now = Date.now(),
): number | null {
  const number = (name: string) => {
    const text = headers.get(name)?.trim();
    return text && Number.isFinite(Number(text)) ? Number(text) : undefined;
  };
  const after = number("Retry-After");
  const reset = number("Fastly-RateLimit-Reset");
  const ms = after !== undefined
    ? after * 1000
    : reset !== undefined
    ? reset * 1000 - now
    : attempt * 1000;
  if (ms > MAX_RETRY_WAIT_MS) return null;
  return Math.max(ms, 0);
}

/** Wait `ms`, or fail at once when the run is cancelled. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** What Fastly said went wrong, from any of the error shapes it answers with. */
export function errorMessage(text: string): string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text.slice(0, 500) || "no explanation";
  }
  if (typeof body !== "object" || body === null) return text.slice(0, 500);
  const said = (o: Record<string, unknown>) =>
    [o.msg ?? o.title, o.detail ?? o.reason]
      .filter((v) => typeof v === "string" && v !== "")
      .join(": ");
  const top = body as Record<string, unknown>;
  const listed = Array.isArray(top.errors)
    ? top.errors
      .filter((e) => typeof e === "object" && e !== null)
      .map((e) => said(e as Record<string, unknown>))
      .filter((m) => m !== "")
    : [];
  return [said(top), ...listed].filter((m) => m !== "").join("; ") ||
    "no explanation";
}

/** What a request may carry. At most one of `form`, `json` and `body`. */
export type RequestOptions = {
  query?: Query;
  /** Sent as `application/x-www-form-urlencoded`. */
  form?: Record<string, string | string[]>;
  /** Sent as JSON, with `contentType` when another JSON type is needed. */
  json?: unknown;
  /** Sent as it is, such as a `FormData` upload or a raw value. */
  body?: BodyInit;
  contentType?: string;
  headers?: Record<string, string>;
  /** Another host than the API, such as `REALTIME_URL`. */
  baseUrl?: string;
};

/** A Fastly API client for one token. */
export class FastlyClient {
  readonly #token: string;
  readonly #fetch: Fetch;
  readonly #signal?: AbortSignal;
  readonly #sleep: Sleep;

  constructor(
    creds: FastlyCredentials,
    options: { fetch?: Fetch; signal?: AbortSignal; sleep?: Sleep } = {},
  ) {
    this.#token = creds.apiToken;
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#signal = options.signal;
    this.#sleep = options.sleep ?? sleep;
  }

  /**
   * Call the API and return the text it answers. A rate-limited call (HTTP
   * 429) was not carried out and is made again when the limit resets soon; a
   * read is also made again when Fastly is briefly unavailable. A change is
   * not, as it may have been made.
   */
  async requestText(
    method: HttpMethod,
    path: string,
    options: RequestOptions = {},
  ): Promise<string> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) params.append(k, String(v));
    }
    const search = params.size > 0 ? `?${params}` : "";
    const url = (options.baseUrl ?? API_URL) + path + search;

    const headers: Record<string, string> = {
      "Accept": "application/json",
      "User-Agent": "swamp-fastly",
      "Fastly-Key": this.#token,
      ...options.headers,
    };
    let body = options.body;
    if (options.form) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(options.form)) {
        for (const one of Array.isArray(v) ? v : [v]) form.append(k, one);
      }
      body = form.toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else if (options.json !== undefined) {
      body = JSON.stringify(options.json);
      headers["Content-Type"] = options.contentType ?? "application/json";
    } else if (options.contentType) {
      headers["Content-Type"] = options.contentType;
    }

    for (let attempt = 1;; attempt++) {
      const res = await this.#fetch(url, {
        method,
        headers,
        body,
        signal: this.#signal,
      });
      const text = await res.text();
      if (res.ok) return text;
      const again = res.status === 429 ||
        (method === "GET" && [502, 503, 504].includes(res.status));
      const wait = again && attempt < MAX_ATTEMPTS
        ? retryWait(res.headers, attempt)
        : null;
      if (wait === null) {
        const reset = Number(res.headers.get("Fastly-RateLimit-Reset"));
        const until = res.status === 429 && reset > 0
          ? `. The rate limit resets at ${new Date(reset * 1000).toISOString()}`
          : "";
        throw new FastlyApiError(
          method,
          // The query of a purged URL can hold a signature.
          path.split("?")[0],
          res.status,
          errorMessage(text) + until,
        );
      }
      await this.#sleep(wait, this.#signal);
    }
  }

  /** Call the API and return the parsed JSON answer, null for an empty one. */
  async request(
    method: HttpMethod,
    path: string,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const text = await this.requestText(method, path, options);
    if (text.trim() === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        `Fastly answered ${method} ${path.split("?")[0]} with no JSON`,
      );
    }
  }

  /** GET a path. */
  get(path: string, query?: Query): Promise<unknown> {
    return this.request("GET", path, { query });
  }

  /** GET a path, or null when there is nothing there (HTTP 404). */
  async find(path: string, query?: Query): Promise<unknown> {
    try {
      return await this.get(path, query);
    } catch (e) {
      if (e instanceof FastlyApiError && e.status === 404) return null;
      throw e;
    }
  }

  /** Every item of a list paged with `page` and `per_page`. */
  async pages(path: string, query: Query = {}): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = expectShape(
        z.array(z.unknown()),
        await this.get(path, { ...query, page, per_page: PAGE_SIZE }),
        `GET ${path}`,
      );
      items.push(...answer);
      if (answer.length < PAGE_SIZE) return items;
    }
    throw new Error(`Fastly GET ${path} has more than ${MAX_PAGES} pages`);
  }

  /** Every item of a list paged with a cursor, `{data, meta: {next_cursor}}`. */
  async cursorPages(path: string, query: Query = {}): Promise<unknown[]> {
    const Page = z.object({
      data: z.array(z.unknown()).nullish(),
      meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
    });
    const items: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = expectShape(
        Page,
        await this.get(path, { ...query, cursor }),
        `GET ${path}`,
      );
      items.push(...(answer.data ?? []));
      cursor = answer.meta?.next_cursor || undefined;
      if (!cursor) return items;
    }
    throw new Error(`Fastly GET ${path} has more than ${MAX_PAGES} pages`);
  }
}

/**
 * Check an answer against the shape the caller relies on, and return it with
 * only the fields of that shape. The error names the fields that are wrong,
 * never their values.
 */
export function expectShape<T>(
  schema: z.ZodType<T>,
  answer: unknown,
  call: string,
): T {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((i) => `${i.path.join(".") || "the answer"}: ${i.message}`)
      .join("; ");
    throw new Error(
      `Fastly answered ${call} with an unexpected shape (${where})`,
    );
  }
  return parsed.data;
}

/** Encode one path segment, such as a name or an id. */
export function seg(value: string | number): string {
  const text = String(value);
  if (text === "" || text === "." || text === "..") {
    throw new Error(`${JSON.stringify(text)} cannot be used in an API path`);
  }
  return encodeURIComponent(text);
}

/** Run `fn` over `items` with at most `limit` calls in flight, keeping order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
