// Offline upstream readers only. The executable receives synthetic data on stdin.
import assert from "node:assert/strict";
import { Schema } from "effect";
import { decodeImageInspectDigest } from "../../../../container-runtime/src/dialect.ts";
import { InspectMounts } from "../../../../container-runtime/src/exec-refusal.ts";
import { inspectImageId } from "../../../../container-runtime/src/image-pull.ts";
import {
  inspectBindSources, inspectContainerLabels, inspectImageRef, inspectNetworkNames,
} from "../../../../container-runtime/src/podman/bring-up-recreate.ts";

const digest = "sha256:383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f";
const image = "sha256:72fd06a5dd05d7cb31d0fa2a125e89eecc16fbff26acf95bbd2762cdcfb5af38";
const ref = "golang:1.23.12-alpine@" + digest;
const endpoint = "00112233445566778899aabbccddeeff";
const run = "ffeeddccbbaa99887766554433221100";
const id = "a".repeat(64);
const env = [
  "PATH=/go/bin:/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "GOLANG_VERSION=1.23.12", "GOTOOLCHAIN=local", "GOPATH=/go",
];
const sample = {
  receipt: {
    engine: "00000000-0000-4000-8000-000000000001", endpoint, run, status: 201, body: { Id: id, Warnings: [] },
  },
  image: {
    Id: image, RepoDigests: ["golang@" + digest], Architecture: "amd64", Os: "linux",
    Config: { Cmd: ["/bin/sh"], Entrypoint: null, Env: env, Volumes: null, Healthcheck: null, WorkingDir: "/go" },
  },
  container: {
    Id: id, Name: "/lando-proof-" + run + "--web", Image: image,
    Config: {
      Image: ref, User: "65534:65534", WorkingDir: "/go", Entrypoint: ["/bin/sleep"], Cmd: ["30"],
      Env: [...env], Healthcheck: null, Volumes: null, ExposedPorts: {}, OpenStdin: false, Tty: false,
      Labels: {
        "dev.lando.app": "proof-" + run, "dev.lando.app-root": "/synthetic/" + run,
        "dev.lando.provider": "docker", "dev.lando.service": "web", "dev.lando.acceptance": endpoint,
      },
    },
    Mounts: [],
    HostConfig: {
      NetworkMode: "none", IpcMode: "private", PidMode: "", UTSMode: "",
      Privileged: false, ReadonlyRootfs: true, CapAdd: [], CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"],
      PidsLimit: 16, Mounts: [], Binds: [], VolumesFrom: [], Tmpfs: {}, Devices: [], DeviceRequests: [],
      Links: [], ExtraHosts: [], PortBindings: {}, PublishAllPorts: false,
      RestartPolicy: { Name: "no", MaximumRetryCount: 0 },
    },
    NetworkSettings: { Ports: {}, Networks: { none: { IPAddress: "", Aliases: [] } } },
  },
};

const known = { receipt: "Known", image: "Known", process: "Known", attachments: "Known" };
let count = 0;
function check(data, fields = {}) {
  const result = Bun.spawnSync([process.argv[2]], {
    stdin: Buffer.from(typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data)), env: {}, timeout: 5000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr.length, 0);
  assert(!result.stdout.includes("PRIVATE"));
  const sections = { ...known, ...fields };
  const values = Object.values(sections);
  const fixture = values.includes("Refused") ? "Refused" : values.includes("Unknown") ? "Unknown" : "Known";
  assert.deepEqual(JSON.parse(result.stdout.toString()), { ...sections, fixture, inventory: "Unknown" });
  count++;
}

assert.equal(decodeImageInspectDigest(sample.image, ref), digest);
assert.equal(inspectImageId(sample.image), sample.container.Image);
assert.equal(inspectImageRef(sample.container), ref);
assert.equal(inspectContainerLabels(sample.container)["dev.lando.acceptance"], endpoint);
assert.deepEqual(inspectNetworkNames(sample.container), ["none"]);
assert.deepEqual(Schema.decodeUnknownSync(InspectMounts)(sample.container.Mounts), []);
assert.deepEqual(inspectBindSources(sample.container), {});
check(sample);

