# Proving

What was run before `@mimor/fastly` was first published.

## Verdict

**The bar is met; many methods that change something are not proven.** Reading,
changing a version and purging a whole service ran against a live account with
one VCL service. The rest was tested against an in-memory stand-in, which
answers the way Fastly's own API client and its recorded calls say Fastly does.

## The bar

- Every method that only reads runs against a live account.
- What the methods store matches what the account holds.
- One change is planned with `dryRun`, activated, and checked with
  `diffVersions`.

## Runs

The reads and the dry runs were made with the code as published. The change that
was activated and the purge were made earlier the same day, before the fixes of
the final review.

| Step                                            | Result                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------- |
| loading the extension in a new repository       | all nine types load, and a definition of each can be made                       |
| `sync` with a token Fastly does not accept      | failed with Fastly's own message and HTTP 401; nothing stored                   |
| `purgeAll` without `confirm`                    | refused before any request                                                      |
| `sync` of every type that has one               | ran; the account had no ACLs, dictionaries or stores to read                    |
| `validateVersion`, `diffVersions`               | ran                                                                             |
| `checkDomains`                                  | ran; the service had no domains in its version                                  |
| `listPublicIps`, `listPops`                     | ran                                                                             |
| `historical`, `usage`, `realtime`               | ran                                                                             |
| `domainInspector`, `originInspector`            | say that the service does not have the product                                  |
| config `ensure`, two fields of a backend        | planned, then activated; `diffVersions` shows those two fields and nothing else |
| the same `ensure` again                         | `unchanged`                                                                     |
| `purgeAll`                                      | done                                                                            |
| domain `ensure` of a domain linked already, dry | nothing to do                                                                   |

## Found by these runs and fixed

- Domains that belong to the account were not seen. The domain type covers them.
- One kind of store that the token may not list stopped the whole `sync`.
- Names and hosts given to `ensure` were masked in its record, because the whole
  argument was sensitive. Secrets are now an argument of their own.

## Not run

- `purgeUrl`, `purgeKeys` and `deleteObjects`.
- Stores, ACLs and dictionaries that hold something.
- Any change to services, domains, edge data, stores, TLS or access.
- Compute services.
