/**
 * `@mimor/fastly/tls`: TLS for the domains a Fastly account serves.
 *
 * Reads and changes TLS subscriptions (certificates Fastly manages), uploaded
 * certificates and private keys, the activations that turn TLS on for a
 * domain, and mutual authentication. Private keys go only to Fastly: what is
 * stored of them is metadata.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  FastlyApiError,
  type FastlyClient,
  FastlyCredentialsSchema,
} from "./_lib/client.ts";
import {
  type ClientArg,
  clientFor,
  type Context,
  type Handle,
  requireConfirm,
} from "./_lib/context.ts";
import {
  type Change,
  includedOf,
  JSON_API,
  ref,
  send,
} from "./_lib/jsonapi.ts";
import {
  hasLineBreaks,
  hasPrivateKey,
  publicKeySha1,
  withoutKey,
} from "./_lib/tls_key.ts";
import { certificateNames, covers } from "./_lib/tls_names.ts";
import {
  type Activation,
  activations,
  ActivationSchema,
  type Certificate,
  certificates,
  CertificateSchema,
  configurations,
  ConfigurationSchema,
  findKind,
  getKind,
  type Kind,
  listKind,
  type MutualAuthentication,
  mutualAuthentications,
  MutualAuthenticationSchema,
  pathOf,
  privateKeys,
  PrivateKeySchema,
  type Subscription,
  subscriptions,
  SubscriptionSchema,
} from "./_lib/tls_records.ts";

const InventorySchema = z.strictObject({
  certificates: z.array(z.strictObject({
    id: z.string(),
    name: z.string().nullable(),
    domains: z.array(z.string()).nullable(),
    notAfter: z.string().nullable(),
  })).describe("Every certificate there is now, the first to expire first"),
  subscriptionIds: z.array(z.string()),
  privateKeyIds: z.array(z.string()),
  activationIds: z.array(z.string()),
  configurationIds: z.array(z.string()),
  mutualAuthenticationIds: z.array(z.string()).nullable().describe(
    "null when Fastly does not let this token read them",
  ),
  syncedAt: z.string(),
});

const AuthoritySchema = z.enum(["certainly", "lets-encrypt", "globalsign"]);

const ConfirmArg = z.object({
  confirm: z.boolean().default(false).describe(
    "Must be true, as this cannot be undone",
  ),
});

const CertBlobArg = z.string().min(1).describe(
  "Certificate in PEM, with its intermediates; never the private key",
);

/** Store one thing under its spec and id. */
function record<T extends { id: string }>(
  context: Context,
  kind: Kind<T>,
  thing: T,
): Promise<Handle> {
  return context.writeResource(kind.spec, `${kind.spec}-${thing.id}`, thing);
}

/**
 * Delete one thing, and mark its record so queries can leave it out. One that
 * is gone already is no error, and gets no record when nothing is known of it.
 * `check` may refuse the delete by throwing.
 */
async function remove<T extends { id: string }>(
  args: { id: string; confirm: boolean } & ClientArg,
  context: Context,
  kind: Kind<T>,
  options: { force?: boolean; check?: (thing: T) => void } = {},
): Promise<{ dataHandles: Handle[] }> {
  requireConfirm(args.confirm, `Deleting ${kind.label} ${args.id}`);
  const client = clientFor(args, context);
  const props = { kind: kind.label, id: args.id };
  const thing = await findKind(client, kind, args.id);
  if (!thing) {
    context.logger.info("There is no {kind} {id}: it is gone already", props);
    return { dataHandles: [] };
  }
  options.check?.(thing);
  let gone = false;
  try {
    await client.request("DELETE", pathOf(kind, args.id), {
      query: { force: options.force ? true : undefined },
      headers: { "Accept": JSON_API },
    });
  } catch (e) {
    if (!(e instanceof FastlyApiError && e.status === 404)) throw e;
    gone = true;
  }
  const handle = await record(context, kind, {
    ...thing,
    deletedAt: new Date().toISOString(),
  });
  context.logger.info(
    gone ? "The {kind} {id} was gone already" : "Deleted {kind} {id}",
    props,
  );
  return { dataHandles: [handle] };
}

