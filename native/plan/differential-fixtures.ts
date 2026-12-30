import { join } from "node:path";
import { Effect, Exit, Schema } from "effect";
import { AppliedAppPlan, CurrentExecutableAppPlan } from "../../sdk/src/schema/index.ts";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type Edit = readonly [path: string, value?: Json];
type Group = Readonly<{ fixture: string; prefix?: string; applied?: boolean; edits: readonly Edit[] }>;

// Defined against captured oracle output, not the native representation.
const groups: readonly Group[] = [
  {
    fixture: "compose",
    edits: [
      ["id"],
      ["name", false],
      ["slug", null],
      ["root", 1],
      ["identity/appRoot", null],
      ["provider", {}],
      ["services", []],
      ["routes", {}],
      ["stores", null],
      ["fileSync", {}],
      ["metadata"],
      ["metadata/resolvedAt", "yesterday"],
      ["metadata/runtime", 3],
      ["events"],
      ["events/post-start/0/status", "tentative"],
      ["events/post-start/0/sourceIndex", -1],
      ["events/post-start/0/step", { task: "task", cmd: "echo oops" }],
      ["valueModel"],
      ["valueModel", 2],
      ["valueModel", null],
      ["unknownPlanField", true],
      ["router/enabled", "yes"],
      ["requires/globalServices", "router"],
      ["networking/perAppBridge"],
      ["networking/perAppBridge", null],
      ["networking/authoredNetworks/0/external", 1],
      ["networking/sharedNetworkMembership/aliases/cache", ["ok", 2]],
      ["routes/0/hostname", "-bad.lndo.site"],
      ["routes/0/hostname", "bad_host.lndo.site"],
      ["routes/0/scheme", "ssh"],
      ["routes/0/backend/port", 65536],
      ["routes/0/backend/protocol", "tcp"],
      ["routes/2/pathPrefix", "/a?query"],
      ["routes/2/filters/0/kind", "stripSuffix"],
      ["routes/2/filters/0/prefix", "no-leading-slash"],
      ["routes/2/filters/0/prefix", "/keep"],
      ["stores/0/scope", "local"],
      ["stores/0/kind", "opaque"],
      ["stores/0/kind"],
      ["primaryService"],
      ["primaryService", "outside-the-slice"],
      ["committedLiteralDigests", ["ab12"]],
      ["committedLiteralDigests", ["a".repeat(64)]],
      ["extensions/vendor-projection", { unset: null, data: [false, 0, ""] }],
    ],
  },
  {
    fixture: "compose",
    prefix: "services/web",
    edits: [
      ["name"],
      ["type", null],
      ["processUser"],
      ["processUser/source", "xyz"],
      ["home/state", "maybe"],
      ["home/reason"],
      ["environment"],
      ["environment/BAD NAME=1", "redaction-canary"],
      ["environment/VALID NAME", "a=b"],
      ["environment/__proto__", "refuse"],
      ["environment/NEW_VALUE", [1, 2]],
      ["environment/NEW_VALUE", { _tag: "SecretRef", reference: " " }],
      ["environment/NEW_VALUE", { _tag: "SecretRef", reference: "local://scope/key" }],
      ["environment/NEW_VALUE", { _tag: "RouteText", parts: [{ service: "web", encoding: "raw" }] }],
      [
        "environment/NEW_VALUE",
        { _tag: "RouteText", parts: [{ service: "web", encoding: "raw", member: "url" }] },
      ],
      ["endpoints/0/kind", "alias"],
      ["endpoints/0/protocol", "unix"],
      ["endpoints/0/port", 0],
      ["endpoints/0/port", 1.25],
      ["endpoints/0/port", 1],
      ["endpoints/1/publication/bindAddress", "192.168.01.1"],
      ["endpoints/1/publication/bindAddress", "::1"],
      ["endpoints/1/publication/hostPort", -1],
      ["dependsOn/0/condition", "maybe"],
      ["dependsOn/0/required", "true"],
      ["secretFiles/0/source/kind", "command"],
      ["secretFiles/0/source/variable", ""],
      ["secretFiles/0/name", "../token"],
      ["secretFiles/0/mode", 512],
      ["secretFiles/0/uid", 4294967295],
      ["secretFiles/0/uid", 4294967294],
      ["healthcheck", { kind: "none", intervalSeconds: -1, timeoutSeconds: 5, retries: 0 }],
      ["healthcheck", { kind: "none", intervalSeconds: 1, timeoutSeconds: 0, retries: 0 }],
      ["healthcheck", { kind: "none", intervalSeconds: 1, timeoutSeconds: 0.25, retries: 0 }],
    ],
  },
  {
    fixture: "compose-build",
    prefix: "services/build",
    edits: [
      ["artifact/context"],
      ["artifact/specInline", "FROM busybox"],
      ["artifact/args", { COUNT: 2 }],
      ["mounts/0/realization", "synchronized"],
      ["mounts/0/readOnly", "true"],
      ["mounts/0/fileMode", 4096],
      ["mounts/1/type", "overlay"],
      ["mounts/1", { type: "inline", target: "/test", readOnly: true, content: "ok", mode: 272 }],
      ["mounts/1", { type: "inline", target: "/test", readOnly: true, content: "ok", mode: 365 }],
      ["secretFiles/0/source", { kind: "value", value: { _tag: "BoundText", parts: ["no references"] } }],
      ["secretFiles/0/source", { kind: "value", value: { _tag: "SecretRef", reference: "secret-id" } }],
      ["buildSecrets/0/id", ".."],
      ["buildSecrets/0/gid", -1],
      ["sqlite", { path: "./C:db" }],
      ["sqlite", { path: "var/../db" }],
      ["sqlite", { path: "./var/example.db" }],
    ],
  },
  {
    fixture: "symfony",
    prefix: "services/database",
    edits: [
      ["connection/port", 70000],
      ["connection/family", "sqlite"],
      ["connection/creds/password", null],
      ["sqlite", { path: "local.db" }],
      ["nonSqlCreds", { user: "local" }],
      ["dataVersion/series/depth", 0],
      ["dataVersion/series/records/0/format", "innodb-dictionary-header"],
      ["home/target", "relative/home"],
      ["home/target", "/root"],
      ["logSources", [{ id: "console", strategy: "follow", stream: "stdout", path: "/output" }]],
      ["logSources", [{ id: "output", strategy: "wrong", stream: "stdout", path: "/output" }]],
      ["certs", { caId: "example", cn: "bad name", sans: [] }],
    ],
  },
  {
    fixture: "compose",
    applied: true,
    edits: [
      ["events", {}],
      ["engineIdentity", { endpoint: "socket" }],
      ["engineIdentity", { fingerprint: "", endpoint: "socket" }],
      ["engineIdentity", { fingerprint: "storage-123", endpoint: "socket" }],
      ["services/cache/environment/BAD NAME=1", "observed only"],
      ["valueModel"],
    ],
  },
];

