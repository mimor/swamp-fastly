/**
 * `@mimor/fastly/stats`: the traffic of Fastly services.
 *
 * Fastly keeps some hundreds of metrics. This behavior records a fixed few:
 *
 * - `requests`, and `computeRequests` for Compute services, whose requests
 *   Fastly counts apart;
 * - `hits`, `misses`, `errors`: what the cache did;
 * - `hitRatio`: hits / (hits + misses), from 0 to 1, computed here, and null
 *   when there were neither;
 * - `bandwidth`: bytes, as Fastly bills them (it includes what is sent to
 *   origins);
 * - `status2xx` to `status5xx`: responses by class. For Compute services
 *   Fastly counts these apart as well, and they are not in here.
 *
 * Fastly leaves out metrics that are zero, so a missing one is taken as 0.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  FastlyApiError,
  type FastlyClient,
  FastlyCredentialsSchema,
  type Query,
  REALTIME_URL,
  seg,
} from "./_lib/client.ts";
import { type ClientArg, clientFor, type Context } from "./_lib/context.ts";
import { findService, listServices, ServiceArg } from "./_lib/service.ts";

/** Items per page of the inspectors, the most Fastly allows. */
const INSPECTOR_PAGE_SIZE = 200;

/** Pages read before an inspector's answer is taken to be endless. */
const MAX_PAGES = 1000;

/** Data points kept per service by default: a day of minutes fits. */
const DEFAULT_MAX_POINTS = 1500;

/** Domains or hosts kept per service by default. */
const DEFAULT_MAX_ITEMS = 100;

/** Seconds of real-time data Fastly has. */
const REALTIME_SECONDS = 120;

const count = z.number();
const ratio = z.number().nullable().describe(
  "hits / (hits + misses), from 0 to 1; null when there were neither",
);
const statusFields = {
  status2xx: count,
  status3xx: count,
  status4xx: count,
  status5xx: count,
};

const TrafficFields = {
  requests: count,
  computeRequests: count.describe("Requests to a Compute service"),
  hits: count,
  misses: count,
  errors: count.describe("Cache errors"),
  hitRatio: ratio,
  bandwidth: count.describe("Bytes"),
  ...statusFields,
};
const TotalsSchema = z.strictObject(TrafficFields);
type Traffic = z.infer<typeof TotalsSchema>;

const windowFields = {
  from: z.string().nullable().describe("Start of the window Fastly used"),
  to: z.string().nullable().describe("End of the window Fastly used"),
};

const HistoricalSchema = z.strictObject({
  serviceId: z.string(),
  serviceName: z.string().nullable().describe(
    "null for a service the token cannot see any more",
  ),
  ...windowFields,
  by: z.enum(["minute", "hour", "day"]),
  region: z.string().describe("Region, or all"),
  totals: TotalsSchema.describe("Over the whole window"),
  points: z.array(z.strictObject({ startTime: z.string(), ...TrafficFields }))
    .describe("One per minute, hour or day with data, oldest first"),
  pointCount: count.describe("Data points in the window"),
  truncated: z.boolean().describe(
    "Whether points has only the latest of them; totals always has all",
  ),
  syncedAt: z.string(),
});

const UsageFields = {
  bandwidth: count.describe("Bytes"),
  requests: count,
  computeRequests: count,
};
const RegionUsageSchema = z.strictObject({
  region: z.string(),
  ...UsageFields,
});

const UsageSchema = z.strictObject({
  ...windowFields,
  totals: z.strictObject(UsageFields),
  regions: z.array(RegionUsageSchema),
  services: z.array(z.strictObject({
    serviceId: z.string(),
    serviceName: z.string().nullable().describe(
      "null for a service the token cannot see any more",
    ),
    totals: z.strictObject(UsageFields),
    regions: z.array(RegionUsageSchema),
  })).describe("Services with usage, by id"),
  syncedAt: z.string(),
});

const inspectorFields = {
  serviceId: z.string(),
  serviceName: z.string(),
  ...windowFields,
  region: z.string().describe("Region, or all"),
};

const DomainInspectorSchema = z.strictObject({
  ...inspectorFields,
  domains: z.array(z.strictObject({
    domain: z.string(),
    requests: count,
    edgeHits: count.describe("Requests answered from the edge cache"),
    edgeMisses: count,
    edgeHitRatio: ratio,
    bandwidth: count.describe("Bytes"),
    originFetches: count.describe("Requests sent to an origin"),
    ...statusFields,
  })).describe("Busiest first"),
  domainCount: count.describe("Domains with traffic in the window"),
  truncated: z.boolean().describe("Whether domains has only the busiest"),
  syncedAt: z.string(),
});

