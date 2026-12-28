import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./store.ts";
import { byteString, guardSecrets } from "./_lib/edge_items.ts";
import { type Call, fakeFastly, json } from "./_lib/fake_fastly.ts";

const creds = { apiToken: "test-token" };
const at = "2026-01-01T00:00:00Z";
const VALUE = "correct-horse-battery-staple";

type Row = Record<string, unknown>;

/** An account with two stores of each kind; cursor lists give two a page. */
function seed() {
  const fastly = fakeFastly();
  const store = (id: string, name: string) => ({ id, name, created_at: at });
  const state = {
    config: [store("cfg1", "flags"), store("cfg2", "empty")],
    kv: [store("kv1", "pages"), store("kv2", "empty")],
    secret: [store("sec1", "keys"), store("sec2", "empty")],
    items: { a: "1", b: "2" } as Record<string, string>,
    keys: ["one", "two", "dir/three"],
    secrets: ["s1", "s2", "s3"],
  };
  const root = "/resources/stores";
  const paged = <T>(all: T[], query: Record<string, string>) => {
    const from = Number(query.cursor ?? 0);
    const next = from + 2;
    return {
      data: all.slice(from, next),
      meta: next < all.length ? { next_cursor: String(next) } : {},
    };
  };
  fastly.on("GET", `${root}/config`, () => state.config);
  fastly.on("GET", `${root}/kv`, (c: Call) => paged(state.kv, c.query));
  fastly.on("GET", `${root}/secret`, (c: Call) => paged(state.secret, c.query));
  for (const kind of ["config", "kv", "secret"] as const) {
    fastly.on("POST", `${root}/${kind}`, (c: Call) => {
      const made = store("new1", c.body.name);
      state[kind].push(made);
      return json(made, 201);
    });
    fastly.on("DELETE", `${root}/${kind}/:id`, () => json(undefined, 204));
  }
  fastly.on(
    "GET",
    `${root}/config/:id/items`,
    (_c: Call, id: string) =>
      id === "cfg1"
        ? Object.entries(state.items).map(([item_key, item_value]) => ({
          item_key,
          item_value,
        }))
        : [],
  );
  fastly.on("PATCH", `${root}/config/cfg1/items`, (c: Call) => {
    for (const i of c.body.items) {
      if (i.op === "delete") delete state.items[i.item_key];
      else state.items[i.item_key] = i.item_value;
    }
    return { status: "ok" };
  });
  fastly.on(
    "GET",
    `${root}/kv/:id/keys`,
    (c: Call, id: string) => paged(id === "kv1" ? state.keys : [], c.query),
  );
  fastly.on("PUT", `${root}/kv/kv1/keys/:key`, () => json(undefined));
  fastly.on("DELETE", `${root}/kv/kv1/keys/:key`, (_c: Call, key: string) => {
    if (!state.keys.includes(key)) return json({ title: "Not found" }, 404);
    state.keys = state.keys.filter((k) => k !== key);
    return json(undefined, 204);
  });
  fastly.on(
    "GET",
    `${root}/secret/:id/secrets`,
    (c: Call, id: string) =>
      paged(
        id === "sec1"
          ? state.secrets.map((name) => ({ name, digest: "x" }))
          : [],
        c.query,
      ),
  );
  fastly.on("PUT", `${root}/secret/sec1/secrets`, (c: Call) => {
    const recreated = state.secrets.includes(c.body.name);
    if (!recreated) state.secrets.push(c.body.name);
    return { name: c.body.name, digest: "x", recreated };
  });
  fastly.on(
    "DELETE",
    `${root}/secret/sec1/secrets/:name`,
    (_c: Call, name: string) => {
      if (!state.secrets.includes(name)) {
        return json(
          { title: "Not found" },
          404,
        );
      }
      state.secrets = state.secrets.filter((s) => s !== name);
      return json(undefined, 204);
    },
  );
  return { fastly, state };
}

/** Run methods on a seeded account, collecting all they leave behind. */
function runner({ fastly }: ReturnType<typeof seed>) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs: creds,
  });
  return {
    run: (method: keyof typeof behavior.methods, args: Row = {}) =>
      // deno-lint-ignore no-explicit-any
      (behavior.methods[method].execute as any)(
        { ...args, _client: fastly.client },
        context,
      ),
    /** What was written, each checked against the schema of its spec. */
    written: () => {
      const all = getWrittenResources();
      for (const w of all) {
        behavior.resources[w.specName as keyof typeof behavior.resources]
          .schema.parse(w.data);
      }
      return all;
    },
    logs: getLogs,
    changes: () => fastly.calls.filter((c) => c.method !== "GET"),
  };
}

