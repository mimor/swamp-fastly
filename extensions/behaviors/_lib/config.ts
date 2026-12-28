/**
 * Reading, comparing and changing the configuration of a service.
 *
 * Fastly keeps a configuration as numbered versions. A version that has been
 * active is locked, so a change is made on a draft: a clone of the version it
 * starts from. Traffic is not touched before the draft is activated.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  type FastlyClient,
  mapLimit,
  type RequestOptions,
  seg,
} from "./client.ts";
import {
  type ConfigObject,
  encodeFields,
  KIND_NAMES,
  kindOf,
  kindsFor,
  objectProblems,
  redact,
  REDACTED,
  sameValue,
  toObject,
} from "./objects.ts";
import {
  activeVersion,
  readVersions,
  type Service,
  toVersion,
  type Version,
  versionPath,
} from "./service.ts";

/** How many reads run at once. */
const CONCURRENCY = 8;

/** The service-wide settings, by the name the behavior gives them. */
export const SettingsSchema = z.object({
  default_host: z.string().optional().describe("Host for requests without one"),
  default_ttl: z.number().int().min(0).optional()
    .describe("Seconds to cache what says nothing itself"),
  stale_if_error: z.boolean().optional()
    .describe("Serve stale when the origin is down"),
  stale_if_error_ttl: z.number().int().min(0).optional()
    .describe("Seconds stale may be served when the origin is down"),
});

/** The defaults of the Image Optimizer. */
export const ImageOptimizerSchema = z.object({
  resize_filter: z.string().optional(),
  webp: z.boolean().optional(),
  webp_quality: z.number().int().optional(),
  jpeg_type: z.string().optional(),
  jpeg_quality: z.number().int().optional(),
  upscale: z.boolean().optional(),
  allow_video: z.boolean().optional(),
});

/** What a Compute version says of its package. */
export const PackageSchema = z.object({
  name: z.string().nullable(),
  language: z.string().nullable(),
  size: z.number().nullable(),
  hashsum: z.string().nullable(),
  filesHash: z.string().nullable(),
});

/** The configuration of one version, secrets included. Never store it as is. */
export type Config = {
  objects: Record<string, ConfigObject[]>;
  settings: Record<string, unknown> | null;
  http3: boolean;
  imageOptimizer: Record<string, unknown> | null;
  package: z.infer<typeof PackageSchema> | null;
};

/** What a caller wants a configuration to have. */
export type Desired = {
  objects?: Record<string, Record<string, unknown>[]>;
  /** Kinds of which every object not given is deleted. */
  replaceKinds?: string[];
  settings?: Record<string, unknown>;
  http3?: boolean;
  imageOptimizer?: Record<string, unknown>;
};

/** One change to one object, or to a part there is only one of. */
export type Change = {
  action: "create" | "update" | "delete";
  /** A kind, or settings, http3 or image_optimizer. */
  kind: string;
  name: string;
  from: Record<string, unknown>;
  to: Record<string, unknown>;
};

/** A change as it is stored: without secrets. */
export const ChangeSchema = z.object({
  action: z.enum(["create", "update", "delete"]),
  kind: z.string(),
  name: z.string(),
  from: z.record(z.string(), z.unknown())
    .describe("The fields that change, as they were"),
  to: z.record(z.string(), z.unknown())
    .describe("The fields that change, as they become"),
});

/** Fields that Fastly fixes when the object is made. */
const FIXED: Record<string, string[]> = {
  condition: ["type"],
  snippet: ["dynamic"],
  resource: ["resource_id"],
};

const Answer = z.record(z.string(), z.unknown());

/** The answers for the objects of one kind in a version. */
async function readKind(
  client: FastlyClient,
  base: string,
  kind: string,
): Promise<Record<string, unknown>[]> {
  const path = `${base}/${kind}`;
  return expectShape(
    z.array(Answer),
    await client.get(path),
    `GET ${path}`,
  );
}

