import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior, ratioOf } from "./stats.ts";
import { type FakeFastly, fakeFastly } from "./_lib/fake_fastly.ts";

/** Run a method against the fake, and give what it wrote and logged. */
async function run(
  fastly: FakeFastly,
  method: keyof typeof behavior.methods,
  args: Record<string, unknown> = {},
) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs: { apiToken: "test-token" },
  });
  let error: Error | undefined;
  try {
    // deno-lint-ignore no-explicit-any
    await (behavior.methods[method].execute as any)(
      { ...args, _client: fastly.client },
      context,
    );
  } catch (e) {
    error = e as Error;
  }
  const written = getWrittenResources();
  // Whatever a test does, all it writes must fit the strict schema of its spec.
  for (const w of written) {
    behavior.resources[w.specName as keyof typeof behavior.resources].schema
      .parse(w.data);
  }
  return { written, logs: getLogs(), error };
}

/** The same, for a run that has to work. */
async function ok(...args: Parameters<typeof run>) {
  const result = await run(...args);
  if (result.error) throw result.error;
  return result;
}

/** The same, for a run that has to fail with `text` in its message. */
async function fails(text: string, ...args: Parameters<typeof run>) {
  const result = await run(...args);
  await assertRejects(
    () => result.error ? Promise.reject(result.error) : Promise.resolve(),
    Error,
    text,
  );
  return result;
}

const DAY1 = 1767225600; // 2026-01-01T00:00:00Z
const HOUR = 3600;

const point = (start: number, more: Record<string, unknown> = {}) => ({
  start_time: start,
  requests: 10,
  hits: 6,
  miss: 2,
  errors: 1,
  bandwidth: 1000,
  status_2xx: 7,
  status_3xx: 1,
  status_4xx: 1,
  status_5xx: 1,
  hit_ratio: 0.1,
  tls: 10,
  ...more,
});

const meta = {
  from: "2026-01-01 00:00:00 UTC",
  to: "2026-01-02 00:00:00 UTC",
};
const answer = (data: unknown) => ({
  status: "success",
  msg: null,
  meta,
  data,
});

function seed(): FakeFastly {
  const fastly = fakeFastly();
  fastly.on("GET", "/service", [
    { id: "svc1", name: "www" },
    { id: "svc2", name: "api" },
  ]);
  fastly.on("GET", "/stats/regions", answer(["europe", "usa"]));
  fastly.on("GET", "/enabled-products/v1/:product/services/:id", {});
  return fastly;
}

Deno.test("ratioOf gives null, not NaN, when there is nothing to divide by", () => {
  assertEquals([ratioOf(0, 0), ratioOf(1, 4), ratioOf(0, 4)], [null, 0.25, 0]);
});

Deno.test("historical records a service's totals and points, with its own hit ratio", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/stats/service/svc1",
    answer([point(DAY1 + HOUR, { hits: 2 }), point(DAY1)]),
  );
  const { written } = await ok(fastly, "historical", {
    service: "www",
    from: "1 day ago",
    to: "now",
    by: "hour",
    region: "europe",
  });
  assertEquals(fastly.calls.at(-1)!.query, {
    from: "1 day ago",
    to: "now",
    by: "hour",
    region: "europe",
  });
  assertEquals(written.map((w) => w.name), ["historical-svc1-hour-europe"]);
  const { syncedAt: _, ...data } = written[0].data;
  const same = {
    requests: 10,
    computeRequests: 0,
    misses: 2,
    errors: 1,
    bandwidth: 1000,
    status2xx: 7,
    status3xx: 1,
    status4xx: 1,
    status5xx: 1,
  };
  assertEquals(data, {
    serviceId: "svc1",
    serviceName: "www",
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
    by: "hour",
    region: "europe",
    totals: {
      requests: 20,
      computeRequests: 0,
      hits: 8,
      misses: 4,
      errors: 2,
      hitRatio: 8 / 12,
      bandwidth: 2000,
      status2xx: 14,
      status3xx: 2,
      status4xx: 2,
      status5xx: 2,
    },
    points: [
      {
        startTime: "2026-01-01T00:00:00.000Z",
        ...same,
        hits: 6,
        hitRatio: 0.75,
      },
      {
        startTime: "2026-01-01T01:00:00.000Z",
        ...same,
        hits: 2,
        hitRatio: 0.5,
      },
    ],
    pointCount: 2,
    truncated: false,
  });
});

