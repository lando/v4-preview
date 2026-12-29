import { describe, expect, test } from "bun:test";
import { ServiceConfig, getJsonSchema } from "@lando/sdk/schema";
import { JsonSchema, Result, Schema, SchemaIssue, SchemaRepresentation } from "effect";
import { importableNode } from "./landofile-parity-json-schema-fixup.ts";

describe("Compose map input contracts", () => {
  test.each([
    ["sysctls", { a: "text", b: 1, c: true, d: null }],
    ["extra_hosts", { db: "127.0.0.1", cache: ["127.0.0.2", "::1"] }],
  ])("preserves valid %s maps", (field, value) => {
    // Given a map exercising every supported value type.
    const input = { [field]: value };
    // When decoded through the service contract.
    const result = Schema.decodeUnknownSync(ServiceConfig)(input);
    // Then canonical map values remain unchanged.
    expect(result).toMatchObject(input);
  });

  test.each([
    ["sysctls", { invalid: {} }],
    ["sysctls", { invalid: [] }],
    ["extra_hosts", { invalid: 42 }],
    ["extra_hosts", { invalid: true }],
    ["extra_hosts", { invalid: null }],
    ["extra_hosts", { invalid: [42] }],
    ["sysctls", false],
    ["extra_hosts", "127.0.0.1"],
  ])("rejects invalid %s map values", (field, value) => {
    // Given a value outside the existing map and list input forms.
    const input = { [field]: value };
    // When decoded at the public service boundary.
    const result = Schema.decodeUnknownResult(ServiceConfig)(input);
    // Then the native projection has not widened runtime acceptance.
    expect(Result.isFailure(result)).toBe(true);
  });

  test.each(["sysctls", "extra_hosts"] as const)("rejects JSON-owned reserved keys in %s", (field) => {
    // Given an own property, not object-literal prototype mutation.
    const value: unknown = JSON.parse('{"__proto__":"127.0.0.1"}');
    // When decoded through the service field.
    const result = Schema.decodeUnknownResult(ServiceConfig)({ [field]: value });
    // Then the reserved-key guard and its remediation remain in effect.
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.message).toContain('The key "__proto__" is reserved');
  });
});

const COMPOSE_SERVICE_KNOB_KEYS = [
  "restart",
  "cap_add",
  "cap_drop",
  "privileged",
  "devices",
  "ulimits",
  "sysctls",
  "tmpfs",
  "shm_size",
  "dns",
  "dns_search",
  "dns_opt",
  "extra_hosts",
  "init",
  "stop_signal",
  "stop_grace_period",
  "security_opt",
  "group_add",
  "read_only",
  "platform",
  "pull_policy",
  "logging",
  "gpus",
  "deploy",
] as const;

const CAMEL_CASE_ALIASES = [
  "capAdd",
  "capDrop",
  "shmSize",
  "dnsSearch",
  "dnsOpt",
  "extraHosts",
  "stopSignal",
  "stopGracePeriod",
  "securityOpt",
  "groupAdd",
  "readOnly",
  "pullPolicy",
] as const;

type CanonicalCase = readonly [
  label: string,
  input: Record<string, unknown>,
  expected: Record<string, unknown>,
];

