import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./account.ts";
import { type FakeFastly, fakeFastly, json } from "./_lib/fake_fastly.ts";

/** Run a method against the fake, and give what it wrote and logged. */
async function run(
  fastly: FakeFastly,
  method: keyof typeof behavior.methods,
  args: Record<string, unknown> = {},
) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs: { apiToken: "test-token" },
  });
  let error: Error | undefined;
  try {
    // deno-lint-ignore no-explicit-any
    await (behavior.methods[method].execute as any)(
      { ...args, _client: fastly.client },
      context,
    );
  } catch (e) {
    error = e as Error;
  }
  const written = getWrittenResources();
  // Whatever a test does, all it writes must fit the strict schema of its spec.
  for (const w of written) {
    behavior.resources[w.specName as keyof typeof behavior.resources].schema
      .parse(w.data);
  }
  return { written, logs: getLogs(), error };
}

/** The same, for a run that has to work. */
async function ok(...args: Parameters<typeof run>) {
  const result = await run(...args);
  if (result.error) throw result.error;
  return result;
}

/** The same, for a run that has to fail with `text` in its message. */
async function fails(text: string, ...args: Parameters<typeof run>) {
  const result = await run(...args);
  await assertRejects(
    () => result.error ? Promise.reject(result.error) : Promise.resolve(),
    Error,
    text,
  );
  return result;
}

const SECRET = "made-up-token-value-0123456789abcdef";

const token = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  name: `Token ${id}`,
  user_id: "user1",
  customer_id: "cust1",
  scope: "global:read",
  services: ["svc2", "svc1"],
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "2027-01-01T00:00:00Z",
  last_used_at: null,
  ip: "192.0.2.7",
  access_token: SECRET,
  ...more,
});

/** An automation token as Fastly lists it: no user, and "scopes" as text. */
const automationToken = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  name: `Automation ${id}`,
  customer_id: "cust1",
  creator_id: "user1",
  role: "engineer",
  scopes: "global:read",
  services: [],
  limit_services: true,
  tls_access: false,
  created_at: "2026-01-01T00:00:00Z",
  expires_at: "",
  last_used_at: null,
  ip: "192.0.2.8",
  access_token: SECRET,
  ...more,
});

const authorization = (
  id: string,
  user: string,
  service: string,
  permission = "read_only",
) => ({
  id,
  type: "service_authorization",
  attributes: {
    permission,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    deleted_at: null,
  },
  relationships: {
    service: { data: { id: service, type: "service" } },
    user: { data: { id: user, type: "user" } },
  },
});

function seed(): FakeFastly {
  const fastly = fakeFastly();
  fastly.on("GET", "/tokens/self", token("tokSelf"));
  fastly.on("GET", "/current_customer", {
    id: "cust1",
    name: "Example",
    owner_id: "user1",
    pricing_plan: "customer",
    force_2fa: true,
    phone_number: "not stored",
  });
  fastly.on("GET", "/customer/cust1/users", [
    { id: "user2", login: "b@example.com", role: "engineer" },
    {
      id: "user1",
      login: "a@example.com",
      name: "A",
      role: "superuser",
      two_factor_auth_enabled: true,
    },
  ]);
  fastly.on("GET", "/customer/cust1/tokens", [
    token("tokSelf"),
    token("tokOther", { services: null, expires_at: null }),
  ]);
  fastly.on("GET", "/automation-tokens", {
    data: [automationToken("auto1")],
    meta: { total_pages: 1 },
  });
  fastly.on("GET", "/service-authorizations", {
    data: [authorization("auth1", "user2", "svc1")],
    meta: { total_pages: 1 },
  });
  fastly.on("GET", "/service", [
    { id: "svc1", name: "www" },
    { id: "svc2", name: "api" },
  ]);
  return fastly;
}

/** The calls that change something. */
const changes = (fastly: FakeFastly) =>
  fastly.log().filter((c) => !c.startsWith("GET "));

