import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./config.ts";
import { fakeServices, version } from "./_lib/fake_service.ts";
import { orderChanges } from "./_lib/config.ts";

const globalArgs = { apiToken: "test-token" };

/** Run a method; gives what it wrote, checked against the strict schemas. */
async function run(
  fake: { client: unknown },
  method: keyof typeof behavior.methods,
  args: Record<string, unknown> = {},
) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs,
  });
  let error: Error | undefined;
  try {
    // deno-lint-ignore no-explicit-any
    await (behavior.methods[method].execute as any)(
      { ...args, _client: fake.client },
      context,
    );
  } catch (e) {
    error = e as Error;
  }
  // deno-lint-ignore no-explicit-any
  const written = getWrittenResources().map((w: any) => {
    const spec =
      behavior.resources[w.specName as keyof typeof behavior.resources];
    spec.schema.strict().parse(w.data);
    return w;
  });
  return { written, error, logs: JSON.stringify(getLogs()) };
}

const SECRET = "hunter2-hunter2";

const site = () =>
  fakeServices([{
    id: "svc1",
    name: "site",
    type: "vcl",
    comment: "",
    versions: [
      version(1, { locked: true }),
      version(2, {
        active: true,
        locked: true,
        objects: {
          domain: [{ name: "www.example.com", comment: "" }],
          condition: [{
            name: "is-api",
            statement: 'req.url ~ "^/api"',
            type: "REQUEST",
            priority: "10",
          }],
          backend: [{
            name: "origin",
            address: "192.0.2.10",
            port: 443,
            use_ssl: true,
            ssl_cert_hostname: "www.example.com",
            ssl_sni_hostname: "www.example.com",
            override_host: null,
            ssl_client_key: SECRET,
          }],
          director: [{ name: "pool", quorum: 75, backends: ["origin"] }],
          resource: [{ name: "store", id: "link1", resource_id: "kv1" }],
          "rate-limiters": [{ name: "limit", id: "old1", rps_limit: 10 }],
          vcl: [{ name: "main", main: true, content: "a" }],
          snippet: [{
            name: "dyn",
            dynamic: "1",
            content: null,
            type: "recv",
            priority: "100",
          }],
          "logging/splunk": [{
            name: "splunk",
            token: SECRET,
            url: "https://logs.example.com",
          }],
        },
      }),
    ],
  }]);
const compute = () =>
  fakeServices([{
    id: "svc2",
    name: "edge",
    type: "wasm",
    comment: "",
    versions: [version(1, { active: true, locked: true })],
  }]);
const changesOf = (f: { log: () => string[] }) =>
  f.log().filter((l) => !l.startsWith("GET "));

Deno.test("sync records the active version without its secrets", async () => {
  const f = site();
  const { written, logs } = await run(f, "sync");
  assertEquals(written.map((w) => w.name), ["config-svc1"]);
  const d = written[0].data;
  assertEquals(d.version, 2);
  assertEquals(d.objects.backend[0].ssl_client_key, "(redacted)");
  assertEquals(d.objects["logging/splunk"][0].token, "(redacted)");
  assertEquals(d.settings.default_ttl, 3600);
  assertEquals(d.http3, false);
  assertEquals((JSON.stringify(written) + logs).includes(SECRET), false);
});

Deno.test("sync of a Compute service asks for nothing VCL", async () => {
  const f = compute();
  const { written } = await run(f, "sync", { services: ["edge"] });
  assertEquals(written[0].data.serviceType, "wasm");
  assertEquals(f.log().some((l) => /\/(vcl|settings|http3)$/.test(l)), false);
});

Deno.test("sync refuses an unknown service and a version for several", async () => {
  const a = await run(site(), "sync", { services: ["nope"] });
  assertEquals(
    a.error?.message,
    "The token sees no service nope. It sees: site",
  );
  const b = await run(site(), "sync", { version: 1 });
  assertEquals(b.error?.message, "version needs exactly one service");
});