const OriginInspectorSchema = z.strictObject({
  ...inspectorFields,
  hosts: z.array(z.strictObject({
    host: z.string(),
    responses: count,
    responseBytes: count.describe("Headers and bodies"),
    ...statusFields,
    errorRatio: z.number().nullable().describe(
      "status5xx / responses, from 0 to 1; null without responses",
    ),
  })).describe("Busiest first"),
  hostCount: count.describe("Origin hosts with traffic in the window"),
  truncated: z.boolean().describe("Whether hosts has only the busiest"),
  syncedAt: z.string(),
});

const { bandwidth: _bandwidth, ...realtimeFields } = TrafficFields;
const RealtimeSchema = z.strictObject({
  serviceId: z.string(),
  serviceName: z.string(),
  seconds: count.describe("Seconds of data Fastly returned and summed here"),
  from: z.string().nullable().describe("First second; null without data"),
  to: z.string().nullable().describe("Last second; null without data"),
  totals: z.strictObject({
    ...realtimeFields,
    responseBytes: count.describe(
      "Headers and bodies delivered; real-time data has no bandwidth",
    ),
  }),
  message: z.string().nullable().describe(
    "What Fastly said when it had no data",
  ),
  syncedAt: z.string(),
});

// What Fastly answers.
const metric = z.number().nullish();
const StatsAnswer = z.object({
  start_time: metric,
  requests: metric,
  compute_requests: metric,
  hits: metric,
  miss: metric,
  errors: metric,
  bandwidth: metric,
  resp_header_bytes: metric,
  resp_body_bytes: metric,
  status_2xx: metric,
  status_3xx: metric,
  status_4xx: metric,
  status_5xx: metric,
});
type StatsAnswer = z.infer<typeof StatsAnswer>;

const PointsAnswer = z.array(StatsAnswer.extend({ start_time: z.number() }));
// An object without entries may come as an empty list.
const none = z.array(z.never()).max(0).transform(() => ({}));
const PointsByServiceAnswer = z.union([
  z.record(z.string(), PointsAnswer),
  none,
]);

const Usage = z.object({
  bandwidth: metric,
  requests: metric,
  compute_requests: metric,
});
const UsageAnswer = z.union([z.record(z.string(), Usage), none]);
const UsageByServiceAnswer = z.union([
  z.record(z.string(), z.union([z.record(z.string(), Usage), none])),
  none,
]);

const Envelope = z.object({
  status: z.string().nullish(),
  msg: z.string().nullish(),
  data: z.unknown(),
  meta: z.object({
    from: z.string().nullish(),
    to: z.string().nullish(),
    start: z.string().nullish(),
    end: z.string().nullish(),
    next_cursor: z.string().nullish(),
  }).nullish(),
});

const InspectorAnswer = z.array(z.object({
  dimensions: z.record(z.string(), z.string()),
  values: z.array(z.record(z.string(), z.unknown())),
}));

const RealtimeAnswer = z.object({
  Data: z.array(z.object({
    recorded: z.number(),
    aggregated: StatsAnswer.nullish(),
  })).nullish(),
  Error: z.string().nullish(),
});

/** `part / whole`, or null when there is nothing to divide by. */
export function ratioOf(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/** A Unix time in seconds as an ISO time. */
function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Fastly's "2026-01-31 12:00:00 UTC" as an ISO time; other text as it is. */
function isoText(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = text.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC$/);
  return m ? `${m[1]}T${m[2]}Z` : text;
}

/** Add up one metric. */
function sum<T>(
  items: readonly T[],
  of: (item: T) => number | null | undefined,
) {
  return items.reduce((total, item) => total + (of(item) ?? 0), 0);
}

