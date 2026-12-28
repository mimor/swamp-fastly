/**
 * `@mimor/fastly/store`: the Config, KV and Secret Stores of an account.
 *
 * Stores belong to the account and are read by Compute services they are
 * linked to. Values of Config Stores are recorded; of KV and Secret Stores
 * only the names of what they hold.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  FastlyApiError,
  type FastlyClient,
  FastlyCredentialsSchema,
  mapLimit,
  seg,
} from "./_lib/client.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  type Handle,
  requireConfirm,
} from "./_lib/context.ts";
import {
  base64,
  byteString,
  type Effect,
  guardSecrets,
  type Outcome,
  outcome,
  OutcomeFields,
  planItems,
  sendBatches,
  stopped,
} from "./_lib/edge_items.ts";

/** How many stores are read at once. */
const CONCURRENCY = 4;

/** The most stores or secrets Fastly lists per page; it gives 10 by default. */
const SECRET_PAGE_SIZE = 200;

/** The largest secret Fastly takes, in bytes. */
const MAX_SECRET_BYTES = 64 * 1024;

/** The keys recorded of a KV Store unless the caller asks for another number. */
const DEFAULT_MAX_KEYS = 10_000;

/** The kinds of store, as their paths name them. */
const KINDS = ["config", "kv", "secret"] as const;
type StoreKind = (typeof KINDS)[number];

/** What people call each kind. */
const TITLES: Record<StoreKind, string> = {
  config: "Config Store",
  kv: "KV Store",
  secret: "Secret Store",
};

/** The resource each kind of store is recorded as. */
const SPECS: Record<StoreKind, string> = {
  config: "configStore",
  kv: "kvStore",
  secret: "secretStore",
};

const StoreFields = {
  id: z.string(),
  name: z.string(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  deletedAt: z.string().nullable().describe(
    "When deleteStore deleted it or found it gone; null while it exists",
  ),
  syncedAt: z.string(),
};

const ConfigStoreSchema = z.strictObject({
  ...StoreFields,
  items: z.record(z.string(), z.string()).describe("Values by key"),
});

const KvStoreSchema = z.strictObject({
  ...StoreFields,
  keys: z.array(z.string()).describe("Names of the keys, without values"),
  truncated: z.boolean().describe("true when the store has more keys"),
});

// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
const SecretStoreSchema = z.strictObject({
  ...StoreFields,
  secretNames: z.array(z.string()).describe("Names of the secrets"),
});

const InventorySchema = z.strictObject({
  kind: z.enum(KINDS),
  readable: z.boolean().describe("false when the token may not list this kind"),
  stores: z.array(z.strictObject({ id: z.string(), name: z.string() }))
    .describe("The stores there are; one not named here is gone"),
  syncedAt: z.string(),
});

const ChangeSchema = z.strictObject({
  id: z.string().nullable().describe(
    "Id of the store, null when it was gone before it could be looked up",
  ),
  name: z.string().nullable(),
  kind: z.enum(KINDS),
  action: z.string().describe("The method that made the change"),
  ...OutcomeFields,
  syncedAt: z.string(),
});

const StoreAnswer = z.object({
  id: z.string(),
  name: z.string(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});
type Store = z.infer<typeof StoreAnswer>;

const ItemAnswer = z.object({ item_key: z.string(), item_value: z.string() });
const KeysAnswer = z.object({
  data: z.array(z.string()).nullish(),
  meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
});
const SecretAnswer = z.object({
  name: z.string(),
  recreated: z.boolean().nullish(),
});

const root = (kind: StoreKind) => `/resources/stores/${kind}`;
const storePath = (kind: StoreKind, id: string) => `${root(kind)}/${seg(id)}`;

async function listStores(
  client: FastlyClient,
  kind: StoreKind,
): Promise<Store[]> {
  const path = root(kind);
  // Config Stores come as one plain list, the others in pages with a cursor.
  const answer = kind === "config"
    ? await client.get(path)
    : await client.cursorPages(
      path,
      kind === "secret" ? { limit: SECRET_PAGE_SIZE } : {},
    );
  return expectShape(z.array(StoreAnswer), answer, `GET ${path}`)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The store with this name or id, or with `all` the names there are. */
async function lookUpStore(
  client: FastlyClient,
  kind: StoreKind,
  nameOrId: string,
): Promise<{ store?: Store; all: Store[] }> {
  const all = await listStores(client, kind);
  const byId = all.find((s) => s.id === nameOrId);
  if (byId) return { store: byId, all };
  const named = all.filter((s) => s.name === nameOrId);
  if (named.length > 1) {
    throw new Error(
      `There are ${named.length} ${
        TITLES[kind]
      }s named ${nameOrId}. Give the id: ${named.map((s) => s.id).join(", ")}`,
    );
  }
  return { store: named[0], all };
}

async function findStore(
  client: FastlyClient,
  kind: StoreKind,
  nameOrId: string,
): Promise<Store> {
  const { store, all } = await lookUpStore(client, kind, nameOrId);
  if (!store) {
    throw new Error(
      `The account has no ${TITLES[kind]} ${nameOrId}. It has: ${
        all.map((s) => s.name).join(", ") || "none"
      }`,
    );
  }
  return store;
}

/** What `read` gives, or null when Fastly says it is not there. */
async function unlessGone<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof FastlyApiError && e.status === 404) return null;
    throw e;
  }
}

