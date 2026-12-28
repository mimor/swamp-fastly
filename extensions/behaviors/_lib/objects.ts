/**
 * The objects a version of a Fastly service is made of: for each kind its
 * path, its fields and how Fastly wants them written.
 *
 * Paths, fields and types follow Fastly's own API client.
 *
 * @module
 */

/**
 * How a field is written and compared. `bool` is sent as true or false,
 * `bool01` as 1 or 0. For a `boolOrDefault` not set is a third state, Fastly's
 * own default. `response` is the response of a rate limiter.
 */
export type FieldType =
  | "string"
  | "int"
  | "bool"
  | "bool01"
  | "boolOrDefault"
  | "list"
  | "response";

/** One kind of object. The key it is listed under is its path. */
export type Kind = {
  /** Sent as JSON, where null clears a field. Others are sent as a form. */
  json?: boolean;
  /** Exists on VCL services only, not on Compute ones. */
  vclOnly?: boolean;
  /** Every field that can be set, besides `name`. */
  fields: Record<string, FieldType>;
  /** Fields Fastly fills with a default when they are cleared. */
  refills?: string[];
  /** Fields that hold a secret and are never stored. */
  secret: string[];
};

/**
 * Every kind, in the order objects are created in: what is referred to comes
 * before what refers to it. Deletes run the other way round.
 */