/** Create or change one thing and return its record. */
async function change<T>(
  client: FastlyClient,
  kind: Kind<T>,
  body: Omit<Change, "type">,
  force?: boolean,
): Promise<T> {
  const method = body.id === undefined ? "POST" : "PATCH";
  const path = body.id === undefined ? kind.path : pathOf(kind, body.id);
  const doc = await send(client, method, path, { type: kind.type, ...body }, {
    force: force ? true : undefined,
  });
  return kind.toRecord(doc, `${method} ${path}`);
}

/** Domain names in one form: lower case, each once, sorted. */
function domainSet(domains: readonly string[]): string[] {
  return [...new Set(domains.map((d) => d.trim().toLowerCase()))].sort();
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * The relationship that names a subscription's domains. Fastly's own client
 * sends it as `tls_domain`, though the answers call it `tls_domains`.
 */
const domainsRef = (domains: string[]) => ({
  tls_domain: { data: domains.map((id) => ({ type: "tls_domain", id })) },
});

function requireCommonName(commonName: string, domains: string[]): void {
  if (!domains.includes(commonName)) {
    throw new Error(
      `The common name ${commonName} must be one of the domains: ${
        domains.join(", ")
      }`,
    );
  }
}

/** Refuse a certificate that comes with its private key, before it is sent. */
function refusePrivateKey(pem: string, argument: string): void {
  if (hasPrivateKey(pem)) {
    throw new Error(
      `${argument} holds a private key. Pass only certificates, and the key to uploadPrivateKey.`,
    );
  }
}

/** The mutual authentications, or null when the account does not have them. */
async function listMutualAuthentications(
  client: FastlyClient,
  context: Context,
): Promise<MutualAuthentication[] | null> {
  try {
    return (await listKind(client, mutualAuthentications)).records;
  } catch (e) {
    // It is a separate product, and lacking it must not hide the rest.
    if (e instanceof FastlyApiError && [403, 404].includes(e.status)) {
      context.logger.warning(
        "Fastly does not let this token read mutual authentications ({status}); they are left out",
        { status: e.status },
      );
      return null;
    }
    throw e;
  }
}

/**
 * Fill in the mutual authentication of activations that Fastly answered
 * without one, from the activations each mutual authentication names.
 */
function fillMutualAuthentication(
  things: Activation[],
  mutual: MutualAuthentication[],
): void {
  for (const a of things) {
    a.mutualAuthenticationId ??= mutual.find((m) =>
      m.activationIds.includes(a.id)
    )?.id ?? null;
  }
}

/** Behavior type for TLS on a Fastly account. */
export const behavior = {
  type: "@mimor/fastly/tls",
  version: "2026.12.28.1",
  globalArguments: FastlyCredentialsSchema,
  resources: {
    subscription: {
      description:
        "A TLS subscription and the DNS records that prove its domains (subscription-<id>)",
      schema: SubscriptionSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    certificate: {
      description:
        "A certificate, managed or uploaded, with its expiry in notAfter (certificate-<id>)",
      schema: CertificateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    privateKey: {
      description:
        "The metadata of a private key, never the key (privateKey-<id>)",
      schema: PrivateKeySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    activation: {
      description: "TLS turned on for a domain (activation-<id>)",
      schema: ActivationSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    configuration: {
      description:
        "A TLS configuration: protocols, and the DNS records to use (configuration-<id>)",
      schema: ConfigurationSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    mutualAuthentication: {
      description:
        "A set of client certificate authorities (mutualAuthentication-<id>)",
      schema: MutualAuthenticationSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    inventory: {
      description:
        "What the last sync found, certificates by expiry (inventory-account)",
      schema: InventorySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    sync: {
      description:
        "Record every TLS subscription, certificate, private key (metadata only), activation, configuration and mutual authentication",
      arguments: z.object({}),
      execute: async (args: ClientArg, context: Context) => {
        const client = clientFor(args, context);
        const [subs, certs, keys, unmatched, acts, configs, mutual] =
          await Promise.all([
            listKind(client, subscriptions),
            listKind(client, certificates),
            listKind(client, privateKeys),
            listKind(client, privateKeys, { "filter[in_use]": "false" }),
            listKind(client, activations),
            listKind(client, configurations),
            listMutualAuthentications(client, context),
          ]);

        const byId = new Map<string, Certificate>();
        for (const data of includedOf(subs.included, certificates.type)) {
          const cert = certificates.toRecord(
            { data, included: [] },
            `GET ${subscriptions.path}`,
          );
          byId.set(cert.id, cert);
        }
        for (const cert of certs.records) byId.set(cert.id, cert);
        for (const s of subs.records) {
          for (const id of s.certificateIds) {
            const cert = byId.get(id);
            if (cert) cert.subscriptionId = s.id;
          }
        }
        // A certificate without an expiry sorts last.
        const expiry = (c: Certificate) => c.notAfter ?? "~";
        const allCerts = [...byId.values()].sort((a, b) =>
          expiry(a) < expiry(b) ? -1 : expiry(a) > expiry(b) ? 1 : 0
        );

        const noCertificate = new Set(unmatched.records.map((k) => k.id));
        for (const k of keys.records) {
          k.needsCertificate = noCertificate.has(k.id);
        }
        fillMutualAuthentication(acts.records, mutual ?? []);

        const dataHandles: Handle[] = [];
        const recordAll = async <T extends { id: string }>(
          kind: Kind<T>,
          things: T[],
        ) => {
          for (const t of things) {
            dataHandles.push(await record(context, kind, t));
          }
          return things.map((t) => t.id);
        };
        const subscriptionIds = await recordAll(subscriptions, subs.records);
        await recordAll(certificates, allCerts);
        const privateKeyIds = await recordAll(privateKeys, keys.records);
        const activationIds = await recordAll(activations, acts.records);
        const configurationIds = await recordAll(
          configurations,
          configs.records,
        );
        const mutualAuthenticationIds = mutual &&
          await recordAll(mutualAuthentications, mutual);
        dataHandles.push(
          await context.writeResource("inventory", "inventory-account", {
            certificates: allCerts.map(({ id, name, domains, notAfter }) => ({
              id,
              name,
              domains,
              notAfter,
            })),
            subscriptionIds,
            privateKeyIds,
            activationIds,
            configurationIds,
            mutualAuthenticationIds,
            syncedAt: new Date().toISOString(),
          }),
        );
        context.logger.info(
          "Recorded {subscriptions} subscription(s), {certificates} certificate(s), {keys} key(s) and {activations} activation(s); the first expiry is {expiry}",
          {
            subscriptions: subscriptionIds.length,
            certificates: allCerts.length,
            keys: privateKeyIds.length,
            activations: activationIds.length,
            expiry: allCerts[0]?.notAfter ?? "none",
          },
        );
        return { dataHandles };
      },
    },

    createSubscription: {
      description:
        "Ask for a certificate that Fastly manages; does nothing when a subscription for exactly these domains exists",
      arguments: z.object({
        domains: z.array(z.string().min(1)).min(1).describe(
          "Domains, each already on an active service, such as www.example.com",
        ),
        commonName: z.string().min(1).optional().describe(
          "One of the domains; Fastly takes the first when omitted",
        ),
        certificateAuthority: AuthoritySchema.optional().describe(
          "Who issues the certificate; omit for Fastly's default",
        ),
        configuration: z.string().min(1).optional().describe(
          "TLS configuration id; omit for the default one",
        ),
      }),
      execute: async (
        args: {
          domains: string[];
          commonName?: string;
          certificateAuthority?: z.infer<typeof AuthoritySchema>;
          configuration?: string;
        } & ClientArg,
        context: Context,
      ) => {
        const domains = domainSet(args.domains);
        const commonName = args.commonName?.trim().toLowerCase();
        if (commonName) requireCommonName(commonName, domains);
        const client = clientFor(args, context);
        const { records } = await listKind(client, subscriptions);
        const existing = records.find((s) =>
          sameList(domainSet(s.domains.map((d) => d.domain)), domains)
        );
        if (existing) {
          const handle = await record(context, subscriptions, existing);
          const { certificateAuthority: authority, configuration } = args;
          if (
            (authority && authority !== existing.certificateAuthority) ||
            (configuration && configuration !== existing.configurationId) ||
            (commonName && commonName !== existing.commonName)
          ) {
            context.logger.warning(
              "Subscription {id} has other settings than asked for; change it with updateSubscription",
              { id: existing.id },
            );
          }
          context.logger.info(
            "Subscription {id} for these domains exists and is {state}",
            { id: existing.id, state: existing.state },
          );
          return { dataHandles: [handle] };
        }
        // Without a common name Fastly takes the first domain, so the order
        // the caller gave is kept.
        const inOrder = [
          ...new Set(args.domains.map((d) => d.trim().toLowerCase())),
        ];
        const created = await change(client, subscriptions, {
          attributes: { certificate_authority: args.certificateAuthority },
          relationships: {
            ...domainsRef(inOrder),
            ...(commonName
              ? { common_name: ref("tls_domain", commonName) }
              : {}),
            ...(args.configuration
              ? {
                tls_configuration: ref("tls_configuration", args.configuration),
              }
              : {}),
          },
        });
        const handle = await record(context, subscriptions, created);
        context.logger.info(
          "Created subscription {id} for {count} domain(s); it is {state}",
          { id: created.id, count: domains.length, state: created.state },
        );
        return { dataHandles: [handle] };
      },
    },

    updateSubscription: {
      description:
        "Add domains to a subscription, or change its common name, authority or configuration; sends nothing when nothing differs",
      arguments: z.object({
        id: z.string().min(1).describe("Subscription id"),
        domains: z.array(z.string().min(1)).min(1).optional().describe(
          "Domains it must have; others it has are kept unless removeOthers is true",
        ),
        removeOthers: z.boolean().default(false).describe(
          "Also drop the domains that are not named, which ends TLS for them",
        ),
        commonName: z.string().min(1).optional().describe(
          "One of the subscription's domains",
        ),
        certificateAuthority: AuthoritySchema.optional(),
        configuration: z.string().min(1).optional().describe(
          "TLS configuration id",
        ),
        force: z.boolean().default(false).describe(
          "Change it even while domains are active. This can break TLS for live traffic",
        ),
        dryRun: z.boolean().default(false).describe(
          "Log what would change, and change nothing",
        ),
      }),
      execute: async (
        args: {
          id: string;
          domains?: string[];
          removeOthers?: boolean;
          commonName?: string;
          certificateAuthority?: z.infer<typeof AuthoritySchema>;
          configuration?: string;
          force?: boolean;
          dryRun?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        if (args.removeOthers && !args.domains) {
          throw new Error("removeOthers needs domains: the ones to keep");
        }
        const client = clientFor(args, context);
        const current = await getKind(client, subscriptions, args.id);
        const has = domainSet(current.domains.map((d) => d.domain));
        const named = domainSet(args.domains ?? []);
        const domains = args.removeOthers
          ? named
          : domainSet([...has, ...named]);
        const commonName = args.commonName?.trim().toLowerCase() ??
          current.commonName;
        if (commonName) requireCommonName(commonName, domains);

        const added = domains.filter((d) => !has.includes(d));
        const removed = has.filter((d) => !domains.includes(d));
        const relationships: Record<string, unknown> = {};
        const attributes: Record<string, unknown> = {};
        const changes: string[] = [];
        if (added.length + removed.length > 0) {
          Object.assign(relationships, domainsRef(domains));
          changes.push("domains");
        }
        if (commonName && commonName !== current.commonName) {
          relationships.common_name = ref("tls_domain", commonName);
          changes.push("commonName");
        }
        if (
          args.configuration && args.configuration !== current.configurationId
        ) {
          relationships.tls_configuration = ref(
            "tls_configuration",
            args.configuration,
          );
          changes.push("configuration");
        }
        if (
          args.certificateAuthority &&
          args.certificateAuthority !== current.certificateAuthority
        ) {
          attributes.certificate_authority = args.certificateAuthority;
          changes.push("certificateAuthority");
        }

        if (args.dryRun) {
          context.logger.info(
            "Would change {changes} of subscription {id}: add {added}, remove {removed}",
            { id: args.id, changes, added, removed },
          );
          return { dataHandles: [] };
        }
        let updated: Subscription = current;
        if (changes.length > 0) {
          updated = await change(client, subscriptions, {
            id: args.id,
            ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
            ...(Object.keys(relationships).length > 0 ? { relationships } : {}),
          }, args.force);
        }
        const handle = await record(context, subscriptions, updated);
        context.logger.info(
          "Changed {changes} of subscription {id}: added {added}, removed {removed}",
          { id: args.id, changes, added, removed },
        );
        return { dataHandles: [handle] };
      },
    },

    retrySubscription: {
      description:
        "Try again to issue the certificate of a failed subscription (renewals need no call: Fastly makes them itself)",
      arguments: z.object({
        id: z.string().min(1).describe("Subscription id"),
      }),
      execute: async (args: { id: string } & ClientArg, context: Context) => {
        const client = clientFor(args, context);
        const current = await getKind(client, subscriptions, args.id);
        if (current.state !== "failed") {
          throw new Error(
            `Subscription ${args.id} is ${current.state}. Only a failed one can be retried; Fastly keeps trying the others itself.`,
          );
        }
        const updated = await change(client, subscriptions, {
          id: args.id,
          attributes: { state: "retry" },
        });
        const handle = await record(context, subscriptions, updated);
        context.logger.info("Retried subscription {id}; it is {state}", {
          id: args.id,
          state: updated.state,
        });
        return { dataHandles: [handle] };
      },
    },

    deleteSubscription: {
      description: "Delete a subscription and the certificate it manages",
      arguments: ConfirmArg.extend({
        id: z.string().min(1).describe("Subscription id"),
        force: z.boolean().default(false).describe(
          "Delete it even while domains are active. This ends TLS for them",
        ),
      }),
      execute: (
        args: { id: string; confirm: boolean; force?: boolean } & ClientArg,
        context: Context,
      ) => remove(args, context, subscriptions, { force: args.force }),
    },

    uploadPrivateKey: {
      description:
        "Upload a private key, before the certificate that goes with it; does nothing when Fastly has the key",
      arguments: z.object({
        name: z.string().min(1).describe("Name to show for the key"),
        key: z.string().min(1).meta({ sensitive: true }).describe(
          "Private key in PEM, e.g. ${{ vault.get(default, tls-key) }}",
        ),
      }),
      execute: async (
        args: { name: string; key: string } & ClientArg,
        context: Context,
      ) => {
        if (!hasPrivateKey(args.key)) {
          throw new Error("key is not a private key in PEM");
        }
        if (!hasLineBreaks(args.key)) {
          throw new Error(
            "key has no real line breaks. Store the PEM file as it is, not as one line with \\n in it",
          );
        }
        const client = clientFor(args, context);
        // Fastly never gives a key back, but shows the hash of its public key.
        const sha1 = publicKeySha1(args.key);
        if (sha1) {
          const { records } = await listKind(client, privateKeys);
          const existing = records.find((k) =>
            k.publicKeySha1?.toLowerCase() === sha1
          );
          if (existing) {
            const handle = await record(context, privateKeys, existing);
            context.logger.info("Fastly has this private key as {id}", {
              id: existing.id,
            });
            return { dataHandles: [handle] };
          }
        }
        const created = await withoutKey(
          args.key,
          () =>
            change(client, privateKeys, {
              attributes: { key: args.key, name: args.name },
            }),
        );
        const handle = await record(context, privateKeys, {
          ...created,
          needsCertificate: true,
        });
        context.logger.info("Uploaded private key {id}", { id: created.id });
        return { dataHandles: [handle] };
      },
    },

    deletePrivateKey: {
      description: "Delete a private key that no certificate uses",
      arguments: ConfirmArg.extend({
        id: z.string().min(1).describe("Private key id"),
      }),
      execute: (
        args: { id: string; confirm: boolean } & ClientArg,
        context: Context,
      ) => remove(args, context, privateKeys),
    },

    uploadCertificate: {
      description:
        "Upload a certificate, after its private key; turn it on for a domain with activate",
      arguments: z.object({
        name: z.string().min(1).optional().describe(
          "Name to show; Fastly takes the common name when omitted",
        ),
        certBlob: CertBlobArg,
      }),
      execute: async (
        args: { name?: string; certBlob: string } & ClientArg,
        context: Context,
      ) => {
        refusePrivateKey(args.certBlob, "certBlob");
        const client = clientFor(args, context);
        const created = await change(client, certificates, {
          attributes: { cert_blob: args.certBlob, name: args.name },
        });
        const handle = await record(context, certificates, created);
        context.logger.info(
          "Uploaded certificate {id}, which expires at {notAfter}",
          { id: created.id, notAfter: created.notAfter },
        );
        return { dataHandles: [handle] };
      },
    },

    replaceCertificate: {
      description:
        "Replace an uploaded certificate with a reissued one, wherever it is active",
      arguments: z.object({
        id: z.string().min(1).describe("Certificate id"),
        certBlob: CertBlobArg,
        name: z.string().min(1).optional().describe(
          "New name; omit to keep the one it has",
        ),
        allowLosingDomains: z.boolean().default(false).describe(
          "Replace it even when the new one does not cover every domain, which can end TLS for those",
        ),
      }),
      execute: async (
        args: {
          id: string;
          certBlob: string;
          name?: string;
          allowLosingDomains?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        refusePrivateKey(args.certBlob, "certBlob");
        const client = clientFor(args, context);
        const before = await getKind(client, certificates, args.id);
        if (!args.allowLosingDomains) {
          const covered = certificateNames(args.certBlob);
          if (!covered || !before.domains) {
            throw new Error(
              `The names on the ${
                covered ? "present" : "new"
              } certificate cannot be read, so domains may be lost. Pass allowLosingDomains: true to replace it all the same.`,
            );
          }
          const lost = before.domains.filter((d) => !covers(covered, d));
          if (lost.length > 0) {
            throw new Error(
              `The new certificate does not cover ${
                lost.join(", ")
              }. Pass allowLosingDomains: true to replace it all the same.`,
            );
          }
        }
        const updated = await change(client, certificates, {
          id: args.id,
          attributes: { cert_blob: args.certBlob, name: args.name },
        });
        const handle = await record(context, certificates, updated);
        // Fastly may turn TLS off for a name that is no longer listed, even
        // when a wildcard covers it, so that is always said.
        const names = updated.domains;
        const lost = names
          ? (before.domains ?? []).filter((d) => !names.includes(d))
          : [];
        if (lost.length > 0) {
          context.logger.warning(
            "Certificate {id} no longer lists {lost}; check that TLS still works there",
            { id: updated.id, lost },
          );
        }
        context.logger.info(
          "Replaced certificate {id}; it now expires at {notAfter}",
          { id: updated.id, notAfter: updated.notAfter },
        );
        return { dataHandles: [handle] };
      },
    },

    deleteCertificate: {
      description: "Delete an uploaded certificate that is not active",
      arguments: ConfirmArg.extend({
        id: z.string().min(1).describe("Certificate id"),
      }),
      execute: (
        args: { id: string; confirm: boolean } & ClientArg,
        context: Context,
      ) => remove(args, context, certificates),
    },

    activate: {
      description:
        "Turn TLS on for a domain with an uploaded certificate, or switch an active domain to it; sends nothing when it is so already",
      arguments: z.object({
        certificate: z.string().min(1).describe("Certificate id"),
        domain: z.string().min(1).describe(
          "Domain on the certificate and on an active service",
        ),
        configuration: z.string().min(1).optional().describe(
          "TLS configuration id; omit for the one the domain is on, or the default one for a new domain",
        ),
        mutualAuthentication: z.string().min(1).optional().describe(
          "Mutual authentication id; omit to leave it as it is",
        ),
      }),
      execute: async (
        args: {
          certificate: string;
          domain: string;
          configuration?: string;
          mutualAuthentication?: string;
        } & ClientArg,
        context: Context,
      ) => {
        const client = clientFor(args, context);
        const domain = args.domain.trim().toLowerCase();
        const wanted = args.mutualAuthentication;
        // Read first: a new domain goes live before Fastly takes this id, so
        // a wrong one would leave it open to every client.
        const mutual = wanted
          ? await getKind(client, mutualAuthentications, wanted)
          : null;
        const found = (await listKind(client, activations, {
          "filter[tls_domain.id]": domain,
        })).records.filter((a) =>
          a.domain?.toLowerCase() === domain &&
          (!args.configuration || a.configurationId === args.configuration)
        );
        if (found.length > 1) {
          throw new Error(
            `${domain} is active on more than one TLS configuration. Pass configuration, one of: ${
              found.map((a) => a.configurationId).join(", ")
            }`,
          );
        }

        if (found[0] && !found[0].mutualAuthenticationId) {
          fillMutualAuthentication(
            found,
            mutual?.activationIds.includes(found[0].id)
              ? [mutual]
              : await listMutualAuthentications(client, context) ?? [],
          );
        }

        let activation: Activation | undefined = found[0];
        let changed = false;
        if (!activation) {
          activation = await change(client, activations, {
            relationships: {
              tls_certificate: ref("tls_certificate", args.certificate),
              tls_domain: ref("tls_domain", domain),
              ...(args.configuration
                ? {
                  tls_configuration: ref(
                    "tls_configuration",
                    args.configuration,
                  ),
                }
                : {}),
            },
          });
          changed = true;
        }
        if (
          activation.certificateId !== args.certificate ||
          (wanted && activation.mutualAuthenticationId !== wanted)
        ) {
          // Fastly takes mutual authentication only on an activation that
          // exists, so a new one needs this second call.
          try {
            const updated = await change(client, activations, {
              id: activation.id,
              relationships: {
                tls_certificate: ref("tls_certificate", args.certificate),
                ...(wanted
                  ? {
                    mutual_authentication: ref("mutual_authentication", wanted),
                  }
                  : {}),
              },
            });
            // The answer may leave out the mutual authentication.
            updated.mutualAuthenticationId ??= wanted ??
              activation.mutualAuthenticationId;
            activation = updated;
          } catch (e) {
            if (!changed) throw e;
            await record(context, activations, activation);
            if (!wanted) throw e;
            throw new Error(
              `${domain} is live WITHOUT mutual authentication, as activation ${activation.id}: no client certificate is asked for. Run activate again, or deactivate it. The cause: ${
                e instanceof Error ? e.message : e
              }`,
            );
          }
          changed = true;
        }
        const handle = await record(context, activations, activation);
        context.logger.info(
          changed
            ? "Activated certificate {certificate} for {domain} as {id}"
            : "Certificate {certificate} is active for {domain} already, as {id}",
          { certificate: args.certificate, domain, id: activation.id },
        );
        return { dataHandles: [handle] };
      },
    },

    deactivate: {
      description: "Turn TLS off for the domain of an activation",
      arguments: ConfirmArg.extend({
        id: z.string().min(1).describe("Activation id"),
      }),
      execute: (
        args: { id: string; confirm: boolean } & ClientArg,
        context: Context,
      ) => remove(args, context, activations),
    },

    createMutualAuthentication: {
      description:
        "Add the certificate authorities whose client certificates are accepted; put it on a domain with activate",
      arguments: z.object({
        name: z.string().min(1).describe("Name, not used by another one"),
        certBundle: z.string().min(1).describe(
          "Certificates of the authorities in PEM, one after the other",
        ),
        enforced: z.boolean().default(true).describe(
          "true to refuse clients without a valid certificate, false to let them in",
        ),
      }),
      execute: async (
        args:
          & { name: string; certBundle: string; enforced?: boolean }
          & ClientArg,
        context: Context,
      ) => {
        refusePrivateKey(args.certBundle, "certBundle");
        const client = clientFor(args, context);
        const { records } = await listKind(client, mutualAuthentications);
        const existing = records.find((m) => m.name === args.name);
        if (existing) {
          // Fastly does not show the bundle, so it cannot be compared.
          throw new Error(
            `There is a mutual authentication ${args.name} already, with id ${existing.id}. Change it with updateMutualAuthentication.`,
          );
        }
        const created = await change(client, mutualAuthentications, {
          attributes: {
            name: args.name,
            cert_bundle: args.certBundle,
            enforced: args.enforced ?? true,
          },
        });
        const handle = await record(context, mutualAuthentications, created);
        context.logger.info("Created mutual authentication {id}", {
          id: created.id,
        });
        return { dataHandles: [handle] };
      },
    },

    updateMutualAuthentication: {
      description:
        "Change the name, the certificates or the enforcement of a mutual authentication; what is omitted stays",
      arguments: z.object({
        id: z.string().min(1).describe("Mutual authentication id"),
        name: z.string().min(1).optional(),
        certBundle: z.string().min(1).optional().describe(
          "Certificates in PEM that replace all it has",
        ),
        enforced: z.boolean().optional().describe(
          "true to refuse clients without a valid certificate",
        ),
      }),
      execute: async (
        args: {
          id: string;
          name?: string;
          certBundle?: string;
          enforced?: boolean;
        } & ClientArg,
        context: Context,
      ) => {
        if (args.certBundle) refusePrivateKey(args.certBundle, "certBundle");
        const client = clientFor(args, context);
        const current = await getKind(client, mutualAuthentications, args.id);
        const attributes: Record<string, unknown> = {};
        if (args.name !== undefined && args.name !== current.name) {
          attributes.name = args.name;
        }
        if (
          args.enforced !== undefined && args.enforced !== current.enforced
        ) {
          attributes.enforced = args.enforced;
        }
        if (args.certBundle) attributes.cert_bundle = args.certBundle;
        const changes = Object.keys(attributes);
        let updated = current;
        if (changes.length > 0) {
          updated = await change(client, mutualAuthentications, {
            id: args.id,
            attributes,
          });
          // A change is answered without the activations, which it leaves.
          if (updated.activationIds.length === 0) {
            updated.activationIds = current.activationIds;
          }
        }
        const handle = await record(context, mutualAuthentications, updated);
        context.logger.info("Changed {changes} of mutual authentication {id}", {
          id: args.id,
          changes,
        });
        return { dataHandles: [handle] };
      },
    },

    deleteMutualAuthentication: {
      description:
        "Delete a mutual authentication; refused while an activation uses it, unless forced",
      arguments: ConfirmArg.extend({
        id: z.string().min(1).describe("Mutual authentication id"),
        force: z.boolean().default(false).describe(
          "Delete it even while activations use it, which can stop their checks of client certificates",
        ),
      }),
      execute: (
        args: { id: string; confirm: boolean; force?: boolean } & ClientArg,
        context: Context,
      ) =>
        // Fastly has no force here, so it is not passed on.
        remove(args, context, mutualAuthentications, {
          check: ({ activationIds }) => {
            if (activationIds.length > 0 && !args.force) {
              throw new Error(
                `Mutual authentication ${args.id} is used by activation(s) ${
                  activationIds.join(", ")
                }. Pass force: true to delete it all the same.`,
              );
            }
          },
        }),
    },
  },
};
