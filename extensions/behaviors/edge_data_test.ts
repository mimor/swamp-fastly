import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior, entryKey, planEntries } from "./edge_data.ts";
import { BATCH_SIZE, planItems } from "./_lib/edge_items.ts";
import { type Call, fakeFastly, json } from "./_lib/fake_fastly.ts";

const creds = { apiToken: "test-token" };
const at = "2026-01-01T00:00:00Z";

type Row = Record<string, unknown>;

/** A service whose version 2 is active, with what the tests change. */
function seed(type = "vcl") {
  const fastly = fakeFastly();
  const state = {
    entries: [
      { id: "e1", ip: "192.0.2.1", subnet: null, negated: "0", comment: "one" },
      { id: "e2", ip: "192.0.2.0", subnet: 24, negated: "1", comment: "" },
    ] as Row[],
    items: { colour: "red", size: "10" } as Record<string, string>,
    content: "# old",
  };
  fastly.on("GET", "/service", [{
    id: "svc1",
    name: "www",
    type,
    versions: [{ number: 1 }, { number: 2, active: true }, { number: 3 }],
  }]);
  const named = (id: string, name: string, more: Row = {}) => ({
    id,
    name,
    created_at: at,
    updated_at: at,
    ...more,
  });
  fastly.on("GET", "/service/svc1/version/2/acl", [named("acl1", "office")]);
  fastly.on("GET", "/service/svc1/version/2/dictionary", [
    named("dic1", "settings", { write_only: false }),
    named("dic2", "private", { write_only: true }),
  ]);
  fastly.on("GET", "/service/svc1/version/2/snippet", [
    named("sni1", "block", { dynamic: "1", type: "recv", priority: "100" }),
    named("sni2", "fixed", { dynamic: "0", type: "recv", priority: "100" }),
  ]);
  const page = (rows: Row[], query: Record<string, string>) => {
    const size = Number(query.per_page);
    return rows.slice((Number(query.page) - 1) * size).slice(0, size);
  };
  fastly.on(
    "GET",
    "/service/svc1/acl/acl1/entries",
    (c: Call) => page(state.entries, c.query),
  );
  fastly.on("PATCH", "/service/svc1/acl/acl1/entries", (c: Call) => {
    for (const { op, ...entry } of c.body.entries) {
      if (op === "create") {
        state.entries.push({ id: `n${state.entries.length}`, ...entry });
      } else {
        const i = state.entries.findIndex((e) => e.id === entry.id);
        if (op === "delete") state.entries.splice(i, 1);
        else Object.assign(state.entries[i], entry);
      }
    }
    return { status: "ok" };
  });
  fastly.on(
    "GET",
    "/service/svc1/dictionary/dic1/items",
    (c: Call) =>
      page(
        Object.entries(state.items).map(([item_key, item_value]) => ({
          item_key,
          item_value,
        })),
        c.query,
      ),
  );
  fastly.on("PATCH", "/service/svc1/dictionary/dic1/items", (c: Call) => {
    for (const i of c.body.items) {
      if (i.op === "delete") delete state.items[i.item_key];
      else state.items[i.item_key] = i.item_value;
    }
    return { status: "ok" };
  });
  fastly.on("PATCH", "/service/svc1/dictionary/dic2/items", { status: "ok" });
  fastly.on(
    "GET",
    "/service/svc1/snippet/sni1",
    () => ({ snippet_id: "sni1", content: state.content, updated_at: at }),
  );
  fastly.on("PUT", "/service/svc1/snippet/sni1", (c: Call) => {
    state.content = c.body.content;
    return { snippet_id: "sni1", content: state.content };
  });
  return { fastly, state };
}

