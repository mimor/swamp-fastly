/**
 * Changing sets of items in batches, shared by the `edge-data` and `store`
 * behaviors: what differs, sending it, and recording how far it got.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { FastlyApiError } from "./client.ts";

/** The most operations Fastly takes in one batch. */
export const BATCH_SIZE = 1000;

/** What one operation does. An upsert is one whose old state is unknown. */
export type Effect = "created" | "updated" | "upserted" | "deleted";

/** One operation of a batch: what it does, to what, and what Fastly is sent. */
export type Op = {
  effect: Effect;
  /** What the change record calls the item: a key or an address, no value. */
  label: string;
  body: Record<string, unknown>;
};

/** The operations that make a set as asked, and how many items already were. */
export type Plan = { ops: Op[]; unchanged: number };

/** The fields of a change record that say what was, or would be, changed. */
export const OutcomeFields = {
  dryRun: z.boolean().describe("true when nothing was sent"),
  complete: z.boolean().describe(
    "false when the change stopped part-way; the lists hold what was done",
  ),
  created: z.array(z.string()),
  updated: z.array(z.string()),
  upserted: z.array(z.string()).describe(
    "Written without knowing whether they were there or differed",
  ),
  deleted: z.array(z.string()),
  absent: z.array(z.string()).describe("Asked to delete, but not there"),
  unchanged: z.number().describe("Items that already were as asked"),
  remaining: z.number().describe("Operations not confirmed as done"),
};

/** The outcome part of a change record. */
export type Outcome = {
  dryRun: boolean;
  complete: boolean;
  created: string[];
  updated: string[];
  upserted: string[];
  deleted: string[];
  absent: string[];
  unchanged: number;
  remaining: number;
};

/** The outcome after the first `done` of `ops`; a dry run lists them all. */
export function outcome(
  ops: readonly Pick<Op, "effect" | "label">[],
  options: {
    done?: number;
    dryRun?: boolean;
    unchanged?: number;
    absent?: string[];
  } = {},
): Outcome {
  const done = options.done ?? ops.length;
  const labels = (effect: Effect) =>
    ops.slice(0, done).filter((o) => o.effect === effect).map((o) => o.label);
  return {
    dryRun: options.dryRun ?? false,
    complete: done === ops.length,
    created: labels("created"),
    updated: labels("updated"),
    upserted: labels("upserted"),
    deleted: labels("deleted"),
    absent: options.absent ?? [],
    unchanged: options.unchanged ?? 0,
    remaining: ops.length - done,
  };
}

/** What the key-value sets need changed, dictionaries and Config Stores alike. */
export function planItems(
  existing: Record<string, string> | null,
  wanted: Record<string, string>,
  replace: boolean,
): Plan {
  const before = new Map(Object.entries(existing ?? {}));
  const ops: Op[] = [];
  let unchanged = 0;
  for (const [key, value] of Object.entries(wanted)) {
    if (before.get(key) === value) {
      unchanged++;
      continue;
    }
    ops.push({
      effect: existing === null
        ? "upserted"
        : before.has(key)
        ? "updated"
        : "created",
      label: key,
      // An upsert also holds when someone else adds or removes the key
      // between the comparison and this change.
      body: { op: "upsert", item_key: key, item_value: value },
    });
  }
  if (replace) {
    for (const key of before.keys()) {
      if (Object.hasOwn(wanted, key)) continue;
      ops.push({
        effect: "deleted",
        label: key,
        body: { op: "delete", item_key: key, item_value: "" },
      });
    }
  }
  return { ops: orderOps(ops), unchanged };
}

/**
 * The order operations are sent in: updates first, as they do not change how
 * many items are held, then batches of creates followed by deletes.
 *
 * Fastly limits how many items a set holds, by an amount that differs per
 * account, so old and new items cannot all be held at once. Half of a batch
 * is creates and half deletes while both are left, which keeps the number
 * held within one batch of the larger of before and after. The price is that
 * in a replace of several batches some old items are gone while the last new
 * ones are not there yet. Within a batch the creates still come first.
 */