const newOrigin = {
  service: "site",
  objects: {
    backend: [{
      name: "origin",
      ssl_cert_hostname: "origin.example.com",
      ssl_sni_hostname: "origin.example.com",
      port: 443,
    }],
  },
};

Deno.test("ensure sends only the fields that differ, on a clone, and activates it when asked", async () => {
  const f = site();
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(error, undefined);
  assertEquals(changesOf(f), [
    "PUT /service/svc1/version/2/clone",
    "PUT /service/svc1/version/3/backend/origin",
    "PUT /service/svc1/version/3/activate",
  ]);
  assertEquals(f.calls.find((c) => c.path.endsWith("/backend/origin"))!.body, {
    ssl_cert_hostname: "origin.example.com",
    ssl_sni_hostname: "origin.example.com",
  });
  const [change, config] = written.map((w) => w.data);
  assertEquals([change.status, change.baseVersion, change.version], [
    "activated",
    2,
    3,
  ]);
  assertEquals(change.changes[0].from.ssl_cert_hostname, "www.example.com");
  assertEquals([config.version, config.active], [3, true]);
});

Deno.test("ensure without activate leaves a draft and the traffic alone", async () => {
  const f = site();
  const { written } = await run(f, "ensure", { ...newOrigin, comment: "try" });
  assertEquals(written.map((w) => w.data.status), ["drafted"]);
  assertEquals(f.services[0].versions[1].active, true);
  assertEquals(f.services[0].versions[2].comment, "try");
});

Deno.test("ensure changes an open draft in place and activates it later without a clone", async () => {
  const f = site();
  await run(f, "ensure", newOrigin);
  await run(f, "ensure", {
    ...newOrigin,
    version: 3,
    settings: { default_ttl: 60 },
  });
  assertEquals(f.services[0].versions.length, 3);
  const { written } = await run(f, "ensure", {
    ...newOrigin,
    version: 3,
    activate: true,
  });
  assertEquals(written[0].data.status, "activated");
  assertEquals(f.services[0].versions.length, 3);
  assertEquals(f.services[0].versions[2].settings["general.default_ttl"], "60");
});

Deno.test("ensure changes nothing when all is as asked, or on a dry run", async () => {
  const f = site();
  const same = await run(f, "ensure", {
    service: "svc1",
    objects: { backend: [{ name: "origin", port: 443, override_host: "" }] },
    settings: { stale_if_error: false },
    activate: true,
  });
  assertEquals(same.written[0].data.status, "unchanged");
  const dry = await run(f, "ensure", { ...newOrigin, dryRun: true });
  assertEquals(dry.written[0].data.status, "planned");
  assertEquals(dry.written[0].data.changes.length, 1);
  assertEquals(changesOf(f), []);
});

Deno.test("ensure makes what is referred to first, and deletes only in the kinds to replace", async () => {
  const f = site();
  const { error } = await run(f, "ensure", {
    service: "site",
    objects: {
      header: [{
        name: "h",
        type: "request",
        action: "set",
        dst: "http.X",
        src: '"1"',
        request_condition: "c2",
      }],
      condition: [{ name: "c2", statement: "true", type: "REQUEST" }],
      backend: [{ name: "second", address: "192.0.2.11" }],
      director: [{ name: "pool", backends: ["second"] }],
      domain: [],
    },
    replaceKinds: ["domain", "backend"],
    confirm: true,
    http3: true,
  });
  assertEquals(error, undefined);
  const base = "/service/svc1/version/3";
  assertEquals(changesOf(f).slice(1), [
    `POST ${base}/condition`,
    `POST ${base}/backend`,
    `POST ${base}/director/pool/backend/second`,
    `DELETE ${base}/director/pool/backend/origin`,
    `POST ${base}/header`,
    `POST ${base}/http3`,
    `DELETE ${base}/backend/origin`,
    `DELETE ${base}/domain/www.example.com`,
  ]);
  assertEquals(f.services[0].versions[2].objects.condition.length, 2);
});

