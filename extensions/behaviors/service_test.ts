import { assertEquals } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./service.ts";
import { fakeServices, version } from "./_lib/fake_service.ts";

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

const account = () =>
  fakeServices([
    { id: "b", name: "shop", type: "vcl", comment: "", versions: [version(1)] },
    {
      id: "a",
      name: "site",
      type: "vcl",
      comment: "old",
      versions: [
        version(1, { locked: true }),
        version(2, { active: true, locked: true }),
      ],
    },
  ]);
const changesOf = (f: { log: () => string[] }) =>
  f.log().filter((l) => !l.startsWith("GET "));

Deno.test("sync records every service with its versions", async () => {
  const { written } = await run(account(), "sync");
  assertEquals(written.map((w) => w.name), ["service-b", "service-a"]);
  assertEquals([written[1].data.activeVersion, written[1].data.latestVersion], [
    2,
    2,
  ]);
  assertEquals(written[0].data.activeVersion, null);
  const { error } = await run(account(), "sync", { services: ["nope"] });
  assertEquals(
    error?.message,
    "The token sees no service nope. It sees: shop, site",
  );
});

Deno.test("sync reads past the first page", async () => {
  const f = fakeServices(Array.from({ length: 120 }, (_, i) => ({
    id: `s${i}`,
    name: `n${i}`,
    type: "vcl",
    comment: "",
    versions: [version(1)],
  })));
  assertEquals((await run(f, "sync")).written.length, 120);
});

Deno.test("create makes a service once", async () => {
  const f = account();
  await run(f, "create", { name: "blog" });
  const again = await run(f, "create", { name: "blog" });
  assertEquals(changesOf(f), ["POST /service"]);
  assertEquals(again.written[0].data.name, "blog");
  const { error } = await run(f, "create", { name: "blog", type: "wasm" });
  assertEquals(error?.message, "Service blog exists as vcl, not wasm");
});

Deno.test("update sends only what differs", async () => {
  const f = account();
  await run(f, "update", { service: "site", comment: "old" });
  assertEquals(changesOf(f), []);
  const { written } = await run(f, "update", {
    service: "site",
    name: "www",
    comment: "old",
  });
  assertEquals(f.calls.find((c) => c.method === "PUT")!.body, { name: "www" });
  assertEquals(written[0].data.name, "www");
});

Deno.test("delete needs confirmation and a service that serves nothing", async () => {
  const f = account();
  const no = await run(f, "delete", { service: "shop" });
  assertEquals(
    no.error?.message,
    "Deleting a service cannot be undone. Pass confirm: true to do it.",
  );
  assertEquals(f.calls.length, 0);
  const active = await run(f, "delete", { service: "site", confirm: true });
  assertEquals(
    active.error?.message,
    "Version 2 of site serves traffic. Deactivate it first.",
  );
  const { written } = await run(f, "delete", {
    service: "shop",
    confirm: true,
  });
  assertEquals(typeof written[0].data.deletedAt, "string");
  assertEquals(changesOf(f), ["DELETE /service/b"]);
});

Deno.test("activateVersion rolls back, skips what is active and refuses what is invalid", async () => {
  const f = account();
  const { written } = await run(f, "activateVersion", {
    service: "site",
    version: 1,
  });
  assertEquals(written[0].data.activeVersion, 1);
  await run(f, "activateVersion", { service: "site", version: 1 });
  assertEquals(changesOf(f).length, 1);
  Object.assign(f.validation, { status: "error", msg: "no backend" });
  const bad = await run(f, "activateVersion", { service: "shop", version: 1 });
  assertEquals(
    bad.error?.message,
    "Fastly finds version 1 of shop invalid: no backend. It was not activated.",
  );
  const none = await run(f, "activateVersion", { service: "shop", version: 9 });
  assertEquals(none.error?.message, "Service shop has no version 9");
});

Deno.test("staging is separate from production", async () => {
  const f = account();
  const { written } = await run(f, "activateVersion", {
    service: "site",
    version: 1,
    environment: "staging",
  });
  assertEquals(changesOf(f), ["PUT /service/a/version/1/activate/staging"]);
  assertEquals(written[0].data.activeVersion, 2);
  await run(f, "deactivate", {
    service: "site",
    environment: "staging",
    confirm: true,
  });
  assertEquals(changesOf(f)[1], "PUT /service/a/version/1/deactivate/staging");
});

Deno.test("deactivate needs confirmation", async () => {
  const f = account();
  const no = await run(f, "deactivate", { service: "site" });
  assertEquals(no.error?.message.includes("confirm: true"), true);
  assertEquals(f.calls.length, 0);
  const { written } = await run(f, "deactivate", {
    service: "site",
    confirm: true,
  });
  assertEquals(written[0].data.activeVersion, null);
});

Deno.test("validateVersion records an invalid version without failing", async () => {
  const f = account();
  Object.assign(f.validation, { status: "error", msg: "no domain" });
  const { written, error } = await run(f, "validateVersion", {
    service: "shop",
    version: 1,
  });
  assertEquals(error, undefined);
  assertEquals([written[0].data.valid, written[0].data.message], [
    false,
    "no domain",
  ]);
});

Deno.test("lockVersion locks once, commentVersion sets the comment", async () => {
  const f = account();
  await run(f, "lockVersion", { service: "shop", version: 1 });
  await run(f, "lockVersion", { service: "shop", version: 1 });
  assertEquals(changesOf(f), ["PUT /service/b/version/1/lock"]);
  const { written } = await run(f, "commentVersion", {
    service: "shop",
    version: 1,
    comment: "first",
  });
  assertEquals(written[0].data.versions[0].comment, "first");
});

Deno.test("a refused change fails with what Fastly said", async () => {
  const f = account();
  f.failNext("PUT /service/a", 403, {
    msg: "You are not authorized to perform this action",
  });
  const { error, written } = await run(f, "update", {
    service: "site",
    name: "x",
  });
  assertEquals(
    error?.message,
    "Fastly PUT /service/a failed with 403: You are not authorized to perform this action",
  );
  assertEquals(written, []);
});

Deno.test("activateVersion looks again when the answer to it was lost", async () => {
  const f = account();
  f.failNext("PUT /service/a/version/1/activate", 503);
  const lost = await run(f, "activateVersion", { service: "site", version: 1 });
  assertEquals(lost.error?.message.includes("503"), true);
  f.on("PUT", "/service/a/version/1/activate", () => {
    for (const v of f.services[1].versions) v.active = v.number === 1;
    return new Response("", { status: 503 });
  });
  const live = await run(f, "activateVersion", { service: "site", version: 1 });
  assertEquals(live.error, undefined);
  assertEquals(live.written[0].data.activeVersion, 1);
});
