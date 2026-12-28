/**
 * `@mimor/fastly/edge-data`: the contents of a service that have no version.
 *
 * ACL entries, dictionary items and the content of dynamic snippets take
 * effect at once, without a new version of the service. The ACLs,
 * dictionaries and snippets that hold them do belong to a version.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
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
  guardSecrets,
  type Op,
  orderOps,
  type Outcome,
  outcome,
  OutcomeFields,
  type Plan,
  planItems,
  sendBatches,
} from "./_lib/edge_items.ts";
import {
  findService,
  pickVersion,
  type Service,
  ServiceArg,
  versionPath,
} from "./_lib/service.ts";

/** How many ACLs, dictionaries or snippets are read at once. */
const CONCURRENCY = 4;

const Owner = {
  serviceId: z.string(),
  serviceName: z.string(),
  version: z.number().describe("Version it was found in: the active or last"),
  id: z.string(),
  name: z.string(),
};

const Times = {
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  syncedAt: z.string(),
};

const AclSchema = z.strictObject({
  ...Owner,
  entries: z.array(z.strictObject({
    id: z.string(),
    ip: z.string(),
    subnet: z.number().nullable().describe("Mask bits, null for one address"),
    negated: z.boolean().describe("true when the address must not match"),
    comment: z.string().nullable(),
  })),
  ...Times,
});

const DictionarySchema = z.strictObject({
  ...Owner,
  writeOnly: z.boolean().describe("true when Fastly never shows its items"),
  items: z.record(z.string(), z.string()).nullable().describe(
    "Values by key, null for a write-only dictionary",
  ),
  ...Times,
});

const SnippetSchema = z.strictObject({
  ...Owner,
  type: z.string().nullable().describe("Where it runs, such as recv"),
  priority: z.number().nullable(),
  content: z.string().describe("The VCL"),
  ...Times,
});

const ChangeSchema = z.strictObject({
  ...Owner,
  kind: z.enum(["acl", "dictionary", "snippet"]),
  replace: z.boolean().describe("Whether items not named were to be deleted"),
  ...OutcomeFields,
  syncedAt: z.string(),
});

type Acl = z.infer<typeof AclSchema>;
type AclEntry = Acl["entries"][number];
type Dictionary = z.infer<typeof DictionarySchema>;
type Snippet = z.infer<typeof SnippetSchema>;

