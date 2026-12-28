import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { generateKeyPairSync } from "node:crypto";
import {
  type Call,
  type FakeFastly,
  fakeFastly,
  json,
} from "./_lib/fake_fastly.ts";
import { publicKeySha1, withoutKey } from "./_lib/tls_key.ts";
import { behavior } from "./tls.ts";

// Certificates made for these tests; their keys were thrown away.
const CERT = `-----BEGIN CERTIFICATE-----
MIIBgDCCASegAwIBAgIUWT5Oum8PjuDGfDvdsJH/r143D2kwCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPd3d3LmV4YW1wbGUuY29tMB4XDTI2MTIyODEwMjQ0OFoXDTM2
MTIyNTEwMjQ0OFowGjEYMBYGA1UEAwwPd3d3LmV4YW1wbGUuY29tMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEm88pMHc6/YZGhjZnJwRU9paA35nXcmUjHAe1VSvV
7oJmwcslkDfoiLZPKD7eMQMA2OxScdgiv+4J+F6ECFmweqNLMEkwHQYDVR0OBBYE
FB9T6+NJz+wU/EjbZbNfENadaBy+MBoGA1UdEQQTMBGCD3d3dy5leGFtcGxlLmNv
bTAMBgNVHRMBAf8EAjAAMAoGCCqGSM49BAMCA0cAMEQCIDZ5arKuUKKe104d9tVe
qTgwcw4GZaeaF1tEZmV6kEl4AiAmtm5qUAz2EVEtj6E4BZyE3xmzogNWKtmJAOnO
hg+dkw==
-----END CERTIFICATE-----
`; // www.example.com
const WILDCARD = `-----BEGIN CERTIFICATE-----
MIIBZzCCAQ+gAwIBAgIUQYms+onSIn2bndj66tZo+u63lqIwCgYIKoZIzj0EAwIw
DzENMAsGA1UEAwwEd2lsZDAeFw0yNjEyMjgxMDI0NDhaFw0zNjEyMjUxMDI0NDha
MA8xDTALBgNVBAMMBHdpbGQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ4ziJ/
8IeWscoZomoYgIcZFWkrrF2GcakwUaFoMpCagHsVerwF+86x/054Rym85AbURqrC
XXJDXq6GLIfZJ68Zo0kwRzAdBgNVHQ4EFgQUNudEdKQ/uGzNX0lpbWH4HbHcrJ4w
GAYDVR0RBBEwD4INKi5leGFtcGxlLmNvbTAMBgNVHRMBAf8EAjAAMAoGCCqGSM49
BAMCA0YAMEMCH3Ne0WBo89V55k8Beuxyy198jJXVk1SDOjWDiWQsMncCIAYoxqIu
eBLa2GguFqhOCL0YJNihgn7JcLY4TT2HqEi0
-----END CERTIFICATE-----
`; // *.example.com
const OTHER = `-----BEGIN CERTIFICATE-----
MIIBdDCCARugAwIBAgIUFgF216s0AYRbSMVkMPY/wkwjbicwCgYIKoZIzj0EAwIw
EDEOMAwGA1UEAwwFb3RoZXIwHhcNMjYxMjI4MTAyNDQ4WhcNMzYxMjI1MTAyNDQ4
WjAQMQ4wDAYDVQQDDAVvdGhlcjBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABEci
L0tp3x13aNq5TioQ1Mr5bxroEbldiW7911ErjrGPRMRkxUNsVO7JOp1+Tc6UKvcL
xLSdxEsDWnaAIuDq/mSjUzBRMB0GA1UdDgQWBBSQsY/aYKrnnW86djGPaM7chZqE
SzAiBgNVHREEGzAZghFvdGhlci5leGFtcGxlLmNvbYcEwAACATAMBgNVHRMBAf8E
AjAAMAoGCCqGSM49BAMCA0cAMEQCIB0sgOLgkgwFXJ6N9f34lcphT904P3ELtJZH
o0DBsC98AiAbu+iKI9YzA0hqUZW1NOCXRvyMK7s3zOcsRGz9Mio6Qg==
-----END CERTIFICATE-----
`; // other.example.com
const AUTHORITY = `-----BEGIN CERTIFICATE-----
MIIBXjCCAQSgAwIBAgIUIJ44zpQmw66c1cQKFwTmUfguFlwwCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKRXhhbXBsZSBDQTAeFw0yNjEyMjgxMDI0NDhaFw0zNjEyMjUx
MDI0NDhaMBUxEzARBgNVBAMMCkV4YW1wbGUgQ0EwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQ3cD5hzgXnU9FUIiNE3j4F592jMNJiSTPa91Y5LF25pV+oxlTGSXPD
Nx3hHi+TjTzttGfWA4fugKuLwZARJZW9ozIwMDAdBgNVHQ4EFgQUMV7XAtOGkiKM
OlsVgABoxKVJ2vIwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiAX
PeVLw+iHeRRfAcTJGW9bAOvUVVMb1HzbQt0RcLhTmQIhAJn1CEjLsFaHp2Skgiso
HAbq22ye+VVNGI+43+zunUrL
-----END CERTIFICATE-----
`; // a CA, which has no names
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = rsa.privateKey.export({ type: "pkcs8", format: "pem" }) as string;