export const KINDS: Record<string, Kind> = {
  "domain": {
    fields: { "comment": "string" },
    secret: [],
  },
  "condition": {
    vclOnly: true,
    fields: {
      "priority": "int",
      "statement": "string",
      "type": "string",
      "comment": "string",
    },
    secret: [],
  },
  "healthcheck": {
    fields: {
      "check_interval": "int",
      "comment": "string",
      "expected_response": "int",
      "http_version": "string",
      "headers": "list",
      "host": "string",
      "initial": "int",
      "method": "string",
      "path": "string",
      "threshold": "int",
      "timeout": "int",
      "window": "int",
    },
    secret: [],
  },
  "backend": {
    refills: [
      "between_bytes_timeout",
      "connect_timeout",
      "first_byte_timeout",
      "max_conn",
      "port",
      "weight",
    ],
    json: true,
    fields: {
      "address": "string",
      "auto_loadbalance": "bool01",
      "between_bytes_timeout": "int",
      "comment": "string",
      "connect_timeout": "int",
      "error_threshold": "int",
      "first_byte_timeout": "int",
      "healthcheck": "string",
      "iam_external_id": "string",
      "iam_product": "string",
      "iam_region": "string",
      "iam_role": "string",
      "iam_vendor": "string",
      "keepalive_time": "int",
      "max_conn": "int",
      "max_use": "int",
      "max_lifetime": "int",
      "max_tls_version": "string",
      "min_tls_version": "string",
      "override_host": "string",
      "port": "int",
      "prefer_ipv6": "bool01",
      "request_condition": "string",
      "share_key": "string",
      "ssl_ca_cert": "string",
      "ssl_cert_hostname": "string",
      "ssl_check_cert": "bool01",
      "ssl_ciphers": "string",
      "ssl_client_cert": "string",
      "ssl_client_key": "string",
      "ssl_enable_pq_kex": "boolOrDefault",
      "ssl_sni_hostname": "string",
      "shield": "string",
      "tcp_keepalive_enable": "boolOrDefault",
      "tcp_keepalive_interval": "int",
      "tcp_keepalive_probes": "int",
      "tcp_keepalive_time": "int",
      "use_ssl": "bool01",
      "weight": "int",
    },
    secret: ["ssl_client_key"],
  },
  "director": {
    vclOnly: true,
    fields: {
      "comment": "string",
      "quorum": "int",
      "retries": "int",
      "shield": "string",
      "type": "string",
      "backends": "list",
    },
    secret: [],
  },
  "acl": { vclOnly: true, fields: {}, secret: [] },
  "dictionary": {
    fields: { "write_only": "bool01" },
    secret: [],
  },
  "resource": {
    fields: { "resource_id": "string" },
    secret: [],
  },
  "response_object": {
    vclOnly: true,
    fields: {
      "cache_condition": "string",
      "content": "string",
      "content_type": "string",
      "request_condition": "string",
      "response": "string",
      "status": "int",
    },
    secret: [],
  },
  "cache_settings": {
    vclOnly: true,
    fields: {
      "action": "string",
      "cache_condition": "string",
      "stale_ttl": "int",
      "ttl": "int",
    },
    secret: [],
  },
  "request_settings": {
    vclOnly: true,
    fields: {
      "action": "string",
      "bypass_busy_wait": "bool01",
      "default_host": "string",
      "force_miss": "bool01",
      "force_ssl": "bool01",
      "geo_headers": "bool01",
      "hash_keys": "string",
      "max_stale_age": "int",
      "request_condition": "string",
      "timer_support": "bool01",
      "xff": "string",
    },
    secret: [],
  },
  "gzip": {
    refills: ["content_types", "extensions"],
    vclOnly: true,
    fields: {
      "cache_condition": "string",
      "content_types": "string",
      "extensions": "string",
    },
    secret: [],
  },
  "header": {
    vclOnly: true,
    fields: {
      "action": "string",
      "cache_condition": "string",
      "dst": "string",
      "ignore_if_set": "bool01",
      "priority": "int",
      "regex": "string",
      "request_condition": "string",
      "response_condition": "string",
      "src": "string",
      "substitution": "string",
      "type": "string",
    },
    secret: [],
  },
  "snippet": {
    vclOnly: true,
    fields: {
      "content": "string",
      "dynamic": "int",
      "priority": "string",
      "type": "string",
    },
    secret: [],
  },
  "vcl": {
    vclOnly: true,
    fields: { "content": "string", "main": "bool" },
    secret: [],
  },
  "rate-limiters": {
    vclOnly: true,
    fields: {
      "action": "string",
      "client_key": "list",
      "feature_revision": "int",
      "http_methods": "list",
      "logger_type": "string",
      "penalty_box_duration": "int",
      "response": "response",
      "response_object_name": "string",
      "rps_limit": "int",
      "uri_dictionary_name": "string",
      "window_size": "int",
    },
    secret: [],
  },
  "logging/bigquery": {
    fields: {
      "account_name": "string",
      "dataset": "string",
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "project_id": "string",
      "response_condition": "string",
      "secret_key": "string",
      "table": "string",
      "template_suffix": "string",
      "user": "string",
    },
    secret: ["secret_key"],
  },
  "logging/azureblob": {
    fields: {
      "account_name": "string",
      "compression_codec": "string",
      "container": "string",
      "file_max_bytes": "int",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "public_key": "string",
      "response_condition": "string",
      "sas_token": "string",
      "timestamp_format": "string",
    },
    secret: ["sas_token"],
  },
  "logging/cloudfiles": {
    fields: {
      "access_key": "string",
      "bucket_name": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "public_key": "string",
      "region": "string",
      "response_condition": "string",
      "timestamp_format": "string",
      "user": "string",
    },
    secret: ["access_key"],
  },
  "logging/datadog": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "region": "string",
      "response_condition": "string",
      "token": "string",
    },
    secret: ["token"],
  },
  "logging/digitalocean": {
    fields: {
      "access_key": "string",
      "bucket_name": "string",
      "compression_codec": "string",
      "domain": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "public_key": "string",
      "response_condition": "string",
      "secret_key": "string",
      "timestamp_format": "string",
    },
    secret: ["access_key", "secret_key"],
  },
  "logging/elasticsearch": {
    fields: {
      "format": "string",
      "format_version": "int",
      "index": "string",
      "password": "string",
      "pipeline": "string",
      "placement": "string",
      "log_processing_region": "string",
      "request_max_bytes": "int",
      "request_max_entries": "int",
      "response_condition": "string",
      "tls_ca_cert": "string",
      "tls_client_cert": "string",
      "tls_client_key": "string",
      "tls_hostname": "string",
      "url": "string",
      "user": "string",
    },
    secret: ["password", "tls_client_key"],
  },
  "logging/fos": {
    fields: {
      "bucket_name": "string",
      "compression_codec": "string",
      "file_max_bytes": "int",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "public_key": "string",
      "region": "string",
      "response_condition": "string",
      "timestamp_format": "string",
    },
    secret: [],
  },
  "logging/ftp": {
    fields: {
      "address": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "password": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "port": "int",
      "log_processing_region": "string",
      "public_key": "string",
      "response_condition": "string",
      "timestamp_format": "string",
      "user": "string",
    },
    secret: ["password"],
  },
  "logging/gcs": {
    fields: {
      "account_name": "string",
      "bucket_name": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "project_id": "string",
      "public_key": "string",
      "response_condition": "string",
      "secret_key": "string",
      "timestamp_format": "string",
      "user": "string",
    },
    secret: ["secret_key"],
  },
  "logging/grafanacloudlogs": {
    fields: {
      "format": "string",
      "format_version": "int",
      "message_type": "string",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "index": "string",
      "token": "string",
      "user": "string",
      "url": "string",
    },
    secret: ["token"],
  },
  "logging/heroku": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "token": "string",
      "url": "string",
    },
    secret: ["token"],
  },
  "logging/honeycomb": {
    fields: {
      "dataset": "string",
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "token": "string",
    },
    secret: ["token"],
  },
  "logging/https": {
    fields: {
      "compression_codec": "string",
      "content_type": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "header_name": "string",
      "header_value": "string",
      "json_format": "string",
      "message_type": "string",
      "method": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "request_max_bytes": "int",
      "request_max_entries": "int",
      "response_condition": "string",
      "tls_ca_cert": "string",
      "tls_client_cert": "string",
      "tls_client_key": "string",
      "tls_hostname": "string",
      "url": "string",
    },
    secret: ["url", "header_value", "tls_client_key"],
  },
  "logging/kafka": {
    fields: {
      "auth_method": "string",
      "brokers": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "parse_log_keyvals": "bool01",
      "password": "string",
      "placement": "string",
      "log_processing_region": "string",
      "request_max_bytes": "int",
      "required_acks": "string",
      "response_condition": "string",
      "tls_ca_cert": "string",
      "tls_client_cert": "string",
      "tls_client_key": "string",
      "tls_hostname": "string",
      "topic": "string",
      "use_tls": "bool01",
      "user": "string",
    },
    secret: ["password", "tls_client_key"],
  },
  "logging/kinesis": {
    fields: {
      "access_key": "string",
      "format": "string",
      "format_version": "int",
      "iam_role": "string",
      "placement": "string",
      "log_processing_region": "string",
      "region": "string",
      "response_condition": "string",
      "secret_key": "string",
      "topic": "string",
    },
    secret: ["access_key", "secret_key"],
  },
  "logging/logentries": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "port": "int",
      "log_processing_region": "string",
      "region": "string",
      "response_condition": "string",
      "token": "string",
      "use_tls": "bool01",
    },
    secret: ["token"],
  },
  "logging/loggly": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "token": "string",
    },
    secret: ["token"],
  },
  "logging/logshuttle": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "token": "string",
      "url": "string",
    },
    secret: ["token"],
  },
  "logging/newrelic": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "region": "string",
      "response_condition": "string",
      "token": "string",
    },
    secret: ["token"],
  },
  "logging/newrelicotlp": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "region": "string",
      "response_condition": "string",
      "token": "string",
      "url": "string",
    },
    secret: ["token"],
  },
  "logging/openstack": {
    fields: {
      "access_key": "string",
      "bucket_name": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "public_key": "string",
      "response_condition": "string",
      "timestamp_format": "string",
      "url": "string",
      "user": "string",
    },
    secret: ["access_key"],
  },
  "logging/papertrail": {
    fields: {
      "address": "string",
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "port": "int",
      "log_processing_region": "string",
      "response_condition": "string",
    },
    secret: [],
  },
  "logging/pubsub": {
    fields: {
      "account_name": "string",
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "project_id": "string",
      "response_condition": "string",
      "secret_key": "string",
      "topic": "string",
      "user": "string",
    },
    secret: ["secret_key"],
  },
  "logging/s3": {
    fields: {
      "acl": "string",
      "access_key": "string",
      "bucket_name": "string",
      "compression_codec": "string",
      "domain": "string",
      "file_max_bytes": "int",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "iam_role": "string",
      "message_type": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "log_processing_region": "string",
      "public_key": "string",
      "redundancy": "string",
      "response_condition": "string",
      "secret_key": "string",
      "server_side_encryption": "string",
      "server_side_encryption_kms_key_id": "string",
      "timestamp_format": "string",
    },
    secret: ["access_key", "secret_key"],
  },
  "logging/scalyr": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "project_id": "string",
      "region": "string",
      "response_condition": "string",
      "token": "string",
    },
    secret: ["token"],
  },
  "logging/sftp": {
    fields: {
      "address": "string",
      "compression_codec": "string",
      "format": "string",
      "format_version": "int",
      "gzip_level": "int",
      "message_type": "string",
      "password": "string",
      "path": "string",
      "period": "int",
      "placement": "string",
      "port": "int",
      "log_processing_region": "string",
      "public_key": "string",
      "response_condition": "string",
      "ssh_known_hosts": "string",
      "secret_key": "string",
      "timestamp_format": "string",
      "user": "string",
    },
    secret: ["password", "secret_key"],
  },
  "logging/splunk": {
    fields: {
      "format": "string",
      "format_version": "int",
      "placement": "string",
      "log_processing_region": "string",
      "request_max_bytes": "int",
      "request_max_entries": "int",
      "response_condition": "string",
      "tls_ca_cert": "string",
      "tls_client_cert": "string",
      "tls_client_key": "string",
      "tls_hostname": "string",
      "token": "string",
      "url": "string",
      "use_tls": "bool01",
    },
    secret: ["tls_client_key", "token"],
  },
  "logging/sumologic": {
    fields: {
      "format": "string",
      "format_version": "int",
      "message_type": "string",
      "placement": "string",
      "log_processing_region": "string",
      "response_condition": "string",
      "url": "string",
      "address": "string",
    },
    secret: ["url"],
  },
  "logging/syslog": {
    fields: {
      "address": "string",
      "format": "string",
      "format_version": "int",
      "hostname": "string",
      "ipv4": "string",
      "message_type": "string",
      "placement": "string",
      "port": "int",
      "log_processing_region": "string",
      "response_condition": "string",
      "tls_ca_cert": "string",
      "tls_client_cert": "string",
      "tls_client_key": "string",
      "tls_hostname": "string",
      "token": "string",
      "use_tls": "bool01",
    },
    secret: ["tls_client_key", "token"],
  },
};

