import assert from "node:assert/strict";
import { dockerEngineIdentity, podmanEngineIdentity } from "../../../container-runtime/src/engine-identity.ts";

const cases = [];
for (const spelling of ["abc", "ABC", " ", "  é漢🚀\u2028\u2029", 'quote"slash\\/\t\n',
                        "\u0000\u000b\u001f\u007f"]) {
  cases.push(
    { data: { ID: spelling, Name: "ignored", DockerRootDir: "/ignored" } },
    { data: { BuildahVersion: null, Name: spelling, DockerRootDir: "/data", ID: "ignored" } },
    { libpod: true, data: { host: { hostname: spelling }, store: { graphRoot: "/data", runRoot: "/run" } } },
  );
}
for (const marker of [null, false, 0, "", "1.4.2", { marker: "shape is unknown to the reference" }]) {
  cases.push(
    { data: { BuildahVersion: marker, ID: "forbidden-fallback" } },
    { data: { BuildahVersion: marker, Name: "abc", DockerRootDir: "/data", ID: "per-request" } },
  );
}
for (const data of [null, [], 2, {}, { Id: "wrong field" }, { ID: "" }, { ID: 5 }, { ID: "a".repeat(4096) }]) {
  cases.push({ data }, { libpod: true, data });
}
cases.push(
  { data: { BuildahVersion: null, Name: "pod", DockerRootDir: "", ID: "forbidden-fallback" } },
  { libpod: true, data: { host: { hostname: "pod" }, store: { runRoot: "/run" } } },
  { libpod: true, data: { host: { Hostname: "pod" }, store: { graphRoot: "/graph" } } },
);
function read(input) {
  const child = Bun.spawnSync([process.argv[2]], {
    stdin: Buffer.from(JSON.stringify({ libpod: false, ...input })), env: {}, timeout: 5000,
  });
  assert.equal(child.exitCode, 0);
  assert.equal(child.stderr.length, 0);
  return JSON.parse(child.stdout.toString());
}
for (const input of cases) {
  const { libpod, data } = input;
  const reader = libpod ? podmanEngineIdentity : dockerEngineIdentity;
  const ref = reader(data, "unix:///synthetic-engine");
  const alias = reader(data, "unix:///synthetic-alias");
  assert.equal(ref?.fingerprint, alias?.fingerprint);
  const source = libpod ? "PodmanNativeTuple" : Object.hasOwn(data ?? {}, "BuildahVersion")
    ? "PodmanCompatibleTuple" : "DockerId";
  assert.deepEqual(read(input), ref ? { source, fingerprint: ref.fingerprint } : null);
}
const oversized = [
  { data: { ID: "a".repeat(4097) } },
  { data: { ID: "id", ...Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [i, 0])) } },
];
for (const input of oversized) {
  assert.ok(dockerEngineIdentity(input.data, "unix:///synthetic-engine"));
  assert.equal(read(input), null);
}
console.log(`identity: ${cases.length} compiled upstream digest/source comparisons, ${oversized.length} native bounded refusals`);