// deno-lint-ignore no-explicit-any
type Item = any;

const one = (type: string, id: string | null) => ({
  data: id === null ? null : { type, id },
});
const many = (type: string, ids: string[]) => ({
  data: ids.map((id) => ({ type, id })),
});

const subscription = (
  id: string,
  domains: string[],
  state = "pending",
  certs: string[] = [],
): Item => ({
  id,
  type: "tls_subscription",
  attributes: {
    certificate_authority: "certainly",
    state,
    has_active_order: state === "pending",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  relationships: {
    tls_authorizations: many("tls_authorization", domains.map((d) => `a-${d}`)),
    tls_certificates: many("tls_certificate", certs),
    tls_domains: many("tls_domain", domains),
    common_name: one("tls_domain", domains[0]),
    tls_configuration: one("tls_configuration", "conf1"),
  },
});

const authorization = (domain: string): Item => ({
  id: `a-${domain}`,
  type: "tls_authorization",
  attributes: {
    state: "pending",
    challenges: [{
      type: "managed-dns",
      record_type: "CNAME",
      record_name: `_acme-challenge.${domain}`,
      values: ["abc.validations.example.net"],
    }, {
      type: "managed-http-a",
      record_type: "A",
      record_name: domain,
      values: ["192.0.2.1", "192.0.2.2"],
    }],
    warnings: null,
  },
  relationships: { tls_domain: one("tls_domain", domain) },
});

const certificate = (
  id: string,
  notAfter: string,
  domains = ["www.example.com"],
): Item => ({
  id,
  type: "tls_certificate",
  attributes: {
    name: `cert ${id}`,
    issued_to: domains[0],
    issuer: "Example CA",
    not_before: "2026-01-01T00:00:00.000Z",
    not_after: notAfter,
    replace: false,
    serial_number: "131",
    signature_algorithm: "SHA256-RSA",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  relationships: { tls_domains: many("tls_domain", domains) },
});

const privateKey = (id: string, sha1: string): Item => ({
  id,
  type: "tls_private_key",
  attributes: {
    name: `key ${id}`,
    key_type: "RSA",
    key_length: 2048,
    public_key_sha1: sha1,
    replace: false,
    created_at: null,
  },
});

const activation = (
  id: string,
  domain: string,
  cert: string,
  conf = "conf1",
): Item => ({
  id,
  type: "tls_activation",
  attributes: { created_at: "2026-01-01T00:00:00.000Z" },
  relationships: {
    tls_domain: one("tls_domain", domain),
    tls_certificate: one("tls_certificate", cert),
    tls_configuration: one("tls_configuration", conf),
  },
});

const mutual = (id: string, name: string, acts: string[] = []): Item => ({
  id,
  type: "mutual_authentication",
  attributes: {
    name,
    enforced: true,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  },
  relationships: { tls_activations: many("tls_activation", acts) },
});

const LISTS = {
  subscriptions: "/tls/subscriptions",
  certificates: "/tls/certificates",
  keys: "/tls/private_keys",
  activations: "/tls/activations",
  configurations: "/tls/configurations",
  mutual: "/tls/mutual_authentications",
};

/** An account with something of everything. */
function account() {
  const api = fakeFastly();
  const db: Record<keyof typeof LISTS, Item[]> = {
    subscriptions: [
      subscription("sub1", ["example.com", "*.example.com"], "issued", [
        "managed1",
      ]),
      subscription("sub2", ["shop.example.org"], "failed"),
    ],
    certificates: [certificate("cert1", "2027-06-01T00:00:00Z")],
    keys: [privateKey("key1", "aa11"), privateKey("key2", "bb22")],
    activations: [activation("act1", "www.example.com", "cert1")],
    configurations: [{
      id: "conf1",
      type: "tls_configuration",
      attributes: {
        name: "Default",
        default: true,
        bulk: false,
        http_protocols: ["http/1.1", "http/2"],
        tls_protocols: ["1.2", "1.3"],
        staging_ip: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      relationships: { dns_records: many("dns_record", ["192.0.2.10"]) },
    }],
    mutual: [mutual("mtls1", "partners", ["act1"])],
  };
  // Fastly gives example.com and its wildcard one proof between them.
  const included: Record<string, Item[]> = {
    subscriptions: [
      authorization("example.com"),
      authorization("shop.example.org"),
      {
        ...certificate("managed1", "2027-02-01T00:00:00.000Z"),
        relationships: undefined,
      },
    ],
    configurations: [{
      id: "192.0.2.10",
      type: "dns_record",
      attributes: { record_type: "A", region: "global" },
    }],
  };
  for (const [name, path] of Object.entries(LISTS)) {
    const items = db[name as keyof typeof LISTS];
    const extra = included[name];
    api.on("GET", path, (call: Call) => ({
      data: call.query["filter[in_use]"] === "false"
        ? items.filter((i) => i.id === "key2")
        : items,
      included: call.query.include ? extra : undefined,
      meta: { total_pages: 1 },
    }));
    api.on("GET", `${path}/:id`, (call: Call, id: string) => {
      const data = items.find((i) => i.id === id);
      return data
        ? { data, included: call.query.include ? extra : undefined }
        : json({ errors: [{ title: "Not found" }] }, 404);
    });
    api.on("DELETE", `${path}/:id`, () => json(undefined, 204));
  }
  return { api, db };
}

const changes = (api: FakeFastly) =>
  api.calls.filter((c) => c.method !== "GET");

/** Run a method on a fresh context, checking what it leaves behind. */
async function run(
  api: FakeFastly,
  method: keyof typeof behavior.methods,
  args: Record<string, unknown> = {},
) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs: { apiToken: "test-token" },
  });
  const m = behavior.methods[method];
  let error: Error | undefined;
  try {
    // The arguments go through the schema, as swamp does, for its defaults.
    const parsed = m.arguments.parse(args);
    // deno-lint-ignore no-explicit-any
    await (m.execute as any)({ ...parsed, _client: api.client }, context);
  } catch (e) {
    error = e as Error;
  }
  const written = getWrittenResources();
  for (const w of written) {
    behavior.resources[w.specName as keyof typeof behavior.resources]
      .schema.parse(w.data);
    if (w.specName !== "inventory") {
      assertEquals(w.name, `${w.specName}-${w.data.id}`);
    }
  }
  const logs = getLogs();
  const left = JSON.stringify([written, logs]) + error?.message + error?.stack;
  for (const line of KEY.split("\n").filter((l) => l && !l.startsWith("--"))) {
    assert(!left.includes(line), "the private key was left behind");
  }
  assert(!left.includes("test-token"), "the token was left behind");
  return { written, logs, error, names: written.map((w) => w.name) };
}