Deno.test("sync records the stores of every kind, following every page", async () => {
  const s = seed();
  s.state.kv.push({ id: "kv3", name: "third", created_at: at });
  const t = runner(s);
  await t.run("sync");
  const written = t.written();
  assertEquals(written.map((w) => w.name), [
    "configStore-cfg2",
    "configStore-cfg1",
    "kvStore-kv2",
    "kvStore-kv1",
    "kvStore-kv3",
    "secretStore-sec2",
    "secretStore-sec1",
    "inventory-config",
    "inventory-kv",
    "inventory-secret",
  ]);
  assertEquals((written[8].data.stores as Row[]).map((x) => x.id), [
    "kv2",
    "kv1",
    "kv3",
  ]);
  assertEquals(written[1].data.items, { a: "1", b: "2" });
  assertEquals(written[3].data.keys, ["one", "two", "dir/three"]);
  assertEquals(written[3].data.truncated, false);
  assertEquals(written[6].data.secretNames, ["s1", "s2", "s3"]);
});

Deno.test("sync keeps to the kinds given and says when it left keys out", async () => {
  const s = seed();
  const t = runner(s);
  await t.run("sync", { kinds: ["kv"], maxKeys: 1 });
  const written = t.written();
  assertEquals(written.map((w) => w.specName), [
    "kvStore",
    "kvStore",
    "inventory",
  ]);
  assertEquals(written[1].data.keys, ["one"]);
  assertEquals(written.slice(0, 2).map((w) => w.data.truncated), [false, true]);
  assert(
    s.fastly.calls.every((c) => c.path.startsWith("/resources/stores/kv")),
  );
});

Deno.test("createStore sends each kind as Fastly wants it", async () => {
  const t = runner(seed());
  await t.run("createStore", { kind: "config", name: "new" });
  await t.run("createStore", { kind: "kv", name: "new", location: "EU" });
  await t.run("createStore", { kind: "secret", name: "new" });
  const form = "application/x-www-form-urlencoded";
  const body = { name: "new" };
  assertEquals(
    t.changes().map((c) => [
      c.path,
      c.headers.get("Content-Type"),
      c.query,
      c.body,
    ]),
    [
      ["/resources/stores/config", form, {}, body],
      ["/resources/stores/kv", "application/json", { location: "EU" }, body],
      ["/resources/stores/secret", "application/json", {}, body],
    ],
  );
  assertEquals(t.written().map((w) => w.name), [
    "change-new1",
    "configStore-new1",
    "change-new1",
    "kvStore-new1",
    "change-new1",
    "secretStore-new1",
  ]);
});

Deno.test("createStore does nothing when the name is taken", async () => {
  const t = runner(seed());
  await t.run("createStore", { kind: "secret", name: "keys" });
  assertEquals(t.changes(), []);
  const [change, store] = t.written().map((w) => w.data);
  assertEquals([change.created, change.unchanged], [[], 1]);
  assertEquals(store.id, "sec1");
});

Deno.test("createStore refuses a location for a kind that has none", async () => {
  const s = seed();
  const args = { kind: "config", name: "new", location: "EU" };
  await assertRejects(
    () => runner(s).run("createStore", args),
    Error,
    "takes no location",
  );
  assertEquals(s.fastly.calls, []);
});

Deno.test("deleteStore deletes an empty store, and a Secret Store with its secrets", async () => {
  const t = runner(seed());
  await t.run("deleteStore", { kind: "config", store: "cfg2", confirm: true });
  await t.run("deleteStore", { kind: "kv", store: "empty", confirm: true });
  await t.run("deleteStore", { kind: "secret", store: "keys", confirm: true });
  assertEquals(t.changes().map((c) => c.path), [
    "/resources/stores/config/cfg2",
    "/resources/stores/kv/kv2",
    "/resources/stores/secret/sec1",
  ]);
  const [changes, stores] = [0, 1].map((n) =>
    t.written().filter((_w, i) => i % 2 === n).map((w) => w.data)
  );
  assertEquals(changes.map((d) => d.deleted), [["empty"], ["empty"], ["keys"]]);
  assertEquals(stores.map((d) => [d.id, d.deletedAt !== null]), [
    ["cfg2", true],
    ["kv2", true],
    ["sec1", true],
  ]);
});