/** Whether a store has to be emptied before Fastly deletes it. */
async function holdsItems(
  client: FastlyClient,
  kind: StoreKind,
  id: string,
): Promise<boolean> {
  if (kind === "config") {
    return Object.keys(await readItems(client, id)).length > 0;
  }
  return kind === "kv" && (await readKeys(client, id, 1)).keys.length > 0;
}

/** An instance name for a store of which only what the caller typed is known. */
async function absentName(kind: StoreKind, given: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${kind}/${given}`),
  );
  const hex = Array.from(
    new Uint8Array(hash),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  return `change-absent-${hex.slice(0, 32)}`;
}

async function readItems(
  client: FastlyClient,
  id: string,
): Promise<Record<string, string>> {
  const path = `${storePath("config", id)}/items`;
  const items = expectShape(
    z.array(ItemAnswer),
    await client.get(path),
    `GET ${path}`,
  );
  return Object.fromEntries(items.map((i) => [i.item_key, i.item_value]));
}

/** The first `max` keys of a KV Store, and whether it has more. */
async function readKeys(
  client: FastlyClient,
  id: string,
  max: number,
): Promise<{ keys: string[]; truncated: boolean }> {
  const path = `${storePath("kv", id)}/keys`;
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = expectShape(
      KeysAnswer,
      await client.get(path, { consistency: "strong", cursor }),
      `GET ${path}`,
    );
    for (const key of page.data ?? []) keys.push(key);
    cursor = page.meta?.next_cursor || undefined;
  } while (cursor && keys.length < max);
  return {
    keys: keys.slice(0, max),
    truncated: cursor !== undefined || keys.length > max,
  };
}

async function readSecretNames(
  client: FastlyClient,
  id: string,
): Promise<string[]> {
  const path = `${storePath("secret", id)}/secrets`;
  return expectShape(
    z.array(SecretAnswer),
    await client.cursorPages(path, { limit: SECRET_PAGE_SIZE }),
    `GET ${path}`,
  ).map((s) => s.name);
}

/** What a store holds, as its resource records it. */
async function readContents(
  client: FastlyClient,
  kind: StoreKind,
  id: string,
  maxKeys: number,
): Promise<Record<string, unknown>> {
  if (kind === "config") return { items: await readItems(client, id) };
  if (kind === "kv") return await readKeys(client, id, maxKeys);
  return { secretNames: await readSecretNames(client, id) };
}

function writeStore(
  context: Context,
  kind: StoreKind,
  store: Store,
  contents: Record<string, unknown>,
  deletedAt: string | null = null,
): Promise<Handle> {
  return context.writeResource(SPECS[kind], `${SPECS[kind]}-${store.id}`, {
    id: store.id,
    name: store.name,
    createdAt: store.created_at ?? null,
    updatedAt: store.updated_at ?? null,
    ...contents,
    deletedAt,
    syncedAt: new Date().toISOString(),
  });
}

/** What the record of a store says it holds once it is gone. */
const NOTHING: Record<StoreKind, Record<string, unknown>> = {
  config: { items: {} },
  kv: { keys: [], truncated: false },
  secret: { secretNames: [] },
};

function writeChange(
  context: Context,
  kind: StoreKind,
  store: Store,
  action: string,
  result: Outcome,
): Promise<Handle> {
  return context.writeResource("change", `change-${store.id}`, {
    id: store.id,
    name: store.name,
    kind,
    action,
    ...result,
    syncedAt: new Date().toISOString(),
  });
}

/**
 * Delete items one by one. One that is not there is listed as absent. When
 * one fails after others are gone, `record` gets the outcome so far.
 */
async function deleteEach(
  client: FastlyClient,
  parent: string,
  names: readonly string[],
  record: (result: Outcome) => Promise<Handle>,
): Promise<{ handle: Handle; result: Outcome }> {
  const wanted = [...new Set(names)];
  // Built first, so a name that fits no path fails before anything is gone.
  const paths = wanted.map((name) => `${parent}/${seg(name)}`);
  const deleted: { effect: Effect; label: string }[] = [];
  const absent: string[] = [];
  for (const [i, name] of wanted.entries()) {
    try {
      await client.request("DELETE", paths[i]);
      deleted.push({ effect: "deleted", label: name });
    } catch (e) {
      if (e instanceof FastlyApiError && e.status === 404) {
        absent.push(name);
        continue;
      }
      if (deleted.length === 0) throw e;
      await record({
        ...outcome(deleted, { absent }),
        complete: false,
        remaining: wanted.length - i,
      });
      throw stopped(i, wanted.length, e);
    }
  }
  const result = outcome(deleted, { absent });
  return { handle: await record(result), result };
}

/**
 * What writing a secret did, by Fastly's answer. The secret is written by
 * then, so an answer of another shape is no error.
 */
function putEffect(answer: string): Effect {
  try {
    const { recreated } = SecretAnswer.parse(JSON.parse(answer));
    return recreated ? "updated" : "created";
  } catch {
    return "upserted";
  }
}

const KindArg = z.enum(KINDS).describe("Kind of store");
const StoreArg = z.object({
  store: z.string().min(1).describe("Store, by its name or its id"),
});
const ConfirmArg = z.boolean().default(false).describe(
  "Must be true, as this cannot be undone",
);
const SecretName = z.string().regex(
  /^[A-Za-z0-9_.-]+$/,
  "A secret's name has only letters, numbers, dashes, underscores and periods",
);

/** Behavior type for the Config, KV and Secret Stores of a Fastly account. */
export const behavior = {
  type: "@mimor/fastly/store",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    configStore: {
      description: "A Config Store with its items (configStore-<id>)",
      schema: ConfigStoreSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    kvStore: {
      description: "A KV Store with the names of its keys (kvStore-<id>)",
      schema: KvStoreSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    secretStore: {
      description:
        "A Secret Store with the names of its secrets (secretStore-<id>)",
      schema: SecretStoreSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    inventory: {
      description:
        "Which stores of a kind there were at the last sync (inventory-<kind>)",
      schema: InventorySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description:
        "The last change, or dry run of one, to a store or what it holds (change-<id>, or change-absent-<hash> when the store to delete was not there)",
      schema: ChangeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sync: {
      description:
        "Record every Config Store with its items, KV Store with its key names and Secret Store with the names of its secrets",
      arguments: z.object({
        kinds: z.array(z.enum(KINDS)).optional().describe(
          "Kinds to include; omit for all three",
        ),
        maxKeys: z.number().int().min(1).default(DEFAULT_MAX_KEYS).describe(
          "Key names recorded per KV Store; truncated says when it has more",
        ),
      }),
      execute: async (
        args: { kinds?: StoreKind[]; maxKeys?: number } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const maxKeys = args.maxKeys ?? DEFAULT_MAX_KEYS;
        const kinds = args.kinds?.length ? new Set(args.kinds) : KINDS;
        const stores: { kind: StoreKind; store: Store }[] = [];
        const refused = new Set<StoreKind>();
        for (const kind of kinds) {
          let found: Store[];
          try {
            found = await listStores(client, kind);
          } catch (e) {
            // A token or account can lack one kind of store. That is only an
            // error for a kind that was asked for.
            if (
              args.kinds?.length || !(e instanceof FastlyApiError) ||
              e.status !== 403
            ) throw e;
            context.logger.warning(
              "Fastly refuses this token {kind}s, so none were recorded",
              { kind: TITLES[kind] },
            );
            refused.add(kind);
            continue;
          }
          for (const store of found) stores.push({ kind, store });
        }
        const contents = await mapLimit(
          stores,
          CONCURRENCY,
          ({ kind, store }) => readContents(client, kind, store.id, maxKeys),
        );
        const dataHandles: Handle[] = [];
        for (const [i, { kind, store }] of stores.entries()) {
          dataHandles.push(await writeStore(context, kind, store, contents[i]));
        }
        for (const kind of kinds) {
          dataHandles.push(
            await context.writeResource("inventory", `inventory-${kind}`, {
              kind,
              readable: !refused.has(kind),
              stores: stores.filter((s) => s.kind === kind)
                .map(({ store }) => ({ id: store.id, name: store.name })),
              syncedAt: new Date().toISOString(),
            }),
          );
        }
        context.logger.info("Recorded {count} store(s)", {
          count: stores.length,
        });
        return { dataHandles };
      },
    },

    createStore: {
      description:
        "Create a store; does nothing when one of that kind and name exists",
      arguments: z.object({
        kind: KindArg,
        name: z.string().min(1),
        location: z.enum(["US", "EU", "ASIA", "AUS"]).optional().describe(
          "Region of a new KV Store; the other kinds have none",
        ),
      }),
      execute: async (
        args:
          & { kind: StoreKind; name: string; location?: string }
          & ClientArg,
        context: Context,
      ) => {
        const { kind, name, location } = args;
        if (location && kind !== "kv") {
          throw new Error(`A ${TITLES[kind]} takes no location`);
        }
        const client = clientFor(args, context);
        const existing = (await listStores(client, kind))
          .find((s) => s.name === name);
        const path = root(kind);
        const store = existing ?? expectShape(
          StoreAnswer,
          await client.request("POST", path, {
            query: { location },
            ...(kind === "config" ? { form: { name } } : { json: { name } }),
          }),
          `POST ${path}`,
        );
        const dataHandles = [
          await writeChange(
            context,
            kind,
            store,
            "createStore",
            existing
              ? outcome([], { unchanged: 1 })
              : outcome([{ effect: "created", label: name }]),
          ),
          await writeStore(
            context,
            kind,
            store,
            await readContents(client, kind, store.id, DEFAULT_MAX_KEYS),
          ),
        ];
        context.logger.info("{kind} store {name}: created {created}", {
          kind,
          name,
          created: !existing,
        });
        return { dataHandles };
      },
    },

    deleteStore: {
      description:
        "Delete a store; one that is not there is recorded as absent. A Secret Store goes with all its secrets; a Config or KV Store has to be empty",
      arguments: StoreArg.extend({ kind: KindArg, confirm: ConfirmArg }),
      execute: async (
        args:
          & { kind: StoreKind; store: string; confirm?: boolean }
          & ClientArg,
        context: Context,
      ) => {
        const { kind } = args;
        requireConfirm(
          args.confirm ?? false,
          `Deleting ${TITLES[kind]} ${args.store}`,
        );
        const client = clientFor(args, context);
        const { store } = await lookUpStore(client, kind, args.store);
        if (!store) {
          const handle = await context.writeResource(
            "change",
            await absentName(kind, args.store),
            {
              id: null,
              name: null,
              kind,
              action: "deleteStore",
              ...outcome([], { absent: [args.store] }),
              syncedAt: new Date().toISOString(),
            },
          );
          context.logger.info("There is no {kind} store {name} to delete", {
            kind,
            name: args.store,
          });
          return { dataHandles: [handle] };
        }
        // Checked here to say what to do about it, which Fastly does not.
        if (await unlessGone(() => holdsItems(client, kind, store.id))) {
          throw new Error(
            `${
              TITLES[kind]
            } ${store.name} is not empty. Delete what it holds first, with ${
              kind === "config"
                ? "ensureConfigItems, no items, replace: true and confirm: true"
                : "deleteKvItems"
            }`,
          );
        }
        const gone = await unlessGone(async () => {
          await client.request("DELETE", storePath(kind, store.id));
          return true;
        }) === null;
        const dataHandles = [
          await writeChange(
            context,
            kind,
            store,
            "deleteStore",
            gone
              ? outcome([], { absent: [store.name] })
              : outcome([{ effect: "deleted", label: store.name }]),
          ),
          await writeStore(
            context,
            kind,
            store,
            NOTHING[kind],
            new Date().toISOString(),
          ),
        ];
        context.logger.info(
          "Deleted {kind} store {name}, already gone {gone}",
          { kind, name: store.name, gone },
        );
        return { dataHandles };
      },
    },

    ensureConfigItems: {
      description:
        "Set items of a Config Store; others stay unless replace is set",
      arguments: StoreArg.extend({
        items: z.record(z.string().min(1), z.string()).describe(
          "Values by key",
        ),
        replace: z.boolean().default(false).describe(
          "Also delete the items not named",
        ),
        dryRun: z.boolean().default(false).describe(
          "Record what would change without changing it",
        ),
        confirm: z.boolean().default(false).describe(
          "Must be true to replace with nothing, which deletes everything",
        ),
      }),
      execute: async (
        args: {
          store: string;
          items: Record<string, string>;
          replace?: boolean;
          dryRun?: boolean;
          confirm?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const dryRun = args.dryRun ?? false;
        if (args.replace && !dryRun && Object.keys(args.items).length === 0) {
          requireConfirm(
            args.confirm ?? false,
            `Deleting every item of Config Store ${args.store}`,
          );
        }
        const client = clientFor(args, context);
        const store = await findStore(client, "config", args.store);
        const before = await readItems(client, store.id);
        const { ops, unchanged } = planItems(
          before,
          args.items,
          args.replace ?? false,
        );
        const change = (done?: number) =>
          writeChange(
            context,
            "config",
            store,
            "ensureConfigItems",
            outcome(ops, { done, dryRun, unchanged }),
          );
        if (!dryRun) {
          const path = `${storePath("config", store.id)}/items`;
          await sendBatches(
            ops,
            (items) => client.request("PATCH", path, { json: { items } }),
            change,
          );
        }
        const dataHandles = [await change()];
        const items = dryRun || ops.length === 0
          ? before
          : await readItems(client, store.id);
        dataHandles.push(await writeStore(context, "config", store, { items }));
        context.logger.info(
          "Config store {store}: {count} change(s), {unchanged} unchanged, dry run {dryRun}",
          { store: store.name, count: ops.length, unchanged, dryRun },
        );
        return { dataHandles };
      },
    },

    putKvItem: {
      description:
        "Write one item of a KV Store, over the one that is there. Its value is not recorded, and the key list only by sync",
      arguments: StoreArg.extend({
        key: z.string().min(1),
        value: z.string().meta({ sensitive: true }),
        ttl: z.number().int().min(1).optional().describe(
          "Seconds after which the item expires; omit to keep it",
        ),
        metadata: z.string().regex(/^[^\r\n\0]*$/, "Metadata is one line")
          .optional().describe(
            "One line kept beside the value, at most 2000 bytes",
          ),
      }),
      execute: async (
        args: {
          store: string;
          key: string;
          value: string;
          ttl?: number;
          metadata?: string;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const store = await findStore(client, "kv", args.store);
        const headers: Record<string, string> = {};
        if (args.ttl !== undefined) {
          headers["time_to_live_sec"] = String(args.ttl);
        }
        if (args.metadata !== undefined) {
          headers["metadata"] = byteString(args.metadata);
        }
        await guardSecrets(
          [args.value],
          () =>
            client.requestText(
              "PUT",
              `${storePath("kv", store.id)}/keys/${seg(args.key)}`,
              // As bytes, or fetch would add a Content-Type of its own.
              { body: new TextEncoder().encode(args.value), headers },
            ),
        );
        const dataHandles = [
          await writeChange(
            context,
            "kv",
            store,
            "putKvItem",
            outcome([{ effect: "upserted", label: args.key }]),
          ),
        ];
        context.logger.info("Wrote item {key} of KV store {store}", {
          key: args.key,
          store: store.name,
        });
        return { dataHandles };
      },
    },

    deleteKvItems: {
      description:
        "Delete items of a KV Store; ones that are not there are listed as absent. The key list is recorded only by sync",
      arguments: StoreArg.extend({
        keys: z.array(z.string().min(1)).min(1),
        confirm: ConfirmArg,
      }),
      execute: async (
        args:
          & { store: string; keys: string[]; confirm?: boolean }
          & ClientArg,
        context: Context,
      ) => {
        requireConfirm(
          args.confirm ?? false,
          `Deleting ${args.keys.length} item(s) of KV Store ${args.store}`,
        );
        const client = clientFor(args, context);
        const store = await findStore(client, "kv", args.store);
        const { handle, result } = await deleteEach(
          client,
          `${storePath("kv", store.id)}/keys`,
          args.keys,
          (r) => writeChange(context, "kv", store, "deleteKvItems", r),
        );
        context.logger.info(
          "Deleted {count} item(s) of KV store {store}, {absent} not there",
          {
            count: result.deleted.length,
            store: store.name,
            absent: result.absent.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    putSecrets: {
      description:
        "Write secrets to a Secret Store, over those of the same name. Fastly never shows a secret again, so nothing is compared",
      arguments: StoreArg.extend({
        secrets: z.record(
          SecretName,
          z.string().min(1).refine(
            (s) => byteString(s).length <= MAX_SECRET_BYTES,
            "A secret is at most 64 KB",
          ),
        ).meta({ sensitive: true }).describe("Secrets by name"),
      }),
      execute: async (
        args: { store: string; secrets: Record<string, string> } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const store = await findStore(client, "secret", args.store);
        const path = `${storePath("secret", store.id)}/secrets`;
        const wanted = Object.entries(args.secrets);
        const written: { effect: Effect; label: string }[] = [];
        const change = (left: number) =>
          writeChange(context, "secret", store, "putSecrets", {
            ...outcome(written),
            complete: left === 0,
            remaining: left,
          });
        for (const [name, secret] of wanted) {
          try {
            // PUT creates or replaces; POST would refuse a name in use.
            const answer = await guardSecrets(
              [secret],
              () =>
                client.requestText("PUT", path, {
                  json: { name, secret: base64(secret) },
                }),
            );
            written.push({ effect: putEffect(answer), label: name });
          } catch (e) {
            if (written.length === 0) throw e;
            await change(wanted.length - written.length);
            throw stopped(written.length, wanted.length, e);
          }
        }
        const dataHandles = [
          await change(0),
          await writeStore(context, "secret", store, {
            secretNames: await readSecretNames(client, store.id),
          }),
        ];
        context.logger.info("Wrote {count} secret(s) to {store}", {
          count: written.length,
          store: store.name,
        });
        return { dataHandles };
      },
    },

    deleteSecrets: {
      description:
        "Delete secrets of a Secret Store; ones that are not there are listed as absent",
      arguments: StoreArg.extend({
        names: z.array(z.string().min(1)).min(1),
        confirm: ConfirmArg,
      }),
      execute: async (
        args:
          & { store: string; names: string[]; confirm?: boolean }
          & ClientArg,
        context: Context,
      ) => {
        requireConfirm(
          args.confirm ?? false,
          `Deleting ${args.names.length} secret(s) of ${args.store}`,
        );
        const client = clientFor(args, context);
        const store = await findStore(client, "secret", args.store);
        const { handle, result } = await deleteEach(
          client,
          `${storePath("secret", store.id)}/secrets`,
          args.names,
          (r) => writeChange(context, "secret", store, "deleteSecrets", r),
        );
        const dataHandles = [
          handle,
          await writeStore(context, "secret", store, {
            secretNames: await readSecretNames(client, store.id),
          }),
        ];
        context.logger.info(
          "Deleted {count} secret(s) of {store}, {absent} not there",
          {
            count: result.deleted.length,
            store: store.name,
            absent: result.absent.length,
          },
        );
        return { dataHandles };
      },
    },
  },
};