async function fails(
  api: FakeFastly,
  method: keyof typeof behavior.methods,
  args: Record<string, unknown>,
  message: string,
) {
  const result = await run(api, method, args);
  assertStringIncludes(result.error?.message ?? "(did not fail)", message);
  return result;
}

async function succeeds(
  api: FakeFastly,
  method: keyof typeof behavior.methods,
  args: Record<string, unknown> = {},
) {
  const result = await run(api, method, args);
  if (result.error) throw result.error;
  return result;
}

Deno.test("sync records everything, with certificates by expiry", async () => {
  const { api } = account();
  const { written, names } = await succeeds(api, "sync");
  assertEquals(names, [
    "subscription-sub1",
    "subscription-sub2",
    "certificate-managed1",
    "certificate-cert1",
    "privateKey-key1",
    "privateKey-key2",
    "activation-act1",
    "configuration-conf1",
    "mutualAuthentication-mtls1",
    "inventory-account",
  ]);
  const get = (name: string): Item =>
    written.find((w) => w.name === name)!.data;
  // One form for every time, or text order would not be time order.
  assertEquals(get("certificate-cert1").notAfter, "2027-06-01T00:00:00.000Z");
  assertEquals(get("certificate-cert1").subscriptionId, null);
  assertEquals(get("certificate-managed1").subscriptionId, "sub1");
  assertEquals(get("certificate-managed1").domains, null);
  assertEquals(get("privateKey-key1").needsCertificate, false);
  assertEquals(get("privateKey-key2").needsCertificate, true);
  assertEquals(get("activation-act1").mutualAuthenticationId, "mtls1");
  assertEquals(get("configuration-conf1").dnsRecords, [
    { value: "192.0.2.10", recordType: "A", region: "global" },
  ]);
  assertEquals(
    get("inventory-account").certificates.map((c: Item) => c.id),
    ["managed1", "cert1"],
  );
  for (const call of api.calls) {
    assertEquals(call.headers.get("Accept"), "application/vnd.api+json");
  }
});

Deno.test("sync gives each domain its challenges, and a wildcard the DNS one it shares", async () => {
  const { api } = account();
  const { written } = await succeeds(api, "sync");
  const [wildcard, apex] = (written[0].data as Item).domains;
  assertEquals(apex.domain, "example.com");
  assertEquals(apex.state, "pending");
  assertEquals(apex.challenges, [{
    type: "managed-dns",
    recordType: "CNAME",
    recordName: "_acme-challenge.example.com",
    values: ["abc.validations.example.net"],
  }, {
    type: "managed-http-a",
    recordType: "A",
    recordName: "example.com",
    values: ["192.0.2.1", "192.0.2.2"],
  }]);
  assertEquals(wildcard.domain, "*.example.com");
  assertEquals(wildcard.challenges, [apex.challenges[0]]);
});