Deno.test("sync records the token in use, the customer, users, tokens and authorizations", async () => {
  const { written } = await ok(seed(), "sync");
  assertEquals(written.map((w) => w.name), [
    "currentToken-tokSelf",
    "customer-cust1",
    "users-cust1",
    "tokens-cust1",
    "automationTokens-cust1",
    "serviceAuthorizations-cust1",
  ]);
  const [current, customer, users, tokens, automation, auths] = written.map((
    w,
  ) =>
    // deno-lint-ignore no-explicit-any
    w.data as any
  );
  assertEquals(
    [current.scope, current.services, current.expiresAt, current.customerId],
    ["global:read", ["svc1", "svc2"], "2027-01-01T00:00:00Z", "cust1"],
  );
  assertEquals([customer.name, customer.force2fa, customer.forceSso], [
    "Example",
    true,
    null,
  ]);
  assertEquals(users.users.map((u: { id: string }) => u.id), [
    "user1",
    "user2",
  ]);
  assertEquals(
    tokens.tokens.map((t: { id: string; expiresAt: string | null }) => [
      t.id,
      t.expiresAt,
    ]),
    [["tokOther", null], ["tokSelf", "2027-01-01T00:00:00Z"]],
  );
  assertEquals(automation.automationTokens, [{
    id: "auto1",
    name: "Automation auto1",
    userId: null,
    scope: "global:read",
    services: [],
    allServices: false,
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: null,
    lastUsedAt: null,
    role: "engineer",
    roles: ["engineer"],
    tlsAccess: false,
  }]);
  assertEquals(auths.serviceAuthorizations, [{
    id: "auth1",
    userId: "user2",
    serviceId: "svc1",
    permission: "read_only",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
  }]);
});

Deno.test("sync never stores or logs a token's value", async () => {
  const { written, logs } = await ok(seed(), "sync");
  const all = JSON.stringify([written, logs]);
  assertEquals(all.includes(SECRET), false);
  assertEquals(all.includes("test-token"), false);
});

Deno.test("sync records what the token may not read as not readable, and goes on", async () => {
  const fastly = seed();
  for (
    const path of [
      "/current_customer",
      "/customer/cust1/users",
      "/customer/cust1/tokens",
      "/automation-tokens",
      "/service-authorizations",
    ]
  ) fastly.failNext(`GET ${path}`, 403, { msg: "Forbidden" });
  const { written } = await ok(fastly, "sync");
  assertEquals(written.length, 6);
  const by = Object.fromEntries(written.map((w) => [w.specName, w.data]));
  assertEquals([by.customer.id, by.customer.readable, by.customer.name], [
    "cust1",
    false,
    null,
  ]);
  assertEquals([by.users.readable, by.users.users], [false, null]);
  assertEquals([by.tokens.readable, by.tokens.tokens], [false, null]);
  assertEquals([
    by.automationTokens.readable,
    by.automationTokens.automationTokens,
  ], [false, null]);
  assertEquals(by.currentToken.kind, null);
  assertEquals([
    by.serviceAuthorizations.readable,
    by.serviceAuthorizations.serviceAuthorizations,
  ], [false, null]);
});

/** Id and allServices of every token in a list that sync wrote. */
function reach(
  written: { specName: string; data: Record<string, unknown> }[],
  spec: "tokens" | "automationTokens",
) {
  const list = written.find((w) => w.specName === spec)!.data[spec];
  return (list as { id: string; allServices: boolean | null }[])
    .map((t) => [t.id, t.allServices]);
}