/** Read everything a version is configured with. */
export async function readConfig(
  client: FastlyClient,
  service: Service,
  version: number,
): Promise<Config> {
  const base = versionPath(service.id, version);
  const kinds = kindsFor(service.type);
  const vcl = service.type === "vcl";
  const lists = await mapLimit(
    kinds,
    CONCURRENCY,
    async (kind) =>
      (await readKind(client, base, kind))
        .map((o) => toObject(kind, o))
        .sort((a, b) => a.name.localeCompare(b.name)),
  );
  const objects = Object.fromEntries(kinds.map((k, i) => [k, lists[i]]));
  const one = async (part: string) => {
    const answer = await client.find(`${base}/${part}`);
    return answer === null
      ? null
      : expectShape(Answer, answer, `GET ${base}/${part}`);
  };
  const [settings, http3, optimizer, pkg] = await Promise.all([
    vcl ? one("settings") : null,
    vcl ? one("http3") : null,
    one("image_optimizer_default_settings"),
    vcl ? null : one("package"),
  ]);
  return {
    objects,
    settings: settings && toSettings(settings),
    http3: http3 !== null,
    imageOptimizer: optimizer && pick(optimizer, ImageOptimizerSchema.shape),
    package: pkg && toPackage(pkg),
  };
}

function pick(from: Record<string, unknown>, shape: object) {
  return Object.fromEntries(
    Object.keys(shape).filter((k) => from[k] != null).map((k) => [k, from[k]]),
  );
}

function toSettings(answer: Record<string, unknown>): Record<string, unknown> {
  const of = (k: string) => answer[`general.${k}`];
  const flag = of("stale_if_error");
  return {
    default_host: String(of("default_host") ?? ""),
    default_ttl: Number(of("default_ttl") ?? 0),
    stale_if_error: flag === true || flag === 1 || flag === "1" ||
      flag === "true",
    stale_if_error_ttl: Number(of("stale_if_error_ttl") ?? 0),
  };
}