Deno.test("sync reads every page of a list", async () => {
  const { api } = account();
  api.on("GET", LISTS.certificates, (call: Call) => ({
    data: [
      certificate(`p${call.query["page[number]"]}`, "2027-01-01T00:00:00Z"),
    ],
    meta: { total_pages: 3 },
  }));
  const { names } = await succeeds(api, "sync");
  assertEquals(names.filter((n) => /certificate-p/.test(n)).length, 3);
});

Deno.test("sync goes on without mutual authentication, but not without the rest", async () => {
  const { api } = account();
  api.failNext(`GET ${LISTS.mutual}`, 403);
  const { written, logs } = await succeeds(api, "sync");
  assertEquals(
    (written.at(-1)!.data as Item).mutualAuthenticationIds,
    null,
  );
  assertEquals(logs.filter((l) => l.level === "warning").length, 1);

  api.failNext(`GET ${LISTS.certificates}`, 403);
  const refused = await fails(api, "sync", {}, "failed with 403");
  assertEquals(refused.names, []);
});

Deno.test("an answer of another shape fails naming the field, and stores nothing", async () => {
  const { api, db } = account();
  db.certificates[0].attributes.not_after = 5;
  const { names } = await fails(api, "sync", {}, "attributes.not_after");
  assertEquals(names, []);
});

Deno.test("createSubscription asks for the certificate and records the challenges", async () => {
  const { api } = account();
  api.on("POST", LISTS.subscriptions, () =>
    json({
      data: subscription("sub9", ["new.example.com", "alt.example.com"]),
      included: [
        authorization("new.example.com"),
        authorization("alt.example.com"),
      ],
    }, 201));
  const { written, names } = await succeeds(api, "createSubscription", {
    domains: ["New.example.com", "alt.example.com"],
    commonName: "new.example.com",
    certificateAuthority: "lets-encrypt",
    configuration: "conf1",
  });
  assertEquals(names, ["subscription-sub9"]);
  assertEquals((written[0].data as Item).domains[0].challenges.length, 2);
  const [call] = changes(api);
  assertEquals(call.headers.get("Content-Type"), "application/vnd.api+json");
  assertEquals(call.body, {
    data: {
      type: "tls_subscription",
      attributes: { certificate_authority: "lets-encrypt" },
      relationships: {
        tls_domain: many("tls_domain", ["new.example.com", "alt.example.com"]),
        common_name: one("tls_domain", "new.example.com"),
        tls_configuration: one("tls_configuration", "conf1"),
      },
    },
  });
});

Deno.test("createSubscription does nothing when the same domains have one, in any order", async () => {
  const { api } = account();
  const { names, logs } = await succeeds(api, "createSubscription", {
    domains: ["*.example.com", "EXAMPLE.com"],
    certificateAuthority: "globalsign",
  });
  assertEquals(names, ["subscription-sub1"]);
  assertEquals(changes(api), []);
  assertEquals(logs.filter((l) => l.level === "warning").length, 1);
});

Deno.test("createSubscription refuses a common name that is not a domain, and a refusal stores nothing", async () => {
  const { api } = account();
  await fails(api, "createSubscription", {
    domains: ["new.example.com"],
    commonName: "other.example.com",
  }, "must be one of the domains");
  assertEquals(api.calls, []);
  api.failNext(`POST ${LISTS.subscriptions}`, 400, {
    errors: [{ title: "Invalid", detail: "domain is not on a service" }],
  });
  const { names } = await fails(api, "createSubscription", {
    domains: ["new.example.com"],
  }, "domain is not on a service");
  assertEquals(names, []);
});

Deno.test("updateSubscription adds domains, keeping the ones it has", async () => {
  const { api } = account();
  api.on("PATCH", `${LISTS.subscriptions}/:id`, {
    data: subscription("sub2", ["new.example.org", "shop.example.org"]),
  });
  await succeeds(api, "updateSubscription", {
    id: "sub2",
    domains: ["new.example.org"],
    force: true,
  });
  const [call] = changes(api);
  assertEquals(call.query, { force: "true" });
  assertEquals(call.body.data, {
    type: "tls_subscription",
    id: "sub2",
    relationships: {
      tls_domain: many("tls_domain", ["new.example.org", "shop.example.org"]),
    },
  });
});

Deno.test("updateSubscription drops domains only with removeOthers, and not the common name", async () => {
  const { api } = account();
  api.on("PATCH", `${LISTS.subscriptions}/:id`, {
    data: subscription("sub1", ["*.example.com"]),
  });
  const args = { id: "sub1", domains: ["*.example.com"], removeOthers: true };
  await fails(api, "updateSubscription", args, "common name example.com");
  assertEquals(changes(api), []);
  await succeeds(api, "updateSubscription", {
    ...args,
    commonName: "*.example.com",
    configuration: "conf2",
    certificateAuthority: "lets-encrypt",
  });
  const [call] = changes(api);
  assertEquals(call.query, {});
  assertEquals(call.body.data, {
    type: "tls_subscription",
    id: "sub1",
    attributes: { certificate_authority: "lets-encrypt" },
    relationships: {
      tls_domain: many("tls_domain", ["*.example.com"]),
      common_name: one("tls_domain", "*.example.com"),
      tls_configuration: one("tls_configuration", "conf2"),
    },
  });
  await fails(
    api,
    "updateSubscription",
    { id: "sub1", removeOthers: true },
    "needs domains",
  );
});