/** The recorded selection of metrics, summed over `stats`. */
function toTraffic(stats: readonly StatsAnswer[]): Traffic {
  const hits = sum(stats, (s) => s.hits);
  const misses = sum(stats, (s) => s.miss);
  return {
    requests: sum(stats, (s) => s.requests),
    computeRequests: sum(stats, (s) => s.compute_requests),
    hits,
    misses,
    errors: sum(stats, (s) => s.errors),
    hitRatio: ratioOf(hits, hits + misses),
    bandwidth: sum(stats, (s) => s.bandwidth),
    status2xx: sum(stats, (s) => s.status_2xx),
    status3xx: sum(stats, (s) => s.status_3xx),
    status4xx: sum(stats, (s) => s.status_4xx),
    status5xx: sum(stats, (s) => s.status_5xx),
  };
}

function toUsage(usage: readonly z.infer<typeof Usage>[]) {
  return {
    bandwidth: sum(usage, (u) => u.bandwidth),
    requests: sum(usage, (u) => u.requests),
    computeRequests: sum(usage, (u) => u.compute_requests),
  };
}

/** GET statistics; a failure Fastly reports inside a 200 is an error too. */
async function readStats(client: FastlyClient, path: string, query?: Query) {
  const answer = expectShape(
    Envelope,
    await client.get(path, query),
    `GET ${path}`,
  );
  if (answer.status && answer.status !== "success") {
    throw new Error(
      `Fastly GET ${path} answered ${answer.status}: ${
        answer.msg ?? "no explanation"
      }`,
    );
  }
  return answer;
}

/**
 * Refuse a region Fastly does not have: it would not, and answer with the
 * traffic of every region instead.
 */
async function checkRegion(client: FastlyClient, region?: string) {
  if (region === undefined || region === "all") return;
  const { data } = await readStats(client, "/stats/regions");
  const regions = expectShape(z.array(z.string()), data, "GET /stats/regions");
  if (!regions.includes(region)) {
    throw new Error(
      `Fastly has no region ${region}. It has: ${regions.join(", ")}`,
    );
  }
}

/** A time for the inspectors, which take no expressions such as "1 day ago". */
function unixTime(name: string, text?: string): string | undefined {
  if (text === undefined || /^\d+$/.test(text)) return text;
  // Without an offset it is UTC, as for historical, and not local time.
  const zoned = !/T/i.test(text) || /(Z|[+-]\d\d:?\d\d)$/i.test(text)
    ? text
    : `${text}Z`;
  const ms = /^\d{4}-\d\d-\d\d/.test(text) ? Date.parse(zoned) : NaN;
  if (Number.isNaN(ms)) {
    throw new Error(
      `${name} must be an ISO 8601 time or a Unix time in seconds`,
    );
  }
  return String(Math.floor(ms / 1000));
}

/** What differs between the two inspectors. */
type Inspector = {
  product: string;
  title: string;
  path: string;
  dimension: string;
  /** At most ten, Fastly's limit for one call. */
  metrics: string[];
};

const DOMAINS: Inspector = {
  product: "domain_inspector",
  title: "Domain Inspector",
  path: "/metrics/domains/services/",
  dimension: "domain",
  metrics: [
    "requests",
    "edge_hit_requests",
    "edge_miss_requests",
    "bandwidth",
    "origin_fetches",
    "status_2xx",
    "status_3xx",
    "status_4xx",
    "status_5xx",
  ],
};

const ORIGINS: Inspector = {
  product: "origin_inspector",
  title: "Origin Inspector",
  path: "/metrics/origins/services/",
  dimension: "host",
  metrics: [
    "responses",
    "resp_header_bytes",
    "resp_body_bytes",
    "status_2xx",
    "status_3xx",
    "status_4xx",
    "status_5xx",
  ],
};

/** Fail when the service does not have the product, rather than record zeros. */
async function requireProduct(
  client: FastlyClient,
  inspector: Inspector,
  service: { id: string; name: string },
) {
  try {
    await client.get(
      `/enabled-products/v1/${inspector.product}/services/${seg(service.id)}`,
    );
  } catch (e) {
    if (!(e instanceof FastlyApiError)) throw e;
    // A token that may read statistics may still not read products. The
    // metrics call then has the last word.
    if (e.status === 403) return;
    if (e.status !== 400 && e.status !== 404) throw e;
    throw new Error(
      `Service ${service.name} does not have ${inspector.title}. Enable the product first.`,
    );
  }
}

type InspectorArgs = {
  service: string;
  from?: string;
  to?: string;
  by?: "minute" | "hour" | "day";
  region?: string;
  limit?: number;
};

