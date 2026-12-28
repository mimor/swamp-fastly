/**
 * The things of Fastly TLS: how each is read, and how it is stored.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { expectShape, type FastlyClient, type Query, seg } from "./client.ts";
import {
  type Document,
  idOf,
  idsOf,
  includedOf,
  listAll,
  readOne,
  ToMany,
  ToOne,
} from "./jsonapi.ts";

const Time = z.string().nullable();
const seen = {
  deletedAt: Time.describe(
    "When a method of this behavior deleted it; null while it exists",
  ),
  syncedAt: z.string().describe("When it was read from Fastly"),
};

/** A DNS record that proves a domain is yours. */
export const ChallengeSchema = z.strictObject({
  type: z.string().describe(
    "managed-dns, managed-http-cname or managed-http-a",
  ),
  recordType: z.string().describe("DNS record type, such as CNAME"),
  recordName: z.string(),
  values: z.array(z.string()),
});

/** A TLS subscription as it is stored. */
export const SubscriptionSchema = z.strictObject({
  id: z.string(),
  state: z.string().describe(
    "pending, processing, issued, renewing or failed",
  ),
  certificateAuthority: z.string().nullable(),
  commonName: z.string().nullable(),
  domains: z.array(z.strictObject({
    domain: z.string(),
    state: z.string().nullable().describe(
      "State of the proof that the domain is yours; null when Fastly gives none",
    ),
    challenges: z.array(ChallengeSchema).describe(
      "Ways to prove it; one is enough, and it must stay for renewals",
    ),
    warnings: z.array(z.strictObject({
      type: z.string().nullable(),
      instructions: z.string().nullable(),
    })),
  })),
  configurationId: z.string().nullable(),
  certificateIds: z.array(z.string()),
  hasActiveOrder: z.boolean().nullable(),
  createdAt: Time,
  updatedAt: Time,
  ...seen,
});

/** A certificate as it is stored. */
export const CertificateSchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  issuedTo: z.string().nullable(),
  issuer: z.string().nullable(),
  domains: z.array(z.string()).nullable().describe(
    "Names on the certificate; null when Fastly did not list them",
  ),
  notBefore: Time,
  notAfter: Time.describe(
    "Expiry, always as YYYY-MM-DDTHH:MM:SS.sssZ so that text order is time order",
  ),
  replace: z.boolean().nullable().describe(
    "Whether Fastly recommends replacing it",
  ),
  serialNumber: z.string().nullable(),
  signatureAlgorithm: z.string().nullable(),
  subscriptionId: z.string().nullable().describe(
    "Subscription that manages it; null for an uploaded certificate",
  ),
  createdAt: Time,
  updatedAt: Time,
  ...seen,
});

/** A private key as it is stored: never the key itself. */
// Metadata only: the value itself is never read or stored.
// swamp-quality-ignore credentials-sensitive-field
export const PrivateKeySchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  keyType: z.string().nullable(),
  keyLength: z.number().nullable(),
  publicKeySha1: z.string().nullable(),
  replace: z.boolean().nullable().describe(
    "Whether Fastly recommends replacing it",
  ),
  needsCertificate: z.boolean().nullable().describe(
    "Whether no certificate matches it yet; null when not looked up",
  ),
  createdAt: Time,
  ...seen,
});

/** An activation, TLS turned on for a domain, as it is stored. */
export const ActivationSchema = z.strictObject({
  id: z.string(),
  domain: z.string().nullable(),
  certificateId: z.string().nullable(),
  configurationId: z.string().nullable(),
  mutualAuthenticationId: z.string().nullable(),
  createdAt: Time,
  ...seen,
});

/** A TLS configuration as it is stored. */
export const ConfigurationSchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  default: z.boolean().nullable(),
  bulk: z.boolean().nullable().describe("Whether it is for Platform TLS"),
  httpProtocols: z.array(z.string()),
  tlsProtocols: z.array(z.string()),
  dnsRecords: z.array(z.strictObject({
    value: z.string().describe("Address or host name to point a domain at"),
    recordType: z.string().nullable(),
    region: z.string().nullable(),
  })),
  stagingIp: z.string().nullable(),
  createdAt: Time,
  updatedAt: Time,
  ...seen,
});