const Named = {
  id: z.string(),
  name: z.string(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
};
// Fastly answers the same field as a number, a string or a boolean, depending
// on the endpoint.
const Flag = z.union([z.boolean(), z.number(), z.string()]).nullish()
  .transform((v) => v === true || v === 1 || v === "1" || v === "true");
const Int = z.union([z.number(), z.string().regex(/^-?\d+$/)]).nullish()
  .transform((v) => v == null ? null : Number(v));

const AclAnswer = z.object(Named);
const EntryAnswer = z.object({
  id: z.string(),
  ip: z.string(),
  subnet: Int,
  negated: Flag,
  comment: z.string().nullish(),
});
const DictionaryAnswer = z.object({ ...Named, write_only: Flag });
const ItemAnswer = z.object({ item_key: z.string(), item_value: z.string() });
const SnippetAnswer = z.object({
  ...Named,
  dynamic: Flag,
  type: z.string().nullish(),
  priority: Int,
});
const ContentAnswer = z.object({
  content: z.string().nullish(),
  updated_at: z.string().nullish(),
});

/** The ways the containers of a version are listed. */
const LISTS = {
  acl: AclAnswer,
  dictionary: DictionaryAnswer,
  snippet: SnippetAnswer,
};

/** A service with the version its containers are looked up in. */
type Target = { service: Service; version: number };

async function findTarget(client: FastlyClient, name: string): Promise<Target> {
  const service = await findService(client, name);
  return { service, version: pickVersion(service).number };
}

async function list<K extends keyof typeof LISTS>(
  client: FastlyClient,
  { service, version }: Target,
  kind: K,
): Promise<z.output<(typeof LISTS)[K]>[]> {
  const path = `${versionPath(service.id, version)}/${kind}`;
  return expectShape(
    z.array(LISTS[kind]) as unknown as z.ZodType<
      z.output<(typeof LISTS)[K]>[]
    >,
    await client.get(path),
    `GET ${path}`,
  );
}

function pickNamed<T extends { name: string }>(
  all: readonly T[],
  name: string,
  what: string,
  { service, version }: Target,
): T {
  const found = all.find((x) => x.name === name);
  if (!found) {
    throw new Error(
      `Version ${version} of service ${service.name} has no ${what} ${name}. It has: ${
        all.map((x) => x.name).join(", ") || "none"
      }`,
    );
  }
  return found;
}

function owner({ service, version }: Target, of: { id: string; name: string }) {
  return {
    serviceId: service.id,
    serviceName: service.name,
    version,
    id: of.id,
    name: of.name,
  };
}

function times(of: { created_at?: string | null; updated_at?: string | null }) {
  return {
    createdAt: of.created_at ?? null,
    updatedAt: of.updated_at ?? null,
    syncedAt: new Date().toISOString(),
  };
}

const aclPath = (t: Target, id: string) =>
  `/service/${seg(t.service.id)}/acl/${seg(id)}/entries`;
const dictionaryPath = (t: Target, id: string) =>
  `/service/${seg(t.service.id)}/dictionary/${seg(id)}/items`;
const snippetPath = (t: Target, id: string) =>
  `/service/${seg(t.service.id)}/snippet/${seg(id)}`;

async function readAcl(
  client: FastlyClient,
  target: Target,
  acl: z.output<typeof AclAnswer>,
): Promise<Acl> {
  const path = aclPath(target, acl.id);
  const entries = expectShape(
    z.array(EntryAnswer) as unknown as z.ZodType<
      z.output<typeof EntryAnswer>[]
    >,
    await client.pages(path),
    `GET ${path}`,
  );
  return {
    ...owner(target, acl),
    entries: entries.map((e) => ({
      id: e.id,
      ip: e.ip,
      subnet: e.subnet,
      negated: e.negated,
      comment: e.comment || null,
    })),
    ...times(acl),
  };
}

async function readDictionary(
  client: FastlyClient,
  target: Target,
  dictionary: z.output<typeof DictionaryAnswer>,
): Promise<Dictionary> {
  let items: Record<string, string> | null = null;
  if (!dictionary.write_only) {
    const path = dictionaryPath(target, dictionary.id);
    const answer = expectShape(
      z.array(ItemAnswer),
      await client.pages(path),
      `GET ${path}`,
    );
    items = Object.fromEntries(answer.map((i) => [i.item_key, i.item_value]));
  }
  return {
    ...owner(target, dictionary),
    writeOnly: dictionary.write_only,
    items,
    ...times(dictionary),
  };
}

async function readSnippet(
  client: FastlyClient,
  target: Target,
  snippet: z.output<typeof SnippetAnswer>,
): Promise<Snippet> {
  const path = snippetPath(target, snippet.id);
  const answer = expectShape(
    ContentAnswer,
    await client.get(path),
    `GET ${path}`,
  );
  return {
    ...owner(target, snippet),
    type: snippet.type ?? null,
    priority: snippet.priority,
    content: answer.content ?? "",
    ...times({
      created_at: snippet.created_at,
      updated_at: answer.updated_at ?? snippet.updated_at,
    }),
  };
}

function writeChange(
  context: Context,
  kind: "acl" | "dictionary" | "snippet",
  target: Target,
  of: { id: string; name: string },
  replace: boolean,
  result: Outcome,
): Promise<Handle> {
  return context.writeResource("change", `change-${of.id}`, {
    ...owner(target, of),
    kind,
    replace,
    ...result,
    syncedAt: new Date().toISOString(),
  });
}

/** An ACL entry as the caller asks for it. */
export type WantedEntry = {
  ip: string;
  subnet?: number;
  negated?: boolean;
  comment?: string;
};

/**
 * What makes two entries the same one: the address in its shortest form and
 * the mask, where no mask means a single address.
 */
export function entryKey(ip: string, subnet?: number | null): string {
  const v6 = ip.includes(":");
  const address = v6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
  return `${address}/${subnet ?? (v6 ? 128 : 32)}`;
}

/** The operations that bring an ACL to the entries asked for. */
export function planEntries(
  existing: readonly AclEntry[],
  wanted: readonly WantedEntry[],
  replace: boolean,
): Plan {
  const before = new Map<string, AclEntry>();
  for (const e of existing) {
    const key = entryKey(e.ip, e.subnet);
    if (!before.has(key)) before.set(key, e);
  }
  const ops: Op[] = [];
  const named = new Set<string>();
  let unchanged = 0;
  for (const w of wanted) {
    const key = entryKey(w.ip, w.subnet);
    if (named.has(key)) throw new Error(`The entry ${key} is given twice`);
    named.add(key);
    const negated = w.negated ?? false;
    const old = before.get(key);
    if (
      old && old.negated === negated &&
      (w.comment === undefined || w.comment === (old.comment ?? ""))
    ) {
      unchanged++;
      continue;
    }
    const subnet = old ? old.subnet : w.subnet;
    ops.push({
      effect: old ? "updated" : "created",
      label: key,
      body: {
        op: old ? "update" : "create",
        ...(old ? { id: old.id } : {}),
        ip: old?.ip ?? w.ip,
        ...(subnet != null ? { subnet } : {}),
        negated: negated ? "1" : "0",
        ...(w.comment !== undefined ? { comment: w.comment } : {}),
      },
    });
  }
  if (replace) {
    for (const e of existing) {
      const key = entryKey(e.ip, e.subnet);
      if (named.has(key)) continue;
      ops.push({
        effect: "deleted",
        label: key,
        body: { op: "delete", id: e.id },
      });
    }
  }
  return { ops: orderOps(ops), unchanged };
}

const EntryArg = z.object({
  ip: z.union([z.ipv4(), z.ipv6()]).describe(
    "Address without a mask, such as 192.0.2.0",
  ),
  subnet: z.number().int().min(0).max(128).optional().describe(
    "Mask bits, such as 24; omit for the one address",
  ),
  negated: z.boolean().optional().describe(
    "true to exclude the address from a wider entry; false when omitted",
  ),
  comment: z.string().optional().describe(
    "Omit to leave the comment of an existing entry alone",
  ),
}).refine((e) => e.ip.includes(":") || (e.subnet ?? 0) <= 32, {
  message: "An IPv4 subnet is at most 32",
  path: ["subnet"],
});

const ReplaceArg = z.boolean().default(false);
const DryRunArg = z.boolean().default(false).describe(
  "Record what would change without changing it",
);

const ConfirmArg = z.boolean().default(false).describe(
  "Must be true to replace with nothing, which deletes everything",
);

/** Behavior type for the versionless contents of a Fastly service. */
export const behavior = {
  type: "@mimor/fastly/edge-data",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    acl: {
      description: "An ACL with its entries (acl-<id>)",
      schema: AclSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    dictionary: {
      description:
        "A dictionary with its items, or without them when it is write-only (dictionary-<id>)",
      schema: DictionarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    snippet: {
      description: "A dynamic snippet with its content (snippet-<id>)",
      schema: SnippetSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description:
        "The last change, or dry run of one, to an ACL, dictionary or snippet (change-<id>)",
      schema: ChangeSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    sync: {
      description:
        "Record every ACL with its entries, dictionary with its items and dynamic snippet with its content, of the active or else the last version of a service",
      arguments: ServiceArg,
      execute: async (
        args: { service: string } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const target = await findTarget(client, args.service);
        // Compute services have dictionaries, but no ACLs or VCL.
        const vcl = target.service.type !== "wasm";
        const acls = await mapLimit(
          vcl ? await list(client, target, "acl") : [],
          CONCURRENCY,
          (a) => readAcl(client, target, a),
        );
        const dictionaries = await mapLimit(
          await list(client, target, "dictionary"),
          CONCURRENCY,
          (d) => readDictionary(client, target, d),
        );
        const snippets = await mapLimit(
          (vcl ? await list(client, target, "snippet") : [])
            .filter((s) => s.dynamic),
          CONCURRENCY,
          (s) => readSnippet(client, target, s),
        );
        const dataHandles: Handle[] = [];
        for (const a of acls) {
          dataHandles.push(
            await context.writeResource("acl", `acl-${a.id}`, a),
          );
        }
        for (const d of dictionaries) {
          dataHandles.push(
            await context.writeResource("dictionary", `dictionary-${d.id}`, d),
          );
        }
        for (const s of snippets) {
          dataHandles.push(
            await context.writeResource("snippet", `snippet-${s.id}`, s),
          );
        }
        context.logger.info(
          "Recorded {acls} ACL(s), {dictionaries} dictionary(s) and {snippets} dynamic snippet(s) of {service}",
          {
            acls: acls.length,
            dictionaries: dictionaries.length,
            snippets: snippets.length,
            service: target.service.name,
          },
        );
        return { dataHandles };
      },
    },

    ensureAclEntries: {
      description:
        "Add the entries an ACL lacks and correct those that differ, at once and without a new version; others stay unless replace is set",
      arguments: ServiceArg.extend({
        acl: z.string().min(1).describe("Name of the ACL"),
        entries: z.array(EntryArg),
        replace: ReplaceArg.describe("Also delete the entries not named"),
        dryRun: DryRunArg,
        confirm: ConfirmArg,
      }),
      execute: async (
        args: {
          service: string;
          acl: string;
          entries: WantedEntry[];
          replace?: boolean;
          dryRun?: boolean;
          confirm?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const replace = args.replace ?? false;
        const dryRun = args.dryRun ?? false;
        if (replace && !dryRun && args.entries.length === 0) {
          requireConfirm(
            args.confirm ?? false,
            `Deleting every entry of ACL ${args.acl}`,
          );
        }
        const client = clientFor(args, context);
        const target = await findTarget(client, args.service);
        const found = pickNamed(
          await list(client, target, "acl"),
          args.acl,
          "ACL",
          target,
        );
        const before = await readAcl(client, target, found);
        const { ops, unchanged } = planEntries(
          before.entries,
          args.entries,
          replace,
        );
        const change = (done?: number) =>
          writeChange(
            context,
            "acl",
            target,
            found,
            replace,
            outcome(ops, { done, dryRun, unchanged }),
          );
        if (!dryRun) {
          const path = aclPath(target, found.id);
          await sendBatches(
            ops,
            (entries) => client.request("PATCH", path, { json: { entries } }),
            change,
          );
        }
        const dataHandles = [await change()];
        const now = dryRun || ops.length === 0
          ? before
          : await readAcl(client, target, found);
        dataHandles.push(
          await context.writeResource("acl", `acl-${found.id}`, now),
        );
        context.logger.info(
          "ACL {acl} of {service}: {count} change(s), {unchanged} unchanged, dry run {dryRun}",
          {
            acl: found.name,
            service: target.service.name,
            count: ops.length,
            unchanged,
            dryRun,
          },
        );
        return { dataHandles };
      },
    },

    ensureDictionaryItems: {
      description:
        "Set items of a dictionary, at once and without a new version; others stay unless replace is set. Items of a write-only dictionary are written without comparing",
      arguments: ServiceArg.extend({
        dictionary: z.string().min(1).describe("Name of the dictionary"),
        items: z.record(z.string().min(1), z.string()).default({})
          .describe("Values by key; recorded"),
        // Apart, because swamp masks every value of a sensitive argument.
        secretItems: z.record(z.string().min(1), z.string()).default({})
          .meta({ sensitive: true }).describe(
            "Values by key for a write-only dictionary; never recorded",
          ),
        replace: ReplaceArg.describe(
          "Also delete the items not named; not possible when write-only",
        ),
        dryRun: DryRunArg,
        confirm: ConfirmArg,
      }),
      execute: async (
        args: {
          service: string;
          dictionary: string;
          items?: Record<string, string>;
          secretItems?: Record<string, string>;
          replace?: boolean;
          dryRun?: boolean;
          confirm?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const replace = args.replace ?? false;
        const dryRun = args.dryRun ?? false;
        const plain = args.items ?? {};
        const secret = args.secretItems ?? {};
        if (
          replace && !dryRun &&
          Object.keys({ ...plain, ...secret }).length === 0
        ) {
          requireConfirm(
            args.confirm ?? false,
            `Deleting every item of dictionary ${args.dictionary}`,
          );
        }
        const client = clientFor(args, context);
        const target = await findTarget(client, args.service);
        const found = pickNamed(
          await list(client, target, "dictionary"),
          args.dictionary,
          "dictionary",
          target,
        );
        if (found.write_only && replace) {
          throw new Error(
            `Dictionary ${found.name} is write-only, so the items to delete cannot be told. Leave out replace`,
          );
        }
        const wrong = found.write_only ? plain : secret;
        if (Object.keys(wrong).length > 0) {
          throw new Error(
            found.write_only
              ? `Dictionary ${found.name} is write-only. Give its values in secretItems`
              : `Dictionary ${found.name} is not write-only, so its values can be read. Give them in items`,
          );
        }
        const items = found.write_only ? secret : plain;
        const before = await readDictionary(client, target, found);
        const { ops, unchanged } = planItems(before.items, items, replace);
        const change = (done?: number) =>
          writeChange(
            context,
            "dictionary",
            target,
            found,
            replace,
            outcome(ops, { done, dryRun, unchanged }),
          );
        if (!dryRun) {
          const path = dictionaryPath(target, found.id);
          const secrets = found.write_only ? Object.values(items) : [];
          await sendBatches(
            ops,
            (items) =>
              guardSecrets(
                secrets,
                () => client.request("PATCH", path, { json: { items } }),
              ),
            change,
          );
        }
        const dataHandles = [await change()];
        const now = dryRun || ops.length === 0
          ? before
          : await readDictionary(client, target, found);
        dataHandles.push(
          await context.writeResource(
            "dictionary",
            `dictionary-${found.id}`,
            now,
          ),
        );
        context.logger.info(
          "Dictionary {dictionary} of {service}: {count} change(s), {unchanged} unchanged, dry run {dryRun}",
          {
            dictionary: found.name,
            service: target.service.name,
            count: ops.length,
            unchanged,
            dryRun,
          },
        );
        return { dataHandles };
      },
    },

    setSnippetContent: {
      description:
        "Replace the VCL of a dynamic snippet, at once and without a new version",
      arguments: ServiceArg.extend({
        snippet: z.string().min(1).describe("Name of the dynamic snippet"),
        content: z.string().min(1).describe("The VCL"),
        dryRun: DryRunArg,
      }),
      execute: async (
        args: {
          service: string;
          snippet: string;
          content: string;
          dryRun?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        const dryRun = args.dryRun ?? false;
        const client = clientFor(args, context);
        const target = await findTarget(client, args.service);
        const found = pickNamed(
          await list(client, target, "snippet"),
          args.snippet,
          "snippet",
          target,
        );
        if (!found.dynamic) {
          throw new Error(
            `Snippet ${found.name} is not dynamic: its content is part of a version of the service`,
          );
        }
        const before = await readSnippet(client, target, found);
        const differs = before.content !== args.content;
        if (differs && !dryRun) {
          await client.request("PUT", snippetPath(target, found.id), {
            form: { content: args.content },
          });
        }
        const dataHandles = [
          await writeChange(
            context,
            "snippet",
            target,
            found,
            false,
            outcome(
              differs ? [{ effect: "updated", label: found.name }] : [],
              { dryRun, unchanged: differs ? 0 : 1 },
            ),
          ),
        ];
        const now = differs && !dryRun
          ? await readSnippet(client, target, found)
          : before;
        dataHandles.push(
          await context.writeResource("snippet", `snippet-${found.id}`, now),
        );
        context.logger.info(
          "Snippet {snippet} of {service}: changed {differs}, dry run {dryRun}",
          {
            snippet: found.name,
            service: target.service.name,
            differs,
            dryRun,
          },
        );
        return { dataHandles };
      },
    },
  },
};
