import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  errorMessage,
  expectShape,
  FastlyApiError,
  FastlyClient,
  mapLimit,
  MAX_ATTEMPTS,
  retryWait,
  seg,
} from "./client.ts";
import { fakeFastly, json } from "./fake_fastly.ts";
import { z } from "npm:zod@4.6.7";

const TOKEN = "very-secret-token";

/** A client that is answered from a list, and what it waited. */
function scripted(answers: (() => Response)[]) {
  const waits: number[] = [];
  let calls = 0;
  const client = new FastlyClient({ apiToken: TOKEN }, {
    fetch: () =>
      Promise.resolve(answers[Math.min(calls++, answers.length - 1)]()),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  return { client, waits, count: () => calls };
}

Deno.test("a call carries the token, the query and a form", async () => {
  const f = fakeFastly();
  f.on("POST", "/x", {});
  await f.client.request("POST", "/x", {
    query: { a: 1, b: undefined },
    form: { name: "é b", "k[]": ["1", "2"] },
  });
  const [c] = f.calls;
  assertEquals(c.headers.get("Fastly-Key"), "test-token");
  assertEquals(c.query, { a: "1" });
  assertEquals(c.body, { name: "é b", "k[]": ["1", "2"] });
});

Deno.test("a rate-limited change is made again after the wait asked for", async () => {
  const s = scripted([
    () => json({ msg: "slow down" }, 429, { "Retry-After": "2" }),
    () => json({ ok: 1 }),
  ]);
  assertEquals(await s.client.request("POST", "/x"), { ok: 1 });
  assertEquals(s.waits, [2000]);
});

Deno.test("a limit that resets too far off fails at once and says when", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3000;
  const s = scripted([
    () => json({ msg: "limit" }, 429, { "Fastly-RateLimit-Reset": `${reset}` }),
  ]);
  const e = await assertRejects(
    () => s.client.request("PUT", "/x"),
    FastlyApiError,
    "resets at 20",
  );
  assertEquals(e.status, 429);
  assertEquals(s.count(), 1);
});

Deno.test("a read is tried again on 503 and given up in the end, a change is not", async () => {
  const read = scripted([() => json({}, 503)]);
  await assertRejects(() => read.client.get("/x"), FastlyApiError);
  assertEquals(read.count(), MAX_ATTEMPTS);
  const change = scripted([() => json({}, 503)]);
  await assertRejects(
    () => change.client.request("POST", "/x"),
    FastlyApiError,
  );
  assertEquals(change.count(), 1);
});

Deno.test("retryWait reads both headers and falls back to the attempt", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  assertEquals(retryWait(h({ "Retry-After": "0" }), 1), 0);
  assertEquals(
    retryWait(h({ "Fastly-RateLimit-Reset": "105" }), 1, 100_000),
    5000,
  );
  assertEquals(retryWait(h({ "Fastly-RateLimit-Reset": "5" }), 1, 100_000), 0);
  assertEquals(
    retryWait(h({ "Fastly-RateLimit-Reset": "999" }), 1, 100_000),
    null,
  );
  assertEquals(retryWait(h({}), 3), 3000);
});

Deno.test("no error holds the token", async () => {
  const s = scripted([
    () => json({ msg: "Provided credentials are missing or invalid" }, 401),
  ]);
  const e = await assertRejects(() => s.client.get("/service"), Error);
  assertEquals(e.message.includes(TOKEN), false);
  assertEquals(
    e.message,
    "Fastly GET /service failed with 401: Provided credentials are missing or invalid",
  );
});

Deno.test("errorMessage reads every shape Fastly answers with", () => {
  assertEquals(
    errorMessage('{"msg":"Bad request","detail":"Name taken"}'),
    "Bad request: Name taken",
  );
  assertEquals(
    errorMessage('{"errors":[{"title":"Invalid","detail":"a"},{"title":"b"}]}'),
    "Invalid: a; b",
  );
  assertEquals(errorMessage("<html>"), "<html>");
  assertEquals(errorMessage(""), "no explanation");
  assertEquals(errorMessage("{}"), "no explanation");
});

Deno.test("an answer that is not JSON is an error naming the call", async () => {
  const s = scripted([() => new Response("<html>")]);
  await assertRejects(() => s.client.get("/x"), Error, "GET /x with no JSON");
});

Deno.test("find gives null for a 404 only", async () => {
  const f = fakeFastly();
  assertEquals(await f.client.find("/x"), null);
  f.failNext("GET /x", 403);
  await assertRejects(() => f.client.find("/x"), FastlyApiError);
});

Deno.test("pages reads on until a page is not full", async () => {
  const f = fakeFastly();
  const all = Array.from({ length: 200 }, (_, i) => i);
  f.on("GET", "/list", (c: { query: Record<string, string> }) => {
    const from = (Number(c.query.page) - 1) * 100;
    return all.slice(from, from + 100);
  });
  assertEquals((await f.client.pages("/list")).length, 200);
  assertEquals(f.calls.length, 3);
});

Deno.test("cursorPages follows the cursor to the end", async () => {
  const f = fakeFastly();
  f.on(
    "GET",
    "/kv",
    (c: { query: Record<string, string> }) =>
      c.query.cursor
        ? { data: ["c"], meta: {} }
        : { data: ["a", "b"], meta: { next_cursor: "n" } },
  );
  assertEquals(await f.client.cursorPages("/kv"), ["a", "b", "c"]);
});

Deno.test("expectShape names the field, not its value", () => {
  const e = assertThrows(() =>
    expectShape(z.object({ id: z.string() }), { id: 12345 }, "GET /x")
  ) as Error;
  assertEquals(e.message.includes("id:"), true);
  assertEquals(e.message.includes("12345"), false);
});

Deno.test("seg encodes a segment and refuses one that would move the path", () => {
  assertEquals(seg("a/b c"), "a%2Fb%20c");
  for (const bad of ["", ".", ".."]) assertThrows(() => seg(bad));
});

Deno.test("mapLimit keeps the order and the limit", async () => {
  let running = 0, most = 0;
  const out = await mapLimit([1, 2, 3, 4, 5], 2, async (n) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    return n * 2;
  });
  assertEquals(out, [2, 4, 6, 8, 10]);
  assertEquals(most, 2);
});