Deno.test("rate limiters and resource links are changed by the id they have in the draft", async () => {
  const f = site();
  await run(f, "ensure", {
    service: "site",
    objects: { "rate-limiters": [{ name: "limit", rps_limit: 20 }] },
  });
  const put = f.log().find((l) => l.startsWith("PUT /rate-limiters/"))!;
  assertEquals(put.endsWith("/old1"), false);
  await run(f, "deleteObjects", {
    service: "site",
    objects: { resource: ["store"] },
    confirm: true,
  });
  assertEquals(
    f.log().find((l) => l.startsWith("DELETE ")),
    "DELETE /service/svc1/version/4/resource/link1",
  );
});

Deno.test("another VCL is made main by its own call; the last main one stays", async () => {
  const f = site();
  const ok = await run(f, "ensure", {
    service: "site",
    objects: {
      vcl: [{ name: "main", main: false }, { name: "two", content: "b" }],
    },
  });
  assertEquals(
    ok.error?.message,
    "vcl main is the main one. Make another one main instead.",
  );
  f.services[0].versions[1].objects.vcl.push({
    name: "two",
    main: false,
    content: "b",
  });
  await run(f, "ensure", {
    service: "site",
    objects: {
      vcl: [{ name: "main", main: false }, { name: "two", main: true }],
    },
  });
  assertEquals(changesOf(f).at(-1), "PUT /service/svc1/version/3/vcl/two/main");
});

Deno.test("a dynamic snippet's content is left alone and told, and what is fixed cannot change", async () => {
  const f = site();
  const a = await run(f, "ensure", {
    service: "site",
    objects: { snippet: [{ name: "dyn", content: "x" }] },
  });
  assertEquals(a.written[0].data.status, "unchanged");
  assertEquals(a.written[0].data.notes.length, 1);
  assertEquals(a.logs.includes("setSnippetContent"), true);
  const b = await run(f, "ensure", {
    service: "site",
    objects: { snippet: [{ name: "dyn", dynamic: 0 }] },
  });
  assertEquals(
    b.error?.message.startsWith("snippet dyn: dynamic cannot be changed"),
    true,
  );
  const c = await run(f, "ensure", {
    service: "site",
    objects: { condition: [{ name: "is-api", type: "CACHE" }] },
  });
  assertEquals(
    c.error?.message.startsWith("condition is-api: type cannot be changed"),
    true,
  );
});

Deno.test("a dry run says when only traffic would move", async () => {
  const f = site();
  const args = { service: "site", version: 1, activate: true };
  const dry = await run(f, "ensure", { ...args, dryRun: true });
  assertEquals([dry.written[0].data.status, dry.written[0].data.activates], [
    "planned",
    true,
  ]);
  const real = await run(f, "ensure", args);
  assertEquals(real.written[0].data.status, "activated");
  assertEquals(changesOf(f), ["PUT /service/svc1/version/1/activate"]);
});

Deno.test("an activation whose answer was lost is not called a failure", async () => {
  const f = site();
  f.on("PUT", "/service/:id/version/3/activate", () => {
    f.services[0].versions[1].active = false;
    Object.assign(f.services[0].versions[2], { active: true, locked: true });
    return new Response("", { status: 503 });
  });
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(error, undefined);
  assertEquals(written[0].data.status, "activated");
});

Deno.test("an activation that cannot be checked is recorded as unknown", async () => {
  const f = site();
  f.on("PUT", "/service/:id/version/3/activate", () => {
    for (let i = 0; i < 4; i++) f.failNext("GET /service/svc1/version", 503);
    return new Response("", { status: 503 });
  });
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(written[0].data.status, "unknown");
  assertEquals(error?.message.includes("Nothing was activated"), false);
});

