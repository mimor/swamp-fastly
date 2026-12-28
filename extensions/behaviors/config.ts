/**
 * `@mimor/fastly/config`: what a version of a Fastly service is made of.
 *
 * Reads the domains, backends, conditions, headers, VCL, logging endpoints and
 * other objects of a version, and changes them. A change is made on a
 * draft, validated by Fastly, and only serves traffic when `activate` is
 * given. Objects that are not named are left alone.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  type FastlyClient,
  FastlyCredentialsSchema,
} from "./_lib/client.ts";
import {
  type Change,
  ChangeSchema,
  checkDesired,
  type Desired,
  diffConfigs,
  ignoredFields,
  ImageOptimizerSchema,
  orderChanges,
  type Outcome,
  PackageSchema,
  planChanges,
  planDeletes,
  readConfig,
  redactChanges,
  redactConfig,
  runChange,
  SettingsSchema,
  withoutSecrets,
  withSecrets,
} from "./_lib/config.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  type Handle,
} from "./_lib/context.ts";
import { KIND_NAMES } from "./_lib/objects.ts";
import {
  findService,
  listServices,
  pickServices,
  pickVersion,
  type Service,
  ServiceArg,
  versionPath,
} from "./_lib/service.ts";

const ObjectSchema = z.object({ name: z.string() }).catchall(z.unknown());

const ConfigSchema = z.object({
  serviceId: z.string(),
  serviceName: z.string(),
  serviceType: z.string().describe("vcl, or wasm for Compute"),
  version: z.number().describe("The version that was read"),
  active: z.boolean().describe("Whether that version serves traffic"),
  locked: z.boolean(),
  comment: z.string(),
  objects: z.record(z.string(), z.array(ObjectSchema))
    .describe("Every object by kind; secrets show as (redacted)"),
  settings: z.record(z.string(), z.unknown()).nullable(),
  http3: z.boolean(),
  imageOptimizer: z.record(z.string(), z.unknown()).nullable(),
  package: PackageSchema.nullable().describe(
    "The package of a Compute version",
  ),
  syncedAt: z.string(),
});

const ResultSchema = z.object({
  serviceId: z.string(),
  serviceName: z.string(),
  operation: z.enum(["ensure", "deleteObjects", "uploadPackage"]),
  status: z.enum([
    "planned",
    "unchanged",
    "drafted",
    "activated",
    "invalid",
    "failed",
    "unknown",
  ]).describe(
    "Only activated reached traffic; unknown means that the answer to activating was lost",
  ),
  activates: z.boolean().describe(
    "Whether the change was to send traffic to the version",
  ),
  baseVersion: z.number().describe("The version the change started from"),
  version: z.number().nullable().describe("The version holding the change"),
  changes: z.array(ChangeSchema).describe("What was planned, in order"),
  appliedCount: z.number().describe("How many of them were made"),
  validation: z.string().nullable().describe("What Fastly said validating it"),
  notes: z.array(z.string()).describe("What was asked but not done, and why"),
  error: z.string().nullable(),
  at: z.string(),
});

const DiffSchema = z.object({
  serviceId: z.string(),
  serviceName: z.string(),
  from: z.number(),
  to: z.number(),
  count: z.number(),
  changes: z.array(ChangeSchema),
  at: z.string(),
});

const DomainCheckSchema = z.object({
  serviceId: z.string(),
  serviceName: z.string(),
  version: z.number(),
  domains: z.array(z.object({
    domain: z.string(),
    cname: z.string().nullable().describe("Where its DNS points now"),
    pointsToFastly: z.boolean(),
  })),
  checkedAt: z.string(),
});

const VersionArg = z.number().int().positive().optional().describe(
  "Version to start from: an open draft is changed in place, any other is cloned. Omit for the active version, or the last when none is active",
);
const ActivateArg = z.boolean().default(false).describe(
  "true to send traffic to the new version once Fastly finds it valid",
);
const CommentArg = z.string().optional().describe(
  "Comment for the version the change is made on",
);

const EnsureArgs = ServiceArg.extend({
  // Not sensitive as a whole: swamp would mask every name and host in it.
  objects: z.record(z.string(), z.array(ObjectSchema)).default({})
    .describe(
      "Objects by kind, each with its name and the fields to set; null clears a field. Secret fields go in secrets. Kinds: " +
        KIND_NAMES.join(", "),
    ),
  secrets: z.record(
    z.string(),
    z.record(z.string(), z.record(z.string(), z.string())),
  ).default({}).meta({ sensitive: true }).describe(
    "Secret fields of the objects given, by kind, object name and field",
  ),
  replaceKinds: z.array(z.string()).default([]).describe(
    "Kinds of which every object not given is deleted",
  ),
  settings: SettingsSchema.strict().optional(),
  http3: z.boolean().optional().describe("Offer HTTP/3"),
  imageOptimizer: ImageOptimizerSchema.strict().optional(),
  version: VersionArg,
  activate: ActivateArg,
  comment: CommentArg,
  dryRun: z.boolean().default(false).describe("Only plan, change nothing"),
  confirm: z.boolean().default(false).describe(
    "Must be true when replaceKinds names a kind with an empty list, which deletes all of it",
  ),
});

const DeleteArgs = ServiceArg.extend({
  objects: z.record(z.string(), z.array(z.string())).describe(
    "Names of the objects to delete, by kind",
  ),
  version: VersionArg,
  activate: ActivateArg,
  comment: CommentArg,
  confirm: z.boolean().default(false).describe(
    "Must be true to delete; without it the method only plans",
  ),
});

const SyncArgs = z.object({
  services: z.array(z.string()).optional().describe(
    "Services by name or id; omit for every service",
  ),
  version: z.number().int().positive().optional().describe(
    "Version to read, for one service; omit for the active or else the last",
  ),
});

const DiffArgs = ServiceArg.extend({
  from: z.number().int().positive().optional().describe(
    "Omit for the active version",
  ),
  to: z.number().int().positive().optional().describe(
    "Omit for the last version",
  ),
});

const PackageArgs = ServiceArg.extend({
  path: z.string().min(1).describe("The .tar.gz that the Fastly CLI built"),
  version: VersionArg,
  activate: ActivateArg,
  comment: CommentArg,
});

/** How a package is read; tests pass one that needs no file. */
type ReadArg = {
  _readFile?: (path: string) => Promise<Uint8Array<ArrayBuffer>>;
};