/** The names of every kind. */
export const KIND_NAMES: string[] = Object.keys(KINDS);

/** What a stored secret shows as. */
export const REDACTED = "(redacted)";

/** An object of a version: its name and its fields. */
export type ConfigObject = { name: string } & Record<string, unknown>;

/** The kind with this name; one that does not exist fails. */
export function kindOf(name: string): Kind {
  if (!Object.hasOwn(KINDS, name)) {
    throw new Error(
      `There is no kind ${name}. The kinds are: ${KIND_NAMES.join(", ")}`,
    );
  }
  return KINDS[name];
}

/** The kinds a service of this type can have. */
export function kindsFor(serviceType: string): string[] {
  return KIND_NAMES.filter((k) => serviceType === "vcl" || !KINDS[k].vclOnly);
}

/**
 * A field in one form, whatever form Fastly or the caller gave it in: Fastly
 * answers numbers and booleans as text in places, and null for empty.
 */
export function normalise(type: FieldType, value: unknown): unknown {
  if (value === null || value === undefined) {
    return type === "list" ? [] : null;
  }
  switch (type) {
    case "string":
      return value === "" ? null : String(value);
    case "int":
      return value === "" ? null : Number(value);
    case "bool":
    case "bool01":
    case "boolOrDefault":
      return value === true || value === 1 || value === "1" || value === "true";
    case "list":
      if (Array.isArray(value)) return value.map(String);
      return String(value).split(",").map((v) => v.trim()).filter((v) => v);
    case "response": {
      const r = value as Record<string, unknown>;
      return {
        content: String(r.content ?? ""),
        content_type: String(r.content_type ?? ""),
        status: Number(r.status ?? 0),
      };
    }
  }
}