Deno.test("an activation Fastly refuses is a failure", async () => {
  const f = site();
  f.failNext("PUT /service/svc1/version/3/activate", 403, { msg: "no" });
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(written[0].data.status, "failed");
  assertEquals(error?.message.endsWith("Nothing was activated."), true);
});

Deno.test("an empty field is left out when an object is made", async () => {
  const f = site();
  await run(f, "ensure", {
    service: "site",
    objects: {
      "logging/syslog": [{ name: "l", address: "192.0.2.5", placement: "" }],
    },
  });
  assertEquals(f.calls.find((c) => c.method === "POST")!.body, {
    name: "l",
    address: "192.0.2.5",
  });
});

Deno.test("deleteObjects tells of names that are not there, and finishes its own draft", async () => {
  const f = site();
  const args = {
    service: "site",
    objects: { snippet: ["dyn", "typo"] },
    confirm: true,
  };
  const first = await run(f, "deleteObjects", args);
  assertEquals(first.written[0].data.notes, [
    "there is no snippet typo in version 2",
  ]);
  const second = await run(f, "deleteObjects", {
    ...args,
    version: 3,
    activate: true,
  });
  assertEquals(second.written[0].data.status, "activated");
  assertEquals(f.services[0].versions.length, 3);
});

Deno.test("diffVersions sees another package and optimizer settings that went away", async () => {
  const f = compute();
  f.services[0].versions[0].package = { metadata: { hashsum: "a" } };
  f.services[0].versions[0].imageOptimizer = { webp: true };
  f.services[0].versions.push(
    version(2, { package: { metadata: { hashsum: "b" } } }),
  );
  const { written } = await run(f, "diffVersions", { service: "edge" });
  assertEquals(written[0].data.changes.map((c: { kind: string }) => c.kind), [
    "image_optimizer",
    "package",
  ]);
});

Deno.test("a version Fastly finds invalid is recorded and not activated", async () => {
  const f = site();
  Object.assign(f.validation, { status: "error", msg: "no domain" });
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(written[0].data.status, "invalid");
  assertEquals(
    error?.message,
    "Fastly finds version 3 invalid: no domain. Version 3 is left as a draft. Nothing was activated.",
  );
  assertEquals(f.services[0].versions[1].active, true);
});

Deno.test("a change that stops part-way records what was made, and activates nothing", async () => {
  const f = site();
  f.failNext("POST /service/svc1/version/3/header", 400, {
    msg: "Bad request",
    detail: "bad header",
  });
  const { written, error } = await run(f, "ensure", {
    ...newOrigin,
    objects: { ...newOrigin.objects, header: [{ name: "h" }] },
    activate: true,
  });
  assertEquals([written[0].data.status, written[0].data.appliedCount], [
    "failed",
    1,
  ]);
  assertEquals(error?.message.includes("bad header"), true);
  assertEquals(f.services[0].versions[1].active, true);
});

Deno.test("a version someone else activated meanwhile is not replaced", async () => {
  const f = site();
  f.services[0].versions.push(version(3));
  const validate = f.validation;
  f.on("GET", "/service/:id/version/:v/validate", () => {
    f.services[0].versions[1].active = false;
    f.services[0].versions[2].active = true;
    return validate;
  });
  const { error } = await run(f, "ensure", { ...newOrigin, activate: true });
  assertEquals(
    error?.message.startsWith(
      "Version 3 became active while version 4 was made from 2",
    ),
    true,
  );
  assertEquals(f.services[0].versions[2].active, true);
});

