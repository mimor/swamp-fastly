/**
 * `@mimor/fastly/account`: who may do what on a Fastly account, and where
 * Fastly's network is.
 *
 * Reads the token in use, the customer, its users, user tokens, automation
 * tokens and service authorizations, grants and withdraws a user's access to one service, and
 * revokes tokens. It also records Fastly's public IP ranges, for the firewall
 * in front of an origin, and its points of presence.
 *
 * Creating a token or a user is left out on purpose. Fastly shows a new token
 * once, in its answer, and there is nowhere safe for this behavior to put that
 * secret; a new user has to choose a password. Do both in Fastly's own
 * interface and store the token in a vault.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  FastlyApiError,
  type FastlyClient,
  FastlyCredentialsSchema,
  PAGE_SIZE,
  seg,
} from "./_lib/client.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  requireConfirm,
} from "./_lib/context.ts";
import { listAll } from "./_lib/jsonapi.ts";
import { findService, type Service, ServiceArg } from "./_lib/service.ts";

/** The media type Fastly's JSON:API endpoints read and write. */
const JSON_API = "application/vnd.api+json";

/** What a user may be allowed to do with a service. */
const PERMISSIONS = ["full", "read_only", "purge_select", "purge_all"] as const;

/** A token's value is 32 characters or more, its id some 22. */
const MAX_TOKEN_ID_LENGTH = 28;

/** Pages of automation tokens read before the list is taken to be endless. */
const MAX_PAGES = 1000;

const TokenFields = {
  id: z.string(),
  name: z.string().nullable(),
  userId: z.string().nullable().describe(
    "User the token belongs to, null for one that belongs to no user",
  ),
  scope: z.string().nullable().describe(
    "What it may do: global, global:read, purge_all, purge_select; several are separated by spaces",
  ),
  services: z.array(z.string()).describe(
    "Ids of the services it is limited to; when empty, allServices tells whether that means every service or none",
  ),
  allServices: z.boolean().nullable().describe(
    "true when it may touch every service, false when only those in services, null when Fastly does not say",
  ),
  createdAt: z.string().nullable(),
  expiresAt: z.string().nullable().describe("null when it never expires"),
  lastUsedAt: z.string().nullable(),
};

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const TokenSchema = z.strictObject(TokenFields);

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const AutomationTokenSchema = z.strictObject({
  ...TokenFields,
  role: z.string().nullable().describe(
    "billing, engineer or user; the highest one when it has several",
  ),
  roles: z.array(z.string()).describe("Names of all its roles"),
  tlsAccess: z.boolean().nullable().describe("Whether it may manage TLS"),
});

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const CurrentTokenSchema = z.strictObject({
  ...TokenFields,
  kind: z.enum(["user", "automation"]).nullable().describe(
    "null when it may not read the lists that would tell",
  ),
  customerId: z.string(),
  syncedAt: z.string(),
});

const readable = z.boolean().describe(
  "false when the token in use may not read this (HTTP 403)",
);

const CustomerSchema = z.strictObject({
  id: z.string(),
  readable,
  name: z.string().nullable(),
  ownerId: z.string().nullable().describe("User who owns the account"),
  pricingPlan: z.string().nullable(),
  force2fa: z.boolean().nullable(),
  forceSso: z.boolean().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  syncedAt: z.string(),
});

const UserSchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  login: z.string().nullable().describe("What the user signs in with"),
  role: z.string().nullable().describe(
    "user, billing, engineer, superuser, …",
  ),
  locked: z.boolean().nullable(),
  limitServices: z.boolean().nullable().describe(
    "Whether the user only has the services authorized one by one",
  ),
  twoFactorAuthEnabled: z.boolean().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const AuthorizationSchema = z.strictObject({
  id: z.string(),
  userId: z.string().nullable(),
  serviceId: z.string().nullable(),
  permission: z.string().nullable().describe(
    "full, read_only, purge_select or purge_all",
  ),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const UsersSchema = z.strictObject({
  customerId: z.string(),
  readable,
  users: z.array(UserSchema).nullable().describe("null when not readable"),
  syncedAt: z.string(),
});

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const TokensSchema = z.strictObject({
  customerId: z.string(),
  readable,
  tokens: z.array(TokenSchema).nullable().describe(
    "Tokens of users, without their values; null when not readable. Automation tokens are in automationTokens",
  ),
  syncedAt: z.string(),
});

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const AutomationTokensSchema = z.strictObject({
  customerId: z.string(),
  readable,
  automationTokens: z.array(AutomationTokenSchema).nullable().describe(
    "Tokens that belong to no person, without their values; null when not readable",
  ),
  syncedAt: z.string(),
});

const AuthorizationsSchema = z.strictObject({
  customerId: z.string(),
  readable,
  serviceAuthorizations: z.array(AuthorizationSchema).nullable().describe(
    "null when not readable",
  ),
  syncedAt: z.string(),
});

const PublicIpsSchema = z.strictObject({
  ipv4: z.array(z.string()).describe("IPv4 ranges, sorted as text"),
  ipv6: z.array(z.string()).describe("IPv6 ranges, sorted as text"),
  syncedAt: z.string(),
});

const PopsSchema = z.strictObject({
  pops: z.array(z.strictObject({
    code: z.string().describe("Code, such as AMS"),
    name: z.string().nullable(),
    group: z.string().nullable().describe("Part of the world it is in"),
    shield: z.string().nullable().describe(
      "Name to use it as a shield; null when it cannot be one",
    ),
    latitude: z.number().nullable(),
    longitude: z.number().nullable(),
  })),
  syncedAt: z.string(),
});

const AuthorizationChangeSchema = z.strictObject({
  action: z.enum(["create", "update", "delete"]),
  changed: z.boolean().describe(
    "Whether Fastly was changed; false when it was already so, or in a dry run",
  ),
  dryRun: z.boolean(),
  absent: z.boolean().describe(
    "Whether there was no such access to withdraw: already gone, or another user was meant",
  ),
  authorizationId: z.string().nullable(),
  userId: z.string(),
  serviceId: z.string(),
  serviceName: z.string(),
  previousPermission: z.string().nullable().describe(
    "null when there was none",
  ),
  permission: z.string().nullable().describe("null when withdrawn"),
  syncedAt: z.string(),
});

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const TokenRevocationSchema = z.strictObject({
  id: z.string(),
  revoked: z.boolean().describe("Whether this run revoked the token"),
  absent: z.boolean().describe(
    "Whether Fastly found no token with this id, so nothing was revoked: it was gone already, or the id is wrong",
  ),
  self: z.boolean().describe("Whether it was the token in use"),
  syncedAt: z.string(),
});

// What Fastly answers. The token shape has no access_token, so a value could
// not get past expectShape if Fastly ever sent one.
const TokenAnswer = z.object({
  id: z.string(),
  name: z.string().nullish(),
  user_id: z.string().nullish(),
  customer_id: z.string().nullish(),
  scope: z.string().nullish(),
  services: z.array(z.string()).nullish(),
  limit_services: z.boolean().nullish(),
  created_at: z.string().nullish(),
  expires_at: z.string().nullish(),
  last_used_at: z.string().nullish(),
});

const AutomationTokensAnswer = z.object({
  data: z.array(TokenAnswer.extend({
    // The list has been seen to call it scopes, where the docs say scope.
    scopes: z.union([z.string(), z.array(z.string())]).nullish(),
    role: z.string().nullish(),
    roles: z.array(z.object({ name: z.string() })).nullish(),
    tls_access: z.boolean().nullish(),
  })),
  meta: z.object({ total_pages: z.number().nullish() }).nullish(),
});

const CustomerAnswer = z.object({
  id: z.string(),
  name: z.string().nullish(),
  owner_id: z.string().nullish(),
  pricing_plan: z.string().nullish(),
  force_2fa: z.boolean().nullish(),
  force_sso: z.boolean().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const UserAnswer = z.object({
  id: z.string(),
  name: z.string().nullish(),
  login: z.string().nullish(),
  role: z.string().nullish(),
  locked: z.boolean().nullish(),
  limit_services: z.boolean().nullish(),
  two_factor_auth_enabled: z.boolean().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const Relation = z.object({
  data: z.object({ id: z.string() }).nullish(),
}).nullish();

const AuthorizationAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    permission: z.string().nullish(),
    created_at: z.string().nullish(),
    updated_at: z.string().nullish(),
  }),
  relationships: z.object({ service: Relation, user: Relation }).nullish(),
});

const PublicIpsAnswer = z.object({
  // Never empty: a firewall fed from an empty list would shut Fastly out.
  addresses: z.array(z.string()).min(1),
  ipv6_addresses: z.array(z.string()),
});

const PopAnswer = z.object({
  code: z.string(),
  name: z.string().nullish(),
  group: z.string().nullish(),
  shield: z.string().nullish(),
  coordinates: z.object({
    latitude: z.number().nullish(),
    longitude: z.number().nullish(),
  }).nullish(),
});

type Authorization = z.infer<typeof AuthorizationSchema>;
type Permission = typeof PERMISSIONS[number];

/** Order by plain text, the same on every machine. */
function byText<T>(text: (item: T) => string) {
  return (a: T, b: T) => {
    const [x, y] = [text(a), text(b)];
    return x < y ? -1 : x > y ? 1 : 0;
  };
}

/** Delete what is at `path`; false when there was nothing (HTTP 404). */
async function deleteAt(client: FastlyClient, path: string): Promise<boolean> {
  try {
    await client.request("DELETE", path);
    return true;
  } catch (e) {
    if (e instanceof FastlyApiError && e.status === 404) return false;
    throw e;
  }
}

/** What `read` gives, or null when the token is not allowed to read it. */
async function unlessForbidden<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof FastlyApiError && e.status === 403) return null;
    throw e;
  }
}