Deno.test("sync tells every service from no service when a token lists none", async () => {
  const fastly = seed();
  fastly.on("GET", "/automation-tokens", {
    data: [
      automationToken("every", { limit_services: false }),
      automationToken("none"),
      automationToken("some", { services: ["svc1"] }),
      automationToken("unsaid", { limit_services: undefined, services: null }),
    ],
  });
  const { written } = await ok(fastly, "sync");
  assertEquals(reach(written, "automationTokens"), [
    ["every", true],
    ["none", false],
    ["some", false],
    ["unsaid", null],
  ]);
  assertEquals(reach(written, "tokens"), [
    ["tokOther", true],
    ["tokSelf", false],
  ]);
});

Deno.test("sync reads every page of the automation tokens", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/automation-tokens",
    (call: { query: Record<string, string> }) => ({
      data: [automationToken(`auto${call.query.page}`, {
        role: "engineer",
        roles: [{ id: "r2", name: "user" }, { id: "r1", name: "engineer" }],
      })],
      meta: { total_pages: 3 },
    }),
  );
  const { written } = await ok(fastly, "sync");
  assertEquals(
    reach(written, "automationTokens").map(([id]) => id),
    ["auto1", "auto2", "auto3"],
  );
  const list = written.find((w) => w.specName === "automationTokens")!.data
    .automationTokens as { roles: string[] }[];
  assertEquals(list[0].roles, ["engineer", "user"]);
});

Deno.test("sync records an automation token once, and knows it as the one in use", async () => {
  const fastly = seed();
  const self = { user_id: null, services: [] };
  fastly.on("GET", "/tokens/self", token("auto1", self));
  fastly.on("GET", "/customer/cust1/tokens", [
    token("auto1", self),
    token("tokOther"),
  ]);
  const { written } = await ok(fastly, "sync");
  assertEquals(reach(written, "tokens"), [["tokOther", false]]);
  assertEquals(reach(written, "automationTokens"), [["auto1", false]]);
  const current = written[0].data;
  assertEquals([current.kind, current.allServices], ["automation", false]);
});

Deno.test("sync does not guess about tokens when it may not read the automation tokens", async () => {
  const fastly = seed();
  fastly.on("GET", "/customer/cust1/tokens", [
    token("noUser", { user_id: null, services: [] }),
    token("ofUser", { services: [] }),
  ]);
  fastly.failNext("GET /automation-tokens", 403);
  const { written } = await ok(fastly, "sync");
  assertEquals(reach(written, "tokens"), [["noUser", null], ["ofUser", true]]);
  assertEquals(written[0].data.kind, null);
});

Deno.test("sync tells a readable empty list from one it may not read", async () => {
  const fastly = seed();
  fastly.on("GET", "/customer/cust1/users", []);
  const { written } = await ok(fastly, "sync");
  const users = written.find((w) => w.specName === "users")!.data;
  assertEquals([users.readable, users.users], [true, []]);
});

Deno.test("sync fails and writes nothing on an error other than a 403", async () => {
  const fastly = seed();
  fastly.failNext("GET /customer/cust1/users", 500);
  const { written } = await fails("failed with 500", fastly, "sync");
  assertEquals(written, []);
});

Deno.test("sync reads every page of the service authorizations", async () => {
  const fastly = seed();
  fastly.on(
    "GET",
    "/service-authorizations",
    (call: { query: Record<string, string> }) => ({
      data: [
        authorization(`auth${call.query["page[number]"]}`, "user2", "svc1"),
      ],
      meta: { total_pages: 3 },
    }),
  );
  const { written } = await ok(fastly, "sync");
  const list = written.at(-1)!.data.serviceAuthorizations as { id: string }[];
  assertEquals(list.map((a) => a.id), ["auth1", "auth2", "auth3"]);
});

Deno.test("listPublicIps records both lists sorted and without doubles", async () => {
  const fastly = seed();
  fastly.on("GET", "/public-ip-list", {
    addresses: ["198.51.100.0/24", "192.0.2.0/24", "192.0.2.0/24"],
    ipv6_addresses: ["2001:db8:2::/48", "2001:db8:1::/48"],
  });
  const { written } = await ok(fastly, "listPublicIps");
  assertEquals(written.map((w) => w.name), ["publicIps-fastly"]);
  assertEquals(written[0].data.ipv4, ["192.0.2.0/24", "198.51.100.0/24"]);
  assertEquals(written[0].data.ipv6, ["2001:db8:1::/48", "2001:db8:2::/48"]);
});

