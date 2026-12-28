/**
 * `@mimor/fastly/domain`: the domains an account holds, outside of versions.
 *
 * Fastly keeps a domain either in a version of a service, which the config
 * type covers, or in the account, linked to a service. This type covers the
 * second kind. A change reaches traffic at once.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  type FastlyClient,
  FastlyCredentialsSchema,
  PAGE_SIZE,
  seg,
} from "./_lib/client.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  type Handle,
  requireConfirm,
} from "./_lib/context.ts";
import { findService } from "./_lib/service.ts";

const PATH = "/domain-management/v1/domains";

const Answer = z.object({
  id: z.string(),
  fqdn: z.string(),
  service_id: z.string().nullish(),
  description: z.string().nullish(),
  activated: z.boolean().nullish(),
  verified: z.boolean().nullish(),
  routing_configuration_id: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const DomainSchema = z.strictObject({
  id: z.string(),
  fqdn: z.string(),
  serviceId: z.string().nullable().describe(
    "The service that answers for it, null when it is linked to none",
  ),
  description: z.string().nullable(),
  activated: z.boolean().nullable().describe("null when Fastly does not say"),
  verified: z.boolean().nullable().describe("null when Fastly does not say"),
  routingConfigurationId: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
type Domain = z.infer<typeof DomainSchema>;

const InventorySchema = z.strictObject({
  domains: z.array(DomainSchema),
  syncedAt: z.string(),
});

const Wanted = z.strictObject({
  serviceId: z.string().nullable(),
  description: z.string().nullable(),
});

const ChangeSchema = z.strictObject({
  fqdn: z.string(),
  action: z.enum(["create", "update", "unlink", "delete", "none"]),
  dryRun: z.boolean(),
  from: Wanted.nullable().describe("null when the domain was not there"),
  to: Wanted.nullable().describe("null when the domain is not there after"),
  at: z.string(),
});
type Change = z.infer<typeof ChangeSchema>;

const FqdnArg = z.string().min(1).describe("The domain, e.g. www.example.com");
const DryRunArg = z.boolean().default(false).describe(
  "Only plan, change nothing",
);

const canonical = (fqdn: string) => fqdn.toLowerCase().replace(/\.$/, "");

function toDomain(answer: unknown, call: string): Domain {
  const d = expectShape(Answer, answer, call);
  return {
    id: d.id,
    fqdn: d.fqdn,
    serviceId: d.service_id || null,
    description: d.description || null,
    activated: d.activated ?? null,
    verified: d.verified ?? null,
    routingConfigurationId: d.routing_configuration_id || null,
    createdAt: d.created_at ?? null,
    updatedAt: d.updated_at ?? null,
  };
}

async function listDomains(client: FastlyClient): Promise<Domain[]> {
  return (await client.cursorPages(PATH, { limit: PAGE_SIZE }))
    .map((d) => toDomain(d, `GET ${PATH}`))
    .sort((a, b) => a.fqdn.localeCompare(b.fqdn));
}

const find = async (client: FastlyClient, fqdn: string) =>
  (await listDomains(client)).find((d) =>
    canonical(d.fqdn) === canonical(fqdn)
  );

const held = (d: Domain): z.infer<typeof Wanted> => ({
  serviceId: d.serviceId,
  description: d.description,
});

/** Both fields go along, because Fastly reads one that is missing as empty. */
async function patch(
  client: FastlyClient,
  id: string,
  to: z.infer<typeof Wanted>,
): Promise<void> {
  await client.request("PATCH", `${PATH}/${seg(id)}`, {
    json: { service_id: to.serviceId, description: to.description },
  });
}

async function finish(
  context: Context,
  change: Omit<Change, "at">,
): Promise<{ dataHandles: Handle[] }> {
  const handle = await context.writeResource(
    "change",
    `change-${canonical(change.fqdn).replace("*", "_wildcard")}`,
    { ...change, at: new Date().toISOString() },
  );
  context.logger.info("Domain {fqdn}: {action}, dry run {dryRun}", {
    fqdn: change.fqdn,
    action: change.action,
    dryRun: change.dryRun,
  });
  return { dataHandles: [handle] };
}