/**
 * A token as it is recorded. Fastly gives an empty list of services both to a
 * user token without a limit and to an automation token that may touch none, so
 * for an empty list the kind of token or its limit_services has to decide.
 */
function toToken(
  t: z.infer<typeof TokenAnswer>,
  kind: "user" | "automation" | null,
): z.infer<typeof TokenSchema> {
  const limited = t.limit_services ??
    (t.services?.length ? true : kind === "user" ? false : null);
  return {
    id: t.id,
    name: t.name ?? null,
    userId: t.user_id ?? null,
    scope: t.scope ?? null,
    services: [...(t.services ?? [])].sort(),
    allServices: limited === null ? null : !limited,
    // Fastly gives some automation tokens an empty text for no time.
    createdAt: t.created_at || null,
    expiresAt: t.expires_at || null,
    lastUsedAt: t.last_used_at || null,
  };
}

async function readCurrentToken(client: FastlyClient) {
  return expectShape(
    TokenAnswer,
    await client.get("/tokens/self"),
    "GET /tokens/self",
  );
}

async function readCustomer(client: FastlyClient) {
  return expectShape(
    CustomerAnswer,
    await client.get("/current_customer"),
    "GET /current_customer",
  );
}

async function readUsers(client: FastlyClient, customerId: string) {
  const path = `/customer/${seg(customerId)}/users`;
  const users = expectShape(
    z.array(UserAnswer),
    await client.get(path),
    `GET ${path}`,
  );
  return users.map((u): z.infer<typeof UserSchema> => ({
    id: u.id,
    name: u.name ?? null,
    login: u.login ?? null,
    role: u.role ?? null,
    locked: u.locked ?? null,
    limitServices: u.limit_services ?? null,
    twoFactorAuthEnabled: u.two_factor_auth_enabled ?? null,
    createdAt: u.created_at ?? null,
    updatedAt: u.updated_at ?? null,
  })).sort(byText((u) => u.id));
}

async function readTokens(client: FastlyClient, customerId: string) {
  const path = `/customer/${seg(customerId)}/tokens`;
  return expectShape(
    z.array(TokenAnswer),
    await client.get(path),
    `GET ${path}`,
  );
}

