import { resolve } from "node:path";
import { ToolManifest } from "@lando/sdk/schema";
import { Schema } from "effect";

const plugin = resolve(import.meta.dirname, "../plugins/file-sync-mutagen");
export const pinPath = resolve(plugin, "src/docker-cli-pin.json");
export const manifestPath = resolve(plugin, "docker-cli-versions.json");
export const member = "docker/docker.exe";
export const maxBytes = 128 * 1024 * 1024;
export const stableVersion = Schema.String.check(
  Schema.isPattern(/^29\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u),
);
export const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const size = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: maxBytes }));
const Pin = Schema.Struct({
  version: stableVersion,
  url: Schema.String,
  sha256: digest,
  sizeBytes: size,
  member: Schema.Literal(member),
  executableSha256: digest,
  executableSizeBytes: size,
});

export const archiveUrl = (version: string) =>
  `https://download.docker.com/win/static/stable/x86_64/docker-${version}.zip`;

export const parsePin = (value: unknown) => {
  const pin = Schema.decodeUnknownSync(Pin)(value, { onExcessProperty: "error" });
  if (pin.url !== archiveUrl(pin.version)) throw new Error("Unexpected Windows Docker CLI archive URL.");
  return pin;
};

export const renderManifest = (pin: typeof Pin.Type) => {
  const manifest = Schema.decodeUnknownSync(ToolManifest)({
    schemaVersion: 1,
    toolVersion: pin.version,
    artifacts: {
      "win32-x64": {
        url: pin.url,
        sha256: pin.sha256,
        sizeBytes: pin.sizeBytes,
        archive: "zip",
        member: pin.member,
        installName: "mutagen-docker/docker.exe",
      },
    },
  });
  return `${JSON.stringify(manifest, null, 2)}\n`;
};