Deno.test("historical without a service records every one, also those without traffic", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/stats",
    answer({ svc1: [point(DAY1)], gone1: [point(DAY1)] }),
  );
  const { written } = await ok(fastly, "historical");
  assertEquals(fastly.calls.at(-1)!.query, { by: "day" });
  assertEquals(
    // deno-lint-ignore no-explicit-any
    written.map((w: any) => [
      w.name,
      w.data.serviceName,
      w.data.totals.requests,
      w.data.totals.hitRatio,
    ]),
    [
      ["historical-svc2-day-all", "api", 0, null],
      ["historical-svc1-day-all", "www", 10, 0.75],
      ["historical-gone1-day-all", null, 10, 0.75],
    ],
  );
});

Deno.test("historical takes an empty list for an account without any traffic", async () => {
  const fastly = seed();
  fastly.on("GET", "/stats", answer([]));
  const { written } = await ok(fastly, "historical");
  assertEquals(written.length, 2);
});

Deno.test("historical counts a Compute service's requests", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/stats/service/svc1",
    answer([{ start_time: DAY1, requests: 0, compute_requests: 9 }]),
  );
  const { written } = await ok(fastly, "historical", { service: "svc1" });
  const totals = written[0].data.totals as Record<string, unknown>;
  assertEquals([totals.computeRequests, totals.hitRatio], [9, null]);
});

Deno.test("historical keeps the latest points up to maxPoints and says so", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/stats/service/svc1",
    answer([0, 1, 2].map((h) => point(DAY1 + h * HOUR))),
  );
  const { written } = await ok(fastly, "historical", {
    service: "www",
    by: "hour",
    maxPoints: 2,
  });
  // deno-lint-ignore no-explicit-any
  const d = written[0].data as any;
  assertEquals(
    d.points.map((p: { startTime: string }) => p.startTime),
    ["2026-01-01T01:00:00.000Z", "2026-01-01T02:00:00.000Z"],
  );
  assertEquals([d.truncated, d.pointCount, d.totals.requests], [true, 3, 30]);
});

Deno.test("an unknown service or region fails before any statistics are read", async () => {
  const fastly = seed();
  for (
    const method of [
      "historical",
      "domainInspector",
      "originInspector",
      "realtime",
    ] as const
  ) {
    await fails("no service nope", fastly, method, { service: "nope" });
  }
  for (
    const method of [
      "historical",
      "domainInspector",
      "originInspector",
    ] as const
  ) {
    const { written } = await fails("It has: europe, usa", fastly, method, {
      service: "www",
      region: "atlantis",
    });
    assertEquals(written, []);
  }
  assertEquals(
    fastly.log().filter((c) => /stats\/service|metrics|channel/.test(c)),
    [],
  );
});

Deno.test("a failure Fastly reports inside a 200 is not taken for no traffic", async () => {
  const fastly = seed();
  const failed = { status: "error", msg: "Invalid time", data: [] };
  fastly.on("GET", "/stats/service/svc1", failed);
  fastly.on("GET", "/metrics/domains/services/svc1", failed);
  for (const method of ["historical", "domainInspector"] as const) {
    const { written } = await fails("Invalid time", fastly, method, {
      service: "www",
    });
    assertEquals(written, []);
  }
});

Deno.test("an answer of another shape fails and stores nothing", async () => {
  const fastly = seed();
  fastly.on("GET", "/stats/service/svc1", answer([{ requests: "many" }]));
  const { written } = await fails("unexpected shape", fastly, "historical", {
    service: "www",
  });
  assertEquals(written, []);
});

Deno.test("usage records the account by region and by service", async () => {
  const fastly = seed();
  const use = (n: number) => ({
    bandwidth: n * 100,
    requests: n,
    compute_requests: 1,
  });
  fastly.on("GET", "/stats/usage", answer({ usa: use(3), europe: use(2) }));
  fastly.on(
    "GET",
    "/stats/usage_by_service",
    answer({
      usa: { svc1: use(3) },
      europe: { svc1: use(1), gone1: use(1) },
      asia: [],
    }),
  );
  const { written } = await ok(fastly, "usage", { from: "1 week ago" });
  assertEquals(fastly.calls.at(-1)!.query, { from: "1 week ago" });
  assertEquals(written[0].name, "usage-account");
  const { syncedAt: _, ...data } = written[0].data;
  assertEquals(data, {
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
    totals: { bandwidth: 500, requests: 5, computeRequests: 2 },
    regions: [
      { region: "europe", bandwidth: 200, requests: 2, computeRequests: 1 },
      { region: "usa", bandwidth: 300, requests: 3, computeRequests: 1 },
    ],
    services: [
      {
        serviceId: "gone1",
        serviceName: null,
        totals: { bandwidth: 100, requests: 1, computeRequests: 1 },
        regions: [
          { region: "europe", bandwidth: 100, requests: 1, computeRequests: 1 },
        ],
      },
      {
        serviceId: "svc1",
        serviceName: "www",
        totals: { bandwidth: 400, requests: 4, computeRequests: 2 },
        regions: [
          { region: "europe", bandwidth: 100, requests: 1, computeRequests: 1 },
          { region: "usa", bandwidth: 300, requests: 3, computeRequests: 1 },
        ],
      },
    ],
  });
});