async function readAutomationTokens(client: FastlyClient) {
  const path = "/automation-tokens";
  const all: z.infer<typeof AutomationTokenSchema>[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data, meta } = expectShape(
      AutomationTokensAnswer,
      await client.get(path, { page, per_page: PAGE_SIZE }),
      `GET ${path}`,
    );
    all.push(...data.map((t) => {
      const scopes = Array.isArray(t.scopes) ? t.scopes.join(" ") : t.scopes;
      return {
        ...toToken({ ...t, scope: t.scope ?? scopes }, "automation"),
        role: t.role ?? null,
        roles: t.roles?.map((r) => r.name).sort() ?? (t.role ? [t.role] : []),
        tlsAccess: t.tls_access ?? null,
      };
    }));
    const total = meta?.total_pages;
    if (total == null ? data.length < PAGE_SIZE : page >= total) {
      return all.sort(byText((t) => t.id));
    }
  }
  throw new Error(`Fastly GET ${path} has more than ${MAX_PAGES} pages`);
}

async function readAuthorizations(
  client: FastlyClient,
): Promise<Authorization[]> {
  const { data } = await listAll(
    client,
    "/service-authorizations",
  );
  return expectShape(
    z.array(AuthorizationAnswer),
    data,
    "GET /service-authorizations",
  ).map((a) => ({
    id: a.id,
    userId: a.relationships?.user?.data?.id ?? null,
    serviceId: a.relationships?.service?.data?.id ?? null,
    permission: a.attributes.permission ?? null,
    createdAt: a.attributes.created_at ?? null,
    updatedAt: a.attributes.updated_at ?? null,
  })).sort(byText((a) => a.id));
}

/** The service, and what the user is now allowed to do with it, if anything. */
async function findAuthorization(
  client: FastlyClient,
  args: { user: string; service: string },
): Promise<{ service: Service; existing: Authorization | undefined }> {
  const service = await findService(client, args.service);
  const existing = (await readAuthorizations(client)).find((a) =>
    a.userId === args.user && a.serviceId === service.id
  );
  return { service, existing };
}

/** The same, for a change to an authorization that has to be there. */
async function requireAuthorization(
  client: FastlyClient,
  args: { user: string; service: string },
): Promise<{ service: Service; existing: Authorization }> {
  const { service, existing } = await findAuthorization(client, args);
  if (!existing) {
    throw new Error(
      `User ${args.user} has no authorization for service ${service.name}`,
    );
  }
  return { service, existing };
}

async function writeChange(
  context: Context,
  service: Service,
  change: Omit<
    z.infer<typeof AuthorizationChangeSchema>,
    "serviceId" | "serviceName" | "syncedAt"
  >,
) {
  const handle = await context.writeResource(
    "authorizationChange",
    `authorizationChange-${service.id}-${change.userId}`,
    {
      ...change,
      serviceId: service.id,
      serviceName: service.name,
      syncedAt: new Date().toISOString(),
    },
  );
  context.logger.info(
    "Service authorization {action} for user {user} on {service}: changed {changed}, dry run {dryRun}, absent {absent}",
    {
      action: change.action,
      user: change.userId,
      service: service.name,
      changed: change.changed,
      dryRun: change.dryRun,
      absent: change.absent,
    },
  );
  return { dataHandles: [handle] };
}

const AuthorizationArgs = ServiceArg.extend({
  user: z.string().min(1).describe("Id of the user, as sync records it"),
});

const PermissionArgs = AuthorizationArgs.extend({
  permission: z.enum(PERMISSIONS).describe(
    "full, read_only, purge_select (by key or URL) or purge_all",
  ),
  dryRun: z.boolean().default(false).describe(
    "Record what would change without changing it",
  ),
});

type PermissionArgsType = {
  user: string;
  service: string;
  permission: Permission;
  dryRun?: boolean;
};

