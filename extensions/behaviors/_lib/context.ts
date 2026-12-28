/**
 * What the `@mimor/fastly/*` behaviors share of the swamp runtime.
 *
 * @module
 */
import { FastlyClient, type FastlyCredentials } from "./client.ts";

/** A reference to data a method wrote. */
export type Handle = { name: string };

/** The part of the swamp method context the behaviors use. */
export type Context = {
  globalArgs: FastlyCredentials;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
};

/** The client a method uses; tests pass `_client` to stand in for Fastly. */
export type ClientArg = { _client?: FastlyClient };

/** The client for a method run. */
export function clientFor(args: ClientArg, context: Context): FastlyClient {
  return args._client ??
    new FastlyClient(context.globalArgs, { signal: context.signal });
}

/** Refuse a method that cannot be undone until it is confirmed. */
export function requireConfirm(confirm: boolean, what: string): void {
  if (!confirm) {
    throw new Error(`${what} cannot be undone. Pass confirm: true to do it.`);
  }
}
