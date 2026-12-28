/**
 * Finding services and their versions, for every behavior that works on one.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { expectShape, type FastlyClient, seg } from "./client.ts";

/** The argument that names a service. */
export const ServiceArg = z.object({
  service: z.string().min(1).describe("Service, by its name or its id"),
});

const VersionAnswer = z.object({
  number: z.number(),
  active: z.boolean().nullish(),
  locked: z.boolean().nullish(),
  staging: z.boolean().nullish(),
  comment: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const ServiceAnswer = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().nullish(),
  comment: z.string().nullish(),
  customer_id: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  versions: z.array(VersionAnswer).nullish(),
});

/** One version of a service. */
export type Version = {
  number: number;
  active: boolean;
  locked: boolean;
  staging: boolean;
  comment: string;
  createdAt: string | null;
  updatedAt: string | null;
};

/** A service, with every version it has. */
export type Service = {
  id: string;
  name: string;
  type: string;
  comment: string;
  customerId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  versions: Version[];
};

/** A version as the behaviors use it. */
export function toVersion(answer: unknown, call: string): Version {
  const v = expectShape(VersionAnswer, answer, call);
  return {
    number: v.number,
    active: v.active ?? false,
    locked: v.locked ?? false,
    staging: v.staging ?? false,
    comment: v.comment ?? "",
    createdAt: v.created_at ?? null,
    updatedAt: v.updated_at ?? null,
  };
}

/** A service as the behaviors use it. */
export function toService(answer: unknown, call: string): Service {
  const s = expectShape(ServiceAnswer, answer, call);
  return {
    id: s.id,
    name: s.name,
    type: s.type ?? "vcl",
    comment: s.comment ?? "",
    customerId: s.customer_id ?? null,
    createdAt: s.created_at ?? null,
    updatedAt: s.updated_at ?? null,
    versions: (s.versions ?? [])
      .map((v) => toVersion(v, call))
      .sort((a, b) => a.number - b.number),
  };
}

/** Every service the token can see, by name. */
export async function listServices(client: FastlyClient): Promise<Service[]> {
  const answer = await client.pages("/service");
  return answer
    .map((s) => toService(s, "GET /service"))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The services with these names or ids; one that is not there fails. */
export function pickServices(
  all: readonly Service[],
  wanted: readonly string[],
): Service[] {
  const found = wanted.map((w) => {
    const service = all.find((s) => s.id === w) ??
      all.find((s) => s.name === w);
    if (!service) {
      const names = all.map((s) => s.name).join(", ") || "none";
      throw new Error(
        `The token sees no service ${w}. It sees: ${names}`,
      );
    }
    return service;
  });
  return [...new Set(found)];
}

/** The service with this name or id. */
export async function findService(
  client: FastlyClient,
  nameOrId: string,
): Promise<Service> {
  return pickServices(await listServices(client), [nameOrId])[0];
}

/** The path of a version of a service. */
export function versionPath(serviceId: string, version: number): string {
  return `/service/${seg(serviceId)}/version/${version}`;
}

/** The versions of a service, read again. */
export async function readVersions(
  client: FastlyClient,
  serviceId: string,
): Promise<Version[]> {
  const path = `/service/${seg(serviceId)}/version`;
  const answer = expectShape(
    z.array(z.unknown()),
    await client.get(path),
    `GET ${path}`,
  );
  return answer.map((v) => toVersion(v, `GET ${path}`))
    .sort((a, b) => a.number - b.number);
}

/** The version serving traffic, if any. */
export function activeVersion(versions: readonly Version[]) {
  return versions.find((v) => v.active);
}

/** The version with this number, or by default the active or else the last. */
export function pickVersion(service: Service, number?: number): Version {
  const version = number === undefined
    ? activeVersion(service.versions) ?? service.versions.at(-1)
    : service.versions.find((v) => v.number === number);
  if (!version) {
    throw new Error(
      number === undefined
        ? `Service ${service.name} has no versions`
        : `Service ${service.name} has no version ${number}`,
    );
  }
  return version;
}
