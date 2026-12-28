import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.19";
import {
  encodeFields,
  kindOf,
  KINDS,
  kindsFor,
  objectProblems,
  redact,
  REDACTED,
  sameValue,
} from "./objects.ts";

Deno.test("every secret a kind names is one of its fields", () => {
  for (const [name, kind] of Object.entries(KINDS)) {
    for (const s of kind.secret) {
      assertEquals(s in kind.fields, true, `${name}.${s}`);
    }
  }
});

Deno.test("every field that sounds like a secret is listed as one", () => {
  for (const [name, kind] of Object.entries(KINDS)) {
    for (const f of Object.keys(kind.fields)) {
      if (
        /password|token|secret_key|access_key|client_key$/.test(f) &&
        name !== "rate-limiters"
      ) {
        assertEquals(kind.secret.includes(f), true, `${name}.${f}`);
      }
    }
  }
});

Deno.test("a Compute service has backends and logging, but no VCL", () => {
  const kinds = kindsFor("wasm");
  assertEquals(kinds.includes("backend"), true);
  assertEquals(kinds.includes("logging/https"), true);
  assertEquals(kinds.includes("vcl"), false);
  assertEquals(kindsFor("vcl").length, Object.keys(KINDS).length);
});

Deno.test("values are the same whatever form Fastly gives them in", () => {
  assertEquals(sameValue("int", "443", 443), true);
  assertEquals(sameValue("bool01", "1", true), true);
  assertEquals(sameValue("bool", null, false), true);
  assertEquals(sameValue("string", null, ""), true);
  assertEquals(sameValue("string", "a", "b"), false);
  assertEquals(sameValue("list", ["b", "a"], ["a", "b"]), true);
  assertEquals(sameValue("int", null, 0), false);
});

Deno.test("a backend is JSON where an empty field is null", () => {
  assertEquals(
    encodeFields("backend", {
      port: 443,
      use_ssl: true,
      shield: "",
      ssl_sni_hostname: null,
    }),
    { json: { port: 443, use_ssl: "1", shield: null, ssl_sni_hostname: null } },
  );
});

Deno.test("other kinds are forms, with lists as each endpoint takes them", () => {
  assertEquals(
    encodeFields("header", { ignore_if_set: false, src: null, priority: 10 }),
    {
      form: { ignore_if_set: "0", src: "", priority: "10" },
    },
  );
  assertEquals(encodeFields("healthcheck", { headers: ["A: b"] }), {
    form: { headers: '["A: b"]' },
  });
  assertEquals(
    encodeFields("rate-limiters", {
      client_key: ["req.http.X", "client.ip"],
      response: { content: "no", content_type: "text/plain", status: 429 },
    }),
    {
      form: {
        "client_key[]": ["req.http.X", "client.ip"],
        "response[content]": "no",
        "response[content_type]": "text/plain",
        "response[status]": "429",
      },
    },
  );
});

Deno.test("redact hides a secret that is set and shows one that is not", () => {
  assertEquals(
    redact("logging/splunk", {
      name: "s",
      token: "t0p",
      url: "https://example.com",
      tls_client_key: null,
    }),
    {
      name: "s",
      token: REDACTED,
      url: "https://example.com",
      tls_client_key: null,
    },
  );
});

Deno.test("problems name the object and the field, never a value", () => {
  assertEquals(objectProblems("backend", { name: "o", port: 443 }), []);
  assertEquals(objectProblems("backend", { name: "o", shield: null }), []);
  assertEquals(objectProblems("backend", { name: "o", port: "hunter2" }), [
    "backend o: port must be a whole number",
  ]);
  assertEquals(
    objectProblems("acl", { name: "a", nope: 1 })[0].startsWith(
      "acl a: there is no field nope",
    ),
    true,
  );
  assertEquals(
    objectProblems("backend", { name: "o", ssl_client_key: REDACTED }).length,
    1,
  );
  assertEquals(objectProblems("backend", {}).length, 1);
});

Deno.test("an unknown kind fails and lists the kinds, also one every object has", () => {
  assertThrows(() => kindOf("backends"), Error, "backend, ");
  assertThrows(() => kindOf("constructor"), Error, "There is no kind");
});

Deno.test("what Fastly rewrites counts as the same", () => {
  assertEquals(
    sameValue("string", "-----END KEY-----", "-----END KEY-----\n"),
    true,
  );
  assertEquals(sameValue("list", ["Foo: Bar"], ["Foo:Bar"]), true);
});

Deno.test("Fastly's default is a state of its own for a switch that has one", () => {
  assertEquals(sameValue("boolOrDefault", null, false), false);
  assertEquals(sameValue("boolOrDefault", null, null), true);
  assertEquals(
    encodeFields("backend", {
      ssl_enable_pq_kex: null,
      tcp_keepalive_enable: false,
    }),
    {
      json: { ssl_enable_pq_kex: null, tcp_keepalive_enable: false },
    },
  );
});

Deno.test("two backend fields are cleared with an empty text", () => {
  assertEquals(
    encodeFields("backend", {
      comment: null,
      request_condition: "",
      shield: "",
    }),
    {
      json: { comment: "", request_condition: "", shield: null },
    },
  );
});

Deno.test("what cannot converge is refused: a cleared default, half a response", () => {
  assertEquals(objectProblems("gzip", { name: "g", extensions: null }), [
    "gzip g: extensions cannot be cleared, Fastly puts its default back",
  ]);
  assertEquals(
    objectProblems("rate-limiters", { name: "r", response: { status: 429 } })
      .length,
    1,
  );
});

Deno.test("the placement of logging is cleared with null, which takes JSON", () => {
  assertEquals(
    encodeFields("logging/s3", { placement: null, period: 5, path: null }),
    { json: { placement: null, period: 5, path: "" } },
  );
  assertEquals(encodeFields("logging/s3", { period: 5 }), {
    form: { period: "5" },
  });
});

Deno.test("a backend field with a default cannot be cleared", () => {
  assertEquals(objectProblems("backend", { name: "o", port: null }), [
    "backend o: port cannot be cleared, Fastly puts its default back",
  ]);
});

Deno.test("the user name and password in the URL of a logging endpoint are not stored", () => {
  const shown = redact("logging/elasticsearch", {
    name: "l",
    url: "https://u:s3cret@logs.example.com/x@y",
  });
  assertEquals(shown.url, "https://(redacted)@logs.example.com/x@y");
  assertEquals(objectProblems("logging/elasticsearch", shown).length, 1);
});