async function writeConfig(
  client: FastlyClient,
  context: Context,
  service: Service,
  number?: number,
): Promise<Handle> {
  const version = pickVersion(service, number);
  const config = redactConfig(
    await readConfig(client, service, version.number),
  );
  return await context.writeResource("config", `config-${service.id}`, {
    serviceId: service.id,
    serviceName: service.name,
    serviceType: service.type,
    version: version.number,
    active: version.active,
    locked: version.locked,
    comment: version.comment,
    ...config,
    syncedAt: new Date().toISOString(),
  });
}

/**
 * Record how a change ended, and the configuration it left active. Throws
 * when it failed, after recording it.
 */
async function finish(
  client: FastlyClient,
  context: Context,
  service: Service,
  operation: z.infer<typeof ResultSchema>["operation"],
  baseVersion: number,
  changes: readonly Change[],
  ended: Outcome,
  activates: boolean,
  notes: string[] = [],
): Promise<{ dataHandles: Handle[] }> {
  const outcome = {
    ...ended,
    validation: withoutSecrets(ended.validation, changes),
    error: withoutSecrets(ended.error, changes),
  };
  const dataHandles = [
    await context.writeResource("change", `change-${service.id}`, {
      serviceId: service.id,
      serviceName: service.name,
      operation,
      status: outcome.status,
      activates,
      baseVersion,
      version: outcome.version,
      changes: redactChanges(orderChanges(changes)),
      appliedCount: outcome.applied.length,
      validation: outcome.validation,
      notes,
      error: outcome.error,
      at: new Date().toISOString(),
    }),
  ];
  for (const note of notes) {
    context.logger.warning("{service}: {note}", {
      service: service.name,
      note,
    });
  }
  if (outcome.error !== null) {
    context.logger.warning(
      "{operation} on {service} ended {status} after {applied} of {count} change(s)",
      {
        operation,
        service: service.name,
        status: outcome.status,
        applied: outcome.applied.length,
        count: changes.length,
      },
    );
    if (outcome.status === "unknown") throw new Error(`${outcome.error}.`);
    const draft = outcome.version === null
      ? ""
      : ` Version ${outcome.version} is left as a draft.`;
    throw new Error(`${outcome.error}.${draft} Nothing was activated.`);
  }
  if (outcome.status === "activated") {
    // The change is live by now, so failing to read it back is no failure.
    try {
      const fresh = await findService(client, service.id);
      dataHandles.push(await writeConfig(client, context, fresh));
    } catch (e) {
      context.logger.warning(
        "Version {version} of {service} is active, but could not be read back, so config was not recorded: {error}",
        {
          version: outcome.version,
          service: service.name,
          error: e instanceof Error ? e.message : String(e),
        },
      );
    }
  }
  context.logger.info(
    "{operation} on {service}: {status}, {count} change(s), version {version}",
    {
      operation,
      service: service.name,
      status: outcome.status,
      count: changes.length,
      version: outcome.version ?? baseVersion,
    },
  );
  return { dataHandles };
}