Deno.test("updateSubscription sends nothing on a dry run, or when nothing differs", async () => {
  const { api } = account();
  const dry = await succeeds(api, "updateSubscription", {
    id: "sub1",
    domains: ["new.example.com"],
    dryRun: true,
  });
  assertEquals(dry.names, []);
  assertStringIncludes(JSON.stringify(dry.logs), "new.example.com");
  const same = await succeeds(api, "updateSubscription", {
    id: "sub1",
    domains: ["example.com"],
    configuration: "conf1",
  });
  assertEquals(same.names, ["subscription-sub1"]);
  assertEquals(changes(api), []);
});

Deno.test("retrySubscription retries a failed one and refuses any other", async () => {
  const { api } = account();
  api.on("PATCH", `${LISTS.subscriptions}/:id`, {
    data: subscription("sub2", ["shop.example.org"], "pending"),
  });
  const { written } = await succeeds(api, "retrySubscription", { id: "sub2" });
  assertEquals(written[0].data.state, "pending");
  assertEquals(changes(api)[0].body.data.attributes, { state: "retry" });
  await fails(api, "retrySubscription", { id: "sub1" }, "is issued");
  assertEquals(changes(api).length, 1);
});

Deno.test("uploadPrivateKey sends the key and stores only its metadata", async () => {
  const { api } = account();
  api.on(
    "POST",
    LISTS.keys,
    () => json({ data: privateKey("key9", publicKeySha1(KEY)!) }, 201),
  );
  const { written, names } = await succeeds(api, "uploadPrivateKey", {
    name: "www",
    key: KEY,
  });
  assertEquals(names, ["privateKey-key9"]);
  assertEquals(written[0].data.needsCertificate, true);
  assertEquals(changes(api)[0].body.data, {
    type: "tls_private_key",
    attributes: { key: KEY, name: "www" },
  });
});

Deno.test("uploadPrivateKey does nothing when Fastly has the key, in either PEM form", async () => {
  const { api, db } = account();
  db.keys.push(privateKey("key3", publicKeySha1(KEY)!));
  const pkcs1 = rsa.privateKey.export({ type: "pkcs1", format: "pem" });
  for (const key of [KEY, pkcs1]) {
    const { names } = await succeeds(api, "uploadPrivateKey", {
      name: "www",
      key,
    });
    assertEquals(names, ["privateKey-key3"]);
  }
  assertEquals(changes(api), []);
});

Deno.test("an error that repeats the private key is not passed on", async () => {
  const { api } = account();
  for (const detail of [KEY, KEY.split("\n")[3].slice(5, 40)]) {
    api.failNext(`POST ${LISTS.keys}`, 422, { errors: [{ detail }] });
    const { names } = await fails(
      api,
      "uploadPrivateKey",
      { name: "www", key: KEY },
      "failed with 422. The error repeats the key",
    );
    assertEquals(names, []);
  }
  api.failNext(`POST ${LISTS.keys}`, 422, { errors: [{ detail: "Bad key" }] });
  await fails(
    api,
    "uploadPrivateKey",
    { name: "www", key: KEY },
    "failed with 422: Bad key",
  );
});

Deno.test("uploadPrivateKey refuses what is not a private key before sending anything", async () => {
  const { api } = account();
  await fails(
    api,
    "uploadPrivateKey",
    { name: "www", key: CERT },
    "not a private key",
  );
  assertEquals(api.calls, []);
});

Deno.test("a key with backslash-n for line breaks is refused before anything is sent", async () => {
  const { api } = account();
  const { error } = await fails(
    api,
    "uploadPrivateKey",
    { name: "www", key: KEY.replaceAll("\n", "\\n") },
    "real line breaks",
  );
  assert(!error!.message.includes("BEGIN"));
  assertEquals(api.calls, []);
});

Deno.test("the guard sees through a key on one line", async () => {
  const piece = KEY.split("\n")[3].slice(5, 40);
  for (const breaks of ["\\n", " ", "", "\r\n"]) {
    const error = await assertRejects(
      () =>
        withoutKey(
          KEY.replaceAll("\n", breaks),
          () => Promise.reject(new Error(`bad: ${piece}`)),
        ),
      Error,
      "repeats the key",
    );
    assert(!error.message.includes(piece));
  }
});