const canonicalCases: ReadonlyArray<CanonicalCase> = [
  ["cap_add scalar", { cap_add: "NET_ADMIN" }, { cap_add: ["NET_ADMIN"] }],
  ["cap_drop scalar", { cap_drop: "SYS_ADMIN" }, { cap_drop: ["SYS_ADMIN"] }],
  ["privileged string", { privileged: "true" }, { privileged: "true" }],
  [
    "devices short form",
    { devices: ["/dev/sda:/dev/xvda:rw"] },
    { devices: [{ source: "/dev/sda", target: "/dev/xvda", permissions: "rw" }] },
  ],
  [
    "ulimits integer form",
    { ulimits: { nofile: 65_535 } },
    { ulimits: { nofile: { soft: 65_535, hard: 65_535 } } },
  ],
  [
    "sysctls list form",
    { sysctls: ["net.core.somaxconn=1024"] },
    { sysctls: { "net.core.somaxconn": "1024" } },
  ],
  ["tmpfs scalar", { tmpfs: "/run" }, { tmpfs: ["/run"] }],
  ["shm_size byte string", { shm_size: "64m" }, { shm_size: 67_108_864 }],
  ["dns scalar", { dns: "1.1.1.1" }, { dns: ["1.1.1.1"] }],
  ["dns_search scalar", { dns_search: "example.test" }, { dns_search: ["example.test"] }],
  ["dns_opt scalar", { dns_opt: "use-vc" }, { dns_opt: ["use-vc"] }],
  ["extra_hosts list form", { extra_hosts: ["db:127.0.0.1"] }, { extra_hosts: { db: "127.0.0.1" } }],
  ["init string", { init: "true" }, { init: true }],
  ["stop_grace_period duration", { stop_grace_period: "1m30s" }, { stop_grace_period: 90 }],
  ["security_opt scalar", { security_opt: "label=disable" }, { security_opt: ["label=disable"] }],
  ["group_add scalar", { group_add: 1000 }, { group_add: [1000] }],
  ["read_only string", { read_only: "true" }, { read_only: "true" }],
  [
    "GPU options list",
    { gpus: [{ driver: "nvidia", options: ["mode=compute"] }] },
    { gpus: [{ driver: "nvidia", options: { mode: "compute" } }] },
  ],
  [
    "deploy resource byte strings and device options",
    {
      deploy: {
        resources: {
          limits: { memory: "1g" },
          reservations: {
            memory: "512m",
            devices: [{ capabilities: ["gpu"], options: ["mode=compute"] }],
          },
        },
      },
    },
    {
      deploy: {
        resources: {
          limits: { memory: 1_073_741_824 },
          reservations: {
            memory: 536_870_912,
            devices: [{ capabilities: ["gpu"], options: { mode: "compute" } }],
          },
        },
      },
    },
  ],
];

const rejectionCases: ReadonlyArray<readonly [key: string, invalid: unknown]> = [
  ["restart", "sometimes"],
  ["cap_add", 1],
  ["cap_drop", true],
  ["privileged", 1],
  ["devices", ["source-only"]],
  ["ulimits", { nofile: true }],
  ["sysctls", ["missing-separator"]],
  ["tmpfs", 1],
  ["shm_size", "1xb"],
  ["dns", 1],
  ["dns_search", 1],
  ["dns_opt", 1],
  ["extra_hosts", ["missing-separator"]],
  ["init", 1],
  ["init", "sometimes"],
  ["stop_signal", true],
  ["stop_grace_period", "soon"],
  ["security_opt", 1],
  ["group_add", false],
  ["read_only", 1],
  ["platform", false],
  ["pull_policy", "sometimes"],
  ["logging", { driver: false }],
  ["logging", { options: { path: "/tmp/web.log" } }],
  ["logging", { options: { Path: "/tmp/web.log" } }],
  ["logging", { options: { "path=/tmp/web.log": "" } }],
  ["gpus", "one"],
  ["deploy", { replicas: 2 }],
];

const decode = (input: unknown) => Schema.decodeUnknownSync(ServiceConfig)(input);
const decodeStrict = (input: unknown) =>
  Schema.decodeUnknownSync(ServiceConfig)(input, { onExcessProperty: "error" });