Deno.test("usage writes nothing when its second read fails", async () => {
  const fastly = seed();
  fastly.on("GET", "/stats/usage", answer({}));
  fastly.failNext("GET /stats/usage_by_service", 500);
  const { written } = await fails("failed with 500", fastly, "usage");
  assertEquals(written, []);
});

const inspectorMeta = {
  start: "2026-01-01T00:00:00Z",
  end: "2026-01-02T00:00:00Z",
};

Deno.test("domainInspector sums every page per domain, busiest first", async () => {
  const fastly = seed();
  const series = (domain: string, values: unknown[]) => ({
    dimensions: { domain },
    values,
  });
  fastly.on(
    "GET",
    "/metrics/domains/services/svc1",
    (call: { query: Record<string, string> }) =>
      call.query.cursor === "next"
        ? {
          status: "success",
          data: [
            series("www.example.com", [{
              timestamp: DAY1 + HOUR,
              requests: 50,
              edge_hit_requests: 10,
            }]),
            series("quiet.example.com", [{ timestamp: DAY1 }]),
          ],
          meta: { ...inspectorMeta, next_cursor: "" },
        }
        : {
          status: "success",
          data: [
            series("api.example.com", [{ timestamp: DAY1, requests: 5 }]),
            series("www.example.com", [{
              timestamp: DAY1,
              requests: 1,
              edge_hit_requests: 20,
              edge_miss_requests: 10,
              bandwidth: 7,
              origin_fetches: 3,
              status_2xx: 4,
              status_5xx: 1,
            }]),
          ],
          meta: { ...inspectorMeta, next_cursor: "next" },
        },
  );
  const { written } = await ok(fastly, "domainInspector", {
    service: "www",
    from: "2026-01-01T00:00:00Z",
    to: String(DAY1 + 86400),
    region: "usa",
  });
  const calls = fastly.calls.filter((c) => c.path.startsWith("/metrics"));
  assertEquals(calls.length, 2);
  assertEquals(calls[0].query, {
    start: String(DAY1),
    end: String(DAY1 + 86400),
    downsample: "hour",
    metric:
      "requests,edge_hit_requests,edge_miss_requests,bandwidth,origin_fetches,status_2xx,status_3xx,status_4xx,status_5xx",
    group_by: "domain",
    region: "usa",
    limit: "200",
  });
  assertEquals(written[0].name, "domainInspector-svc1-usa");
  // deno-lint-ignore no-explicit-any
  const d = written[0].data as any;
  assertEquals(d.domains[0], {
    domain: "www.example.com",
    requests: 51,
    edgeHits: 30,
    edgeMisses: 10,
    edgeHitRatio: 0.75,
    bandwidth: 7,
    originFetches: 3,
    status2xx: 4,
    status3xx: 0,
    status4xx: 0,
    status5xx: 1,
  });
  assertEquals(
    d.domains.map((x: Record<string, unknown>) => [x.domain, x.edgeHitRatio]),
    [
      ["www.example.com", 0.75],
      ["api.example.com", null],
      ["quiet.example.com", null],
    ],
  );
  assertEquals([d.domainCount, d.truncated, d.from], [
    3,
    false,
    "2026-01-01T00:00:00Z",
  ]);
});

