/**
 * The domain names a certificate covers.
 *
 * @module
 */
import { X509Certificate } from "node:crypto";

/**
 * The names of the certificate in a PEM text, or null when it cannot be read.
 * The authorities in its chain are left out.
 */
export function certificateNames(pem: string): string[] | null {
  const blocks = pem.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  );
  if (!blocks) return null;
  try {
    const all = blocks.map((b) => new X509Certificate(b));
    const leaf = all.find((c) => !c.ca) ?? all[0];
    const names = (leaf.subjectAltName ?? "").split(", ")
      .filter((n) => n.startsWith("DNS:"))
      .map((n) => n.slice("DNS:".length));
    if (names.length > 0) return names;
    // An old certificate may have only a common name.
    const commonName = leaf.subject.match(/^CN=(.+)$/m)?.[1];
    return commonName ? [commonName] : [];
  } catch {
    return null;
  }
}

/** Whether these names cover a domain; a wildcard stands for one label. */
export function covers(names: readonly string[], domain: string): boolean {
  const wanted = domain.toLowerCase();
  const wildcard = wanted.replace(/^[^.]+/, "*");
  return names.some((n) => [wanted, wildcard].includes(n.toLowerCase()));
}