Deno.test("the hash of a key is the one Fastly shows", () => {
  // The public half of a key in the tests of Fastly's Go client, with the hash
  // the API answered for it.
  const pem = [
    "-----BEGIN PUBLIC KEY-----",
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAskZJACoc+UG7xDN4HJNe",
    "v7CsMic/Oqrr60N+ROpI3N58aymqQ6Xmne2+Etuau96jhvhRDrNXKnSTuLdpedwx",
    "BUWIK2Cl2wNeo7Qmj7cFrdXapV0TAcmrUz9CIdxyRxFlowZbayl+0NlzFb6t/GS/",
    "lqx8A5+uH57LnKCUnnDyG3lptDCMAaAEsj+D70R5HvpcZXHrb+o7H4fCQWuey/S6",
    "PZGbsUWvl+yG56By8qyp+Wbi8QQkVKryYxmQhZDHtqDQlzjfS7vQEqUhDQcNLEBg",
    "HaKFXsXJM31dHNO/CoNtOFj5Bpi/smOqZheZ9CKq74ZU6EiLPbmVepT/Y0v13Wpa",
    "dwIDAQAB",
    "-----END PUBLIC KEY-----",
  ].join("\n");
  assertEquals(publicKeySha1(pem), "7ebc5927b083d15ac667b4b796f8a1ece2d0bbb9");
  assertEquals(publicKeySha1("nonsense"), null);
});

Deno.test("uploadCertificate and replaceCertificate send the certificate and record its expiry", async () => {
  const { api } = account();
  api.on(
    "POST",
    LISTS.certificates,
    () => json({ data: certificate("cert9", "2027-09-01T00:00:00Z") }, 201),
  );
  api.on("PATCH", `${LISTS.certificates}/:id`, {
    data: certificate("cert1", "2028-06-01T00:00:00Z", ["other.example.com"]),
  });
  const up = await succeeds(api, "uploadCertificate", { certBlob: CERT });
  assertEquals(up.names, ["certificate-cert9"]);
  assertEquals(up.written[0].data.notAfter, "2027-09-01T00:00:00.000Z");
  const re = await succeeds(api, "replaceCertificate", {
    id: "cert1",
    certBlob: OTHER,
    name: "renewed",
    allowLosingDomains: true,
  });
  assertEquals(re.written[0].data.notAfter, "2028-06-01T00:00:00.000Z");
  assertStringIncludes(
    JSON.stringify(re.logs.filter((l) => l.level === "warning")),
    "www.example.com",
  );
  assertEquals(changes(api).map((c) => c.body.data), [
    { type: "tls_certificate", attributes: { cert_blob: CERT } },
    {
      type: "tls_certificate",
      id: "cert1",
      attributes: { cert_blob: OTHER, name: "renewed" },
    },
  ]);
});

Deno.test("replaceCertificate refuses to lose a domain, minding wildcards", async () => {
  const { api, db } = account();
  api.on("PATCH", `${LISTS.certificates}/:id`, (_call: Call, id: string) => ({
    data: db.certificates.find((c) => c.id === id),
  }));
  const replace = (domains: string[], certBlob: string) => {
    db.certificates[0] = certificate("cert1", "2027-06-01T00:00:00Z", domains);
    return { id: "cert1", certBlob };
  };
  const lost = [
    [["www.example.com"], OTHER, "www.example.com"],
    [["*.example.com"], CERT, "*.example.com"],
    [["example.com"], WILDCARD, "example.com"],
    [["a.b.example.com"], WILDCARD, "a.b.example.com"],
    // The names of an authority in the chain do not count.
    [["Example CA"], CERT + AUTHORITY, "Example CA"],
    [["www.example.com"], "no certificate", "cannot be read"],
  ] as const;
  for (const [domains, blob, message] of lost) {
    const args = replace([...domains], blob);
    const { names } = await fails(api, "replaceCertificate", args, message);
    assertEquals(names, []);
  }
  assertEquals(changes(api), []);

  await succeeds(
    api,
    "replaceCertificate",
    replace(["WWW.example.com"], AUTHORITY + CERT),
  );
  await succeeds(
    api,
    "replaceCertificate",
    replace(["www.example.com", "*.example.com"], WILDCARD),
  );
  assertEquals(changes(api).length, 2);
});

Deno.test("a private key among certificates is refused before anything is sent", async () => {
  const { api } = account();
  const both = CERT + KEY;
  for (
    const [method, args] of [
      ["uploadCertificate", { certBlob: both }],
      ["replaceCertificate", { id: "cert1", certBlob: both }],
      ["createMutualAuthentication", { name: "x", certBundle: both }],
      ["updateMutualAuthentication", { id: "mtls1", certBundle: both }],
    ] as const
  ) await fails(api, method, args, "holds a private key");
  assertEquals(api.calls, []);
});