Deno.test("listPublicIps refuses an empty list, which would shut Fastly out", async () => {
  const fastly = seed();
  fastly.on("GET", "/public-ip-list", { addresses: [], ipv6_addresses: [] });
  const { written } = await fails("addresses", fastly, "listPublicIps");
  assertEquals(written, []);
});

Deno.test("listPops records the POPs by code, null for one that is no shield", async () => {
  const fastly = seed();
  fastly.on("GET", "/datacenters", [
    { code: "BBB", name: "B", group: "Europe", shield: "b-shield" },
    { code: "AAA", coordinates: { x: 0, y: 0, latitude: 1.5, longitude: 2 } },
  ]);
  const { written } = await ok(fastly, "listPops");
  assertEquals(written[0].name, "pops-fastly");
  assertEquals(written[0].data.pops, [
    {
      code: "AAA",
      name: null,
      group: null,
      shield: null,
      latitude: 1.5,
      longitude: 2,
    },
    {
      code: "BBB",
      name: "B",
      group: "Europe",
      shield: "b-shield",
      latitude: null,
      longitude: null,
    },
  ]);
});

const grant = { user: "user2", service: "api", permission: "purge_all" };

Deno.test("createServiceAuthorization sends Fastly's JSON:API document", async () => {
  const fastly = seed();
  fastly.on("POST", "/service-authorizations", {
    data: authorization("auth9", "user2", "svc2", "purge_all"),
  });
  const { written } = await ok(fastly, "createServiceAuthorization", grant);
  const call = fastly.calls.at(-1)!;
  assertEquals(call.headers.get("Content-Type"), "application/vnd.api+json");
  assertEquals(call.body, {
    data: {
      type: "service_authorization",
      attributes: { permission: "purge_all" },
      relationships: {
        service: { data: { type: "service", id: "svc2" } },
        user: { data: { type: "user", id: "user2" } },
      },
    },
  });
  assertEquals(written[0].name, "authorizationChange-svc2-user2");
  assertEquals(
    [written[0].data.changed, written[0].data.authorizationId],
    [true, "auth9"],
  );
});

Deno.test("createServiceAuthorization records the change when Fastly answers without an id", async () => {
  const fastly = seed();
  fastly.on("POST", "/service-authorizations", () => json(undefined, 204));
  const { written } = await ok(fastly, "createServiceAuthorization", grant);
  assertEquals(
    [written[0].data.changed, written[0].data.authorizationId],
    [true, null],
  );
});

Deno.test("createServiceAuthorization sends nothing when the access is already so", async () => {
  const fastly = seed();
  const { written } = await ok(fastly, "createServiceAuthorization", {
    user: "user2",
    service: "www",
    permission: "read_only",
  });
  assertEquals(changes(fastly), []);
  assertEquals(
    [written[0].data.changed, written[0].data.authorizationId],
    [false, "auth1"],
  );
});

Deno.test("createServiceAuthorization does not overwrite another permission", async () => {
  const fastly = seed();
  const { written } = await fails(
    "Use updateServiceAuthorization",
    fastly,
    "createServiceAuthorization",
    { user: "user2", service: "www", permission: "full" },
  );
  assertEquals(changes(fastly), []);
  assertEquals(written, []);
});

Deno.test("updateServiceAuthorization changes the permission and records the old one", async () => {
  const fastly = seed();
  fastly.on("PATCH", "/service-authorizations/:id", {});
  const { written } = await ok(fastly, "updateServiceAuthorization", {
    user: "user2",
    service: "svc1",
    permission: "full",
  });
  const call = fastly.calls.at(-1)!;
  assertEquals(call.path, "/service-authorizations/auth1");
  assertEquals(call.body, {
    data: {
      type: "service_authorization",
      id: "auth1",
      attributes: { permission: "full" },
    },
  });
  const d = written[0].data;
  assertEquals([d.changed, d.previousPermission, d.permission], [
    true,
    "read_only",
    "full",
  ]);
});