/** Behavior type for the access, users and network of a Fastly account. */
export const behavior = {
  type: "@mimor/fastly/account",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    currentToken: {
      description:
        "The token in use, without its value (currentToken-<token id>)",
      schema: CurrentTokenSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    customer: {
      description: "The Fastly customer (customer-<customer id>)",
      schema: CustomerSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    users: {
      description: "The account's users (users-<customer id>)",
      schema: UsersSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    tokens: {
      description:
        "The tokens of the account's users, without their values (tokens-<customer id>)",
      schema: TokensSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    automationTokens: {
      description:
        "The account's automation tokens, without their values (automationTokens-<customer id>)",
      schema: AutomationTokensSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    serviceAuthorizations: {
      description:
        "Who may do what with which service (serviceAuthorizations-<customer id>)",
      schema: AuthorizationsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    publicIps: {
      description: "Fastly's public IP ranges (publicIps-fastly)",
      schema: PublicIpsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    pops: {
      description: "Fastly's points of presence (pops-fastly)",
      schema: PopsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    authorizationChange: {
      description:
        "The last change to a user's access to a service (authorizationChange-<service id>-<user id>)",
      schema: AuthorizationChangeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    tokenRevocation: {
      description:
        "What came of revoking a token: revoked, or absent (tokenRevocation-<token id>)",
      schema: TokenRevocationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description:
        "Record the token in use, the customer, and the users, user tokens, automation tokens and service authorizations the token may read",
      arguments: z.object({}),
      execute: async (args: ClientArg, context: Context) => {
        const client = clientFor(args, context);
        const token = await readCurrentToken(client);
        const customer = await unlessForbidden(() => readCustomer(client));
        const customerId = customer?.id ?? token.customer_id;
        if (!customerId) {
          throw new Error(
            "Fastly does not say which customer this token belongs to",
          );
        }
        const [users, customerTokens, automationTokens, serviceAuthorizations] =
          await Promise.all([
            unlessForbidden(() => readUsers(client, customerId)),
            unlessForbidden(() => readTokens(client, customerId)),
            unlessForbidden(() => readAutomationTokens(client)),
            unlessForbidden(() => readAuthorizations(client)),
          ]);
        // Fastly does not say whether the customer's list has automation
        // tokens in it too; each token is recorded in one list only.
        const automation = new Map(automationTokens?.map((t) => [t.id, t]));
        const tokens = customerTokens
          ?.filter((t) => !automation.has(t.id))
          // Without the other list, one that names no user may be of either
          // kind.
          .map((t) => toToken(t, automationTokens || t.user_id ? "user" : null))
          .sort(byText((t) => t.id)) ?? null;
        const own = automation.get(token.id);
        const kind = own
          ? "automation"
          : automationTokens || tokens?.some((t) => t.id === token.id)
          ? "user"
          : null;
        const syncedAt = new Date().toISOString();
        const dataHandles = [
          await context.writeResource(
            "currentToken",
            `currentToken-${token.id}`,
            {
              ...toToken(token, kind),
              ...(own ? { allServices: own.allServices } : {}),
              kind,
              customerId,
              syncedAt,
            },
          ),
          await context.writeResource("customer", `customer-${customerId}`, {
            id: customerId,
            readable: customer !== null,
            name: customer?.name ?? null,
            ownerId: customer?.owner_id ?? null,
            pricingPlan: customer?.pricing_plan ?? null,
            force2fa: customer?.force_2fa ?? null,
            forceSso: customer?.force_sso ?? null,
            createdAt: customer?.created_at ?? null,
            updatedAt: customer?.updated_at ?? null,
            syncedAt,
          }),
          await context.writeResource("users", `users-${customerId}`, {
            customerId,
            readable: users !== null,
            users,
            syncedAt,
          }),
          await context.writeResource("tokens", `tokens-${customerId}`, {
            customerId,
            readable: tokens !== null,
            tokens,
            syncedAt,
          }),
          await context.writeResource(
            "automationTokens",
            `automationTokens-${customerId}`,
            {
              customerId,
              readable: automationTokens !== null,
              automationTokens,
              syncedAt,
            },
          ),
          await context.writeResource(
            "serviceAuthorizations",
            `serviceAuthorizations-${customerId}`,
            {
              customerId,
              readable: serviceAuthorizations !== null,
              serviceAuthorizations,
              syncedAt,
            },
          ),
        ];
        const unreadable = Object.entries({
          customer,
          users,
          tokens,
          automationTokens,
          serviceAuthorizations,
        }).filter(([, v]) => v === null).map(([k]) => k);
        context.logger.info(
          "Recorded account {customer}; not readable with this token: {unreadable}",
          {
            customer: customerId,
            unreadable: unreadable.join(", ") || "nothing",
          },
        );
        return { dataHandles };
      },
    },

    listPublicIps: {
      description:
        "Record the IPv4 and IPv6 ranges Fastly connects from, for the firewall of an origin",
      arguments: z.object({}),
      execute: async (args: ClientArg, context: Context) => {
        const answer = expectShape(
          PublicIpsAnswer,
          await clientFor(args, context).get("/public-ip-list"),
          "GET /public-ip-list",
        );
        // Sorted, so the lists only differ when the ranges do.
        const ipv4 = [...new Set(answer.addresses)].sort();
        const ipv6 = [...new Set(answer.ipv6_addresses)].sort();
        const handle = await context.writeResource(
          "publicIps",
          "publicIps-fastly",
          { ipv4, ipv6, syncedAt: new Date().toISOString() },
        );
        context.logger.info("Recorded {v4} IPv4 and {v6} IPv6 ranges", {
          v4: ipv4.length,
          v6: ipv6.length,
        });
        return { dataHandles: [handle] };
      },
    },

    listPops: {
      description:
        "Record Fastly's points of presence, with the name of each that can be a shield",
      arguments: z.object({}),
      execute: async (args: ClientArg, context: Context) => {
        const answer = expectShape(
          z.array(PopAnswer),
          await clientFor(args, context).get("/datacenters"),
          "GET /datacenters",
        );
        const pops = answer.map((p) => ({
          code: p.code,
          name: p.name ?? null,
          group: p.group ?? null,
          shield: p.shield ?? null,
          latitude: p.coordinates?.latitude ?? null,
          longitude: p.coordinates?.longitude ?? null,
        })).sort(byText((p) => p.code));
        const handle = await context.writeResource("pops", "pops-fastly", {
          pops,
          syncedAt: new Date().toISOString(),
        });
        context.logger.info("Recorded {count} points of presence", {
          count: pops.length,
        });
        return { dataHandles: [handle] };
      },
    },

    createServiceAuthorization: {
      description:
        "Give a user access to one service; does nothing when the user already has that permission",
      arguments: PermissionArgs,
      execute: async (
        args: PermissionArgsType & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const dryRun = args.dryRun ?? false;
        const { service, existing } = await findAuthorization(client, args);
        if (existing && existing.permission !== args.permission) {
          throw new Error(
            `User ${args.user} already has ${
              existing.permission ?? "a permission"
            } on service ${service.name}. Use updateServiceAuthorization to change it.`,
          );
        }
        let authorizationId = existing?.id ?? null;
        if (!existing && !dryRun) {
          const answer = await client.request(
            "POST",
            "/service-authorizations",
            {
              contentType: JSON_API,
              headers: { Accept: JSON_API },
              json: {
                data: {
                  type: "service_authorization",
                  attributes: { permission: args.permission },
                  relationships: {
                    service: { data: { type: "service", id: service.id } },
                    user: { data: { type: "user", id: args.user } },
                  },
                },
              },
            },
          );
          // The access is given by now, so an answer of another shape is not
          // an error: the change is then recorded without the id.
          const created = z.object({ data: z.object({ id: z.string() }) })
            .safeParse(answer);
          authorizationId = created.success ? created.data.data.id : null;
        }
        return await writeChange(context, service, {
          action: "create",
          changed: !existing && !dryRun,
          dryRun,
          absent: false,
          authorizationId,
          userId: args.user,
          previousPermission: existing?.permission ?? null,
          permission: args.permission,
        });
      },
    },

    updateServiceAuthorization: {
      description:
        "Change what a user who has access to a service may do with it",
      arguments: PermissionArgs,
      execute: async (
        args: PermissionArgsType & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const dryRun = args.dryRun ?? false;
        const { service, existing } = await requireAuthorization(client, args);
        const changed = existing.permission !== args.permission && !dryRun;
        if (changed) {
          await client.request(
            "PATCH",
            `/service-authorizations/${seg(existing.id)}`,
            {
              contentType: JSON_API,
              headers: { Accept: JSON_API },
              json: {
                data: {
                  type: "service_authorization",
                  id: existing.id,
                  attributes: { permission: args.permission },
                },
              },
            },
          );
        }
        return await writeChange(context, service, {
          action: "update",
          changed,
          dryRun,
          absent: false,
          authorizationId: existing.id,
          userId: args.user,
          previousPermission: existing.permission,
          permission: args.permission,
        });
      },
    },

    deleteServiceAuthorization: {
      description:
        "Withdraw a user's access to one service; access that is not there is recorded as absent",
      arguments: AuthorizationArgs.extend({
        confirm: z.boolean().default(false).describe(
          "Must be true to withdraw the access",
        ),
      }),
      execute: async (
        args: { user: string; service: string; confirm?: boolean } & ClientArg,
        context: Context,
      ) => {
        requireConfirm(
          args.confirm ?? false,
          `Withdrawing the access of user ${args.user} to service ${args.service}`,
        );
        const client = clientFor(args, context);
        const { service, existing } = await findAuthorization(client, args);
        // It may also go between the list and the delete.
        const deleted = existing !== undefined &&
          await deleteAt(
            client,
            `/service-authorizations/${seg(existing.id)}`,
          );
        return await writeChange(context, service, {
          action: "delete",
          changed: deleted,
          dryRun: false,
          absent: !deleted,
          authorizationId: existing?.id ?? null,
          userId: args.user,
          previousPermission: existing?.permission ?? null,
          permission: null,
        });
      },
    },

    revokeToken: {
      description:
        "Revoke a user or automation token by its id; one Fastly does not find is recorded as absent, not as revoked. The token in use only with allowSelf",
      arguments: z.object({
        id: z.string().min(1).describe(
          "Id of the token, as sync records it; never its value",
        ),
        confirm: z.boolean().default(false).describe(
          "Must be true to revoke the token",
        ),
        allowSelf: z.boolean().default(false).describe(
          "Also allow revoking the token in use, after which it works nowhere",
        ),
      }),
      execute: async (
        args:
          & { id: string; confirm?: boolean; allowSelf?: boolean }
          & ClientArg,
        context: Context,
      ) => {
        // A value given by mistake would end up in the path, and so in errors.
        if (
          args.id.length > MAX_TOKEN_ID_LENGTH ||
          !/^[A-Za-z0-9]+$/.test(args.id)
        ) {
          throw new Error(
            "That is not a token id. Pass the id that sync records, never the token's value.",
          );
        }
        requireConfirm(args.confirm ?? false, `Revoking token ${args.id}`);
        const client = clientFor(args, context);
        const current = await readCurrentToken(client);
        // Fastly reads the id "self" as the token in use.
        const self = args.id === current.id || args.id === "self";
        if (self && !args.allowSelf) {
          throw new Error(
            `Token ${current.id} is the one in use. Pass allowSelf: true to revoke it all the same.`,
          );
        }
        const id = self ? current.id : args.id;
        // Fastly's client revokes both kinds at /tokens, its docs give
        // automation tokens a path of their own. A token only counts as absent
        // when neither knows it.
        const revoked = await deleteAt(client, `/tokens/${seg(id)}`) ||
          await deleteAt(client, `/automation-tokens/${seg(id)}`);
        const handle = await context.writeResource(
          "tokenRevocation",
          `tokenRevocation-${id}`,
          {
            id,
            revoked,
            absent: !revoked,
            self,
            syncedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          revoked
            ? "Revoked token {id}, the one in use: {self}"
            : "Fastly found no token {id}; nothing was revoked",
          { id, self },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
