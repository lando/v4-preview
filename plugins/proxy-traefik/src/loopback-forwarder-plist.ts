import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { Schema } from "effect";

export const FORWARDER_LABEL = "dev.lando.loopback-forwarder";
export const FORWARDER_PLIST_MARKER = "<!-- lando-loopback-forwarder -->";
export const FORWARDER_PROGRAM = "/usr/bin/nc";
export const FORWARDER_PORTS = { http: 80, https: 443 } as const;
export const FORWARDER_SCHEMES = ["http", "https"] as const;
export type ForwarderScheme = (typeof FORWARDER_SCHEMES)[number];
export type ForwarderHops = Readonly<Record<ForwarderScheme, number>>;

const rootStamp = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));
export const FORWARDER_GENERATION = "LANDO_LOOPBACK_FORWARDER_GENERATION";
export const forwarderGeneration = (input: {
  readonly label: string;
  readonly root: string;
  readonly hop: number;
}) =>
  createHash("sha256")
    .update(JSON.stringify([input.label, input.root, input.hop]))
    .digest("hex");

export const renderForwarderPlist = (input: {
  readonly label: string;
  readonly root: string;
  readonly scheme: ForwarderScheme;
  readonly hop: number;
}): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
${FORWARDER_PLIST_MARKER}
<!-- lando-data-root: ${JSON.stringify(input.root).replaceAll("-", "\\u002d")} -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${input.label}</string>
  <key>ProgramArguments</key>
  <array><string>${FORWARDER_PROGRAM}</string><string>127.0.0.1</string><string>${input.hop}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>${FORWARDER_GENERATION}</key><string>${forwarderGeneration(input)}</string></dict>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>Sockets</key><dict><key>listener</key><dict>
    <key>SockNodeName</key><string>127.0.0.1</string>
    <key>SockServiceName</key><string>${FORWARDER_PORTS[input.scheme]}</string>
    <key>SockType</key><string>stream</string>
    <key>SockFamily</key><string>IPv4</string>
  </dict></dict>
</dict>
</plist>
`;

export const readForwarderPlist = (
  text: string,
  agent: { readonly label: string; readonly scheme: ForwarderScheme },
): { readonly root: string; readonly hop: number } | undefined => {
  const stamp = rootStamp(/^<!-- lando-data-root: (.+) -->$/m.exec(text)?.[1]);
  if (stamp._tag === "None" || !isAbsolute(stamp.value) || normalize(stamp.value) !== stamp.value)
    return undefined;
  const hop = Number(/<string>127\.0\.0\.1<\/string><string>(\d+)<\/string><\/array>/.exec(text)?.[1]);
  if (!Number.isInteger(hop) || hop < 1024 || hop > 65535) return undefined;
  const root = stamp.value;
  return text === renderForwarderPlist({ ...agent, root, hop }) ? { root, hop } : undefined;
};