/** Whether two values of a field are the same to Fastly. */
export function sameValue(type: FieldType, a: unknown, b: unknown): boolean {
  const canon = (v: unknown) => {
    const n = normalise(type, v);
    if (type === "list") {
      // Fastly puts a space after the colon of a header given without one.
      return JSON.stringify(
        (n as string[]).map((s) => s.replace(/:\s*/, ": ")).sort(),
      );
    }
    // Fastly drops the line break most key files end with.
    if (typeof n === "string") return JSON.stringify(n.trimEnd());
    // Not set and off are the same for a switch.
    if (type === "bool" || type === "bool01") return String(n ?? false);
    return JSON.stringify(n);
  };
  return canon(a) === canon(b);
}

/** An object as Fastly holds it, with only its name and the fields of its kind. */
export function toObject(
  kindName: string,
  answer: Record<string, unknown>,
): ConfigObject {
  const object: ConfigObject = { name: String(answer.name ?? "") };
  for (const [field, type] of Object.entries(kindOf(kindName).fields)) {
    if (field in answer) object[field] = normalise(type, answer[field]);
  }
  return object;
}

/** The same object with its secrets replaced, fit to store and to log. */
export function redact(kindName: string, object: ConfigObject): ConfigObject {
  const copy = { ...object };
  for (const field of kindOf(kindName).secret) {
    if (copy[field] != null && copy[field] !== "") copy[field] = REDACTED;
  }
  // The URL of a logging endpoint can hold a user name and password.
  if (typeof copy.url === "string") {
    copy.url = copy.url.replace(/^(\w+:\/\/)[^/?#]*@/, `$1${REDACTED}@`);
  }
  return copy;
}

/** What is wrong with an object a caller gave, or nothing. */
export function objectProblems(
  kindName: string,
  object: Record<string, unknown>,
): string[] {
  const { fields } = kindOf(kindName);
  const label = `${kindName} ${object.name ?? "without a name"}`;
  const problems: string[] = [];
  if (typeof object.name !== "string" || object.name === "") {
    problems.push(`${label}: name is required`);
  }
  for (const [field, value] of Object.entries(object)) {
    if (field === "name") continue;
    const type = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (!type) {
      problems.push(
        `${label}: there is no field ${field}, only ${
          Object.keys(fields).join(", ") || "name"
        }`,
      );
    } else if (
      value === REDACTED ||
      (field === "url" && String(value).includes(REDACTED))
    ) {
      problems.push(`${label}: ${field} holds a redacted value, not a secret`);
    } else if (
      (value === null || value === "") &&
      kindOf(kindName).refills?.includes(field)
    ) {
      problems.push(
        `${label}: ${field} cannot be cleared, Fastly puts its default back`,
      );
    } else if (value !== null && !fits(type, value)) {
      problems.push(`${label}: ${field} must be ${EXPECTED[type]}`);
    }
  }
  return problems;
}

const EXPECTED: Record<FieldType, string> = {
  string: "text",
  int: "a whole number",
  bool: "true or false",
  bool01: "true or false",
  boolOrDefault: "true or false",
  list: "a list of texts",
  response: "an object with content, content_type and status",
};

function fits(type: FieldType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string" || typeof value === "number";
    case "int":
      return typeof value === "number" && Number.isInteger(value);
    case "bool":
    case "bool01":
    case "boolOrDefault":
      return typeof value === "boolean";
    case "list":
      return Array.isArray(value) && value.every((v) => typeof v === "string");
    case "response": {
      const r = value as Record<string, unknown>;
      return typeof value === "object" && typeof r.content === "string" &&
        typeof r.content_type === "string" && typeof r.status === "number" &&
        Object.keys(r).length === 3;
    }
  }
}

/** The request body that sets these fields of an object. */
export function encodeFields(
  kindName: string,
  values: Record<string, unknown>,
): { json: unknown } | { form: Record<string, string | string[]> } {
  const kind = kindOf(kindName);
  if (kind.json) {
    const json: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(values)) {
      const type = kind.fields[field] ?? "string";
      // These two are cleared with an empty text, the others with null.
      const empty = ["comment", "request_condition"].includes(field)
        ? ""
        : null;
      json[field] = value === "" || value === null
        ? empty
        : type === "bool01"
        ? (value ? "1" : "0")
        : value;
    }
    return { json };
  }
  // Only JSON can say null, which is how the placement of logging is cleared.
  if (values.placement === null) {
    return {
      json: Object.fromEntries(
        Object.entries(values).map(([field, value]) => [
          field,
          field === "placement"
            ? null
            : kind.fields[field] === "bool01"
            ? (value ? "1" : "0")
            : value ?? "",
        ]),
      ),
    };
  }
  const form: Record<string, string | string[]> = {};
  for (const [field, value] of Object.entries(values)) {
    const type = kind.fields[field] ?? "string";
    if (type === "list") {
      const list = (value ?? []) as string[];
      // A health check takes its headers as one JSON list, a rate limiter
      // takes its lists as repeated fields.
      if (kindName === "healthcheck") form[field] = JSON.stringify(list);
      else form[`${field}[]`] = list;
    } else if (type === "response") {
      for (const [k, v] of Object.entries((value ?? {}) as object)) {
        form[`${field}[${k}]`] = String(v);
      }
    } else if (type === "bool01") {
      form[field] = value ? "1" : "0";
    } else {
      form[field] = value === null ? "" : String(value);
    }
  }
  return { form };
}
