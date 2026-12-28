/**
 * `@mimor/fastly/service`: the services of a Fastly account and their versions.
 *
 * Records services, creates, renames and deletes them, and activates, stages,
 * validates and locks their versions. What a version is made of is in
 * `@mimor/fastly/config`.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  type FastlyClient,
  FastlyCredentialsSchema,
  seg,
} from "./_lib/client.ts";
import { validateVersion } from "./_lib/config.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  type Handle,
  requireConfirm,
} from "./_lib/context.ts";
import { activate } from "./_lib/config.ts";
import {
  activeVersion,
  findService,
  listServices,
  pickServices,
  pickVersion,
  type Service,
  ServiceArg,
  toService,
  versionPath,
} from "./_lib/service.ts";

const VersionSchema = z.object({
  number: z.number(),
  active: z.boolean(),
  locked: z.boolean(),
  staging: z.boolean(),
  comment: z.string(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});

const ServiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().describe("vcl, or wasm for Compute"),
  comment: z.string(),
  customerId: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  activeVersion: z.number().nullable().describe("The version serving traffic"),
  latestVersion: z.number().nullable(),
  versions: z.array(VersionSchema),
  deletedAt: z.string().nullable().describe(
    "When the delete method removed it, null while it exists",
  ),
  syncedAt: z.string(),
});

const ValidationSchema = z.object({
  serviceId: z.string(),
  serviceName: z.string(),
  version: z.number(),
  valid: z.boolean(),
  message: z.string().nullable(),
  at: z.string(),
});

const VersionArgs = ServiceArg.extend({
  version: z.number().int().positive().describe("Version number"),
});

const EnvironmentArg = z.enum(["production", "staging"]).default("production")
  .describe("production, or staging when the account has it");

async function writeService(
  context: Context,
  service: Service,
  deletedAt: string | null = null,
): Promise<Handle> {
  return await context.writeResource("service", `service-${service.id}`, {
    ...service,
    activeVersion: activeVersion(service.versions)?.number ?? null,
    latestVersion: service.versions.at(-1)?.number ?? null,
    deletedAt,
    syncedAt: new Date().toISOString(),
  });
}

/** Record a service as it is after a change. */
async function record(
  client: FastlyClient,
  context: Context,
  id: string,
): Promise<{ dataHandles: Handle[] }> {
  const service = await findService(client, id);
  return { dataHandles: [await writeService(context, service)] };
}

const SyncArgs = z.object({
  services: z.array(z.string()).optional().describe(
    "Services by name or id; omit for every service",
  ),
});
const CreateArgs = z.object({
  name: z.string().min(1).describe("Name of the service"),
  type: z.enum(["vcl", "wasm"]).default("vcl").describe(
    "vcl, or wasm for Compute",
  ),
  comment: z.string().default(""),
});
const UpdateArgs = ServiceArg.extend({
  name: z.string().min(1).optional().describe("New name"),
  comment: z.string().optional().describe("New comment"),
});
const DeleteArgs = ServiceArg.extend({
  confirm: z.boolean().default(false).describe("Must be true to delete"),
});
const ActivateArgs = VersionArgs.extend({ environment: EnvironmentArg });
const DeactivateArgs = ServiceArg.extend({
  environment: EnvironmentArg,
  confirm: z.boolean().default(false).describe(
    "Must be true: the service stops serving traffic",
  ),
});
const CommentArgs = VersionArgs.extend({ comment: z.string() });