/** A mutual authentication as it is stored. */
export const MutualAuthenticationSchema = z.strictObject({
  id: z.string(),
  name: z.string().nullable(),
  enforced: z.boolean().nullable().describe(
    "Whether a client without a valid certificate is refused",
  ),
  activationIds: z.array(z.string()),
  createdAt: Time,
  updatedAt: Time,
  ...seen,
});

/** A TLS subscription. */
export type Subscription = z.infer<typeof SubscriptionSchema>;
/** A certificate. */
export type Certificate = z.infer<typeof CertificateSchema>;
/** The metadata of a private key. */
export type PrivateKey = z.infer<typeof PrivateKeySchema>;
/** An activation. */
export type Activation = z.infer<typeof ActivationSchema>;
/** A TLS configuration. */
export type Configuration = z.infer<typeof ConfigurationSchema>;
/** A mutual authentication. */
export type MutualAuthentication = z.infer<typeof MutualAuthenticationSchema>;

/** One kind of thing: where it lives and how to read it. */
export type Kind<T> = {
  /** Resource spec it is stored under. */
  spec: string;
  /** What a message calls it. */
  label: string;
  path: string;
  /** JSON:API type. */
  type: string;
  /** Query that makes Fastly send what the record needs. */
  query: Query;
  toRecord: (doc: Document, call: string) => T;
};

const text = z.string().nullish();
const flag = z.boolean().nullish();

/** A time in one form, so that stored times sort as text. */
function time(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

/** When this is being read, on a thing that exists. */
const now = () => ({ deletedAt: null, syncedAt: new Date().toISOString() });

const AuthorizationAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    state: text,
    challenges: z.array(z.object({
      type: z.string(),
      record_type: z.string(),
      record_name: z.string(),
      values: z.array(z.string()).nullish(),
    })).nullish(),
    warnings: z.array(z.object({ type: text, instructions: text })).nullish(),
  }),
  relationships: z.object({ tls_domain: ToOne }).nullish(),
});

const SubscriptionAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    state: z.string(),
    certificate_authority: text,
    has_active_order: flag,
    created_at: text,
    updated_at: text,
  }),
  relationships: z.object({
    tls_authorizations: ToMany,
    tls_certificates: ToMany,
    tls_domains: ToMany,
    common_name: ToOne,
    tls_configuration: ToOne,
  }),
});

const bare = (domain: string) => domain.replace(/^\*\./, "");

/** TLS subscriptions, with the challenges of each domain. */
export const subscriptions: Kind<Subscription> = {
  spec: "subscription",
  label: "TLS subscription",
  path: "/tls/subscriptions",
  type: "tls_subscription",
  // The certificates come along as a managed one may not be in the list of
  // certificates.
  query: { include: "tls_authorizations,tls_certificates" },
  toRecord: ({ data, included }, call) => {
    const s = expectShape(SubscriptionAnswer, data, call);
    const own = new Set(idsOf(s.relationships.tls_authorizations));
    const proofs = includedOf(included, "tls_authorization")
      .map((a) => expectShape(AuthorizationAnswer, a, call))
      .filter((a) => own.has(a.id))
      .map((a) => ({
        domain: idOf(a.relationships?.tls_domain),
        state: a.attributes.state ?? null,
        challenges: (a.attributes.challenges ?? []).map((c) => ({
          type: c.type,
          recordType: c.record_type,
          recordName: c.record_name,
          values: c.values ?? [],
        })),
        warnings: (a.attributes.warnings ?? []).map((w) => ({
          type: w.type ?? null,
          instructions: w.instructions ?? null,
        })),
      }));
    const proofOf = (domain: string) => {
      const exact = proofs.find((p) => p.domain === domain);
      if (exact) return exact;
      // example.com and *.example.com are proven by one DNS record, which
      // Fastly gives for only one of them. HTTP cannot prove the other.
      const record = `_acme-challenge.${bare(domain)}`;
      for (const p of proofs) {
        const challenges = p.challenges.filter((c) => c.recordName === record);
        if (challenges.length > 0) return { ...p, challenges };
      }
      return { state: null, challenges: [], warnings: [] };
    };
    return {
      id: s.id,
      state: s.attributes.state,
      certificateAuthority: s.attributes.certificate_authority ?? null,
      commonName: idOf(s.relationships.common_name),
      domains: idsOf(s.relationships.tls_domains).map((domain) => {
        const { state, challenges, warnings } = proofOf(domain);
        return { domain, state, challenges, warnings };
      }),
      configurationId: idOf(s.relationships.tls_configuration),
      certificateIds: idsOf(s.relationships.tls_certificates),
      hasActiveOrder: s.attributes.has_active_order ?? null,
      createdAt: time(s.attributes.created_at),
      updatedAt: time(s.attributes.updated_at),
      ...now(),
    };
  },
};

const CertificateAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    name: text,
    issued_to: text,
    issuer: text,
    not_before: text,
    not_after: text,
    replace: flag,
    serial_number: text,
    signature_algorithm: text,
    created_at: text,
    updated_at: text,
  }),
  relationships: z.object({ tls_domains: ToMany }).nullish(),
});

/** Certificates. */
export const certificates: Kind<Certificate> = {
  spec: "certificate",
  label: "TLS certificate",
  path: "/tls/certificates",
  type: "tls_certificate",
  query: {},
  toRecord: ({ data }, call) => {
    const { id, attributes: a, relationships } = expectShape(
      CertificateAnswer,
      data,
      call,
    );
    const domains = relationships?.tls_domains;
    return {
      id,
      name: a.name ?? null,
      issuedTo: a.issued_to ?? null,
      issuer: a.issuer ?? null,
      domains: domains?.data ? idsOf(domains) : null,
      notBefore: time(a.not_before),
      notAfter: time(a.not_after),
      replace: a.replace ?? null,
      serialNumber: a.serial_number ?? null,
      signatureAlgorithm: a.signature_algorithm ?? null,
      subscriptionId: null,
      createdAt: time(a.created_at),
      updatedAt: time(a.updated_at),
      ...now(),
    };
  },
};

const PrivateKeyAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    name: text,
    key_type: text,
    key_length: z.number().nullish(),
    public_key_sha1: text,
    replace: flag,
    created_at: text,
  }),
});

/** Private keys. */
export const privateKeys: Kind<PrivateKey> = {
  spec: "privateKey",
  label: "TLS private key",
  path: "/tls/private_keys",
  type: "tls_private_key",
  query: {},
  toRecord: ({ data }, call) => {
    const { id, attributes: a } = expectShape(PrivateKeyAnswer, data, call);
    return {
      id,
      name: a.name ?? null,
      keyType: a.key_type ?? null,
      keyLength: a.key_length ?? null,
      publicKeySha1: a.public_key_sha1 ?? null,
      replace: a.replace ?? null,
      needsCertificate: null,
      createdAt: time(a.created_at),
      ...now(),
    };
  },
};

const ActivationAnswer = z.object({
  id: z.string(),
  attributes: z.object({ created_at: text }).nullish(),
  relationships: z.object({
    tls_domain: ToOne,
    tls_certificate: ToOne,
    tls_configuration: ToOne,
    mutual_authentication: ToOne,
  }),
});

/** Activations. */
export const activations: Kind<Activation> = {
  spec: "activation",
  label: "TLS activation",
  path: "/tls/activations",
  type: "tls_activation",
  query: {},
  toRecord: ({ data }, call) => {
    const { id, attributes, relationships: r } = expectShape(
      ActivationAnswer,
      data,
      call,
    );
    return {
      id,
      domain: idOf(r.tls_domain),
      certificateId: idOf(r.tls_certificate),
      configurationId: idOf(r.tls_configuration),
      mutualAuthenticationId: idOf(r.mutual_authentication),
      createdAt: time(attributes?.created_at),
      ...now(),
    };
  },
};

const ConfigurationAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    name: text,
    default: flag,
    bulk: flag,
    http_protocols: z.array(z.string()).nullish(),
    tls_protocols: z.array(z.string()).nullish(),
    staging_ip: text,
    created_at: text,
    updated_at: text,
  }),
  relationships: z.object({ dns_records: ToMany }).nullish(),
});

const DnsRecordAnswer = z.object({
  id: z.string(),
  attributes: z.object({ record_type: text, region: text }).nullish(),
});

/** TLS configurations, with the DNS records to point domains at. */
export const configurations: Kind<Configuration> = {
  spec: "configuration",
  label: "TLS configuration",
  path: "/tls/configurations",
  type: "tls_configuration",
  query: { include: "dns_records" },
  toRecord: ({ data, included }, call) => {
    const { id, attributes: a, relationships } = expectShape(
      ConfigurationAnswer,
      data,
      call,
    );
    const records = new Map(
      includedOf(included, "dns_record")
        .map((r) => expectShape(DnsRecordAnswer, r, call))
        .map((r) => [r.id, r.attributes]),
    );
    return {
      id,
      name: a.name ?? null,
      default: a.default ?? null,
      bulk: a.bulk ?? null,
      httpProtocols: a.http_protocols ?? [],
      tlsProtocols: a.tls_protocols ?? [],
      dnsRecords: idsOf(relationships?.dns_records).map((value) => ({
        value,
        recordType: records.get(value)?.record_type ?? null,
        region: records.get(value)?.region ?? null,
      })),
      stagingIp: a.staging_ip ?? null,
      createdAt: time(a.created_at),
      updatedAt: time(a.updated_at),
      ...now(),
    };
  },
};

const MutualAuthenticationAnswer = z.object({
  id: z.string(),
  attributes: z.object({
    name: text,
    enforced: flag,
    created_at: text,
    updated_at: text,
  }),
  relationships: z.object({ tls_activations: ToMany }).nullish(),
});

/** Mutual authentications. */
export const mutualAuthentications: Kind<MutualAuthentication> = {
  spec: "mutualAuthentication",
  label: "mutual authentication",
  path: "/tls/mutual_authentications",
  type: "mutual_authentication",
  query: { include: "tls_activations" },
  toRecord: ({ data }, call) => {
    const { id, attributes: a, relationships } = expectShape(
      MutualAuthenticationAnswer,
      data,
      call,
    );
    return {
      id,
      name: a.name ?? null,
      enforced: a.enforced ?? null,
      activationIds: idsOf(relationships?.tls_activations),
      createdAt: time(a.created_at),
      updatedAt: time(a.updated_at),
      ...now(),
    };
  },
};

/** The path of one thing of a kind. */
export function pathOf<T>(kind: Kind<T>, id: string): string {
  return `${kind.path}/${seg(id)}`;
}

/** Everything of a kind, with whatever Fastly sent along. */
export async function listKind<T>(
  client: FastlyClient,
  kind: Kind<T>,
  filter: Query = {},
): Promise<{ records: T[]; included: unknown[] }> {
  const { data, included } = await listAll(client, kind.path, {
    ...kind.query,
    ...filter,
  });
  const call = `GET ${kind.path}`;
  return {
    records: data.map((d) => kind.toRecord({ data: d, included }, call)),
    included,
  };
}

/** One thing of a kind, or null when there is none with this id. */
export async function findKind<T>(
  client: FastlyClient,
  kind: Kind<T>,
  id: string,
): Promise<T | null> {
  const path = pathOf(kind, id);
  const doc = await readOne(client, path, kind.query);
  return doc && kind.toRecord(doc, `GET ${path}`);
}

/** One thing of a kind; an id that does not exist fails. */
export async function getKind<T>(
  client: FastlyClient,
  kind: Kind<T>,
  id: string,
): Promise<T> {
  const thing = await findKind(client, kind, id);
  if (!thing) {
    throw new Error(
      `There is no ${kind.label} with id ${id}. Run sync to record the ones there are.`,
    );
  }
  return thing;
}