/** Sum an inspector's metrics per domain or host, over every page. */
async function inspect(
  client: FastlyClient,
  inspector: Inspector,
  args: InspectorArgs,
) {
  const start = unixTime("from", args.from);
  const end = unixTime("to", args.to);
  const service = await findService(client, args.service);
  await requireProduct(client, inspector, service);
  await checkRegion(client, args.region);

  const path = inspector.path + seg(service.id);
  const byName = new Map<string, Record<string, number>>();
  let meta: z.infer<typeof Envelope>["meta"];
  let cursor: string | undefined;
  let page = 0;
  do {
    if (++page > MAX_PAGES) {
      throw new Error(`Fastly GET ${path} has more than ${MAX_PAGES} pages`);
    }
    const answer = await readStats(client, path, {
      start,
      end,
      downsample: args.by ?? "hour",
      metric: inspector.metrics.join(","),
      group_by: inspector.dimension,
      region: args.region === "all" ? undefined : args.region,
      limit: INSPECTOR_PAGE_SIZE,
      cursor,
    });
    meta ??= answer.meta;
    const series = expectShape(InspectorAnswer, answer.data, `GET ${path}`);
    for (const { dimensions, values } of series) {
      const name = dimensions[inspector.dimension];
      if (name === undefined) {
        throw new Error(
          `Fastly answered GET ${path} without the ${inspector.dimension} of a series`,
        );
      }
      const totals = byName.get(name) ??
        Object.fromEntries(inspector.metrics.map((m) => [m, 0]));
      for (const value of values) {
        for (const m of inspector.metrics) {
          totals[m] += expectShape(metric, value[m], `GET ${path}`) ?? 0;
        }
      }
      byName.set(name, totals);
    }
    cursor = answer.meta?.next_cursor || undefined;
  } while (cursor);

  // The first metric is the number of requests or responses.
  const busiest = inspector.metrics[0];
  const all = [...byName].map(([name, totals]) => ({ name, totals })).sort((
    a,
    b,
  ) =>
    b.totals[busiest] - a.totals[busiest] ||
    (a.name < b.name ? -1 : 1)
  );
  const limit = args.limit ?? DEFAULT_MAX_ITEMS;
  return {
    items: all.slice(0, limit),
    total: all.length,
    truncated: all.length > limit,
    common: {
      serviceId: service.id,
      serviceName: service.name,
      from: isoText(meta?.start),
      to: isoText(meta?.end),
      region: args.region ?? "all",
    },
  };
}

function statusTotals(totals: Record<string, number>) {
  return {
    status2xx: totals.status_2xx,
    status3xx: totals.status_3xx,
    status4xx: totals.status_4xx,
    status5xx: totals.status_5xx,
  };
}

const RegionArg = z.string().min(1).optional().describe(
  "Only this Fastly region, such as europe; omit for all",
);

const InspectorArgsSchema = ServiceArg.extend({
  from: z.string().optional().describe(
    "Start, an ISO 8601 or Unix time; omit for Fastly's default",
  ),
  to: z.string().optional().describe("End, an ISO 8601 or Unix time"),
  by: z.enum(["minute", "hour", "day"]).default("hour").describe(
    "Size of the samples that are summed; it also sets Fastly's default window",
  ),
  region: RegionArg,
  limit: z.number().int().min(1).default(DEFAULT_MAX_ITEMS).describe(
    "How many to record, busiest first",
  ),
});