Deno.test("activate turns TLS on, then adds mutual authentication", async () => {
  const { api } = account();
  const made = activation("act9", "new.example.com", "cert1", "conf2");
  api.on("POST", LISTS.activations, () => json({ data: made }, 201));
  api.on("PATCH", `${LISTS.activations}/:id`, { data: made });
  const { written, names } = await succeeds(api, "activate", {
    certificate: "cert1",
    domain: "new.example.com",
    configuration: "conf2",
    mutualAuthentication: "mtls1",
  });
  assertEquals(names, ["activation-act9"]);
  assertEquals(written[0].data.mutualAuthenticationId, "mtls1");
  const list = api.calls.find((c) => c.path === LISTS.activations)!;
  assertEquals(list.query["filter[tls_domain.id]"], "new.example.com");
  assertEquals(changes(api).map((c) => c.body.data), [{
    type: "tls_activation",
    relationships: {
      tls_certificate: one("tls_certificate", "cert1"),
      tls_domain: one("tls_domain", "new.example.com"),
      tls_configuration: one("tls_configuration", "conf2"),
    },
  }, {
    type: "tls_activation",
    id: "act9",
    relationships: {
      tls_certificate: one("tls_certificate", "cert1"),
      mutual_authentication: one("mutual_authentication", "mtls1"),
    },
  }]);
});

Deno.test("activate turns nothing on when the mutual authentication does not exist", async () => {
  const { api } = account();
  api.on("POST", LISTS.activations, {
    data: activation("act9", "new.example.com", "cert1"),
  });
  const { names } = await fails(api, "activate", {
    certificate: "cert1",
    domain: "new.example.com",
    mutualAuthentication: "nope",
  }, "no mutual authentication with id nope");
  assertEquals(names, []);
  assertEquals(changes(api), []);
});

Deno.test("activate finds mutual authentication that the activation leaves out", async () => {
  const { api } = account();
  for (const mutualAuthentication of ["mtls1", undefined]) {
    const { written } = await succeeds(api, "activate", {
      certificate: "cert1",
      domain: "www.example.com",
      mutualAuthentication,
    });
    assertEquals(written[0].data.mutualAuthenticationId, "mtls1");
  }
  assertEquals(changes(api), []);
});

Deno.test("activate records the activation when mutual authentication is refused", async () => {
  const { api } = account();
  api.on("POST", LISTS.activations, {
    data: activation("act9", "new.example.com", "cert1"),
  });
  api.failNext(`PATCH ${LISTS.activations}/act9`, 422);
  const { written, names, error } = await fails(api, "activate", {
    certificate: "cert1",
    domain: "new.example.com",
    mutualAuthentication: "mtls1",
  }, "failed with 422");
  assertStringIncludes(error!.message, "WITHOUT mutual authentication");
  assertStringIncludes(error!.message, "act9");
  assertEquals(names, ["activation-act9"]);
  assertEquals(written[0].data.mutualAuthenticationId, null);
});

Deno.test("activate switches an active domain, and sends nothing when it is so already", async () => {
  const { api } = account();
  await succeeds(api, "activate", {
    certificate: "cert1",
    domain: "www.example.com",
  });
  assertEquals(changes(api), []);
  api.on("PATCH", `${LISTS.activations}/:id`, {
    data: activation("act1", "www.example.com", "cert2"),
  });
  const { written } = await succeeds(api, "activate", {
    certificate: "cert2",
    domain: "www.example.com",
  });
  assertEquals(written[0].data.certificateId, "cert2");
  assertEquals(api.log().at(-1), `PATCH ${LISTS.activations}/act1`);
});

Deno.test("activate asks for the configuration when a domain has several", async () => {
  const { api, db } = account();
  db.activations.push(activation("act2", "www.example.com", "cert1", "conf2"));
  await fails(
    api,
    "activate",
    { certificate: "cert1", domain: "www.example.com" },
    "conf1, conf2",
  );
  const { names } = await succeeds(api, "activate", {
    certificate: "cert1",
    domain: "www.example.com",
    configuration: "conf2",
  });
  assertEquals(names, ["activation-act2"]);
  assertEquals(changes(api), []);
});

Deno.test("createMutualAuthentication enforces by default and refuses a name in use", async () => {
  const { api } = account();
  api.on(
    "POST",
    LISTS.mutual,
    () => json({ data: mutual("mtls9", "clients") }, 201),
  );
  const { names } = await succeeds(api, "createMutualAuthentication", {
    name: "clients",
    certBundle: CERT,
  });
  assertEquals(names, ["mutualAuthentication-mtls9"]);
  assertEquals(changes(api)[0].body.data, {
    type: "mutual_authentication",
    attributes: { name: "clients", cert_bundle: CERT, enforced: true },
  });
  await fails(
    api,
    "createMutualAuthentication",
    { name: "partners", certBundle: CERT },
    "mtls1",
  );
  assertEquals(changes(api).length, 1);
});

Deno.test("updateMutualAuthentication sends only what differs", async () => {
  const { api } = account();
  const answer = mutual("mtls1", "partners");
  answer.attributes.enforced = false;
  api.on("PATCH", `${LISTS.mutual}/:id`, { data: answer });
  const { written } = await succeeds(api, "updateMutualAuthentication", {
    id: "mtls1",
    name: "partners",
    enforced: false,
  });
  assertEquals(written[0].data.enforced, false);
  assertEquals(written[0].data.activationIds, ["act1"]);
  assertEquals(changes(api)[0].body.data.attributes, { enforced: false });
  await succeeds(api, "updateMutualAuthentication", {
    id: "mtls1",
    enforced: true,
  });
  assertEquals(changes(api).length, 1);
  await succeeds(api, "updateMutualAuthentication", {
    id: "mtls1",
    certBundle: CERT,
  });
  assertEquals(changes(api)[1].body.data.attributes, { cert_bundle: CERT });
});