function toPackage(
  answer: Record<string, unknown>,
): z.infer<typeof PackageSchema> {
  const m = (answer.metadata ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => typeof v === "string" ? v : null;
  return {
    name: text(m.name),
    language: text(m.language),
    size: typeof m.size === "number" ? m.size : null,
    hashsum: text(m.hashsum),
    filesHash: text(m.files_hash),
  };
}

/** The same configuration without its secrets, fit to store. */
export function redactConfig(config: Config): Config {
  return {
    ...config,
    objects: Object.fromEntries(
      Object.entries(config.objects)
        .map(([kind, list]) => [kind, list.map((o) => redact(kind, o))]),
    ),
  };
}

/** The same changes without their secrets, fit to store. */
export function redactChanges(
  changes: readonly Change[],
): z.infer<typeof ChangeSchema>[] {
  return changes.map((c) => {
    if (!KIND_NAMES.includes(c.kind)) return c;
    const hide = (o: Record<string, unknown>) => {
      const { name: _, ...fields } = redact(c.kind, { name: c.name, ...o });
      return fields;
    };
    return { ...c, from: hide(c.from), to: hide(c.to) };
  });
}

/** Refuse what is asked when it cannot be done, before anything is read. */
export function checkDesired(serviceType: string, desired: Desired): void {
  const allowed = kindsFor(serviceType);
  const problems: string[] = [];
  const kinds = [
    ...Object.keys(desired.objects ?? {}),
    ...(desired.replaceKinds ?? []),
  ];
  for (const kind of new Set(kinds)) {
    kindOf(kind);
    if (!allowed.includes(kind)) {
      problems.push(`a Compute service has no ${kind}`);
    }
  }
  for (const [kind, list] of Object.entries(desired.objects ?? {})) {
    const names = new Set<unknown>();
    for (const object of list) {
      problems.push(...objectProblems(kind, object));
      if (names.has(object.name)) {
        problems.push(`${kind} ${object.name} is given twice`);
      }
      names.add(object.name);
    }
  }
  if (serviceType !== "vcl") {
    for (const part of ["settings", "http3"] as const) {
      if (desired[part] !== undefined) {
        problems.push(`a Compute service has no ${part}`);
      }
    }
  }
  for (const kind of desired.replaceKinds ?? []) {
    if (!desired.objects?.[kind]) {
      problems.push(
        `replaceKinds names ${kind}, but objects does not. Give an empty list to delete them all`,
      );
    }
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
}

/** The changes that give a configuration what is desired, in no order yet. */
export function planChanges(config: Config, desired: Desired): Change[] {
  const changes: Change[] = [];
  for (const [kind, list] of Object.entries(desired.objects ?? {})) {
    const held = config.objects[kind] ?? [];
    for (const { name: given, ...wanted } of list) {
      const name = String(given);
      const now = held.find((o) => o.name === name);
      if (now) {
        const change = planUpdate(kind, name, now, wanted, list);
        if (change) changes.push(change);
      } else {
        changes.push({ action: "create", kind, name, from: {}, to: wanted });
      }
    }
    if (desired.replaceKinds?.includes(kind)) {
      const keep = new Set(list.map((o) => o.name));
      changes.push(...planDeletes(kind, held.filter((o) => !keep.has(o.name))));
    }
  }
  const single = (
    kind: string,
    now: Record<string, unknown> | null,
    wanted: Record<string, unknown> | undefined,
  ) => {
    const fields = Object.entries(wanted ?? {})
      .filter(([k, v]) => v !== undefined && now?.[k] !== v)
      .map(([k]) => k);
    if (fields.length === 0) return;
    changes.push({
      action: "update",
      kind,
      name: kind,
      from: Object.fromEntries(fields.map((k) => [k, now?.[k] ?? null])),
      to: Object.fromEntries(fields.map((k) => [k, wanted![k]])),
    });
  };
  single("settings", config.settings, desired.settings);
  single("image_optimizer", config.imageOptimizer, desired.imageOptimizer);
  if (desired.http3 !== undefined && desired.http3 !== config.http3) {
    changes.push({
      action: desired.http3 ? "create" : "delete",
      kind: "http3",
      name: "http3",
      from: {},
      to: {},
    });
  }
  return changes;
}

function planUpdate(
  kind: string,
  name: string,
  now: ConfigObject,
  wanted: Record<string, unknown>,
  list: Record<string, unknown>[],
): Change | null {
  const { fields } = kindOf(kind);
  const differs = Object.keys(wanted).filter((f) => {
    // The content of a dynamic snippet is not part of a version.
    if (kind === "snippet" && f === "content" && Number(now.dynamic) === 1) {
      return false;
    }
    return !sameValue(fields[f], now[f], wanted[f]);
  });
  const fixed = differs.filter((f) => FIXED[kind]?.includes(f));
  if (fixed.length > 0) {
    throw new Error(
      `${kind} ${name}: ${fixed.join(", ")} cannot be changed. ` +
        "Delete it and create it again.",
    );
  }
  if (kind === "vcl" && differs.includes("main") && !wanted.main) {
    if (!list.some((o) => o.name !== name && o.main === true)) {
      throw new Error(
        `vcl ${name} is the main one. Make another one main instead.`,
      );
    }
    differs.splice(differs.indexOf("main"), 1);
  }
  if (differs.length === 0) return null;
  return {
    action: "update",
    kind,
    name,
    from: Object.fromEntries(differs.map((f) => [f, now[f] ?? null])),
    to: Object.fromEntries(differs.map((f) => [f, wanted[f]])),
  };
}

/** Changes that delete these objects. */
export function planDeletes(
  kind: string,
  held: readonly ConfigObject[],
): Change[] {
  return held.map(({ name, ...from }) => ({
    action: "delete",
    kind,
    name,
    from,
    to: {},
  }));
}

/**
 * The changes in an order Fastly accepts: what is referred to is made before
 * what refers to it, and deleted after it.
 */
export function orderChanges(changes: readonly Change[]): Change[] {
  const rank = (c: Change) => {
    const i = KIND_NAMES.indexOf(c.kind);
    return i < 0 ? KIND_NAMES.length : i;
  };
  const makes = changes.filter((c) => c.action !== "delete");
  const deletes = changes.filter((c) => c.action === "delete");
  return [
    ...makes.toSorted((a, b) => rank(a) - rank(b)),
    ...deletes.toSorted((a, b) => rank(b) - rank(a)),
  ];
}

/** Make one change to a draft. */
async function applyChange(
  client: FastlyClient,
  base: string,
  change: Change,
): Promise<void> {
  const { action, kind, name } = change;
  if (kind === "settings") {
    const form = Object.fromEntries(
      Object.entries(change.to).map(([k, v]) => [`general.${k}`, String(v)]),
    );
    await client.request("PUT", `${base}/settings`, { form });
    return;
  }
  if (kind === "image_optimizer") {
    await client.request("PATCH", `${base}/image_optimizer_default_settings`, {
      json: change.to,
    });
    return;
  }
  if (kind === "http3") {
    await client.request(
      action === "create" ? "POST" : "DELETE",
      `${base}/http3`,
    );
    return;
  }

  const path = `${base}/${kind}`;
  if (action === "delete") {
    await client.request("DELETE", await objectPath(client, base, kind, name));
    return;
  }
  // These two are not set as fields of the object but by calls of their own.
  const { backends, main, ...plain } = change.to;
  const fields = {
    ...plain,
    ...(kind !== "director" && backends !== undefined ? { backends } : {}),
    ...(kind !== "vcl" && main !== undefined ? { main } : {}),
  };
  if (action === "create") {
    const all = {
      name,
      ...Object.fromEntries(
        // Fastly refuses some fields when they are there but empty.
        Object.entries(fields).filter(([, v]) => v !== null && v !== ""),
      ),
      ...(kind === "vcl" && main !== undefined ? { main } : {}),
    };
    await client.request("POST", path, encodeFields(kind, all));
  } else {
    if (Object.keys(fields).length > 0) {
      const options: RequestOptions = encodeFields(kind, fields);
      await client.request(
        "PUT",
        await objectPath(client, base, kind, name),
        options,
      );
    }
    if (kind === "vcl" && main === true) {
      await client.request("PUT", `${path}/${seg(name)}/main`);
    }
  }
  if (kind === "director" && backends !== undefined) {
    const before = (change.from.backends ?? []) as string[];
    const after = (backends ?? []) as string[];
    const at = (b: string) => `${path}/${seg(name)}/backend/${seg(b)}`;
    for (const b of after.filter((b) => !before.includes(b))) {
      await client.request("POST", at(b));
    }
    for (const b of before.filter((b) => !after.includes(b))) {
      await client.request("DELETE", at(b));
    }
  }
}

/**
 * The path of one object. Rate limiters and resource links go by an id, which
 * is looked up in the draft because a clone can give them new ones.
 */
async function objectPath(
  client: FastlyClient,
  base: string,
  kind: string,
  name: string,
): Promise<string> {
  if (kind !== "rate-limiters" && kind !== "resource") {
    return `${base}/${kind}/${seg(name)}`;
  }
  const found = (await readKind(client, base, kind))
    .find((o) => o.name === name);
  if (typeof found?.id !== "string") {
    throw new Error(`The draft has no ${kind} ${name}`);
  }
  return kind === "resource"
    ? `${base}/resource/${seg(found.id)}`
    : `/rate-limiters/${seg(found.id)}`;
}

/** How a change to a service ended. */
export type Outcome = {
  status:
    | "planned"
    | "unchanged"
    | "drafted"
    | "activated"
    | "invalid"
    | "failed"
    | "unknown";
  /** The version that was changed, once there is one. */
  version: number | null;
  applied: Change[];
  validation: string | null;
  error: string | null;
};

/** Whether Fastly finds a version fit to activate, and what it says of it. */
export async function validateVersion(
  client: FastlyClient,
  serviceId: string,
  version: number,
): Promise<{ valid: boolean; message: string | null }> {
  const path = `${versionPath(serviceId, version)}/validate`;
  const answer = expectShape(
    z.object({ status: z.string(), msg: z.string().nullish() }),
    await client.get(path),
    `GET ${path}`,
  );
  return { valid: answer.status === "ok", message: answer.msg || null };
}

/** Make a draft: a clone of a version, with the same configuration. */
export async function cloneVersion(
  client: FastlyClient,
  serviceId: string,
  version: number,
): Promise<Version> {
  const path = `${versionPath(serviceId, version)}/clone`;
  return toVersion(await client.request("PUT", path), `PUT ${path}`);
}

/**
 * Make changes on a draft, have Fastly validate it, and activate it when
 * asked. A version that is locked or in use is cloned; an open draft is
 * changed in place. Never throws for what Fastly refuses: the outcome says
 * how far it came, so that it can be recorded.
 */
export async function runChange(
  client: FastlyClient,
  service: Service,
  base: Version,
  changes: readonly Change[],
  options: {
    activate: boolean;
    comment?: string;
    /** Work besides the changes, such as uploading a package. */
    extra?: (base: string) => Promise<void>;
  },
): Promise<Outcome> {
  const outcome: Outcome = {
    status: "failed",
    version: null,
    applied: [],
    validation: null,
    error: null,
  };
  const activeBefore = activeVersion(service.versions)?.number;
  try {
    // With nothing to change the version itself can go live, no clone needed.
    const open = (changes.length === 0 && !options.extra) ||
      (!base.locked && !base.active && !base.staging);
    const draft = open
      ? base
      : await cloneVersion(client, service.id, base.number);
    outcome.version = draft.number;
    const path = versionPath(service.id, draft.number);
    if (options.comment !== undefined) {
      await client.request("PUT", path, { form: { comment: options.comment } });
    }
    for (const change of orderChanges(changes)) {
      await applyChange(client, path, change);
      outcome.applied.push(change);
    }
    await options.extra?.(path);

    const { valid, message } = await validateVersion(
      client,
      service.id,
      draft.number,
    );
    outcome.validation = message;
    if (!valid) {
      outcome.status = "invalid";
      outcome.error = `Fastly finds version ${draft.number} invalid: ${
        message ?? "no explanation"
      }`;
      return outcome;
    }
    if (!options.activate) {
      outcome.status = "drafted";
      return outcome;
    }
    // Activating now would undo what someone else activated in the meantime.
    const activeNow = activeVersion(await readVersions(client, service.id))
      ?.number;
    if (activeNow !== activeBefore) {
      throw new Error(
        `Version ${
          activeNow ?? "none"
        } became active while version ${draft.number} was made from ${base.number}. It is left as a draft`,
      );
    }
    outcome.status = await activate(client, service.id, draft.number);
  } catch (e) {
    outcome.error = e instanceof Error ? e.message : String(e);
    if (e instanceof ActivationUnknown) outcome.status = "unknown";
  }
  return outcome;
}

/**
 * Activate a version. When the call fails it may still have been carried out,
 * so the versions are read again before it is called a failure.
 */
export async function activate(
  client: FastlyClient,
  serviceId: string,
  number: number,
): Promise<"activated"> {
  try {
    await client.request("PUT", `${versionPath(serviceId, number)}/activate`);
    return "activated";
  } catch (e) {
    const said = e instanceof Error ? e.message : String(e);
    let versions: Version[];
    try {
      versions = await readVersions(client, serviceId);
    } catch {
      throw new ActivationUnknown(
        `${said}. Whether version ${number} is active could not be read`,
      );
    }
    if (activeVersion(versions)?.number === number) return "activated";
    throw e;
  }
}

/** Activating failed in a way that leaves open whether it happened. */
class ActivationUnknown extends Error {}

/** Every difference between two configurations, as changes from a to b. */
export function diffConfigs(a: Config, b: Config): Change[] {
  const objects = Object.fromEntries(
    Object.keys({ ...a.objects, ...b.objects }).map((kind) => {
      const { fields } = kindOf(kind);
      const list = (b.objects[kind] ?? []).map((o) => {
        const now = a.objects[kind]?.find((x) => x.name === o.name);
        const all = Object.keys({ ...now, ...o }).filter((f) => f !== "name");
        // A field only one side has counts as empty on the other.
        return Object.fromEntries([
          ["name", o.name],
          ...all.filter((f) => !now || !sameValue(fields[f], now[f], o[f]))
            .map((f) => [f, o[f] ?? null]),
        ]);
      });
      return [kind, list];
    }),
  );
  const changes: Change[] = [];
  for (const [kind, list] of Object.entries(objects)) {
    const held = a.objects[kind] ?? [];
    for (const { name, ...to } of list) {
      const now = held.find((o) => o.name === name);
      if (now && Object.keys(to).length === 0) continue;
      changes.push({
        action: now ? "update" : "create",
        kind,
        name: String(name),
        from: now
          ? Object.fromEntries(Object.keys(to).map((f) => [f, now[f] ?? null]))
          : {},
        to,
      });
    }
    const names = new Set(list.map((o) => o.name));
    changes.push(...planDeletes(kind, held.filter((o) => !names.has(o.name))));
  }
  return [
    ...changes,
    ...planChanges({ ...a, objects: {} }, {
      settings: b.settings ?? undefined,
      imageOptimizer: both(a.imageOptimizer, b.imageOptimizer),
      http3: b.http3,
    }),
    ...(a.package?.hashsum === b.package?.hashsum &&
        a.package?.filesHash === b.package?.filesHash
      ? []
      : [{
        action: "update" as const,
        kind: "package",
        name: "package",
        from: { ...a.package },
        to: { ...b.package },
      }]),
  ];
}

/** The fields of b, and null for those only a has. */
function both(
  a: Record<string, unknown> | null,
  b: Record<string, unknown> | null,
): Record<string, unknown> {
  const empty = Object.fromEntries(Object.keys(a ?? {}).map((k) => [k, null]));
  return { ...empty, ...b };
}

/**
 * What a caller asked that this change does not do, to be told and recorded:
 * the content of a dynamic snippet that exists is not part of a version.
 */
export function ignoredFields(config: Config, desired: Desired): string[] {
  return (desired.objects?.snippet ?? [])
    .filter((wanted) =>
      wanted.content != null &&
      config.objects.snippet?.some((s) =>
        s.name === wanted.name && Number(s.dynamic) === 1
      )
    )
    .map((s) =>
      `the content of dynamic snippet ${s.name} was not compared or set: use setSnippetContent of @mimor/fastly/edge-data`
    );
}

/**
 * The objects with their secret fields added. Refuses a secret among the
 * ordinary fields, where swamp would not know to keep it out of its records.
 */
export function withSecrets(
  objects: NonNullable<Desired["objects"]>,
  secrets: Record<string, Record<string, Record<string, string>>>,
): NonNullable<Desired["objects"]> {
  const problems: string[] = [];
  for (const [kind, list] of Object.entries(objects)) {
    for (const object of list) {
      for (const field of kindOf(kind).secret) {
        if (object[field] !== undefined && object[field] !== null) {
          problems.push(
            `${kind} ${object.name}: ${field} is a secret, give it in secrets`,
          );
        }
      }
    }
  }
  for (const [kind, byName] of Object.entries(secrets)) {
    for (const [name, fields] of Object.entries(byName)) {
      if (!objects[kind]?.some((o) => o.name === name)) {
        problems.push(`secrets names ${kind} ${name}, but objects does not`);
      }
      for (const field of Object.keys(fields)) {
        if (!kindOf(kind).secret.includes(field)) {
          problems.push(
            `${kind} ${name}: ${field} is not a secret, give it in objects`,
          );
        }
      }
    }
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  return Object.fromEntries(
    Object.entries(objects).map(([kind, list]) => [
      kind,
      list.map((o) => ({ ...o, ...secrets[kind]?.[String(o.name)] })),
    ]),
  );
}

/** The same text without the secrets that the changes send, should it quote one. */
export function withoutSecrets(
  text: string | null,
  changes: readonly Change[],
): string | null {
  if (text === null) return null;
  const secrets = changes
    .filter((c) => KIND_NAMES.includes(c.kind))
    .flatMap((c) => kindOf(c.kind).secret.map((field) => c.to[field]))
    .filter((s): s is string => typeof s === "string" && s.trim() !== "")
    .map((s) => s.trim())
    .sort((a, b) => b.length - a.length);
  return secrets.reduce((t, s) => t.replaceAll(s, REDACTED), text);
}
