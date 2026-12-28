// Fastly services held in memory over the stand-in API: versions that can be
// cloned, locked and activated, with their objects. Only the tests import it.
import { type Call, type FakeFastly, fakeFastly, json } from "./fake_fastly.ts";

type Obj = Record<string, unknown>;

/** One version as the fake holds it. */
export type FakeVersion = {
  number: number;
  active: boolean;
  locked: boolean;
  staging: boolean;
  comment: string;
  objects: Record<string, Obj[]>;
  settings: Obj;
  http3: boolean;
  imageOptimizer: Obj | null;
  package: Obj | null;
};

/** A service as the fake holds it. */
export type FakeService = {
  id: string;
  name: string;
  type: string;
  comment: string;
  versions: FakeVersion[];
};

/** A version with nothing in it, to fill in. */
export function version(
  number: number,
  part: Partial<FakeVersion> = {},
): FakeVersion {
  return {
    number,
    active: false,
    locked: false,
    staging: false,
    comment: "",
    objects: {},
    settings: {
      "general.default_host": "",
      "general.default_ttl": 3600,
      "general.stale_if_error": false,
      "general.stale_if_error_ttl": 43200,
    },
    http3: false,
    imageOptimizer: null,
    package: null,
    ...part,
  };
}

/** The stand-in API with these services in it. */
export function fakeServices(services: FakeService[]): FakeFastly & {
  services: FakeService[];
  /** What validating a version answers; valid until it is changed. */
  validation: { status: string; msg: string };
} {
  const fake = fakeFastly();
  const on = (
    method: string,
    pattern: string,
    answer: (call: Call, ...parts: string[]) => unknown,
  ) => fake.on(method, pattern, answer);
  const validation = { status: "ok", msg: "" };
  let nextId = 1;
  const service = (id: string) => services.find((s) => s.id === id)!;
  const at = (id: string, n: string) =>
    service(id)?.versions.find((v) => v.number === Number(n));
  const missing = () => json({ msg: "Record not found" }, 404);
  const answerVersion = (v: FakeVersion) => ({
    number: v.number,
    active: v.active,
    locked: v.locked,
    staging: v.staging,
    comment: v.comment,
    service_id: "ignored",
  });
  const answerService = (s: FakeService) => ({
    id: s.id,
    name: s.name,
    type: s.type,
    comment: s.comment,
    customer_id: "customer1",
    versions: s.versions.map(answerVersion),
  });

  on("GET", "/service", (c) => {
    const size = Number(c.query.per_page);
    const from = (Number(c.query.page) - 1) * size;
    return services.slice(from, from + size).map(answerService);
  });
  on("POST", "/service", (c) => {
    const s = {
      id: `new${nextId++}`,
      name: c.body.name,
      type: c.body.type,
      comment: c.body.comment,
      versions: [version(1)],
    };
    services.push(s);
    return answerService(s);
  });
  on("PUT", "/service/:id", (c, id) => {
    Object.assign(service(id), c.body);
    return answerService(service(id));
  });
  on("DELETE", "/service/:id", (_c, id) => {
    services.splice(services.indexOf(service(id)), 1);
    return { status: "ok" };
  });
  on(
    "GET",
    "/service/:id/version",
    (_c, id) => service(id).versions.map(answerVersion),
  );
  on("PUT", "/service/:id/version/:v", (c, id, v) => {
    Object.assign(at(id, v)!, c.body);
    return answerVersion(at(id, v)!);
  });
  on("PUT", "/service/:id/version/:v/clone", (_c, id, v) => {
    const copy = structuredClone(at(id, v)!);
    // A clone gives rate limiters new ids, as Fastly does.
    for (const o of copy.objects["rate-limiters"] ?? []) o.id = `c${nextId++}`;
    const number = Math.max(...service(id).versions.map((x) => x.number)) + 1;
    const draft = {
      ...copy,
      number,
      active: false,
      locked: false,
      staging: false,
    };
    service(id).versions.push(draft);
    return answerVersion(draft);
  });
  on("PUT", "/service/:id/version/:v/lock", (_c, id, v) => {
    at(id, v)!.locked = true;
    return answerVersion(at(id, v)!);
  });

  // Objects. A locked version refuses every change, as Fastly's does.
  const guard = (id: string, v: string) =>
    at(id, v)!.locked ? json({ msg: "Version is locked" }, 422) : null;
  for (const kind of ["", "logging/"]) {
    const list = `/service/:id/version/:v/${kind}:kind`;
    on("GET", list, (_c, id, v, k) => at(id, v)?.objects[kind + k] ?? []);
    on("POST", list, (c, id, v, k) => {
      const refused = guard(id, v);
      if (refused) return refused;
      const o = { ...c.body };
      if (kind + k === "rate-limiters" || k === "resource") {
        o.id = `id${nextId++}`;
      }
      if (k === "director") o.backends = [];
      (at(id, v)!.objects[kind + k] ??= []).push(o);
      return o;
    });
    const one = `${list}/:name`;
    const find = (id: string, v: string, k: string, name: string) =>
      at(id, v)!.objects[kind + k]?.find((o) => (o.id ?? o.name) === name);
    on("PUT", one, (c, id, v, k, name) => {
      const o = find(id, v, k, name);
      if (!o) return missing();
      return guard(id, v) ?? Object.assign(o, c.body);
    });
    on("DELETE", one, (_c, id, v, k, name) => {
      const o = find(id, v, k, name);
      if (!o) return missing();
      const refused = guard(id, v);
      if (refused) return refused;
      const all = at(id, v)!.objects[kind + k];
      all.splice(all.indexOf(o), 1);
      return { status: "ok" };
    });
  }
  const directorBackend = "/service/:id/version/:v/director/:d/backend/:b";
  const director = (id: string, v: string, d: string) =>
    at(id, v)!.objects.director.find((o) => o.name === d)!;
  on("POST", directorBackend, (_c, id, v, d, b) => {
    (director(id, v, d).backends as string[]).push(b);
    return {};
  });
  on("DELETE", directorBackend, (_c, id, v, d, b) => {
    const list = director(id, v, d).backends as string[];
    list.splice(list.indexOf(b), 1);
    return { status: "ok" };
  });
  on("PUT", "/service/:id/version/:v/vcl/:name/main", (
    _c,
    id,
    v,
    name,
  ) => {
    for (const o of at(id, v)!.objects.vcl) o.main = o.name === name;
    return {};
  });
  const limiter = (id: string) =>
    services.flatMap((s) => s.versions)
      .flatMap((v) => v.objects["rate-limiters"] ?? [])
      .find((o) => o.id === id);
  on(
    "PUT",
    "/rate-limiters/:id",
    (c, id) => limiter(id) ? Object.assign(limiter(id)!, c.body) : missing(),
  );

  // The parts there is one of.
  const settings = "/service/:id/version/:v/settings";
  on("GET", settings, (_c, id, v) => at(id, v)!.settings);
  on(
    "PUT",
    settings,
    (c, id, v) => guard(id, v) ?? Object.assign(at(id, v)!.settings, c.body),
  );
  const http3 = "/service/:id/version/:v/http3";
  on("GET", http3, (_c, id, v) => at(id, v)!.http3 ? {} : missing());
  on("POST", http3, (_c, id, v) => {
    at(id, v)!.http3 = true;
    return {};
  });
  on("DELETE", http3, (_c, id, v) => {
    at(id, v)!.http3 = false;
    return { status: "ok" };
  });
  const optimizer = "/service/:id/version/:v/image_optimizer_default_settings";
  on(
    "GET",
    optimizer,
    (_c, id, v) => at(id, v)!.imageOptimizer ?? missing(),
  );
  on("PATCH", optimizer, (c, id, v) => {
    at(id, v)!.imageOptimizer = { ...at(id, v)!.imageOptimizer, ...c.body };
    return at(id, v)!.imageOptimizer;
  });
  const pkg = "/service/:id/version/:v/package";
  on("GET", pkg, (_c, id, v) => at(id, v)!.package ?? missing());
  on("PUT", pkg, (_c, id, v) => {
    at(id, v)!.package = { metadata: { name: "uploaded" } };
    return at(id, v)!.package;
  });
  // After the objects: the last route added wins, and theirs match these too.
  for (const environment of ["", "/staging"]) {
    const flag = environment ? "staging" : "active";
    on("PUT", `/service/:id/version/:v/activate${environment}`, (
      _c,
      id,
      v,
    ) => {
      for (const x of service(id).versions) x[flag] = false;
      Object.assign(at(id, v)!, { [flag]: true, locked: true });
      return answerVersion(at(id, v)!);
    });
    on("PUT", `/service/:id/version/:v/deactivate${environment}`, (
      _c,
      id,
      v,
    ) => {
      at(id, v)![flag] = false;
      return answerVersion(at(id, v)!);
    });
  }
  on("GET", "/service/:id/version/:v/validate", () => validation);

  return { ...fake, services, validation };
}