Deno.test("what cannot be is refused before anything is read or changed", async () => {
  const f = site();
  for (
    const [args, message] of [
      [{ objects: { backends: [] } }, "There is no kind backends"],
      [
        { objects: { backend: [{ name: "a", prot: 1 }] } },
        "there is no field prot",
      ],
      [
        { objects: { backend: [{ name: "a" }, { name: "a" }] } },
        "backend a is given twice",
      ],
      [{ replaceKinds: ["domain"] }, "replaceKinds names domain"],
    ] as const
  ) {
    const { error } = await run(f, "ensure", { service: "site", ...args });
    assertEquals(error?.message.includes(message), true, error?.message);
  }
  assertEquals(f.log().every((l) => l === "GET /service"), true);
  const { error } = await run(compute(), "ensure", {
    service: "edge",
    http3: true,
    objects: { vcl: [] },
  });
  assertEquals(
    error?.message,
    "a Compute service has no vcl; a Compute service has no http3",
  );
});

Deno.test("a secret that is set reaches Fastly and nothing else", async () => {
  const f = site();
  const { written, logs } = await run(f, "ensure", {
    service: "site",
    objects: {
      "logging/https": [{
        name: "l",
      }],
    },
    secrets: {
      "logging/https": {
        l: { url: "https://logs.example.com", header_value: SECRET },
      },
    },
  });
  assertEquals(f.calls.some((c) => c.body?.header_value === SECRET), true);
  assertEquals((JSON.stringify(written) + logs).includes(SECRET), false);
});

Deno.test("deleteObjects only plans until it is confirmed, and skips what is not there", async () => {
  const f = site();
  const args = { service: "site", objects: { backend: ["origin", "ghost"] } };
  const plan = await run(f, "deleteObjects", args);
  assertEquals(plan.written[0].data.status, "planned");
  assertEquals(JSON.stringify(plan.written).includes(SECRET), false);
  assertEquals(changesOf(f), []);
  const done = await run(f, "deleteObjects", { ...args, confirm: true });
  assertEquals(
    [done.written[0].data.status, done.written[0].data.appliedCount],
    ["drafted", 1],
  );
  const none = await run(f, "deleteObjects", {
    service: "site",
    objects: { backend: ["ghost"] },
    confirm: true,
  });
  assertEquals(none.written[0].data.status, "unchanged");
});

Deno.test("diffVersions compares the active version with the last", async () => {
  const f = site();
  await run(f, "ensure", { ...newOrigin, http3: true });
  const { written } = await run(f, "diffVersions", { service: "site" });
  const d = written[0].data;
  assertEquals([d.from, d.to, d.count], [2, 3, 2]);
  assertEquals(d.changes[0].to, {
    ssl_cert_hostname: "origin.example.com",
    ssl_sni_hostname: "origin.example.com",
  });
  const none = await run(f, "diffVersions", {
    service: "site",
    from: 2,
    to: 2,
  });
  assertEquals(none.written[0].data.count, 0);
});

Deno.test("checkDomains records where each domain points", async () => {
  const f = site();
  f.on("GET", "/service/:id/version/:v/domain/check_all", [
    [{ name: "www.example.com" }, "x.global.fastly.net.", true],
    [{ name: "example.com" }, "", false],
  ]);
  const { written } = await run(f, "checkDomains", { service: "site" });
  assertEquals(written[0].data.domains[1], {
    domain: "example.com",
    cname: null,
    pointsToFastly: false,
  });
});

Deno.test("uploadPackage uploads to a draft, and not to a VCL service", async () => {
  const args = {
    path: "package.tar.gz",
    _readFile: () => Promise.resolve(new TextEncoder().encode("package")),
  };
  const f = compute();
  const { written } = await run(f, "uploadPackage", {
    service: "edge",
    activate: true,
    ...args,
  });
  assertEquals(written[0].data.status, "activated");
  assertEquals(changesOf(f)[1], "PUT /service/svc2/version/2/package");
  const upload = f.calls.find((c) =>
    c.method === "PUT" && c.path.endsWith("/2/package")
  )!;
  assertEquals(upload.body instanceof FormData, true);
  const vcl = await run(site(), "uploadPackage", { service: "site", ...args });
  assertEquals(vcl.error?.message, "site is a VCL service, not a Compute one");
});