export function orderOps(ops: readonly Op[]): Op[] {
  const ordered = ops.filter((o) => o.effect === "updated");
  const deletes = ops.filter((o) => o.effect === "deleted");
  const creates = ops.filter((o) =>
    o.effect === "created" || o.effect === "upserted"
  );
  let c = 0;
  let d = 0;
  while (c < creates.length || d < deletes.length) {
    const room = BATCH_SIZE - ordered.length % BATCH_SIZE;
    // Room the deletes do not need goes to creates, and the other way round.
    const create = Math.min(
      creates.length - c,
      Math.max(Math.ceil(room / 2), room - (deletes.length - d)),
    );
    const remove = Math.min(deletes.length - d, room - create);
    ordered.push(...creates.slice(c, c + create));
    ordered.push(...deletes.slice(d, d + remove));
    c += create;
    d += remove;
  }
  return ordered;
}

/**
 * Send operations in batches, in order. When one fails after others went
 * through, `record` is told how many were done before the error is thrown.
 */
export async function sendBatches(
  ops: readonly Op[],
  send: (bodies: Record<string, unknown>[]) => Promise<unknown>,
  record: (done: number) => Promise<unknown>,
): Promise<void> {
  for (let done = 0; done < ops.length; done += BATCH_SIZE) {
    try {
      await send(ops.slice(done, done + BATCH_SIZE).map((o) => o.body));
    } catch (e) {
      if (done === 0) throw e;
      await record(done);
      throw stopped(done, ops.length, e);
    }
  }
}

/** The error for a change that stopped after `done` of `total` operations. */
export function stopped(done: number, total: number, cause: unknown): Error {
  const why = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Stopped after ${done} of ${total} changes, which are recorded: ${why}`,
  );
}

/** A string as base64 of its UTF-8 bytes. */
export function base64(text: string): string {
  return btoa(byteString(text));
}

/** A string with one character per UTF-8 byte, as an HTTP header carries it. */
export function byteString(text: string): string {
  let bytes = "";
  for (const b of new TextEncoder().encode(text)) {
    bytes += String.fromCharCode(b);
  }
  return bytes;
}

/** The run of characters that counts as a quote of a secret. */
const QUOTE_LENGTH = 8;

/**
 * Whether a message quotes any part of a secret, as it is, as JSON writes it
 * or in base64. A run of 8 characters counts, for a short secret half of it
 * but at least 4, and for one shorter than that the whole.
 */
export function quotesSecret(
  message: string,
  secrets: readonly string[],
): boolean {
  // The message is short and a secret may be large, so the runs of the
  // message are collected once and the secret is passed over once.
  const runs = new Map<number, Set<string>>();
  const runsOf = (length: number) => {
    let set = runs.get(length);
    if (!set) {
      set = new Set();
      for (let i = 0; i + length <= message.length; i++) {
        set.add(message.slice(i, i + length));
      }
      runs.set(length, set);
    }
    return set;
  };
  return secrets.some((s) =>
    [s, JSON.stringify(s).slice(1, -1), base64(s)].some((form) => {
      const half = Math.max(4, Math.floor(form.length / 2));
      const length = Math.min(form.length, half, QUOTE_LENGTH);
      if (length === 0) return false;
      const quoted = runsOf(length);
      for (let i = 0; i + length <= form.length; i++) {
        if (quoted.has(form.slice(i, i + length))) return true;
      }
      return false;
    })
  );
}

/**
 * Make a call that carries secrets. Should Fastly's error quote any part of
 * one, the error keeps only its status.
 */
export async function guardSecrets<T>(
  secrets: readonly string[],
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = e instanceof FastlyApiError ? ` with ${e.status}` : "";
    // What comes before Fastly's own words is the path, which holds no
    // secret but may well share a word with a large value.
    const ours = ` failed${status}: `;
    const own = status ? message.indexOf(ours) : -1;
    if (
      !quotesSecret(
        own < 0 ? message : message.slice(own + ours.length),
        secrets,
      )
    ) throw e;
    throw new Error(
      `The call to Fastly failed${status}. Its message is left out, as it may quote a value that is secret`,
    );
  }
}