const container = (input: unknown): object => {
  if (typeof input !== "object" || input === null) throw new TypeError("Mutation requires a JSON container");
  return input;
};
const options = { onExcessProperty: "error" } as const;
const decodeDesired = Schema.decodeUnknownEffect(CurrentExecutableAppPlan, options);
const decodeApplied = Schema.decodeUnknownEffect(AppliedAppPlan, options);
const fixtures = join(import.meta.dir, "fixtures");
const rows = [];
for (const group of groups) {
  const original: unknown = await Bun.file(join(fixtures, `${group.fixture}.json`)).json();
  for (const [suffix, value] of group.edits) {
    const path = (group.prefix ? `${group.prefix}/${suffix}` : suffix).split("/");
    const key = path.at(-1);
    if (key === undefined) throw new RangeError("Empty mutation path");
    const input = container(structuredClone(original));
    if (group.applied) Reflect.deleteProperty(input, "events");
    const target = path.slice(0, -1).reduce((at, part) => container(Reflect.get(at, part)), input);
    if (value === undefined) {
      if (!Object.hasOwn(target, key)) throw new RangeError(`Missing key to remove: ${path.join("/")}`);
      Reflect.deleteProperty(target, key);
    } else {
      Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
    }
    const accepted = group.applied
      ? Exit.isSuccess(Effect.runSyncExit(decodeApplied(input)))
      : Exit.isSuccess(Effect.runSyncExit(decodeDesired(input)));
    rows.push({
      fixture: group.fixture,
      applied: group.applied ?? false,
      path,
      remove: value === undefined,
      value: value ?? null,
      accepted,
    });
  }
}
const file = join(fixtures, "differential.json");
const generated = `[\n${rows.map((row) => `  ${JSON.stringify(row)}`).join(",\n")}\n]\n`;
if (process.argv[2] === "--check") {
  if ((await Bun.file(file).text()) !== generated) throw new Error("Plan differential verdicts are stale");
} else {
  await Bun.write(file, generated);
}
