/**
 * `@mimor/fastly/purge`: removing content from Fastly's cache.
 *
 * Purges one URL, everything tagged with a surrogate key, or all a service
 * holds. A soft purge marks content stale instead of removing it, so it can
 * still be served while the origin is asked again.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { expectShape, FastlyCredentialsSchema, seg } from "./_lib/client.ts";
import { type ClientArg, clientFor, type Context } from "./_lib/context.ts";
import { findService, ServiceArg } from "./_lib/service.ts";

/** How many keys Fastly takes in one call. */
const KEYS_PER_CALL = 256;

const PurgeSchema = z.object({
  scope: z.enum(["url", "keys", "all"]),
  serviceId: z.string().nullable().describe("Null for a purge by URL"),
  serviceName: z.string().nullable(),
  targets: z.array(z.string()).describe("The URLs or keys purged"),
  soft: z.boolean().describe("Marked stale instead of removed"),
  purgeIds: z.array(z.string()).describe("Fastly's ids of the purges"),
  at: z.string(),
});

const SoftArg = z.boolean().default(false).describe(
  "true to mark content stale instead of removing it",
);
const UrlArgs = z.object({
  url: z.string().regex(/^https?:\/\/[^/]+/, "must be an http(s) URL")
    .describe("The URL to purge, such as https://www.example.com/logo.png"),
  soft: SoftArg,
});
const KeysArgs = ServiceArg.extend({
  keys: z.array(z.string().regex(/^\S+$/, "a key has no spaces")).min(1)
    .describe("Surrogate keys, as the origin sent them"),
  soft: SoftArg,
});
const AllArgs = ServiceArg.extend({
  confirm: z.boolean().default(false).describe(
    "Must be true: every request goes to the origin until the cache is warm",
  ),
});

const soften = (soft?: boolean): Record<string, string> =>
  soft ? { "Fastly-Soft-Purge": "1" } : {};

/** Behavior type for purging Fastly's cache. */
export const behavior = {
  type: "@mimor/fastly/purge",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    purge: {
      description:
        "The last purge by URL (purge-url) or of a service (purge-<service id>)",
      schema: PurgeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    purgeUrl: {
      description: "Purge one URL from the cache",
      arguments: UrlArgs,
      execute: async (
        args: z.input<typeof UrlArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        // The error of URL itself quotes the text, with a query that can be secret.
        if (!URL.canParse(args.url)) {
          throw new Error("url is not a valid URL");
        }
        const u = new URL(args.url);
        if (u.username || u.password) {
          throw new Error(
            "The URL holds a user name or password. Leave it out.",
          );
        }
        // A query can hold a signature or a token, so it is not stored.
        const shown = u.origin + u.pathname + (u.search ? "?(query)" : "");
        const path = `/purge/${u.host}${u.pathname}${u.search}`;
        const answer = expectShape(
          z.object({ id: z.string() }),
          await client.request("POST", path, { headers: soften(args.soft) }),
          "POST /purge",
        );
        const handle = await context.writeResource("purge", "purge-url", {
          scope: "url",
          serviceId: null,
          serviceName: null,
          targets: [shown],
          soft: args.soft ?? false,
          purgeIds: [answer.id],
          at: new Date().toISOString(),
        });
        context.logger.info("Purged {url}", { url: shown });
        return { dataHandles: [handle] };
      },
    },

    purgeKeys: {
      description:
        "Purge everything a service tagged with these surrogate keys",
      arguments: KeysArgs,
      execute: async (
        args: z.input<typeof KeysArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const keys = [...new Set(args.keys)];
        const purgeIds: string[] = [];
        for (let i = 0; i < keys.length; i += KEYS_PER_CALL) {
          const answer = expectShape(
            z.record(z.string(), z.string()),
            await client.request("POST", `/service/${seg(service.id)}/purge`, {
              headers: {
                ...soften(args.soft),
                "Surrogate-Key": keys.slice(i, i + KEYS_PER_CALL).join(" "),
              },
            }),
            "POST /service/{id}/purge",
          );
          purgeIds.push(...Object.values(answer));
        }
        const handle = await context.writeResource(
          "purge",
          `purge-${service.id}`,
          {
            scope: "keys",
            serviceId: service.id,
            serviceName: service.name,
            targets: keys,
            soft: args.soft ?? false,
            purgeIds,
            at: new Date().toISOString(),
          },
        );
        context.logger.info("Purged {count} key(s) of {service}", {
          count: keys.length,
          service: service.name,
        });
        return { dataHandles: [handle] };
      },
    },

    purgeAll: {
      description: "Purge everything a service has cached",
      arguments: AllArgs,
      execute: async (
        args: z.input<typeof AllArgs> & ClientArg,
        context: Context,
      ) => {
        if (!args.confirm) {
          throw new Error(
            "Purging everything sends all traffic to the origin until the cache is warm. Pass confirm: true to do it.",
          );
        }
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        expectShape(
          z.object({ status: z.literal("ok") }),
          await client.request("POST", `/service/${seg(service.id)}/purge_all`),
          "POST /service/{id}/purge_all",
        );
        const handle = await context.writeResource(
          "purge",
          `purge-${service.id}`,
          {
            scope: "all",
            serviceId: service.id,
            serviceName: service.name,
            targets: [],
            soft: false,
            purgeIds: [],
            at: new Date().toISOString(),
          },
        );
        context.logger.info("Purged everything of {service}", {
          service: service.name,
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