const DELETES = [
  ["deleteSubscription", "subscription-sub1", LISTS.subscriptions],
  ["deletePrivateKey", "privateKey-key1", LISTS.keys],
  ["deleteCertificate", "certificate-cert1", LISTS.certificates],
  ["deactivate", "activation-act1", LISTS.activations],
  ["deleteMutualAuthentication", "mutualAuthentication-mtls1", LISTS.mutual],
] as const;

for (const [method, name, path] of DELETES) {
  const id = name.split("-")[1];
  Deno.test(`${method} of something that is gone succeeds and says so`, async () => {
    const { api, db } = account();
    db.mutual[0] = mutual("mtls1", "partners");
    const never = await succeeds(api, method, { id: "nope", confirm: true });
    assertEquals(never.names, []);
    assertStringIncludes(JSON.stringify(never.logs), "gone already");
    assertEquals(changes(api), []);

    // Gone between the read and the delete: what was read is recorded.
    api.failNext(`DELETE ${path}`, 404);
    const raced = await succeeds(api, method, { id, confirm: true });
    assertEquals(raced.names, [name]);
    assert(raced.written[0].data.deletedAt);
    assertStringIncludes(JSON.stringify(raced.logs), "gone already");
  });

  Deno.test(`${method} needs confirm, then deletes and marks the record`, async () => {
    const { api, db } = account();
    await fails(api, method, { id }, "confirm: true");
    assertEquals(api.calls, []);

    if (method === "deleteMutualAuthentication") {
      db.mutual[0] = mutual(id, "partners");
    }

    api.failNext(`DELETE ${path}`, 409, { errors: [{ title: "In use" }] });
    const refused = await fails(api, method, { id, confirm: true }, "In use");
    assertEquals(refused.names, []);

    const { written, names } = await succeeds(api, method, {
      id,
      confirm: true,
    });
    assertEquals(names, [name]);
    assert(written[0].data.deletedAt);
    const last = api.calls.at(-1)!;
    assertEquals(
      [last.method, last.path, last.query],
      ["DELETE", `${path}/${id}`, {}],
    );
  });
}

Deno.test("deleteMutualAuthentication refuses one in use unless forced", async () => {
  const { api } = account();
  const args = { id: "mtls1", confirm: true };
  await fails(api, "deleteMutualAuthentication", args, "act1");
  assertEquals(changes(api), []);
  await fails(
    api,
    "deleteMutualAuthentication",
    { id: "mtls1", force: true },
    "confirm: true",
  );
  const forced = await succeeds(api, "deleteMutualAuthentication", {
    ...args,
    force: true,
  });
  assertEquals(forced.names, ["mutualAuthentication-mtls1"]);
  assertEquals(changes(api).map((c) => c.query), [{}]);
});

Deno.test("deleteSubscription passes force on", async () => {
  const { api } = account();
  await succeeds(api, "deleteSubscription", {
    id: "sub1",
    confirm: true,
    force: true,
  });
  assertEquals(changes(api)[0].query, { force: "true" });
});

Deno.test("a change to a thing that does not exist fails and changes nothing", async () => {
  const { api } = account();
  for (
    const [method, args] of [
      ["updateSubscription", { domains: ["a.example.com"] }],
      ["retrySubscription", {}],
      ["replaceCertificate", { certBlob: CERT }],
      ["updateMutualAuthentication", { enforced: false }],
    ] as const
  ) await fails(api, method, { id: "nope", ...args }, "with id nope");
  assertEquals(changes(api), []);
});

Deno.test("a change Fastly refuses fails and stores nothing", async () => {
  const { api } = account();
  for (
    const [method, call, args] of [
      ["updateSubscription", "PATCH", { id: "sub1", configuration: "conf2" }],
      ["retrySubscription", "PATCH", { id: "sub2" }],
      ["uploadCertificate", "POST", { certBlob: CERT }],
      ["replaceCertificate", "PATCH", { id: "cert1", certBlob: CERT }],
      ["activate", "POST", { certificate: "cert1", domain: "b.example.com" }],
      ["activate", "PATCH", { certificate: "c2", domain: "www.example.com" }],
      ["createMutualAuthentication", "POST", { name: "x", certBundle: CERT }],
      ["updateMutualAuthentication", "PATCH", { id: "mtls1", name: "x" }],
    ] as const
  ) {
    api.failNext(`${call} /tls/`, 422, { errors: [{ title: "Refused" }] });
    const { names } = await fails(api, method, args, "Refused");
    assertEquals(names, []);
  }
});

Deno.test("the private key argument is marked sensitive", () => {
  const { key } = behavior.methods.uploadPrivateKey.arguments.shape;
  assertEquals(key.meta()?.sensitive, true);
});