const bind = structuredClone(sample);
bind.container.Mounts.push({ Type: "bind", Source: "/PRIVATE", Destination: "/target", RW: true });
assert.equal(Schema.decodeUnknownSync(InspectMounts)(bind.container.Mounts).length, 1);
assert.equal(inspectBindSources(bind.container)["/target"], "/PRIVATE");
check(bind, { attachments: "Refused" });
const other = structuredClone(sample);
other.image.RepoDigests = ["other@" + digest];
assert.equal(decodeImageInspectDigest(other.image, ref), undefined);
check(other, { image: "Refused" });
const network = structuredClone(sample);
network.container.NetworkSettings.Networks.extra = {};
assert.deepEqual(inspectNetworkNames(network.container), ["none", "extra"]);
check(network, { attachments: "Refused" });

for (const [section, change] of [
  ["receipt", x => x.receipt.status = 409],
  ["receipt", x => x.receipt.run = endpoint],
  ["receipt", x => x.receipt.endpoint = run],
  ["receipt", x => x.receipt.engine = "other"],
  ["receipt", x => x.receipt.body.Id = "b".repeat(64)],
  ["receipt", x => x.container.Id = "b".repeat(64)],
  ["image", x => x.image.Architecture = "arm64"],
  ["image", x => x.image.Id = digest],
  ["image", x => x.container.Image = digest],
  ["image", x => x.image.Config.Volumes = { "/PRIVATE": {} }],
  ["image", x => x.container.Config.Image = "other"],
  ["attachments", x => x.container.Config.Volumes = { "/PRIVATE": {} }],
  ["receipt", x => x.container.Config.Labels["dev.lando.acceptance"] = "other"],
  ["process", x => x.container.Config.Env.push("TOKEN=PRIVATE")],
  ["process", x => x.container.Config.Cmd = ["other"]],
  ["process", x => x.container.Config.User = "0"],
  ["attachments", x => x.container.HostConfig.Binds = ["/PRIVATE:/target"]],
  ["attachments", x => x.container.HostConfig.Privileged = true],
  ["attachments", x => x.container.HostConfig.Devices = [{}]],
  ["attachments", x => x.container.HostConfig.PidsLimit = 0],
  ["attachments", x => x.container.HostConfig.NetworkMode = "host"],
  ["attachments", x => x.container.HostConfig.PortBindings = { "80/tcp": [] }],
  ["attachments", x => x.container.HostConfig.Unrecognized = "PRIVATE"],
  ["attachments", x => x.container.Mounts = null],
]) {
  const copy = structuredClone(sample);
  change(copy);
  check(copy, { [section]: "Refused" });
}

for (const [section, path] of [
  ["receipt", "receipt.body.Id"], ["image", "image.Config.Volumes"], ["image", "image.RepoDigests"],
  ["process", "container.Config.Env"], ["attachments", "container.Mounts"],
  ["attachments", "container.NetworkSettings.Networks"], ["attachments", "container.HostConfig"],
]) {
  const copy = structuredClone(sample);
  const keys = path.split(".");
  const key = keys.pop();
  delete keys.reduce((obj, field) => obj[field], copy)[key];
  check(copy, { [section]: "Unknown" });
}
delete bind.container.HostConfig;
check(bind, { attachments: "Refused" });
const refused = Object.fromEntries(Object.keys(known).map(key => [key, "Refused"]));
const raw = JSON.stringify(sample);
check(raw.padEnd(32768));
for (const bad of [raw.padEnd(32769), raw.padEnd(32770), Buffer.from([255]),'{"Id":', '[]', '{"x":"PRIVATE"}', ' '.repeat(32769),
  JSON.stringify(sample).replace('"Id":', '"\\u0049d":"PRIVATE","Id":')]) check(bad, refused);
check(raw.replace('"PidsLimit":16', '"PidsLimit":16.00000000000000001'), { attachments: "Refused" });
console.log("PASS", count, "synthetic projection cases");