Deno.test("updateServiceAuthorization sends nothing when nothing differs", async () => {
  const fastly = seed();
  const { written } = await ok(fastly, "updateServiceAuthorization", {
    user: "user2",
    service: "www",
    permission: "read_only",
  });
  assertEquals(changes(fastly), []);
  assertEquals(written[0].data.changed, false);
});

Deno.test("a dry run of create and update changes nothing", async () => {
  const fastly = seed();
  const created = await ok(fastly, "createServiceAuthorization", {
    ...grant,
    dryRun: true,
  });
  const updated = await ok(fastly, "updateServiceAuthorization", {
    user: "user2",
    service: "www",
    permission: "full",
    dryRun: true,
  });
  assertEquals(changes(fastly), []);
  for (const { written } of [created, updated]) {
    assertEquals([written[0].data.dryRun, written[0].data.changed], [
      true,
      false,
    ]);
  }
});

Deno.test("deleteServiceAuthorization withdraws the access", async () => {
  const fastly = seed();
  fastly.on(
    "DELETE",
    "/service-authorizations/:id",
    () => json(undefined, 204),
  );
  const { written } = await ok(fastly, "deleteServiceAuthorization", {
    user: "user2",
    service: "www",
    confirm: true,
  });
  assertEquals(changes(fastly), ["DELETE /service-authorizations/auth1"]);
  const d = written[0].data;
  assertEquals([d.action, d.previousPermission, d.permission], [
    "delete",
    "read_only",
    null,
  ]);
});

Deno.test("deleteServiceAuthorization records access that is not there as absent", async () => {
  const listed = seed();
  const unlisted = await ok(listed, "deleteServiceAuthorization", {
    user: "user9",
    service: "www",
    confirm: true,
  });
  assertEquals(changes(listed), []);
  // In the list, but gone by the time it is deleted.
  const raced = seed();
  raced.failNext("DELETE /service-authorizations/auth1", 404);
  const gone = await ok(raced, "deleteServiceAuthorization", {
    user: "user2",
    service: "www",
    confirm: true,
  });
  assertEquals(
    [unlisted, gone].map(({ written: [{ data }] }) => [
      data.absent,
      data.changed,
      data.authorizationId,
    ]),
    [[true, false, null], [true, false, "auth1"]],
  );
});

Deno.test("deleting and revoking without confirm make no request", async () => {
  const fastly = seed();
  await fails("confirm: true", fastly, "deleteServiceAuthorization", {
    user: "user2",
    service: "www",
  });
  await fails("confirm: true", fastly, "revokeToken", { id: "tokOther" });
  assertEquals(fastly.calls, []);
});

Deno.test("a change for an unknown service or user is refused before anything is sent", async () => {
  const fastly = seed();
  for (
    const method of [
      "createServiceAuthorization",
      "updateServiceAuthorization",
      "deleteServiceAuthorization",
    ] as const
  ) {
    await fails("no service nope", fastly, method, {
      ...grant,
      service: "nope",
      confirm: true,
    });
  }
  await fails("has no authorization", fastly, "updateServiceAuthorization", {
    ...grant,
    user: "user9",
  });
  assertEquals(changes(fastly), []);
});

Deno.test("a change Fastly refuses fails the run and records nothing", async () => {
  const cases = [
    ["createServiceAuthorization", "POST", grant],
    ["updateServiceAuthorization", "PATCH", { ...grant, service: "www" }],
    ["deleteServiceAuthorization", "DELETE", {
      user: "user2",
      service: "www",
      confirm: true,
    }],
    ["revokeToken", "DELETE", { id: "tokOther", confirm: true }],
  ] as const;
  for (const [method, verb, args] of cases) {
    const fastly = seed();
    fastly.failNext(verb, 403, { msg: "Forbidden" });
    const { written } = await fails("403: Forbidden", fastly, method, args);
    assertEquals(written, []);
  }
});