/** Behavior type for the traffic of Fastly services. */
export const behavior = {
  type: "@mimor/fastly/stats",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    historical: {
      description:
        "Traffic of a service over a window (historical-<service id>-<by>-<region or all>)",
      schema: HistoricalSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    usage: {
      description:
        "Bandwidth and requests of the whole account, by region and by service (usage-account)",
      schema: UsageSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    domainInspector: {
      description:
        "Traffic of a service by domain (domainInspector-<service id>-<region or all>)",
      schema: DomainInspectorSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    originInspector: {
      description:
        "Traffic of a service by origin host (originInspector-<service id>-<region or all>)",
      schema: OriginInspectorSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    realtime: {
      description:
        "Traffic of a service in the last seconds (realtime-<service id>)",
      schema: RealtimeSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    historical: {
      description:
        "Record the traffic of a service, or of every service, over a window: totals and data points",
      arguments: z.object({
        service: z.string().min(1).optional().describe(
          "Service, by its name or its id; omit for every service",
        ),
        from: z.string().optional().describe(
          "Start: a Unix time, a UTC date and time, or words such as '2 days ago'; Fastly's default is a month ago by day, a day ago by hour, 30 minutes ago by minute",
        ),
        to: z.string().optional().describe("End, in the same forms"),
        by: z.enum(["minute", "hour", "day"]).default("day").describe(
          "Size of a data point; Fastly keeps minutes for 35 days and hours for 375",
        ),
        region: RegionArg,
        maxPoints: z.number().int().min(1).default(DEFAULT_MAX_POINTS)
          .describe("Data points to record per service, the latest ones"),
      }),
      execute: async (
        args: {
          service?: string;
          from?: string;
          to?: string;
          by?: "minute" | "hour" | "day";
          region?: string;
          maxPoints?: number;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const by = args.by ?? "day";
        const region = args.region ?? "all";
        const maxPoints = args.maxPoints ?? DEFAULT_MAX_POINTS;
        const services = args.service === undefined
          ? await listServices(client)
          : [await findService(client, args.service)];
        await checkRegion(client, args.region);
        const query = { from: args.from, to: args.to, by, region: args.region };

        const one = args.service === undefined ? null : services[0];
        const path = one ? `/stats/service/${seg(one.id)}` : "/stats";
        const { data, meta } = await readStats(client, path, query);
        const pointsById: Record<string, z.infer<typeof PointsAnswer>> = one
          ? { [one.id]: expectShape(PointsAnswer, data, `GET ${path}`) }
          : expectShape(PointsByServiceAnswer, data, `GET ${path}`);

        const names = new Map(services.map((s) => [s.id, s.name]));
        // Fastly leaves out services without traffic; they are recorded too,
        // or their last busy window would stay the latest.
        const ids = [...new Set([...names.keys(), ...Object.keys(pointsById)])];
        const syncedAt = new Date().toISOString();
        const dataHandles = [];
        for (const id of ids) {
          const points = [...(pointsById[id] ?? [])]
            .sort((a, b) => a.start_time - b.start_time);
          dataHandles.push(
            await context.writeResource(
              "historical",
              `historical-${id}-${by}-${region}`,
              {
                serviceId: id,
                serviceName: names.get(id) ?? null,
                from: isoText(meta?.from),
                to: isoText(meta?.to),
                by,
                region,
                totals: toTraffic(points),
                points: points.slice(-maxPoints).map((p) => ({
                  startTime: isoTime(p.start_time),
                  ...toTraffic([p]),
                })),
                pointCount: points.length,
                truncated: points.length > maxPoints,
                syncedAt,
              },
            ),
          );
        }
        context.logger.info("Recorded traffic by {by} of {count} service(s)", {
          by,
          count: dataHandles.length,
        });
        return { dataHandles };
      },
    },

    usage: {
      description:
        "Record the account's bandwidth and requests over a window, by region and by service",
      arguments: z.object({
        from: z.string().optional().describe(
          "Start: a Unix time, a UTC date and time, or words such as '2 days ago'",
        ),
        to: z.string().optional().describe("End, in the same forms"),
      }),
      execute: async (
        args: { from?: string; to?: string } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const query = { from: args.from, to: args.to };
        const services = await listServices(client);
        const names = new Map(services.map((s) => [s.id, s.name]));
        const all = await readStats(client, "/stats/usage", query);
        const split = await readStats(client, "/stats/usage_by_service", query);
        const byRegion: Record<string, z.infer<typeof Usage>> = expectShape(
          UsageAnswer,
          all.data,
          "GET /stats/usage",
        );
        const byRegionAndService: Record<
          string,
          Record<string, z.infer<typeof Usage>>
        > = expectShape(
          UsageByServiceAnswer,
          split.data,
          "GET /stats/usage_by_service",
        );

        const byService = new Map<
          string,
          { region: string; usage: z.infer<typeof Usage> }[]
        >();
        for (const region of Object.keys(byRegionAndService).sort()) {
          for (
            const [id, usage] of Object.entries(byRegionAndService[region])
          ) {
            byService.set(id, [...(byService.get(id) ?? []), {
              region,
              usage,
            }]);
          }
        }
        const handle = await context.writeResource("usage", "usage-account", {
          from: isoText(all.meta?.from),
          to: isoText(all.meta?.to),
          totals: toUsage(Object.values(byRegion)),
          regions: Object.keys(byRegion).sort().map((region) => ({
            region,
            ...toUsage([byRegion[region]]),
          })),
          services: [...byService.keys()].sort().map((id) => {
            const regions = byService.get(id)!;
            return {
              serviceId: id,
              serviceName: names.get(id) ?? null,
              totals: toUsage(regions.map((r) => r.usage)),
              regions: regions.map((r) => ({
                region: r.region,
                ...toUsage([r.usage]),
              })),
            };
          }),
          syncedAt: new Date().toISOString(),
        });
        context.logger.info(
          "Recorded usage of {services} service(s) in {regions} region(s)",
          { services: byService.size, regions: Object.keys(byRegion).length },
        );
        return { dataHandles: [handle] };
      },
    },

    domainInspector: {
      description:
        "Record a service's traffic by domain; the service needs the Domain Inspector product",
      arguments: InspectorArgsSchema,
      execute: async (args: InspectorArgs & ClientArg, context: Context) => {
        const found = await inspect(clientFor(args, context), DOMAINS, args);
        const handle = await context.writeResource(
          "domainInspector",
          `domainInspector-${found.common.serviceId}-${found.common.region}`,
          {
            ...found.common,
            domains: found.items.map(({ name, totals }) => ({
              domain: name,
              requests: totals.requests,
              edgeHits: totals.edge_hit_requests,
              edgeMisses: totals.edge_miss_requests,
              edgeHitRatio: ratioOf(
                totals.edge_hit_requests,
                totals.edge_hit_requests + totals.edge_miss_requests,
              ),
              bandwidth: totals.bandwidth,
              originFetches: totals.origin_fetches,
              ...statusTotals(totals),
            })),
            domainCount: found.total,
            truncated: found.truncated,
            syncedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Recorded traffic of {service} for {count} domain(s)",
          {
            service: found.common.serviceName,
            count: found.items.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    originInspector: {
      description:
        "Record a service's traffic by origin host; the service needs the Origin Inspector product",
      arguments: InspectorArgsSchema,
      execute: async (args: InspectorArgs & ClientArg, context: Context) => {
        const found = await inspect(clientFor(args, context), ORIGINS, args);
        const handle = await context.writeResource(
          "originInspector",
          `originInspector-${found.common.serviceId}-${found.common.region}`,
          {
            ...found.common,
            hosts: found.items.map(({ name, totals }) => ({
              host: name,
              responses: totals.responses,
              responseBytes: totals.resp_header_bytes + totals.resp_body_bytes,
              ...statusTotals(totals),
              errorRatio: ratioOf(totals.status_5xx, totals.responses),
            })),
            hostCount: found.total,
            truncated: found.truncated,
            syncedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Recorded traffic of {service} for {count} host(s)",
          {
            service: found.common.serviceName,
            count: found.items.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    realtime: {
      description:
        "Record one sample of a service's live traffic, summed over the last seconds",
      arguments: ServiceArg.extend({
        seconds: z.number().int().min(1).max(REALTIME_SECONDS)
          .default(REALTIME_SECONDS)
          .describe("Most seconds of data to ask for, up to 120"),
      }),
      execute: async (
        args: { service: string; seconds?: number } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const path = `/v1/channel/${seg(service.id)}/ts/h/limit/${
          args.seconds ?? REALTIME_SECONDS
        }`;
        const answer = expectShape(
          RealtimeAnswer,
          await client.request("GET", path, { baseUrl: REALTIME_URL }),
          `GET ${path}`,
        );
        const data = [...(answer.Data ?? [])]
          .sort((a, b) => a.recorded - b.recorded);
        const stats = data.map((d) => d.aggregated ?? {});
        const { bandwidth: _none, ...totals } = toTraffic(stats);
        const first = data.at(0);
        const last = data.at(-1);
        const handle = await context.writeResource(
          "realtime",
          `realtime-${service.id}`,
          {
            serviceId: service.id,
            serviceName: service.name,
            seconds: data.length,
            from: first ? isoTime(first.recorded) : null,
            to: last ? isoTime(last.recorded) : null,
            totals: {
              ...totals,
              responseBytes: sum(
                stats,
                (s) => (s.resp_header_bytes ?? 0) + (s.resp_body_bytes ?? 0),
              ),
            },
            message: answer.Error || null,
            syncedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Recorded {seconds} second(s) of live traffic of {service}",
          { seconds: data.length, service: service.name },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
