# @mimor/fastly

A [swamp](https://swamp-club.com) extension that manages
[Fastly](https://www.fastly.com) services through the Fastly API. It has nine
types:

- `@mimor/fastly/service` records **services** and their versions, creates and
  deletes them, and activates, stages, validates and locks versions.
- `@mimor/fastly/config` records and changes what a **version** is made of:
  domains, backends, conditions, headers, VCL, logging and other objects.
- `@mimor/fastly/domain` keeps the **domains** that belong to the account
  instead of to a version.
- `@mimor/fastly/purge` **purges** a URL, surrogate keys or everything.
- `@mimor/fastly/edge-data` keeps **ACL entries**, **dictionary items** and
  dynamic **snippets**, which change without a new version.
- `@mimor/fastly/store` keeps **Config**, **KV** and **Secret Stores**.
- `@mimor/fastly/tls` manages TLS **subscriptions**, **certificates**, keys,
  activations and mutual authentication.
- `@mimor/fastly/account` records **who has access**, and Fastly's **public IP
  ranges** and points of presence.
- `@mimor/fastly/stats` records **traffic**: historical, real-time, and by
  domain or origin.

## Installation

```sh
swamp extension pull @mimor/fastly
```

## Requirements

- swamp `20261013.185836.0` or newer.
- A Fastly account and an API token.
- A vault in the swamp repository. `swamp repo init` makes one.

## Credentials

Create a token at <https://manage.fastly.com/account/personal/tokens>. Give it
only what you will use, and limit it to the services it is for:

| Use                             | Scope          |
| ------------------------------- | -------------- |
| Every method that only reads    | `global:read`  |
| Purging URLs and surrogate keys | `purge_select` |
| Purging everything              | `purge_all`    |
| Changing anything               | `global`       |

Purging keys or everything also needs `global:read`, to look up the service. A
token can do no more than the user it belongs to. Put it in a swamp vault. The
command asks for the value, so it does not end up in your shell history:

```sh
swamp vault put default fastly-api-token
```

## Usage

One definition of a type covers every service the token sees. All nine take one
global argument, `apiToken`. It is sensitive, so swamp wants an expression:

```sh
swamp behavior create @mimor/fastly/service fastly-services \
  --global-arg 'apiToken=${{ vault.get(default, fastly-api-token) }}'
swamp behavior create @mimor/fastly/config fastly-config \
  --global-arg 'apiToken=${{ vault.get(default, fastly-api-token) }}'
```

Record every service, and read which version serves traffic:

```sh
swamp behavior run fastly-services sync
swamp data query 'behavior("fastly-services") && specName == "service"' \
  --select 'attributes.name + " " + string(attributes.activeVersion)'
```

Plan a change, make it on a draft, and send traffic to it:

```sh
swamp behavior run fastly-config ensure --input-file change.yaml --input dryRun=true
swamp behavior run fastly-config ensure --input-file change.yaml --input activate=true
```

```yaml
# change.yaml: check the origin's certificate by the origin's own name
service: www.example.com
comment: Check the origin by its own name
objects:
  backend:
    - name: origin
      ssl_cert_hostname: origin.example.com
      ssl_sni_hostname: origin.example.com
```

And go back to an earlier version:

```sh
swamp behavior run fastly-services activateVersion \
  --input service=www.example.com --input version=12
```

A `service` is always given by its name or its id.

## The service type

| Method            | Arguments                           | Does                                                        |
| ----------------- | ----------------------------------- | ----------------------------------------------------------- |
| `sync`            | `services`, optional                | Stores every service, or the ones named, with its versions. |
| `create`          | `name`, `type` (`vcl`), `comment`   | Creates a service, unless one of that name exists.          |
| `update`          | `service`, `name`, `comment`        | Renames a service or sets its comment.                      |
| `delete`          | `service`, `confirm`                | Deletes a service that has no active version.               |
| `activateVersion` | `service`, `version`, `environment` | Sends traffic to a version that Fastly finds valid.         |
| `deactivate`      | `service`, `environment`, `confirm` | Stops the service from serving traffic.                     |
| `validateVersion` | `service`, `version`                | Stores whether Fastly finds a version valid.                |
| `lockVersion`     | `service`, `version`                | Locks a version against changes.                            |
| `commentVersion`  | `service`, `version`, `comment`     | Sets the comment of a version.                              |

`type` is `vcl` or, for Compute, `wasm`. `environment` is `production` or
`staging`.

## The config type

| Method          | Arguments                                                                                                                                                         | Does                                                      |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `sync`          | `services`, `version`, both optional                                                                                                                              | Stores the whole configuration of a version.              |
| `ensure`        | `service`, `objects`, `secrets`, `replaceKinds`, `settings`, `http3`, `imageOptimizer`, `version`, `activate` (`false`), `comment`, `dryRun` (`false`), `confirm` | Creates and updates what is given. Leaves the rest alone. |
| `deleteObjects` | `service`, `objects`, `version`, `activate` (`false`), `comment`, `confirm` (`false`)                                                                             | Deletes the objects named, and only with `confirm: true`. |
| `diffVersions`  | `service`, `from`, `to`                                                                                                                                           | Stores how two versions differ.                           |
| `checkDomains`  | `service`                                                                                                                                                         | Stores whether the DNS of each domain points at Fastly.   |
| `uploadPackage` | `service`, `path`, `version`, `activate` (`false`), `comment`                                                                                                     | Uploads a Compute package.                                |

### How a change is made

1. The version that serves traffic is read and compared with what you gave. When
   nothing differs, nothing is made. A service without an active version starts
   from its last one, and if that is an open draft, it is changed in place with
   all that is in it already.
2. That version is cloned into a draft, and only the fields that differ are
   sent.
3. Fastly validates the draft.
4. With `activate: true` the draft goes live. Without it the draft waits, and
   its number is in the `version` of `change-<service id>`.

When a step fails, the method records how far it came, leaves the draft and
activates nothing, so traffic is never served by half a change. If the answer to
activating is lost and cannot be checked, the status is `unknown`. It also
refuses to activate when another version went live while it was working.

To go on with a draft, give its number as `version`: an open draft is changed in
place. Running `ensure` again _without_ `version` starts from the active version
and makes another draft.

### Objects

`objects` holds lists by kind. A kind is the name in the Fastly API:

`domain`, `condition`, `healthcheck`, `backend`, `director`, `acl`,
`dictionary`, `resource`, `response_object`, `cache_settings`,
`request_settings`, `gzip`, `header`, `snippet`, `vcl`, `rate-limiters`, and
`logging/<endpoint>` for each logging endpoint, such as `logging/s3` or
`logging/https`.

An object has a `name` and the fields you want to set, also as in the
[Fastly API](https://www.fastly.com/documentation/reference/api/). A field you
leave out keeps its value, and `null` clears it. An unknown kind or field is
refused before anything is sent. The `backends` of a `director` are given as a
list of names. The `content` of a dynamic snippet that exists is not part of a
version: set it with `setSnippetContent` of the edge-data type. What was asked
but not done is in the `notes` of the change.

An object cannot be renamed: another name is another object. To delete every
object of a kind that you did not give, name the kind in `replaceKinds`. An
empty list deletes all of the kind, which needs `confirm: true`.

### Secrets

Keys, passwords and tokens of objects, such as the `secret_key` of a logging
endpoint, go in `secrets` by kind, object name and field, each as an expression:

```yaml
objects:
  logging/s3:
    - name: archive
      bucket_name: logs
secrets:
  logging/s3:
    archive:
      access_key: ${{ vault.get(default, s3-access-key) }}
      secret_key: ${{ vault.get(default, s3-secret-key) }}
```

They are sent to Fastly and compared with what it holds, but stored as
`(redacted)`. A secret among the `objects` is refused, and a user name and
password in the `url` of a logging endpoint are not stored either. VCL,
snippets, headers (those of health checks too), logging formats, and the items
of Config Stores and of readable dictionaries are stored as they are, so keep
secrets out of those.

## The domain type

| Method   | Arguments                                                              | Does                                                                |
| -------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `sync`   | none                                                                   | Stores every domain of the account and the service it is linked to. |
| `ensure` | `fqdn`, `service`, `description`, `move` (`false`), `dryRun` (`false`) | Creates a domain, links it to a service or describes it.            |
| `unlink` | `fqdn`, `confirm`                                                      | Takes a domain away from its service, which stops its traffic.      |
| `delete` | `fqdn`, `confirm`                                                      | Deletes a domain from the account.                                  |

Fastly keeps a domain in a version of a service or in the account. The config
type, `checkDomains` included, sees only the first kind, and this type only the
second. A change here reaches traffic at once.

## The purge type

| Method      | Arguments                           | Does                                                                       |
| ----------- | ----------------------------------- | -------------------------------------------------------------------------- |
| `purgeUrl`  | `url`, `soft` (`false`)             | Purges one URL.                                                            |
| `purgeKeys` | `service`, `keys`, `soft` (`false`) | Purges everything tagged with these surrogate keys.                        |
| `purgeAll`  | `service`, `confirm` (`false`)      | Purges all the service has cached. The origin gets every request at first. |

A soft purge marks content stale, so that it can be served while the origin is
asked again.

## The edge-data type

| Method                  | Arguments                                                                                   | Does                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `sync`                  | `service`                                                                                   | Stores its ACLs, dictionaries and dynamic snippets.            |
| `ensureAclEntries`      | `service`, `acl`, `entries`, `replace` (`false`), `confirm`, `dryRun`                       | Adds and updates entries: `{ip, subnet?, negated?, comment?}`. |
| `ensureDictionaryItems` | `service`, `dictionary`, `items` or `secretItems`, `replace` (`false`), `confirm`, `dryRun` | Adds and updates items, given as `key: value`.                 |
| `setSnippetContent`     | `service`, `snippet`, `content`, `dryRun`                                                   | Sets the content of a dynamic snippet.                         |

These changes reach traffic at once. `replace: true` also deletes what you did
not give, and with nothing given it needs `confirm: true`, because that empties
the set. The items of a write-only dictionary cannot be read, so they are given
as `secretItems`, sent without comparing and never stored.

## The store type

| Method              | Arguments                                                  | Does                                                            |
| ------------------- | ---------------------------------------------------------- | --------------------------------------------------------------- |
| `sync`              | `kinds`, `maxKeys` (`10000`)                               | Stores every store. Of KV and Secret Stores only the key names. |
| `createStore`       | `kind`, `name`, `location`                                 | Creates a store, unless one of that name exists.                |
| `deleteStore`       | `kind`, `store`, `confirm`                                 | Deletes a store. A Config or KV Store has to be empty.          |
| `ensureConfigItems` | `store`, `items`, `replace` (`false`), `confirm`, `dryRun` | Adds and updates items of a Config Store.                       |
| `putKvItem`         | `store`, `key`, `value`, `ttl`, `metadata`                 | Sets one value of a KV Store.                                   |
| `deleteKvItems`     | `store`, `keys`, `confirm`                                 | Deletes keys of a KV Store.                                     |
| `putSecrets`        | `store`, `secrets`                                         | Creates or replaces secrets, given as `name: value`.            |
| `deleteSecrets`     | `store`, `names`, `confirm`                                | Deletes secrets.                                                |

`kind` is `config`, `kv` or `secret`. `sync` without `kinds` skips a kind that
the token may not list, and says so in `inventory-<kind>`. That record names the
stores there are; a store that is not in it is gone.

## The tls type

| Method                                                | Arguments                                                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `sync`                                                | none                                                                                                      |
| `createSubscription`                                  | `domains`, `commonName`, `certificateAuthority`, `configuration`                                          |
| `updateSubscription`                                  | `id`, `domains`, `removeOthers`, `commonName`, `certificateAuthority`, `configuration`, `force`, `dryRun` |
| `retrySubscription`                                   | `id`                                                                                                      |
| `deleteSubscription`                                  | `id`, `confirm`, `force`                                                                                  |
| `uploadPrivateKey`                                    | `name`, `key`                                                                                             |
| `uploadCertificate`                                   | `certBlob`, `name`                                                                                        |
| `replaceCertificate`                                  | `id`, `certBlob`, `name`, `allowLosingDomains`                                                            |
| `activate`                                            | `certificate`, `domain`, `configuration`, `mutualAuthentication`                                          |
| `createMutualAuthentication`                          | `name`, `certBundle`, `enforced`                                                                          |
| `updateMutualAuthentication`                          | `id`, `name`, `certBundle`, `enforced`                                                                    |
| `deleteMutualAuthentication`                          | `id`, `confirm`, `force`                                                                                  |
| `deactivate`, `deleteCertificate`, `deletePrivateKey` | `id`, `confirm`                                                                                           |

A subscription is a certificate that Fastly gets and renews itself. Its record
holds the DNS records that prove you own each domain. The certificates that run
out first are at the top of `inventory-account`. A private key is sent to Fastly
and never stored; only its metadata is. `replaceCertificate` refuses a
certificate that no longer covers a domain, unless `allowLosingDomains` is
`true`.

## The account type

| Method                                                     | Arguments                                 | Does                                                                     |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------ |
| `sync`                                                     | none                                      | Stores the token in use, the customer, users, tokens and authorizations. |
| `listPublicIps`                                            | none                                      | Stores the addresses Fastly reaches origins from, for their firewall.    |
| `listPops`                                                 | none                                      | Stores Fastly's points of presence.                                      |
| `createServiceAuthorization`, `updateServiceAuthorization` | `user`, `service`, `permission`, `dryRun` | Lets a user work on a service.                                           |
| `deleteServiceAuthorization`                               | `user`, `service`, `confirm`              | Takes that away.                                                         |
| `revokeToken`                                              | `id`, `confirm`, `allowSelf` (`false`)    | Revokes a token by its id.                                               |

Tokens are stored without their value, those of users and automation tokens
apart. What the token in use may not read is stored with `readable: false`, not
as an empty list.

## The stats type

| Method                               | Arguments                                                    | Does                                                        |
| ------------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------- |
| `historical`                         | `service`, `from`, `to`, `by` (`day`), `region`, `maxPoints` | Stores requests, hit ratio, errors and bandwidth over time. |
| `usage`                              | `from`, `to`                                                 | Stores bandwidth and requests of the account by region.     |
| `domainInspector`, `originInspector` | `service`, `from`, `to`, `by` (`hour`), `region`, `limit`    | Stores totals per domain or origin, where Fastly sells it.  |
| `realtime`                           | `service`, `seconds`                                         | Stores the last seconds, added up.                          |

A list that was cut short says so in `truncated`.

## Errors

When Fastly refuses a call, the run fails with the call, the HTTP status and
Fastly's own message:

```text
Fastly GET /service failed with 401: Provided credentials are missing or invalid
```

Fastly allows a number of changes per hour. A call over that limit is made again
when the limit resets within half a minute. Otherwise the run fails and says
when it resets. A read is also tried again when Fastly is briefly unavailable; a
change is not, because it may have been made.

## Not covered

- Creating users and API tokens: a new token is a secret with nowhere safe to
  go.
- The Next-Gen WAF, bot management, DDoS protection, DNS zones, object storage
  and other products with an API of their own.
- Load balancing pools (the older `pool` and `server` objects).
- Platform TLS (bulk certificates).

## Development

```sh
deno task fmt:check
deno task lint
deno task check
deno task test
```

The tests run against an in-memory stand-in for the Fastly API and never reach
the real one. The terms used here are in
[GLOSSARY.md](https://github.com/mimor/swamp-fastly/blob/main/GLOSSARY.md), and
what was run against a live account is in
[docs/proving.md](https://github.com/mimor/swamp-fastly/blob/main/docs/proving.md).

This extension is not made or endorsed by Fastly.

## Licence

MIT, see [LICENSE](LICENSE).