Deno.test("originInspector records hosts up to the limit and says when there are more", async () => {
  const fastly = seed();
  fastly.on("GET", "/metrics/origins/services/svc1", {
    status: "success",
    data: ["a", "b", "c"].map((h, i) => ({
      dimensions: { host: `${h}.example.com` },
      values: [{
        timestamp: DAY1,
        responses: i * 10,
        resp_header_bytes: 1,
        resp_body_bytes: 2,
        status_5xx: i,
      }],
    })),
    meta: inspectorMeta,
  });
  const { written } = await ok(fastly, "originInspector", {
    service: "www",
    limit: 2,
  });
  assertEquals(fastly.calls.at(-1)!.query.group_by, "host");
  assertEquals(written[0].name, "originInspector-svc1-all");
  // deno-lint-ignore no-explicit-any
  const d = written[0].data as any;
  assertEquals(
    d.hosts.map((h: Record<string, unknown>) => [
      h.host,
      h.responses,
      h.responseBytes,
      h.errorRatio,
    ]),
    [["c.example.com", 20, 3, 0.1], ["b.example.com", 10, 3, 0.1]],
  );
  assertEquals([d.hostCount, d.truncated], [3, true]);
});

Deno.test("an inspector fails for a service without the product", async () => {
  const cases = [
    ["domainInspector", "Domain Inspector"],
    ["originInspector", "Origin Inspector"],
  ] as const;
  for (const [method, title] of cases) {
    const fastly = seed();
    fastly.failNext("GET /enabled-products", 400);
    const { written } = await fails(
      `www does not have ${title}`,
      fastly,
      method,
      { service: "www" },
    );
    assertEquals(written, []);
  }
});

Deno.test("an inspector goes on when the token may not read products", async () => {
  const fastly = seed();
  fastly.failNext("GET /enabled-products", 403);
  fastly.on("GET", "/metrics/domains/services/svc1", answer([]));
  const { written } = await ok(fastly, "domainInspector", { service: "www" });
  assertEquals(written[0].data.domains, []);
});

Deno.test("an inspector refuses a time in words before any request", async () => {
  const fastly = seed();
  await fails("from must be an ISO 8601", fastly, "domainInspector", {
    service: "www",
    from: "1 day ago",
  });
  assertEquals(fastly.calls, []);
});

Deno.test("realtime sums the seconds Fastly returns, from the real-time host", async () => {
  const fastly = seed();
  fastly.on("GET", "/v1/channel/svc1/ts/h/limit/:n", {
    Data: [
      {
        recorded: DAY1 + 1,
        aggregated: {
          requests: 4,
          hits: 3,
          resp_header_bytes: 10,
          resp_body_bytes: 20,
        },
      },
      {
        recorded: DAY1,
        aggregated: { requests: 2, miss: 1, status_2xx: 2 },
      },
    ],
    Timestamp: DAY1 + 2,
    AggregateDelay: 9,
  });
  const { written } = await ok(fastly, "realtime", {
    service: "www",
    seconds: 5,
  });
  const call = fastly.calls.at(-1)!;
  assertEquals([call.host, call.path], [
    "rt.fastly.com",
    "/v1/channel/svc1/ts/h/limit/5",
  ]);
  assertEquals(written[0].name, "realtime-svc1");
  const { syncedAt: _, ...data } = written[0].data;
  assertEquals(data, {
    serviceId: "svc1",
    serviceName: "www",
    seconds: 2,
    from: "2026-01-01T00:00:00.000Z",
    to: "2026-01-01T00:00:01.000Z",
    totals: {
      requests: 6,
      computeRequests: 0,
      hits: 3,
      misses: 1,
      errors: 0,
      hitRatio: 0.75,
      status2xx: 2,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      responseBytes: 30,
    },
    message: null,
  });
});

Deno.test("realtime without data says so and gives no ratio", async () => {
  const fastly = seed();
  fastly.on("GET", "/v1/channel/svc1/ts/h/limit/:n", {
    Data: [],
    Timestamp: DAY1,
    AggregateDelay: 9,
    Error: "No data available, please retry",
  });
  const { written } = await ok(fastly, "realtime", { service: "www" });
  // deno-lint-ignore no-explicit-any
  const d = written[0].data as any;
  assertEquals([d.seconds, d.from, d.totals.hitRatio, d.message], [
    0,
    null,
    null,
    "No data available, please retry",
  ]);
});

Deno.test("no method stores, logs or throws the API token", async () => {
  const fastly = seed();
  fastly.on("GET", "/stats", answer({ svc1: [point(DAY1)] }));
  const good = await ok(fastly, "historical");
  fastly.failNext("GET /stats", 403, { msg: "Forbidden" });
  const bad = await fails("Forbidden", fastly, "historical");
  assertEquals(
    JSON.stringify([good.written, good.logs, bad.logs, bad.error!.message])
      .includes("test-token"),
    false,
  );
});