/** Behavior type for the services of a Fastly account. */
export const behavior = {
  type: "@mimor/fastly/service",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    service: {
      description: "A service with its versions (service-<id>)",
      schema: ServiceSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    validation: {
      description:
        "Whether Fastly finds a version fit to activate (validation-<service id>)",
      schema: ValidationSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    sync: {
      description: "Record every service the token sees, or the ones named",
      arguments: SyncArgs,
      execute: async (
        args: z.infer<typeof SyncArgs> & ClientArg,
        context: Context,
      ) => {
        const all = await listServices(clientFor(args, context));
        const services = args.services?.length
          ? pickServices(all, args.services)
          : all;
        const dataHandles: Handle[] = [];
        for (const s of services) {
          dataHandles.push(await writeService(context, s));
        }
        context.logger.info("Recorded {count} service(s)", {
          count: dataHandles.length,
        });
        return { dataHandles };
      },
    },

    create: {
      description:
        "Create a service; does nothing when one of that name exists",
      arguments: CreateArgs,
      execute: async (
        args: z.input<typeof CreateArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const type = args.type ?? "vcl";
        const held = (await listServices(client))
          .find((s) => s.name === args.name);
        if (held && held.type !== type) {
          throw new Error(
            `Service ${args.name} exists as ${held.type}, not ${type}`,
          );
        }
        const id = held?.id ?? toService(
          await client.request("POST", "/service", {
            form: { name: args.name, type, comment: args.comment ?? "" },
          }),
          "POST /service",
        ).id;
        context.logger.info("Service {name} {outcome}", {
          name: args.name,
          outcome: held ? "was there already" : "created",
        });
        return await record(client, context, id);
      },
    },

    update: {
      description: "Change the name or the comment of a service",
      arguments: UpdateArgs,
      execute: async (
        args: z.infer<typeof UpdateArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const form: Record<string, string> = {};
        if (args.name !== undefined && args.name !== service.name) {
          form.name = args.name;
        }
        if (args.comment !== undefined && args.comment !== service.comment) {
          form.comment = args.comment;
        }
        const count = Object.keys(form).length;
        if (count > 0) {
          await client.request("PUT", `/service/${seg(service.id)}`, { form });
        }
        context.logger.info("Changed {count} field(s) of {service}", {
          count,
          service: service.name,
        });
        return await record(client, context, service.id);
      },
    },

    delete: {
      description:
        "Delete a service that has no active version, with all its versions",
      arguments: DeleteArgs,
      execute: async (
        args: z.input<typeof DeleteArgs> & ClientArg,
        context: Context,
      ) => {
        requireConfirm(args.confirm ?? false, "Deleting a service");
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const active = activeVersion(service.versions);
        if (active) {
          throw new Error(
            `Version ${active.number} of ${service.name} serves traffic. Deactivate it first.`,
          );
        }
        await client.request("DELETE", `/service/${seg(service.id)}`);
        const handle = await writeService(
          context,
          service,
          new Date().toISOString(),
        );
        context.logger.info("Deleted service {service}", {
          service: service.name,
        });
        return { dataHandles: [handle] };
      },
    },

    activateVersion: {
      description:
        "Send traffic to a version, also an earlier one to roll back; Fastly must find it valid",
      arguments: ActivateArgs,
      execute: async (
        args: z.input<typeof ActivateArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const version = pickVersion(service, args.version);
        const staging = args.environment === "staging";
        const already = staging ? version.staging : version.active;
        if (!already) {
          const { valid, message } = await validateVersion(
            client,
            service.id,
            version.number,
          );
          if (!valid) {
            throw new Error(
              `Fastly finds version ${version.number} of ${service.name} invalid: ${
                message ?? "no explanation"
              }. It was not activated.`,
            );
          }
          if (staging) {
            await client.request(
              "PUT",
              `${versionPath(service.id, version.number)}/activate/staging`,
            );
          } else await activate(client, service.id, version.number);
        }
        context.logger.info(
          "Version {version} of {service} {outcome} in {environment}",
          {
            version: version.number,
            service: service.name,
            outcome: already ? "was active already" : "activated",
            environment: args.environment ?? "production",
          },
        );
        try {
          return await record(client, context, service.id);
        } catch (e) {
          throw new Error(
            `Version ${version.number} of ${service.name} is active, but could not be recorded: ${
              e instanceof Error ? e.message : String(e)
            }`,
          );
        }
      },
    },

    deactivate: {
      description: "Stop a service from serving traffic",
      arguments: DeactivateArgs,
      execute: async (
        args: z.input<typeof DeactivateArgs> & ClientArg,
        context: Context,
      ) => {
        if (!args.confirm) {
          throw new Error(
            "Deactivating stops the service from serving traffic. Pass confirm: true to do it.",
          );
        }
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const staging = args.environment === "staging";
        const version = service.versions
          .find((v) => staging ? v.staging : v.active);
        if (version) {
          const path = `${versionPath(service.id, version.number)}/deactivate`;
          await client.request("PUT", staging ? `${path}/staging` : path);
        }
        context.logger.info("{service} {outcome} in {environment}", {
          service: service.name,
          outcome: version ? "deactivated" : "was not active",
          environment: args.environment ?? "production",
        });
        return await record(client, context, service.id);
      },
    },

    validateVersion: {
      description: "Record whether Fastly finds a version fit to activate",
      arguments: VersionArgs,
      execute: async (
        args: z.infer<typeof VersionArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const { number } = pickVersion(service, args.version);
        const { valid, message } = await validateVersion(
          client,
          service.id,
          number,
        );
        const handle = await context.writeResource(
          "validation",
          `validation-${service.id}`,
          {
            serviceId: service.id,
            serviceName: service.name,
            version: number,
            valid,
            message,
            at: new Date().toISOString(),
          },
        );
        context.logger.info("Version {version} of {service} is {verdict}", {
          version: number,
          service: service.name,
          verdict: valid ? "valid" : "invalid",
        });
        return { dataHandles: [handle] };
      },
    },

    lockVersion: {
      description: "Lock a version so that it cannot be changed any more",
      arguments: VersionArgs,
      execute: async (
        args: z.infer<typeof VersionArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const version = pickVersion(service, args.version);
        if (!version.locked) {
          await client.request(
            "PUT",
            `${versionPath(service.id, version.number)}/lock`,
          );
        }
        context.logger.info("Version {version} of {service} is locked", {
          version: version.number,
          service: service.name,
        });
        return await record(client, context, service.id);
      },
    },

    commentVersion: {
      description: "Set the comment of a version",
      arguments: CommentArgs,
      execute: async (
        args: z.infer<typeof CommentArgs> & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const service = await findService(client, args.service);
        const version = pickVersion(service, args.version);
        await client.request("PUT", versionPath(service.id, version.number), {
          form: { comment: args.comment },
        });
        context.logger.info(
          "Set the comment of version {version} of {service}",
          {
            version: version.number,
            service: service.name,
          },
        );
        return await record(client, context, service.id);
      },
    },
  },
};
