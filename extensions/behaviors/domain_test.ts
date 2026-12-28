import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./domain.ts";
import { type Call, json } from "./_lib/fake_fastly.ts";
import { fakeServices, version } from "./_lib/fake_service.ts";

const PATH = "/domain-management/v1/domains";

function account() {
  const service = (id: string, name: string) => ({
    id,
    name,
    type: "vcl",
    comment: "",
    versions: [version(1, { active: true, locked: true })],
  });
  const f = fakeServices([service("svc1", "site"), service("svc2", "other")]);
  // deno-lint-ignore no-explicit-any
  let rows: any[] = [
    {
      id: "d1",
      fqdn: "www.example.com",
      service_id: "svc1",
      description: "x",
      activated: true,
      verified: true,
    },
    { id: "d2", fqdn: "example.org", service_id: null, description: null },
  ];
  // One domain a page, so that a list that stops early is noticed.
  f.on("GET", PATH, (c: Call) => {
    const i = Number(c.query.cursor ?? 0);
    return {
      data: rows.slice(i, i + 1),
      meta: i + 1 < rows.length ? { next_cursor: String(i + 1) } : {},
    };
  });
  f.on("POST", PATH, (c: Call) => {
    rows.push({ id: "d9", ...c.body });
    return json(rows.at(-1), 201);
  });
  f.on(
    "PATCH",
    `${PATH}/:id`,
    (c: Call, id: string) =>
      Object.assign(rows.find((r) => r.id === id), c.body),
  );
  f.on("DELETE", `${PATH}/:id`, (_c: Call, id: string) => {
    rows = rows.filter((r) => r.id !== id);
    return json(undefined, 204);
  });
  return f;
}

type Method = keyof typeof behavior.methods;

async function run(
  f: ReturnType<typeof account>,
  method: Method,
  args: Record<string, unknown> = {},
) {
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs: { apiToken: "test-token" },
  });
  // deno-lint-ignore no-explicit-any
  await (behavior.methods[method].execute as any)(
    { ...args, _client: f.client },
    context,
  );
  const written = getWrittenResources();
  for (const w of written) {
    behavior.resources[w.specName as "change"].schema.parse(w.data);
  }
  // deno-lint-ignore no-explicit-any
  return written[0].data as any;
}

const writes = (f: ReturnType<typeof account>) =>
  f.calls.filter((c) => c.method !== "GET").map((
    c,
  ) => [c.method, c.path, c.body]);

Deno.test("sync records every domain, over all pages", async () => {
  const d = await run(account(), "sync");
  assertEquals(
    d.domains.map((
      x: Record<string, unknown>,
    ) => [x.fqdn, x.serviceId, x.verified]),
    [["example.org", null, null], ["www.example.com", "svc1", true]],
  );
});

Deno.test("ensure creates and links a domain, and then does nothing", async () => {
  const f = account();
  const args = { fqdn: "New.example.com.", service: "site" };
  assertEquals(
    (await run(f, "ensure", { ...args, dryRun: true })).action,
    "create",
  );
  assertEquals(writes(f), []);
  assertEquals((await run(f, "ensure", args)).action, "create");
  assertEquals((await run(f, "ensure", args)).action, "none");
  assertEquals(writes(f), [["POST", PATH, {
    fqdn: "new.example.com",
    service_id: "svc1",
    description: null,
  }]]);
});

Deno.test("describing a domain keeps its link", async () => {
  const f = account();
  await run(f, "ensure", { fqdn: "www.example.com", description: "new" });
  assertEquals(writes(f), [["PATCH", `${PATH}/d1`, {
    service_id: "svc1",
    description: "new",
  }]]);
});

Deno.test("a domain is only taken from another service with move", async () => {
  const f = account();
  const args = { fqdn: "www.example.com", service: "other" };
  await assertRejects(() => run(f, "ensure", args), Error, "move: true");
  assertEquals(writes(f), []);
  assertEquals(
    (await run(f, "ensure", { ...args, move: true })).to.serviceId,
    "svc2",
  );
});

Deno.test("unlink and delete need confirm, and unlink keeps the description", async () => {
  const f = account();
  const fqdn = "www.example.com";
  await assertRejects(() => run(f, "unlink", { fqdn }), Error, "confirm: true");
  await assertRejects(() => run(f, "delete", { fqdn }), Error, "confirm: true");
  assertEquals(f.calls.length, 0);
  assertEquals(
    (await run(f, "unlink", { fqdn, confirm: true })).action,
    "unlink",
  );
  assertEquals(
    (await run(f, "delete", { fqdn, confirm: true })).action,
    "delete",
  );
  assertEquals(
    (await run(f, "delete", { fqdn, confirm: true })).action,
    "none",
  );
  assertEquals(writes(f), [
    ["PATCH", `${PATH}/d1`, { service_id: null, description: "x" }],
    ["DELETE", `${PATH}/d1`, undefined],
  ]);
});
