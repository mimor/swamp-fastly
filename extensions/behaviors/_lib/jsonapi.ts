/**
 * Reading and changing things on the Fastly endpoints that speak JSON:API.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  expectShape,
  FastlyApiError,
  type FastlyClient,
  PAGE_SIZE,
  type Query,
} from "./client.ts";

/** The media type of JSON:API. */
export const JSON_API = "application/vnd.api+json";

/**
 * Fastly's own client asks for this type on every read, as filters are ignored
 * without it.
 */
const HEADERS = { "Accept": JSON_API };

/** Pages read before a list is taken to be endless. */
const MAX_PAGES = 1000;

const Ref = z.object({ id: z.string() });

/** A relationship to at most one thing. */
export const ToOne = z.object({ data: Ref.nullish() }).nullish();

/** A relationship to any number of things. */
export const ToMany = z.object({ data: z.array(Ref).nullish() }).nullish();

/** The id a relationship points at, or null. */
export function idOf(relation: z.infer<typeof ToOne>): string | null {
  return relation?.data?.id ?? null;
}

/** The ids a relationship points at, sorted. */
export function idsOf(relation: z.infer<typeof ToMany>): string[] {
  return (relation?.data ?? []).map((r) => r.id).sort();
}

/** The included things of one type. */
export function includedOf(included: unknown[], type: string): unknown[] {
  return included.filter((i) =>
    typeof i === "object" && i !== null && "type" in i && i.type === type
  );
}

/** One thing, with the related things Fastly sent along. */
export type Document = { data: unknown; included: unknown[] };

function toDocument(answer: unknown, call: string): Document {
  const One = z.object({
    data: z.record(z.string(), z.unknown()),
    included: z.array(z.unknown()).nullish(),
  });
  const { data, included } = expectShape(One, answer, call);
  return { data, included: included ?? [] };
}

/** Every item of a list, over all its pages. */
export async function listAll(
  client: FastlyClient,
  path: string,
  query: Query = {},
): Promise<{ data: unknown[]; included: unknown[] }> {
  const Page = z.object({
    data: z.array(z.unknown()),
    included: z.array(z.unknown()).nullish(),
    meta: z.object({ total_pages: z.number().nullish() }).nullish(),
  });
  const all = { data: [] as unknown[], included: [] as unknown[] };
  for (let page = 1; page <= MAX_PAGES; page++) {
    const answer = expectShape(
      Page,
      await client.request("GET", path, {
        query: { ...query, "page[number]": page, "page[size]": PAGE_SIZE },
        headers: HEADERS,
      }),
      `GET ${path}`,
    );
    all.data.push(...answer.data);
    all.included.push(...(answer.included ?? []));
    const total = answer.meta?.total_pages;
    if (total == null ? answer.data.length < PAGE_SIZE : page >= total) {
      return all;
    }
  }
  throw new Error(`Fastly GET ${path} has more than ${MAX_PAGES} pages`);
}

/** One thing, or null when there is nothing there (HTTP 404). */
export async function readOne(
  client: FastlyClient,
  path: string,
  query: Query = {},
): Promise<Document | null> {
  try {
    return toDocument(
      await client.request("GET", path, { query, headers: HEADERS }),
      `GET ${path}`,
    );
  } catch (e) {
    if (e instanceof FastlyApiError && e.status === 404) return null;
    throw e;
  }
}

/** A thing to create (without an id) or to change, with only what is sent. */
export type Change = {
  type: string;
  id?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
};

/** A relationship to send. */
export function ref(type: string, id: string): { data: unknown } {
  return { data: { type, id } };
}

/** Create (POST) or change (PATCH) one thing, and return it as it is now. */
export async function send(
  client: FastlyClient,
  method: "POST" | "PATCH",
  path: string,
  data: Change,
  query: Query = {},
): Promise<Document> {
  return toDocument(
    await client.request(method, path, {
      query,
      json: { data },
      contentType: JSON_API,
      headers: HEADERS,
    }),
    `${method} ${path}`,
  );
}