Deno.test("deleteStore refuses a Config or KV Store that holds something", async () => {
  const t = runner(seed());
  for (const [kind, store] of [["config", "flags"], ["kv", "pages"]]) {
    await assertRejects(
      () => t.run("deleteStore", { kind, store, confirm: true }),
      Error,
      "is not empty",
    );
  }
  assertEquals(t.changes(), []);
});

Deno.test("nothing is deleted, or even read, without confirm", async () => {
  const s = seed();
  const t = runner(s);
  await assertRejects(
    () => t.run("deleteStore", { kind: "kv", store: "empty" }),
    Error,
    "confirm: true",
  );
  await assertRejects(
    () => t.run("deleteKvItems", { store: "pages", keys: ["one"] }),
    Error,
    "confirm: true",
  );
  await assertRejects(
    () => t.run("deleteSecrets", { store: "keys", names: ["s1"] }),
    Error,
    "confirm: true",
  );
  assertEquals(s.fastly.calls, []);
});

Deno.test("an unknown store fails and names those there are; a shared name asks for the id", async () => {
  const s = seed();
  const t = runner(s);
  await assertRejects(
    () => t.run("ensureConfigItems", { store: "nope", items: {} }),
    Error,
    "It has: empty, flags",
  );
  await assertRejects(
    () => t.run("putKvItem", { store: "nope", key: "k", value: "v" }),
    Error,
    "no KV Store nope",
  );
  await assertRejects(
    () => t.run("putSecrets", { store: "nope", secrets: { a: "b" } }),
    Error,
    "no Secret Store nope",
  );
  s.state.kv.push({ id: "kv9", name: "empty", created_at: at });
  await assertRejects(
    () => t.run("deleteStore", { kind: "kv", store: "empty", confirm: true }),
    Error,
    "Give the id: kv2, kv9",
  );
  assertEquals(t.changes(), []);
  assertEquals(t.written(), []);
});

Deno.test("ensureConfigItems sends only what differs, and deletes with replace", async () => {
  const t = runner(seed());
  await t.run("ensureConfigItems", { store: "flags", items: { a: "1" } });
  assertEquals(t.changes(), []);
  await t.run("ensureConfigItems", {
    store: "flags",
    items: { a: "9", c: "3" },
    replace: true,
  });
  assertEquals(t.changes().map((c) => c.body), [{
    items: [
      { op: "upsert", item_key: "a", item_value: "9" },
      { op: "upsert", item_key: "c", item_value: "3" },
      { op: "delete", item_key: "b", item_value: "" },
    ],
  }]);
  const [change, store] = t.written().slice(2).map((w) => w.data);
  assertEquals(change.updated, ["a"]);
  assertEquals(change.created, ["c"]);
  assertEquals(change.deleted, ["b"]);
  assertEquals(store.items, { a: "9", c: "3" });
});

Deno.test("a dry run of ensureConfigItems records the plan and sends nothing", async () => {
  const t = runner(seed());
  await t.run("ensureConfigItems", {
    store: "flags",
    items: {},
    replace: true,
    dryRun: true,
  });
  assertEquals(t.changes(), []);
  const [change, store] = t.written().map((w) => w.data);
  assertEquals([change.dryRun, change.deleted], [true, ["a", "b"]]);
  assertEquals(store.items, { a: "1", b: "2" });
});

Deno.test("ensureConfigItems that stops part-way records the batches that went through", async () => {
  const s = seed();
  let batches = 0;
  s.fastly.on(
    "PATCH",
    "/resources/stores/config/cfg1/items",
    () => ++batches === 2 ? json({ msg: "Store is full" }, 400) : {},
  );
  const t = runner(s);
  const items = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`k${i}`, "v"]),
  );
  await assertRejects(
    () => t.run("ensureConfigItems", { store: "flags", items }),
    Error,
    "Store is full",
  );
  const [change] = t.written().map((w) => w.data);
  assertEquals([change.complete, change.remaining], [false, 1]);
});

Deno.test("putKvItem sends the raw value, with its lifetime and metadata as headers", async () => {
  const t = runner(seed());
  await t.run("putKvItem", {
    store: "pages",
    key: "dir/ä",
    value: "héllo",
    ttl: 60,
    metadata: "né",
  });
  const [call] = t.changes();
  assertEquals(call.path, "/resources/stores/kv/kv1/keys/dir%2F%C3%A4");
  assertEquals(new TextDecoder().decode(call.body), "héllo");
  assertEquals(call.headers.get("time_to_live_sec"), "60");
  assertEquals(call.headers.get("metadata"), byteString("né"));
  assertEquals(call.headers.get("Content-Type"), null);
  assertEquals(t.written().map((w) => w.data.upserted), [["dir/ä"]]);
});