Deno.test("revokeToken revokes another token", async () => {
  const fastly = seed();
  fastly.on("DELETE", "/tokens/:id", () => json(undefined, 204));
  const { written } = await ok(fastly, "revokeToken", {
    id: "tokOther",
    confirm: true,
  });
  assertEquals(changes(fastly), ["DELETE /tokens/tokOther"]);
  assertEquals(written[0].name, "tokenRevocation-tokOther");
  const d = written[0].data;
  assertEquals([d.revoked, d.absent, d.self], [true, false, false]);
});

Deno.test("revokeToken says a token was not found rather than revoked", async () => {
  const fastly = seed();
  const { written, logs } = await ok(fastly, "revokeToken", {
    id: "tokMistyped",
    confirm: true,
  });
  assertEquals(changes(fastly), [
    "DELETE /tokens/tokMistyped",
    "DELETE /automation-tokens/tokMistyped",
  ]);
  const d = written[0].data;
  assertEquals([d.revoked, d.absent], [false, true]);
  assertEquals(JSON.stringify(logs).includes("nothing was revoked"), true);
});

Deno.test("revokeToken finds an automation token that /tokens does not know", async () => {
  const fastly = seed();
  fastly.on("DELETE", "/automation-tokens/:id", () => json(undefined, 204));
  const { written } = await ok(fastly, "revokeToken", {
    id: "auto1",
    confirm: true,
  });
  assertEquals([written[0].data.revoked, written[0].data.absent], [
    true,
    false,
  ]);
});

Deno.test("revokeToken fails when it may not tell whether the token is there", async () => {
  const fastly = seed();
  fastly.failNext("DELETE /automation-tokens", 403, { msg: "Forbidden" });
  const { written } = await fails("Forbidden", fastly, "revokeToken", {
    id: "tokGone",
    confirm: true,
  });
  assertEquals(written, []);
});

Deno.test("revokeToken refuses the token in use, also under the name self", async () => {
  const fastly = seed();
  for (const id of ["tokSelf", "self"]) {
    await fails("allowSelf: true", fastly, "revokeToken", {
      id,
      confirm: true,
    });
  }
  assertEquals(changes(fastly), []);
});

Deno.test("revokeToken revokes the token in use with allowSelf, as the last call", async () => {
  const fastly = seed();
  fastly.on("DELETE", "/tokens/:id", () => json(undefined, 204));
  const { written } = await ok(fastly, "revokeToken", {
    id: "self",
    confirm: true,
    allowSelf: true,
  });
  assertEquals(fastly.log(), ["GET /tokens/self", "DELETE /tokens/tokSelf"]);
  assertEquals([written[0].name, written[0].data.self], [
    "tokenRevocation-tokSelf",
    true,
  ]);
});

Deno.test("revokeToken does nothing when it cannot tell which token is in use", async () => {
  const fastly = seed();
  fastly.failNext("GET /tokens/self", 403);
  await fails("403", fastly, "revokeToken", { id: "tokOther", confirm: true });
  assertEquals(changes(fastly), []);
});

Deno.test("revokeToken given a token's value neither sends nor repeats it", async () => {
  for (const value of [SECRET, "abcdefghijklmnopqrstuvwxyz012345"]) {
    const fastly = seed();
    const { error, written, logs } = await fails(
      "not a token id",
      fastly,
      "revokeToken",
      { id: value, confirm: true },
    );
    assertEquals(fastly.calls, []);
    assertEquals(
      (error!.message + JSON.stringify([written, logs])).includes(value),
      false,
    );
  }
});
