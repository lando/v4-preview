import { resolve } from "node:path";
import { ToolManifest } from "@lando/sdk/schema";
import { Schema } from "effect";

const plugin = resolve(import.meta.dirname, "../plugins/file-sync-mutagen");
export const pinPath = resolve(plugin, "mutagen-pin.json");
export const manifestPath = resolve(plugin, "mutagen-versions.json");

/** Host targets: manifest hostKey -> upstream archive descriptor. */
export const HOST_TARGETS = [
  { hostKey: "darwin-x64", slug: "darwin_amd64", ext: "tar.gz", cli: "mutagen" },
  { hostKey: "darwin-arm64", slug: "darwin_arm64", ext: "tar.gz", cli: "mutagen" },
  { hostKey: "linux-x64", slug: "linux_amd64", ext: "tar.gz", cli: "mutagen" },
  { hostKey: "linux-arm64", slug: "linux_arm64", ext: "tar.gz", cli: "mutagen" },
  { hostKey: "win32-x64", slug: "windows_amd64", ext: "zip", cli: "mutagen.exe" },
] as const;

/** Guest agents installed alongside every host (extracted from the nested agents tarball). */
export const GUEST_AGENTS = [
  { guest: "linux-amd64", member: "linux_amd64" },
  { guest: "linux-arm64", member: "linux_arm64" },
  { guest: "linux-armv7", member: "linux_arm" },
] as const;

export const maxArchiveBytes = 160 * 1024 * 1024;
const Archive = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  sizeBytes: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: maxArchiveBytes })),
});

export const stableVersion = Schema.String.check(
  Schema.isPattern(/^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u),
);
const Pin = Schema.Struct({
  version: stableVersion,
  archives: Schema.Record(Schema.Literals(HOST_TARGETS.map(({ slug }) => slug)), Archive),
});

export const parsePin = (value: unknown) =>
  Schema.decodeUnknownSync(Pin)(value, { onExcessProperty: "error" });

export const archiveUrl = (version: string, slug: string, ext: string): string =>
  `https://github.com/mutagen-io/mutagen/releases/download/${version}/mutagen_${slug}_${version}.${ext}`;

/** The CLI and nested agents share the host archive so provisioning downloads it once. */
export const renderManifest = (pin: typeof Pin.Type): string => {
  const bundle = "mutagen-agents.tar.gz";
  const artifacts: Record<string, (typeof ToolManifest.Type.artifacts)[string]> = {};

  for (const host of HOST_TARGETS) {
    const checksum = pin.archives[host.slug];
    const url = archiveUrl(pin.version, host.slug, host.ext);

    artifacts[`${host.hostKey}/cli`] = {
      url,
      sha256: checksum.sha256,
      sizeBytes: checksum.sizeBytes,
      archive: host.ext,
      member: host.cli,
      installName: host.cli,
    };

    artifacts[`${host.hostKey}/agent-bundle`] = {
      url,
      sha256: checksum.sha256,
      sizeBytes: checksum.sizeBytes,
      archive: host.ext,
      member: bundle,
      installName: bundle,
    };

    for (const agent of GUEST_AGENTS) {
      artifacts[`${host.hostKey}/agent/${agent.guest}`] = {
        url,
        sha256: checksum.sha256,
        sizeBytes: checksum.sizeBytes,
        archive: host.ext,
        member: `${bundle}/${agent.member}`,
        installName: `mutagen-agents/mutagen-agent-${agent.guest}`,
      };
    }
  }

  const manifest = Schema.decodeUnknownSync(ToolManifest)({
    schemaVersion: 1,
    toolVersion: pin.version,
    artifacts,
  });
  return `${JSON.stringify(manifest, null, 2)}\n`;
};