Deno.test("deleteKvItems deletes the keys and lists those that were not there", async () => {
  const s = seed();
  const t = runner(s);
  await t.run("deleteKvItems", {
    store: "pages",
    keys: ["one", "gone", "dir/three", "one"],
    confirm: true,
  });
  assertEquals(s.state.keys, ["two"]);
  const [change] = t.written().map((w) => w.data);
  assertEquals(change.deleted, ["one", "dir/three"]);
  assertEquals(change.absent, ["gone"]);
});

Deno.test("deleteKvItems that stops part-way records what is gone", async () => {
  const s = seed();
  s.fastly.failNext("DELETE /resources/stores/kv/kv1/keys/two");
  const t = runner(s);
  const keys = ["one", "two", "dir/three"];
  await assertRejects(
    () => t.run("deleteKvItems", { store: "pages", keys, confirm: true }),
    Error,
    "Stopped after 1 of 3",
  );
  const [change] = t.written().map((w) => w.data);
  assertEquals(change.deleted, ["one"]);
  assertEquals([change.complete, change.remaining], [false, 2]);
});

Deno.test("putSecrets sends base64 of the UTF-8 bytes and tells new from replaced", async () => {
  const t = runner(seed());
  await t.run("putSecrets", {
    store: "keys",
    secrets: { s1: "secretum servare", fresh: "é" },
  });
  assertEquals(t.changes().map((c) => [c.method, c.body]), [
    ["PUT", { name: "s1", secret: "c2VjcmV0dW0gc2VydmFyZQ==" }],
    ["PUT", { name: "fresh", secret: "w6k=" }],
  ]);
  const [change, store] = t.written().map((w) => w.data);
  assertEquals([change.updated, change.created], [["s1"], ["fresh"]]);
  assertEquals(store.secretNames, ["s1", "s2", "s3", "fresh"]);
});

Deno.test("putSecrets that stops part-way records which were written", async () => {
  const s = seed();
  s.fastly.on(
    "PUT",
    "/resources/stores/secret/sec1/secrets",
    (c: Call) => c.body.name === "b" ? json({ title: "Bad name" }, 400) : {},
  );
  const t = runner(s);
  const secrets = { a: VALUE, b: VALUE, c: VALUE };
  await assertRejects(
    () => t.run("putSecrets", { store: "keys", secrets }),
    Error,
    "Stopped after 1 of 3 changes, which are recorded: Fastly PUT",
  );
  const [change] = t.written().map((w) => w.data);
  // This answer does not say whether the secret is new, and is no error.
  assertEquals([change.upserted, change.remaining], [["a"], 2]);
});

Deno.test("the arguments refuse a secret that is empty, too large or badly named", () => {
  const ok = (secrets: Row) =>
    behavior.methods.putSecrets.arguments.safeParse({ store: "keys", secrets })
      .success;
  assert(ok({ "a.b_c-1": "x".repeat(64 * 1024) }));
  assert(!ok({ a: "" }));
  assert(!ok({ a: "é".repeat(32 * 1024 + 1) }));
  assert(!ok({ "a b": "x" }));
});

Deno.test("deleteSecrets deletes the names and lists those that were not there", async () => {
  const t = runner(seed());
  await t.run("deleteSecrets", {
    store: "keys",
    names: ["s2", "gone"],
    confirm: true,
  });
  const [change, store] = t.written().map((w) => w.data);
  assertEquals([change.deleted, change.absent], [["s2"], ["gone"]]);
  assertEquals(store.secretNames, ["s1", "s3"]);
});

Deno.test("a KV value or secret is never stored, logged or thrown, even when Fastly quotes it", async () => {
  const s = seed();
  const t = runner(s);
  const errors: string[] = [];
  const kv = { store: "pages", key: "k", value: VALUE };
  const secrets = { store: "keys", secrets: { a: VALUE } };
  await t.run("putKvItem", kv);
  await t.run("putSecrets", secrets);
  for (const quoted of [VALUE, btoa(VALUE), VALUE.slice(0, 20)]) {
    for (const [method, args] of [["putKvItem", kv], ["putSecrets", secrets]]) {
      s.fastly.failNext("PUT", 400, { title: `Bad ${quoted}` });
      const err = await assertRejects(
        () => t.run(method as "putKvItem", args as Row),
        Error,
        "failed with 400",
      );
      errors.push(err.message, err.stack ?? "");
    }
  }
  const left = JSON.stringify([t.written(), t.logs(), errors]);
  assert(!left.includes(VALUE.slice(0, 16)));
  assert(!left.includes(btoa(VALUE).slice(0, 16)));
});

