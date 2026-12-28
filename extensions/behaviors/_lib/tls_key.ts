/**
 * Telling private keys apart, and keeping them out of errors.
 *
 * @module
 */
import { createHash, createPublicKey } from "node:crypto";
import { FastlyApiError } from "./client.ts";

/**
 * The SHA-1 Fastly shows for a key, or null for a key that cannot be read
 * here. Fastly hashes the public key as PEM text, not its DER bytes.
 */
export function publicKeySha1(pem: string): string | null {
  try {
    const spki = createPublicKey(pem).export({ type: "spki", format: "pem" });
    return createHash("sha1").update(spki).digest("hex");
  } catch {
    // The error is dropped, as it may quote the key.
    return null;
  }
}

/** Whether a PEM text holds a private key. */
export function hasPrivateKey(pem: string): boolean {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem);
}

/**
 * Whether the PEM text has its key on lines of its own. A key kept as one line,
 * with a backslash and an n for each break, does not: no one can read it so.
 */
export function hasLineBreaks(pem: string): boolean {
  return !pem.includes("\\") &&
    /-----BEGIN [^-]+-----\r?\n[\s\S]+\n-----END /.test(pem);
}

/** Pieces of a key this long in an error count as a leak. */
const PIECE = 12;

/** Run a call that sends a key; an error that repeats any of it is replaced. */
export async function withoutKey<T>(
  pem: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Only the markers are no secret, whatever the line breaks look like.
    const leaks = pem.replace(/-----(BEGIN|END) [^-]*-----/g, "\n")
      .split(/\s+|\\[nr]/)
      .some((line) => {
        for (let i = 0; i + PIECE <= line.length; i++) {
          if (message.includes(line.slice(i, i + PIECE))) return true;
        }
        return false;
      });
    if (!leaks) throw e;
    const status = e instanceof FastlyApiError ? ` with ${e.status}` : "";
    throw new Error(
      `Sending the private key failed${status}. The error repeats the key, so it is not shown.`,
    );
  }
}
