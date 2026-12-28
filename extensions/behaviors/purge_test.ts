import { assertEquals } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import { behavior } from "./purge.ts";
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

const account = () => {
  const f = fakeServices([{
    id: "a",
    name: "site",
    type: "vcl",
    comment: "",
    versions: [version(1)],
  }]);
  let n = 0;
  f.on(
    "POST",
    "/service/:id/purge",
    (c: { headers: Headers }) =>
      Object.fromEntries(
        c.headers.get("Surrogate-Key")!.split(" ").map((k) => [k, `p${n++}`]),
      ),
  );
  f.on("POST", "/service/:id/purge_all", { status: "ok" });
  f.on("POST", "/purge/www.example.com/a%20b", { status: "ok", id: "u1" });
  return f;
};

Deno.test("purgeUrl keeps the path and query, and can be soft", async () => {
  const f = account();
  const { written } = await run(f, "purgeUrl", {
    url: "https://www.example.com/a b?x=1",
    soft: true,
  });
  assertEquals(f.calls[0].query, { x: "1" });
  assertEquals(f.calls[0].headers.get("Fastly-Soft-Purge"), "1");
  assertEquals([written[0].name, written[0].data.purgeIds], ["purge-url", [
    "u1",
  ]]);
});

Deno.test("purgeKeys sends each key once, 256 to a call", async () => {
  const f = account();
  const keys = Array.from({ length: 300 }, (_, i) => `k${i}`);
  const { written } = await run(f, "purgeKeys", {
    service: "site",
    keys: [...keys, "k0"],
  });
  assertEquals(f.calls.filter((c) => c.method === "POST").length, 2);
  assertEquals(written[0].data.purgeIds.length, 300);
  assertEquals(f.calls.at(-1)!.headers.has("Fastly-Soft-Purge"), false);
});

Deno.test("purgeAll needs confirmation", async () => {
  const f = account();
  const no = await run(f, "purgeAll", { service: "site" });
  assertEquals(no.error?.message.includes("confirm: true"), true);
  assertEquals(f.calls.length, 0);
  const { written } = await run(f, "purgeAll", {
    service: "site",
    confirm: true,
  });
  assertEquals(written[0].data.scope, "all");
});

Deno.test("a key with a space or a URL without a scheme is refused", () => {
  const { purgeKeys, purgeUrl } = behavior.methods;
  assertEquals(
    purgeKeys.arguments.safeParse({ service: "s", keys: ["a b"] }).success,
    false,
  );
  assertEquals(
    purgeUrl.arguments.safeParse({ url: "www.example.com/x" }).success,
    false,
  );
});

Deno.test("what a purged URL can hide is not stored or logged", async () => {
  const f = account();
  const { written, logs } = await run(f, "purgeUrl", {
    url: "https://www.example.com/a b?sig=s3cret",
  });
  assertEquals(written[0].data.targets, [
    "https://www.example.com/a%20b?(query)",
  ]);
  assertEquals((JSON.stringify(written) + logs).includes("s3cret"), false);
  const { error } = await run(f, "purgeUrl", {
    url: "https://u:s3cret@www.example.com/",
  });
  assertEquals(error?.message.includes("s3cret"), false);
  f.failNext("POST /purge", 403, { msg: "no" });
  const refused = await run(f, "purgeUrl", {
    url: "https://www.example.com/a?sig=s3cret",
  });
  assertEquals(
    refused.error?.message,
    "Fastly POST /purge/www.example.com/a failed with 403: no",
  );
  const broken = await run(f, "purgeUrl", {
    url: "https://exa mple.com/a?sig=s3cret",
  });
  assertEquals(broken.error?.message, "url is not a valid URL");
});