Deno.test("uploadPackage does nothing when the active version has the same package", async () => {
  const f = compute();
  const digest = await crypto.subtle.digest(
    "SHA-512",
    new TextEncoder().encode("package"),
  );
  const hashsum = [...new Uint8Array(digest)].map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  f.services[0].versions[0].package = { metadata: { hashsum } };
  const { written } = await run(f, "uploadPackage", {
    service: "edge",
    path: "package.tar.gz",
    activate: true,
    _readFile: () => Promise.resolve(new TextEncoder().encode("package")),
  });
  assertEquals(written[0].data.status, "unchanged");
});

Deno.test("orderChanges deletes last, and what refers before what is referred to", () => {
  const c = (action: "create" | "delete", kind: string) => ({
    action,
    kind,
    name: "x",
    from: {},
    to: {},
  });
  assertEquals(
    orderChanges([
      c("delete", "condition"),
      c("delete", "header"),
      c("create", "header"),
      c("create", "condition"),
    ])
      .map((x) => `${x.action} ${x.kind}`),
    ["create condition", "create header", "delete header", "delete condition"],
  );
});

Deno.test("the methods refuse a wrong argument through their schemas", async () => {
  await assertRejects(() =>
    behavior.methods.ensure.arguments.parseAsync({
      service: "s",
      settings: { ttl: 1 },
    })
  );
});

Deno.test("a secret among the objects, or something else among the secrets, is refused", async () => {
  const f = site();
  const { error } = await run(f, "ensure", {
    service: "site",
    objects: { "logging/https": [{ name: "l", header_value: SECRET }] },
    secrets: { "logging/https": { l: { method: "POST" }, m: {} } },
  });
  assertEquals(
    error?.message,
    "logging/https l: header_value is a secret, give it in secrets; logging/https l: method is not a secret, give it in objects; secrets names logging/https m, but objects does not",
  );
  assertEquals(f.calls.length, 0);
});

Deno.test("a change that went live is no failure when it cannot be read back", async () => {
  const f = site();
  f.on("PUT", "/service/:id/version/3/activate", () => {
    f.services[0].versions[1].active = false;
    Object.assign(f.services[0].versions[2], { active: true, locked: true });
    for (let i = 0; i < 4; i++) f.failNext("GET /service", 503);
    return {};
  });
  const { written, error, logs } = await run(f, "ensure", {
    ...newOrigin,
    activate: true,
  });
  assertEquals(error, undefined);
  assertEquals(written.map((w) => w.data.status), ["activated"]);
  assertEquals(logs.includes("could not be read back"), true);
});

Deno.test("a secret that Fastly quotes is kept out of the record and the error", async () => {
  const f = site();
  f.failNext("POST /service/svc1/version/3/logging/https", 400, {
    msg: `Bad value '${SECRET}'`,
  });
  const { written, error, logs } = await run(f, "ensure", {
    service: "site",
    objects: { "logging/https": [{ name: "l" }] },
    secrets: {
      "logging/https": {
        l: { url: "https://logs.example.com", header_value: SECRET },
      },
    },
  });
  assertEquals(written[0].data.status, "failed");
  assertEquals(error?.message.includes("Bad value '(redacted)'"), true);
  assertEquals((JSON.stringify(written) + logs).includes(SECRET), false);
});

Deno.test("deleting all of a kind needs confirm, and planning it does not", async () => {
  const f = site();
  const args = {
    service: "site",
    objects: { snippet: [] },
    replaceKinds: ["snippet"],
  };
  const no = await run(f, "ensure", args);
  assertEquals(no.error?.message.includes("every snippet"), true);
  assertEquals(f.calls.length, 0);
  const plan = await run(f, "ensure", { ...args, dryRun: true });
  assertEquals(plan.written[0].data.status, "planned");
  const yes = await run(f, "ensure", { ...args, confirm: true });
  assertEquals(yes.written[0].data.status, "drafted");
});
