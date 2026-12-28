# Fastly

The language of `@mimor/fastly`, a swamp extension that manages services on
[Fastly](https://www.fastly.com).

## Language

**Account**: One Fastly customer, with its users, tokens and services. The API
calls it a customer. _Avoid_: tenant, organisation

**Service**: What Fastly serves one site or application with. It is a VCL or a
Compute service. _Avoid_: site, distribution, property

**Version**: One numbered configuration of a service. At most one is active.
_Avoid_: revision, release

**Active**: Serving traffic. _Avoid_: live, deployed, current

**Locked**: Not open to changes any more. Fastly locks a version when it is
activated. _Avoid_: frozen, read-only

**Draft**: A version that is neither active nor locked, so it can be changed.
_Avoid_: staging version, working copy

**Staging**: Fastly's second environment, where a version can be tried without
serving normal traffic. _Avoid_: draft, test version

**Object**: One named part of a version, such as a backend or a header. _Avoid_:
resource, item, entity

**Kind**: What sort of object it is, by the name the API has for it, such as
`backend` or `logging/s3`. _Avoid_: type, class

**Backend**: A server Fastly gets content from. _Avoid_: upstream, server

**Origin**: Your own side of the connection: where the content comes from.
_Avoid_: source

**Plan**: The changes a method would make, worked out without making them.
_Avoid_: diff, preview

**Purge**: Removing content from the cache before it expires. A **soft purge**
marks it stale instead. _Avoid_: flush, invalidate, clear

**Surrogate key**: A tag the origin puts on a response, so that everything with
that tag can be purged together. _Avoid_: cache tag, label

**Edge data**: What a service uses that is not part of a version: ACL entries,
dictionary items and the content of dynamic snippets. A change to it reaches
traffic at once. _Avoid_: dynamic configuration

**Store**: A Config, KV or Secret Store: data of the account that services are
linked to. _Avoid_: database, bucket

**Subscription**: A TLS certificate that Fastly gets and renews itself. _Avoid_:
managed certificate

**Challenge**: The DNS record or HTTP answer that proves you own a domain.
_Avoid_: validation, verification record

**Activation**: What makes Fastly use a certificate for a domain. Not to be
confused with activating a version. _Avoid_: binding, attachment