Deno.test("a change Fastly refuses outright records nothing and keeps its explanation", async () => {
  const s = seed();
  const t = runner(s);
  s.fastly.failNext("PUT", 400, { title: "Bad request", detail: "too long" });
  await assertRejects(
    () => t.run("putKvItem", { store: "pages", key: "k", value: VALUE }),
    Error,
    "Bad request: too long",
  );
  s.fastly.failNext("POST", 409, { title: "Conflict" });
  await assertRejects(
    () => t.run("createStore", { kind: "kv", name: "new" }),
    Error,
    "Conflict",
  );
  s.fastly.failNext("DELETE", 409, { title: "In use" });
  await assertRejects(
    () => t.run("deleteStore", { kind: "kv", store: "empty", confirm: true }),
    Error,
    "In use",
  );
  assertEquals(t.written(), []);
});

Deno.test("emptying a Config Store needs confirm, and a dry run of it does not", async () => {
  const s = seed();
  const t = runner(s);
  const args = { store: "flags", items: {}, replace: true };
  await assertRejects(
    () => t.run("ensureConfigItems", args),
    Error,
    "confirm: true",
  );
  assertEquals(s.fastly.calls, []);
  await t.run("ensureConfigItems", { ...args, dryRun: true });
  assertEquals(t.changes(), []);
  await t.run("ensureConfigItems", { ...args, confirm: true });
  assertEquals(s.state.items, {});
});

Deno.test("an error that quotes any part of a secret loses its message", async () => {
  const thrown = async (secret: string, said: string) =>
    (await assertRejects(
      () => guardSecrets([secret], () => Promise.reject(new Error(said))),
      Error,
    )).message;
  const encoded = btoa(VALUE);
  for (
    const [secret, part] of [
      [VALUE, VALUE.slice(-10)],
      [VALUE, VALUE.slice(9, 18)],
      [VALUE, encoded.slice(-12)],
      ['line "one"\nline "two"', '\\nline \\"two'],
      ["hunter2", "nter2"],
      ["pin", "pin"],
      ["x".repeat(2_000_000) + VALUE, VALUE.slice(-12)],
    ]
  ) {
    const message = await thrown(secret, `Cannot store <${part}>`);
    assert(!message.includes(part), `quotes ${part}`);
  }
  assertEquals(await thrown(VALUE, "Store is full"), "Store is full");
});

Deno.test("deleteStore of a store that is gone records it as absent", async () => {
  const t = runner(seed());
  for (const store of ["gone", "0123456789abcdefghijkl"]) {
    await t.run("deleteStore", { kind: "config", store, confirm: true });
  }
  assertEquals(t.changes(), []);
  const written = t.written();
  assertEquals(written.map((w) => [w.data.id, w.data.name, w.data.absent]), [
    [null, null, ["gone"]],
    [null, null, ["0123456789abcdefghijkl"]],
  ]);
  assertEquals(new Set(written.map((w) => w.name)).size, 2);
});

Deno.test("deleteStore succeeds when the store goes while it is at it", async () => {
  const s = seed();
  const t = runner(s);
  s.fastly.failNext("DELETE", 404, { title: "Not found" });
  await t.run("deleteStore", { kind: "secret", store: "keys", confirm: true });
  s.fastly.failNext("GET /resources/stores/kv/kv2/keys", 404, {});
  s.fastly.failNext("DELETE", 404, {});
  await t.run("deleteStore", { kind: "kv", store: "empty", confirm: true });
  assertEquals(
    t.written().filter((w) => w.specName === "change").map((
      w,
    ) => [w.name, w.data.deleted, w.data.absent]),
    [
      ["change-sec1", [], ["keys"]],
      ["change-kv2", [], ["empty"]],
    ],
  );
});

Deno.test("sync goes on without a kind the token may not list, unless it was asked for", async () => {
  const s = seed();
  const t = runner(s);
  s.fastly.on(
    "GET",
    "/resources/stores/kv",
    () => json({ title: "Forbidden" }, 403),
  );
  await t.run("sync");
  assertEquals(
    t.written().map((w) => w.specName).includes("secretStore"),
    true,
  );
  const kv = t.written().find((w) => w.name === "inventory-kv");
  assertEquals([kv?.data.readable, kv?.data.stores], [false, []]);
  await assertRejects(() => t.run("sync", { kinds: ["kv"] }), Error, "403");
});
