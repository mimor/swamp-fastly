// A stand-in for the Fastly API, so the behaviors can be tested end to end
// without an account. A test adds the routes it needs. Only the tests import
// it, so it is not part of what the behaviors bundle.
import { FastlyClient, type Fetch } from "./client.ts";

/** A call the fake answered. */
export type Call = {
  method: string;
  /** The path with its encoding left in, without the query. */
  path: string;
  /** The host, such as api.fastly.com. */
  host: string;
  query: Record<string, string>;
  headers: Headers;
  /** The parsed JSON, the form as an object, or the body as it was sent. */
  // deno-lint-ignore no-explicit-any
  body: any;
};

/** What a route answers: a value for a 200, or a whole response. */
export type Answer = unknown | Response;
type Handler = (call: Call, ...parts: string[]) => Answer | Promise<Answer>;

/** The stand-in: its client, the calls it got, and the way to add routes. */
export type FakeFastly = {
  client: FastlyClient;
  calls: Call[];
  /** The calls as "METHOD /path", in order. */
  log: () => string[];
  /**
   * Answer `method` on `pattern`, where `:x` matches one segment and is passed
   * decoded to the handler. The last route added wins.
   */
  on: (method: string, pattern: string, answer: Handler | Answer) => void;
  /** Make the next call starting with "METHOD /path" fail with this status. */
  failNext: (match: string, status?: number, body?: unknown) => void;
};

/** A response with a JSON body. */
export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    status === 204 || body === undefined ? null : JSON.stringify(body),
    { status, headers },
  );
}

/** A fake Fastly API with no routes: every call is a 404 until one is added. */
export function fakeFastly(): FakeFastly {
  const calls: Call[] = [];
  const routes: { method: string; pattern: RegExp; answer: unknown }[] = [];
  const failures: { match: string; status: number; body: unknown }[] = [];

  const fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    const type = headers.get("Content-Type") ?? "";
    // deno-lint-ignore no-explicit-any
    let body: any = init.body ?? undefined;
    if (typeof body === "string" && type.includes("json")) {
      try {
        body = JSON.parse(body);
      } catch {
        // several JSON lines: keep the text
      }
    } else if (typeof body === "string" && type.includes("urlencoded")) {
      const form: Record<string, string | string[]> = {};
      const params = new URLSearchParams(body);
      for (const k of new Set(params.keys())) {
        form[k] = k.endsWith("[]") ? params.getAll(k) : params.get(k)!;
      }
      body = form;
    }
    const call: Call = {
      method: init.method ?? "GET",
      path: u.pathname,
      host: u.host,
      query: Object.fromEntries(u.searchParams),
      headers,
      body,
    };
    calls.push(call);
    const line = `${call.method} ${call.path}`;
    const f = failures.findIndex((x) => line.startsWith(x.match));
    if (f >= 0) {
      const [failure] = failures.splice(f, 1);
      return json(failure.body, failure.status);
    }
    for (const route of routes.toReversed()) {
      const m = route.method === call.method
        ? call.path.match(route.pattern)
        : null;
      if (!m) continue;
      const answer = typeof route.answer === "function"
        ? await route.answer(call, ...m.slice(1).map(decodeURIComponent))
        : route.answer;
      return answer instanceof Response ? answer.clone() : json(answer);
    }
    return json({ msg: "Record not found", detail: `no route: ${line}` }, 404);
  };

  return {
    client: new FastlyClient({ apiToken: "test-token" }, {
      fetch,
      sleep: () => Promise.resolve(),
    }),
    calls,
    log: () => calls.map((c) => `${c.method} ${c.path}`),
    on: (method, pattern, answer) => {
      const source = pattern.split("/").map((p) =>
        p.startsWith(":") ? "([^/]+)" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      ).join("/");
      routes.push({ method, pattern: new RegExp(`^${source}$`), answer });
    },
    failNext: (match, status = 500, body = { msg: "Internal error" }) => {
      failures.push({ match, status, body });
    },
  };
}