describe("Compose service runtime knobs", () => {
  const published = Schema.make<Schema.Codec<unknown>>(
    SchemaRepresentation.fromJsonSchemaDocument(
      JsonSchema.fromSchemaDraft2020_12(getJsonSchema("ServiceConfigInput")),
      { patterns: "apply", onEnter: importableNode },
    ).ast,
  );
  test.each([
    [true, true],
    [false, true],
    ["true", true],
    ["FALSE", true],
    ["TrUe", true],
    ["oFf", true],
    ["yes", true],
    ["YeS", true],
    ["nO", true],
    ["ON", true],
    ["1", true],
    ["0", true],
    ["sometimes", false],
    [" true", false],
    ["false ", false],
    ["true\n", false],
    ["", false],
    [1, false],
    [0, false],
    [null, false],
  ] as const)("published and runtime init acceptance agree for %j", (init, accepted) => {
    // Given
    const input = { init };
    // When
    const wire = Schema.decodeUnknownResult(published)(input, { onExcessProperty: "error" });
    const runtime = Schema.decodeUnknownResult(ServiceConfig)(input, { onExcessProperty: "error" });
    // Then
    expect(Result.isSuccess(wire)).toBe(accepted);
    expect(Result.isSuccess(runtime)).toBe(accepted);
  });

  const resources = (limits: Record<string, unknown>) => ({ deploy: { resources: { limits } } });
  test.each([
    [{ privileged: "YES" }, true],
    [{ read_only: "off" }, true],
    [{ privileged: "maybe" }, false],
    [{ read_only: "true " }, false],
    [{ ulimits: { nofile: "1024" } }, true],
    [{ ulimits: { nofile: { soft: "-1", hard: 2048 } } }, true],
    [{ ulimits: { nofile: "abc" } }, false],
    [{ ulimits: { nofile: { soft: 1.5, hard: 2 } } }, false],
    [{ shm_size: "64m" }, true],
    [{ shm_size: 1 }, true],
    [{ shm_size: 0 }, false],
    [{ shm_size: -1 }, false],
    [{ stop_grace_period: 0.5 }, true],
    [{ stop_grace_period: -1 }, false],
    [{ gpus: [{ count: "All" }] }, true],
    [{ gpus: [{ count: "2" }] }, true],
    [{ gpus: [{ count: 1 }] }, true],
    [{ gpus: [{ count: "some" }] }, false],
    [{ deploy: { resources: { reservations: { devices: [{ capabilities: [], count: "x" }] } } } }, false],
    [resources({ cpus: "0.5", memory: "512m", pids: "64" }), true],
    [resources({ cpus: 0, memory: 0, pids: -1 }), true],
    [resources({ cpus: -1 }), false],
    [resources({ cpus: "-1" }), false],
    [resources({ cpus: "half" }), false],
    [resources({ cpus: 1e308 }), false],
    [resources({ memory: -1 }), false],
    [resources({ pids: "many" }), false],
    [resources({ pids: 1.5 }), false],
  ] as const)("published and runtime acceptance agree for %j", (input, accepted) => {
    // Given / When
    const wire = Schema.decodeUnknownResult(published)(input, { onExcessProperty: "error" });
    const runtime = Schema.decodeUnknownResult(ServiceConfig)(input, { onExcessProperty: "error" });
    // Then
    expect(Result.isSuccess(wire)).toBe(accepted);
    expect(Result.isSuccess(runtime)).toBe(accepted);
  });

  test.each([
    [true, true],
    [false, false],
    ["true", true],
    ["false", false],
    ["on", true],
    ["off", false],
    ["1", true],
    ["0", false],
    ["yes", true],
    ["no", false],
    ["TRUE", true],
    ["OFF", false],
  ] as const)("normalizes init %j and round-trips its boolean", (input, expected) => {
    // Given / When
    const decoded = decodeStrict({ init: input });
    const encoded = Schema.encodeSync(ServiceConfig)(decoded);
    // Then
    expect(decoded.init).toBe(expected);
    expect(decodeStrict(encoded).init).toBe(expected);
  });

  test("Given ServiceConfig, when fields are inspected, then every runtime knob uses its verbatim Compose key", () => {
    // Given / When
    const fields = Object.keys(ServiceConfig.fields);

    // Then
    for (const key of COMPOSE_SERVICE_KNOB_KEYS) expect(fields).toContain(key);
    for (const alias of CAMEL_CASE_ALIASES) expect(fields).not.toContain(alias);
  });

  test.each(canonicalCases)(
    "Given %s, when decoded, then its value uses the canonical form",
    (_label, input, expected) => {
      // Given / When
      const defaultDecoded = decode(input);
      const strictDecoded = decodeStrict(input);

      // Then
      expect(defaultDecoded).toEqual(expected);
      expect(strictDecoded).toEqual(expected);
      expect(decode(expected)).toEqual(expected);
      expect(decodeStrict(expected)).toEqual(expected);
    },
  );

  test.each(canonicalCases)("is idempotent for %s", (_label, input) => {
    // Given
    const defaultDecoded = decode(input);
    const strictDecoded = decodeStrict(input);

    // When
    const defaultDecodedAgain = decode(defaultDecoded);
    const strictDecodedAgain = decodeStrict(strictDecoded);

    // Then
    expect(defaultDecodedAgain).toEqual(defaultDecoded);
    expect(strictDecodedAgain).toEqual(strictDecoded);
  });

  test("Given scalar-only knobs, when decoded, then upstream values remain under Compose keys", () => {
    // Given
    const input = {
      restart: "unless-stopped",
      stop_signal: "SIGTERM",
      platform: "linux/amd64",
      pull_policy: "every_12h",
      logging: { driver: "json-file", options: { "max-size": "10m", retries: 2, tag: null } },
    } as const;

    // When / Then
    expect(decodeStrict(input)).toEqual(input);
  });

  test("the published schema refuses the logging path option too", () => {
    const accepts = Schema.is(published);
    expect(accepts({ logging: { options: { path: "/tmp/web.log" } } })).toBe(false);
    expect(accepts({ logging: { options: { "path-prefix": "web" } } })).toBe(true);
  });

  test.each(rejectionCases)(
    "Given invalid %s, when decoded, then ParseError reports its issue path",
    (key, invalid) => {
      // Given / When
      const result = Schema.decodeUnknownResult(ServiceConfig)(
        { [key]: invalid },
        {
          onExcessProperty: "error",
        },
      );

      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
        expect(issues.some((issue) => (issue.path ?? [])[0] === key)).toBe(true);
      }
    },
  );

  test.each(["sysctls", "extra_hosts"])(
    "Given a prototype-polluting %s map, when decoded, then the reserved key is rejected",
    (key) => {
      // Given
      const input = { [key]: Object.fromEntries([["__proto__", "polluted"]]) };

      // When
      const defaultResult = Schema.decodeUnknownResult(ServiceConfig)(input);
      const strictResult = Schema.decodeUnknownResult(ServiceConfig)(input, { onExcessProperty: "error" });

      // Then
      for (const result of [defaultResult, strictResult]) {
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) expect(String(result.failure)).toContain("__proto__");
      }
    },
  );

  test.each([
    ["sysctls", "KEY=value"],
    ["extra_hosts", "HOST=IP or HOST:IP"],
  ] as const)(
    "Given a %s entry with terminal control bytes, when rejected, then remediation does not echo them",
    (key, remediation) => {
      // Given
      const input = { [key]: ["\u001b]2;CONTROL-INJECTED\u0007"] };

      // When
      const result = Schema.decodeUnknownResult(ServiceConfig)(input);

      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        const failure = String(result.failure);
        expect(failure).toContain(remediation);
        expect(failure).not.toContain("\u001b");
        expect(failure).not.toContain("\u0007");
      }
    },
  );

  test.each([
    "replicas",
    "placement",
    "update_config",
    "rollback_config",
    "endpoint_mode",
    "mode",
    "labels",
    "restart_policy",
  ])("Given deploy.resources with deploy.%s, when decoded, then resources are not silently erased", (key) => {
    // Given
    const input = {
      deploy: {
        resources: { limits: { memory: "1m" } },
        [key]: key === "replicas" ? 2 : {},
      },
    };

    // When
    const defaultResult = Schema.decodeUnknownResult(ServiceConfig)(input);
    const strictResult = Schema.decodeUnknownResult(ServiceConfig)(input, { onExcessProperty: "error" });

    // Then
    expect(Result.isSuccess(defaultResult)).toBe(true);
    if (Result.isSuccess(defaultResult)) {
      expect(defaultResult.success.deploy).toEqual({
        resources: { limits: { memory: 1_048_576 } },
      });
    }
    expect(Result.isFailure(strictResult)).toBe(true);
  });
});