/** Behavior type for the domains of a Fastly account. */
export const behavior = {
  type: "@mimor/fastly/domain",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    inventory: {
      description: "Every domain of the account (inventory-account)",
      schema: InventorySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description: "The last change, or dry run of one, to a domain",
      schema: ChangeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sync: {
      description:
        "Record every domain of the account and the service it is linked to",
      arguments: z.object({}),
      execute: async (args: ClientArg, context: Context) => {
        const domains = await listDomains(clientFor(args, context));
        const handle = await context.writeResource(
          "inventory",
          "inventory-account",
          { domains, syncedAt: new Date().toISOString() },
        );
        context.logger.info("Recorded {count} domain(s)", {
          count: domains.length,
        });
        return { dataHandles: [handle] };
      },
    },

    ensure: {
      description:
        "Create a domain, link it to a service or describe it; does nothing when it is so already",
      arguments: z.object({
        fqdn: FqdnArg,
        service: z.string().min(1).optional().describe(
          "Name or id of the service to link; omit to leave the link alone",
        ),
        description: z.string().optional().describe(
          "Omit to keep it, empty to clear it",
        ),
        move: z.boolean().default(false).describe(
          "true to take the domain away from another service",
        ),
        dryRun: DryRunArg,
      }),
      execute: async (
        args: {
          fqdn: string;
          service?: string;
          description?: string;
          move?: boolean;
          dryRun?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const dryRun = args.dryRun ?? false;
        const service = args.service === undefined
          ? undefined
          : await findService(client, args.service);
        const now = await find(client, args.fqdn);
        if (
          service && now?.serviceId && now.serviceId !== service.id &&
          !args.move
        ) {
          throw new Error(
            `${now.fqdn} is linked to service ${now.serviceId}. Pass move: true to take it away from there`,
          );
        }
        const to = {
          serviceId: service?.id ?? now?.serviceId ?? null,
          description: args.description === undefined
            ? now?.description ?? null
            : args.description || null,
        };
        const same = now !== undefined && now.serviceId === to.serviceId &&
          now.description === to.description;
        if (!dryRun && !same) {
          if (now) await patch(client, now.id, to);
          else {
            await client.request("POST", PATH, {
              json: {
                fqdn: canonical(args.fqdn),
                service_id: to.serviceId,
                description: to.description,
              },
            });
          }
        }
        return await finish(context, {
          fqdn: now?.fqdn ?? canonical(args.fqdn),
          action: same ? "none" : now ? "update" : "create",
          dryRun,
          from: now ? held(now) : null,
          to,
        });
      },
    },

    unlink: {
      description:
        "Take a domain away from its service, which then no longer answers for it; the account keeps the domain",
      arguments: z.object({
        fqdn: FqdnArg,
        confirm: z.boolean().default(false).describe("Must be true to unlink"),
      }),
      execute: async (
        args: { fqdn: string; confirm?: boolean } & ClientArg,
        context: Context,
      ) => {
        if (!args.confirm) {
          throw new Error(
            `Unlinking ${args.fqdn} stops its traffic. Pass confirm: true to do it.`,
          );
        }
        const client = clientFor(args, context);
        const now = await find(client, args.fqdn);
        if (!now) throw new Error(`The account has no domain ${args.fqdn}`);
        const to = { ...held(now), serviceId: null };
        if (now.serviceId) await patch(client, now.id, to);
        return await finish(context, {
          fqdn: now.fqdn,
          action: now.serviceId ? "unlink" : "none",
          dryRun: false,
          from: held(now),
          to,
        });
      },
    },

    delete: {
      description:
        "Delete a domain from the account; succeeds when it is not there",
      arguments: z.object({
        fqdn: FqdnArg,
        confirm: z.boolean().default(false).describe("Must be true to delete"),
      }),
      execute: async (
        args: { fqdn: string; confirm?: boolean } & ClientArg,
        context: Context,
      ) => {
        requireConfirm(args.confirm ?? false, `Deleting ${args.fqdn}`);
        const client = clientFor(args, context);
        const now = await find(client, args.fqdn);
        if (now) await client.request("DELETE", `${PATH}/${seg(now.id)}`);
        return await finish(context, {
          fqdn: now?.fqdn ?? canonical(args.fqdn),
          action: now ? "delete" : "none",
          dryRun: false,
          from: now ? held(now) : null,
          to: null,
        });
      },
    },
  },
};