/** Run methods on a seeded service, collecting all they leave behind. */
function runner({ fastly }: ReturnType<typeof seed>) {
  const { context, getWrittenResources, getLogs } = createModelTestContext({
    globalArgs: creds,
  });
  return {
    run: (method: keyof typeof behavior.methods, args: Row = {}) =>
      // deno-lint-ignore no-explicit-any
      (behavior.methods[method].execute as any)(
        { service: "www", ...args, _client: fastly.client },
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
    changes: () =>
      fastly.calls.filter((c) => c.method !== "GET").map((c) => c.body),
  };
}

Deno.test("sync records ACLs, dictionaries and dynamic snippets of the active version", async () => {
  const t = runner(seed());
  await t.run("sync");
  const written = t.written();
  assertEquals(written.map((w) => w.name), [
    "acl-acl1",
    "dictionary-dic1",
    "dictionary-dic2",
    "snippet-sni1",
  ]);
  const [acl, dictionary, secret, snippet] = written.map((w) => w.data);
  assertEquals(acl.version, 2);
  assertEquals(acl.entries, [
    { id: "e1", ip: "192.0.2.1", subnet: null, negated: false, comment: "one" },
    { id: "e2", ip: "192.0.2.0", subnet: 24, negated: true, comment: null },
  ]);
  assertEquals(dictionary.items, { colour: "red", size: "10" });
  assertEquals([secret.writeOnly, secret.items], [true, null]);
  assertEquals([snippet.content, snippet.priority], ["# old", 100]);
});

Deno.test("sync uses the last version when none is active, and asks no items of a write-only dictionary", async () => {
  const s = seed();
  s.fastly.on("GET", "/service", [{
    id: "svc1",
    name: "www",
    versions: [{ number: 1 }, { number: 2 }],
  }]);
  const t = runner(s);
  await t.run("sync");
  assertEquals(t.written()[0].data.version, 2);
  assert(!s.fastly.log().some((l) => l.includes("dic2")));
});

Deno.test("sync of a Compute service asks only for dictionaries", async () => {
  const s = seed("wasm");
  const t = runner(s);
  await t.run("sync");
  assertEquals(t.written().map((w) => w.specName), [
    "dictionary",
    "dictionary",
  ]);
  assert(!s.fastly.log().some((l) => /acl|snippet/.test(l)));
});

Deno.test("sync follows the pages of entries and items to the end", async () => {
  const s = seed();
  s.state.entries = Array.from({ length: 230 }, (_, i) => ({
    id: `e${i}`,
    ip: `192.0.2.${i}`,
    negated: 0,
  }));
  s.state.items = Object.fromEntries(
    Array.from({ length: 200 }, (_, i) => [`k${i}`, "v"]),
  );
  const t = runner(s);
  await t.run("sync");
  const [acl, dictionary] = t.written().map((w) => w.data);
  assertEquals((acl.entries as unknown[]).length, 230);
  assertEquals(Object.keys(dictionary.items as Row).length, 200);
});

Deno.test("an unknown service, ACL, dictionary or snippet fails and names what there is", async () => {
  const t = runner(seed());
  await assertRejects(() => t.run("sync", { service: "nope" }), Error, "www");
  await assertRejects(
    () => t.run("ensureAclEntries", { acl: "nope", entries: [] }),
    Error,
    "office",
  );
  await assertRejects(
    () => t.run("ensureDictionaryItems", { dictionary: "nope", items: {} }),
    Error,
    "settings, private",
  );
  await assertRejects(
    () => t.run("setSnippetContent", { snippet: "nope", content: "x" }),
    Error,
    "block, fixed",
  );
  assertEquals(t.changes(), []);
  assertEquals(t.written(), []);
});

Deno.test("ensureAclEntries adds and corrects, and leaves the others alone", async () => {
  const s = seed();
  const t = runner(s);
  await t.run("ensureAclEntries", {
    acl: "office",
    entries: [
      { ip: "192.0.2.1", subnet: 32 },
      { ip: "192.0.2.0", subnet: 24, comment: "all" },
      { ip: "198.51.100.0", subnet: 24, negated: true },
    ],
  });
  assertEquals(t.changes(), [{
    entries: [
      {
        op: "update",
        id: "e2",
        ip: "192.0.2.0",
        subnet: 24,
        negated: "0",
        comment: "all",
      },
      { op: "create", ip: "198.51.100.0", subnet: 24, negated: "1" },
    ],
  }]);
  const [change, acl] = t.written().map((w) => w.data);
  assertEquals(change.created, ["198.51.100.0/24"]);
  assertEquals(change.updated, ["192.0.2.0/24"]);
  assertEquals([change.unchanged, change.complete], [1, true]);
  assertEquals((acl.entries as unknown[]).length, 3);
});

Deno.test("ensureAclEntries deletes the entries not named only with replace", async () => {
  const s = seed();
  const t = runner(s);
  const entries = [{ ip: "192.0.2.1" }];
  await t.run("ensureAclEntries", { acl: "office", entries });
  assertEquals(t.changes(), []);
  await t.run("ensureAclEntries", { acl: "office", entries, replace: true });
  assertEquals(t.changes(), [{ entries: [{ op: "delete", id: "e2" }] }]);
  assertEquals(s.state.entries.map((e) => e.id), ["e1"]);
});

Deno.test("a dry run records what would change and sends nothing", async () => {
  const t = runner(seed());
  await t.run("ensureAclEntries", {
    acl: "office",
    entries: [{ ip: "2001:db8::1" }],
    replace: true,
    dryRun: true,
  });
  await t.run("ensureDictionaryItems", {
    dictionary: "settings",
    items: { size: "11" },
    dryRun: true,
  });
  await t.run("setSnippetContent", {
    snippet: "block",
    content: "# new",
    dryRun: true,
  });
  assertEquals(t.changes(), []);
  const changes = t.written().filter((w) => w.specName === "change")
    .map((w) => w.data);
  assertEquals(changes.map((c) => c.dryRun), [true, true, true]);
  assertEquals(changes[0].created, ["2001:db8::1/128"]);
  assertEquals(changes[0].deleted, ["192.0.2.1/32", "192.0.2.0/24"]);
  assertEquals(changes[1].updated, ["size"]);
  assertEquals(changes[2].updated, ["block"]);
});

Deno.test("an entry is the same with and without a full mask, and however IPv6 is written", () => {
  assertEquals(entryKey("192.0.2.1"), entryKey("192.0.2.1", 32));
  assertEquals(entryKey("2001:DB8:0::1"), entryKey("2001:db8::1", 128));
  assert(entryKey("192.0.2.0", 0) !== entryKey("192.0.2.0"));
});

Deno.test("an entry given twice is refused", () => {
  assertThrows(
    () =>
      planEntries(
        [],
        [{ ip: "192.0.2.1" }, { ip: "192.0.2.1", subnet: 32 }],
        false,
      ),
    Error,
    "192.0.2.1/32 is given twice",
  );
});

Deno.test("the arguments refuse an address with a mask in it and an IPv4 mask over 32", () => {
  const ok = (entry: Row) =>
    behavior.methods.ensureAclEntries.arguments.safeParse({
      service: "www",
      acl: "office",
      entries: [entry],
    }).success;
  assert(ok({ ip: "192.0.2.0", subnet: 24 }));
  assert(ok({ ip: "2001:db8::", subnet: 64 }));
  assert(!ok({ ip: "192.0.2.0/24" }));
  assert(!ok({ ip: "192.0.2.0", subnet: 64 }));
});

Deno.test("ensureDictionaryItems sends only what differs, and deletes with replace", async () => {
  const t = runner(seed());
  await t.run("ensureDictionaryItems", {
    dictionary: "settings",
    items: { colour: "red", shape: "round" },
    replace: true,
  });
  assertEquals(t.changes(), [{
    items: [
      { op: "upsert", item_key: "shape", item_value: "round" },
      { op: "delete", item_key: "size", item_value: "" },
    ],
  }]);
  const [change, dictionary] = t.written().map((w) => w.data);
  assertEquals(
    [change.created, change.deleted, change.unchanged],
    [["shape"], ["size"], 1],
  );
  assertEquals(dictionary.items, { colour: "red", shape: "round" });
});

Deno.test("a write-only dictionary is written without comparing, and its values are kept nowhere", async () => {
  const s = seed();
  const t = runner(s);
  const items = { password: "hunter2-hunter2-hunter2" };
  await t.run("ensureDictionaryItems", {
    dictionary: "private",
    secretItems: items,
  });
  assertEquals(t.changes().length, 1);
  assertEquals(t.written()[0].data.upserted, ["password"]);

  s.fastly.failNext("PATCH", 400, { msg: `Bad value ${items.password}` });
  const err = await assertRejects(
    () =>
      t.run("ensureDictionaryItems", {
        dictionary: "private",
        secretItems: items,
      }),
    Error,
    "failed with 400",
  );
  const left = JSON.stringify([t.written(), t.logs(), err.message, err.stack]);
  assert(!left.includes("hunter2"));
});

Deno.test("replace on a write-only dictionary is refused before anything is sent", async () => {
  const t = runner(seed());
  await assertRejects(
    () =>
      t.run("ensureDictionaryItems", {
        dictionary: "private",
        secretItems: { a: "b" },
        replace: true,
      }),
    Error,
    "write-only",
  );
  assertEquals(t.changes(), []);
});

Deno.test("large changes go in batches of 1000, and one that stops part-way records what was done", async () => {
  const s = seed();
  let batches = 0;
  s.fastly.on(
    "PATCH",
    "/service/svc1/dictionary/dic1/items",
    () => ++batches === 3 ? json({ msg: "Too many items" }, 400) : {},
  );
  const t = runner(s);
  const items = Object.fromEntries(
    Array.from({ length: 2500 }, (_, i) => [`k${i}`, "v"]),
  );
  await assertRejects(
    () => t.run("ensureDictionaryItems", { dictionary: "settings", items }),
    Error,
    "Stopped after 2000 of 2500 changes, which are recorded: Fastly PATCH",
  );
  assertEquals(t.changes().map((b) => b.items.length), [1000, 1000, 500]);
  const [change, ...rest] = t.written();
  assertEquals(rest, []);
  assertEquals(
    [
      change.data.complete,
      (change.data.created as unknown[]).length,
      change.data.remaining,
    ],
    [false, 2000, 500],
  );
});

Deno.test("a change Fastly refuses outright fails and records nothing", async () => {
  const s = seed();
  const t = runner(s);
  s.fastly.failNext("PATCH", 400, { msg: "Bad request" });
  await assertRejects(
    () =>
      t.run("ensureAclEntries", {
        acl: "office",
        entries: [{ ip: "198.51.100.1" }],
      }),
    Error,
    "Bad request",
  );
  s.fastly.failNext("PUT", 400, { msg: "Bad VCL" });
  await assertRejects(
    () => t.run("setSnippetContent", { snippet: "block", content: "x" }),
    Error,
    "Bad VCL",
  );
  assertEquals(t.written(), []);
});

Deno.test("setSnippetContent replaces the content once", async () => {
  const t = runner(seed());
  const args = { snippet: "block", content: '# new\nset req.http.X = "1";' };
  await t.run("setSnippetContent", args);
  await t.run("setSnippetContent", args);
  assertEquals(t.changes(), [{ content: args.content }]);
  const written = t.written().map((w) => w.data);
  assertEquals(written[0].updated, ["block"]);
  assertEquals(written[1].content, args.content);
  assertEquals([written[2].updated, written[2].unchanged], [[], 1]);
});

Deno.test("setSnippetContent refuses a snippet that is part of a version", async () => {
  const t = runner(seed());
  await assertRejects(
    () => t.run("setSnippetContent", { snippet: "fixed", content: "x" }),
    Error,
    "not dynamic",
  );
  assertEquals(t.changes(), []);
});

Deno.test("an answer of another shape fails naming the field, and records nothing", async () => {
  const s = seed();
  s.state.entries = [{ id: "e1", subnet: 24 }];
  const t = runner(s);
  await assertRejects(() => t.run("sync"), Error, "0.ip");
  assertEquals(t.written(), []);
});

Deno.test("a large replace never holds more than one batch above the larger of before and after", async () => {
  const s = seed();
  const address = (net: string, i: number) =>
    `${net}.${Math.floor(i / 250)}.${i % 250}`;
  s.state.entries = Array.from({ length: 2500 }, (_, i) => ({
    id: `e${i}`,
    ip: address("10.1", i),
    negated: "0",
  }));
  const t = runner(s);
  await t.run("ensureAclEntries", {
    acl: "office",
    entries: Array.from({ length: 2500 }, (_, i) => ({
      ip: address("10.2", i),
    })),
    replace: true,
  });
  let held = 2500;
  let peak = held;
  for (const { entries } of t.changes()) {
    assert(entries.length <= BATCH_SIZE);
    const kinds = entries.map((e: Row) => e.op);
    assertEquals(kinds, kinds.toSorted(), "creates come before deletes");
    for (const op of kinds) {
      held += op === "create" ? 1 : -1;
      peak = Math.max(peak, held);
    }
  }
  assertEquals(held, 2500);
  assert(peak <= 2500 + BATCH_SIZE, `held ${peak}`);
  assertEquals(s.state.entries.length, 2500);
});

Deno.test("the order holds for any mix of updates, creates and deletes", () => {
  const items = (prefix: string, n: number, value: string) =>
    Array.from({ length: n }, (_, i) => [`${prefix}${i}`, value]);
  for (
    const [updates, creates, deletes] of [
      [0, 3000, 3000],
      [300, 2500, 900],
      [999, 900, 4000],
      [1500, 1, 2100],
      [7, 0, 1200],
      [0, 1200, 0],
    ]
  ) {
    const { ops } = planItems(
      Object.fromEntries([
        ...items("u", updates, "old"),
        ...items("d", deletes, "x"),
      ]),
      Object.fromEntries([
        ...items("u", updates, "new"),
        ...items("c", creates, "x"),
      ]),
      true,
    );
    const count = (effect: string) =>
      ops.filter((o) => o.effect === effect).length;
    assertEquals(
      [count("updated"), count("created"), count("deleted")],
      [updates, creates, deletes],
    );
    assert(ops.slice(0, updates).every((o) => o.effect === "updated"));
    const before = updates + deletes;
    let held = before;
    let peak = held;
    for (const { effect } of ops) {
      held += effect === "created" ? 1 : effect === "deleted" ? -1 : 0;
      peak = Math.max(peak, held);
    }
    assert(peak <= Math.max(before, updates + creates) + BATCH_SIZE);
  }
});

Deno.test("emptying an ACL or dictionary needs confirm, and a dry run of it does not", async () => {
  const s = seed();
  const t = runner(s);
  const acl = { acl: "office", entries: [], replace: true };
  const dictionary = { dictionary: "settings", items: {}, replace: true };
  await assertRejects(
    () => t.run("ensureAclEntries", acl),
    Error,
    "confirm: true",
  );
  await assertRejects(
    () => t.run("ensureDictionaryItems", dictionary),
    Error,
    "confirm: true",
  );
  assertEquals(s.fastly.calls, []);
  await t.run("ensureAclEntries", { ...acl, dryRun: true });
  await t.run("ensureDictionaryItems", { ...dictionary, dryRun: true });
  assertEquals(t.changes(), []);
  await t.run("ensureAclEntries", { ...acl, confirm: true });
  await t.run("ensureDictionaryItems", { ...dictionary, confirm: true });
  assertEquals([s.state.entries, s.state.items], [[], {}]);
});

Deno.test("values go in the argument that fits the dictionary", async () => {
  const t = runner(seed());
  await assertRejects(
    () =>
      t.run("ensureDictionaryItems", {
        dictionary: "private",
        items: { a: "1" },
      }),
    Error,
    "secretItems",
  );
  await assertRejects(
    () =>
      t.run("ensureDictionaryItems", {
        dictionary: "settings",
        secretItems: { a: "1" },
      }),
    Error,
    "in items",
  );
});