const nothingDone = (status: "planned" | "unchanged"): Outcome => ({
  status,
  version: null,
  applied: [],
  validation: null,
  error: null,
});

/** Behavior type for the versioned configuration of Fastly services. */
export const behavior = {
  type: "@mimor/fastly/config",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    config: {
      description:
        "The configuration last read of a service (config-<service id>)",
      schema: ConfigSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    change: {
      description:
        "What the last change to a service did or would do (change-<service id>)",
      schema: ResultSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    diff: {
      description: "How two versions of a service differ (diff-<service id>)",
      schema: DiffSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    domains: {
      description:
        "Whether the domains in a version point at Fastly (domains-<service id>)",
      schema: DomainCheckSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description:
        "Record the whole configuration of every service, or the ones named",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs> & ClientArg,
        context: Context,
      ) => {
        if (args.version !== undefined && args.services?.length !== 1) {
          throw new Error("version needs exactly one service");
        }
        const client = clientFor(args, context);
        const all = await listServices(client);
        const services = args.services?.length
          ? pickServices(all, args.services)
          : all;
        const dataHandles: Handle[] = [];
        for (const service of services) {
          dataHandles.push(
            await writeConfig(client, context, service, args.version),
          );
        }
        context.logger.info(
          "Recorded the configuration of {count} service(s)",
          {
            count: dataHandles.length,
          },
        );
        return { dataHandles };
      },
    },

    ensure: {
      description:
        "Create and update the objects and settings given, on a draft that is validated and, when asked, activated",
      arguments: EnsureArgs,
      execute: async (
        args: z.input<typeof EnsureArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const desired: Desired = {
          objects: withSecrets(args.objects ?? {}, args.secrets ?? {}),
          replaceKinds: args.replaceKinds ?? [],
          settings: args.settings,
          http3: args.http3,
          imageOptimizer: args.imageOptimizer,
        };
        const emptied = (args.replaceKinds ?? [])
          .filter((kind) => args.objects?.[kind]?.length === 0);
        if (emptied.length > 0 && !args.dryRun && !args.confirm) {
          throw new Error(
            `This deletes every ${
              emptied.join(" and every ")
            }. Pass confirm: true to do it.`,
          );
        }
        const service = await findService(client, args.service);
        checkDesired(service.type, desired);
        const base = pickVersion(service, args.version);
        const config = await readConfig(client, service, base.number);
        const changes = planChanges(config, desired);
        // A draft that already has everything can still be waiting to go live.
        const goLive = (args.activate ?? false) && !base.active;
        const outcome = args.dryRun
          ? nothingDone(changes.length > 0 || goLive ? "planned" : "unchanged")
          : changes.length === 0 && !goLive
          ? nothingDone("unchanged")
          : await runChange(client, service, base, changes, {
            activate: args.activate ?? false,
            comment: args.comment,
          });
        return await finish(
          client,
          context,
          service,
          "ensure",
          base.number,
          changes,
          outcome,
          (args.activate ?? false) && (changes.length > 0 || goLive),
          ignoredFields(config, desired),
        );
      },
    },

    deleteObjects: {
      description:
        "Delete the objects named, on a draft that is validated and, when asked, activated",
      arguments: DeleteArgs,
      execute: async (
        args: z.input<typeof DeleteArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        checkDesired(service.type, {
          objects: Object.fromEntries(
            Object.keys(args.objects).map((kind) => [kind, []]),
          ),
        });
        const base = pickVersion(service, args.version);
        const config = await readConfig(client, service, base.number);
        const changes = Object.entries(args.objects).flatMap(([kind, names]) =>
          planDeletes(
            kind,
            config.objects[kind].filter((o) => names.includes(o.name)),
          )
        );
        const missing = Object.entries(args.objects).flatMap(([kind, names]) =>
          names.filter((n) => !config.objects[kind].some((o) => o.name === n))
            .map((n) => `there is no ${kind} ${n} in version ${base.number}`)
        );
        const goLive = (args.activate ?? false) && !base.active;
        const outcome = changes.length === 0 && !goLive
          ? nothingDone("unchanged")
          : !args.confirm
          ? nothingDone("planned")
          : await runChange(client, service, base, changes, {
            activate: args.activate ?? false,
            comment: args.comment,
          });
        return await finish(
          client,
          context,
          service,
          "deleteObjects",
          base.number,
          changes,
          outcome,
          (args.activate ?? false) && (changes.length > 0 || goLive),
          missing,
        );
      },
    },

    diffVersions: {
      description:
        "Record how two versions of a service differ, by default the active one and the last",
      arguments: DiffArgs,
      execute: async (
        args: z.infer<typeof DiffArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const from = pickVersion(service, args.from).number;
        const to = pickVersion(
          service,
          args.to ?? service.versions.at(-1)?.number,
        ).number;
        const [a, b] = [
          await readConfig(client, service, from),
          await readConfig(client, service, to),
        ];
        const changes = redactChanges(diffConfigs(a, b));
        const handle = await context.writeResource(
          "diff",
          `diff-${service.id}`,
          {
            serviceId: service.id,
            serviceName: service.name,
            from,
            to,
            count: changes.length,
            changes,
            at: new Date().toISOString(),
          },
        );
        context.logger.info(
          "{service}: {count} difference(s) from version {from} to {to}",
          { service: service.name, count: changes.length, from, to },
        );
        return { dataHandles: [handle] };
      },
    },

    checkDomains: {
      description:
        "Record for each domain of a service whether its DNS points at Fastly",
      arguments: ServiceArg,
      execute: async (
        args: z.infer<typeof ServiceArg> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const version = pickVersion(service).number;
        const path = `${versionPath(service.id, version)}/domain/check_all`;
        const answer = expectShape(
          z.array(z.tuple([
            z.object({ name: z.string() }),
            z.string().nullable(),
            z.boolean(),
          ])),
          await client.get(path),
          `GET ${path}`,
        );
        const domains = answer.map(([domain, cname, pointsToFastly]) => ({
          domain: domain.name,
          cname: cname || null,
          pointsToFastly,
        }));
        const handle = await context.writeResource(
          "domains",
          `domains-${service.id}`,
          {
            serviceId: service.id,
            serviceName: service.name,
            version,
            domains,
            checkedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "{service}: {ok} of {count} domain(s) point at Fastly",
          {
            service: service.name,
            ok: domains.filter((d) => d.pointsToFastly).length,
            count: domains.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },

    uploadPackage: {
      description:
        "Upload a Compute package to a draft that is validated and, when asked, activated",
      arguments: PackageArgs,
      execute: async (
        args: z.input<typeof PackageArgs> & ClientArg & ReadArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        if (service.type === "vcl") {
          throw new Error(
            `${service.name} is a VCL service, not a Compute one`,
          );
        }
        const bytes = await (args._readFile ?? Deno.readFile)(args.path);
        const digest = await crypto.subtle.digest("SHA-512", bytes);
        const hash = [...new Uint8Array(digest)]
          .map((b) => b.toString(16).padStart(2, "0")).join("");
        const base = pickVersion(service, args.version);
        const { package: held } = await readConfig(
          client,
          service,
          base.number,
        );
        const same = held?.hashsum === hash;
        const goLive = (args.activate ?? false) && !base.active;
        const outcome = same && !goLive
          ? nothingDone("unchanged")
          : await runChange(client, service, base, [], {
            activate: args.activate ?? false,
            comment: args.comment,
            extra: same ? undefined : async (path) => {
              const body = new FormData();
              body.append("package", new Blob([bytes]), "package.tar.gz");
              await client.request("PUT", `${path}/package`, { body });
            },
          });
        return await finish(
          client,
          context,
          service,
          "uploadPackage",
          base.number,
          [],
          outcome,
          (args.activate ?? false) && (!same || goLive),
        );
      },
    },
  },
};
