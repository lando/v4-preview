import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { ServiceConfig, serviceAppMount } from "@lando/sdk/schema";
import { Schema } from "effect";

import { serviceTypes } from "../src/index.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-12-14T00:00:00Z",
  source: "/srv/apps/desktop-demo/.lando.yml",
  runtime: 4 as const,
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.Array(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      phase: Schema.String,
      user: Schema.optionalKey(Schema.String),
      command: Schema.Unknown,
      acquisitions: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      buildKeyInputs: Schema.optionalKey(Schema.Unknown),
    }),
  ),
});

const commandText = (command: unknown): string => {
  const decoded = Schema.decodeUnknownSync(Schema.Union([Schema.String, Schema.Array(Schema.String)]))(
    command,
  );
  return typeof decoded === "string" ? decoded : decoded.join(" ");
};

const writtenFiles = (command: unknown): string =>
  [...commandText(command).matchAll(/'([A-Za-z0-9+/=]{16,})'/gu)]
    .map((match) => Buffer.from(match[1] ?? "", "base64").toString("utf8"))
    .join("\n");

const planDesktop = (definition: Record<string, unknown>) => {
  const serviceType = serviceTypes.get("desktop");
  if (serviceType === undefined) throw new Error("desktop service type missing");
  return composeServicePlan({
    serviceType,
    service: Schema.decodeUnknownSync(ServiceConfig)({ type: "desktop", ...definition }),
    appRoot: "/srv/apps/desktop-demo",
    appName: "desktop-demo",
    serviceName: "desktop",
    metadata,
  });
};

describe("desktop ServiceType", () => {
  test("plans the Debian base image, launcher command, viewer endpoint, and readiness", async () => {
    // Given / When
    const plan = await planDesktop({});

    // Then
    expect(plan.type).toBe("desktop");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "debian:13-slim" });
    expect(plan.command).toEqual(["/bin/bash", "/usr/local/bin/lando-desktop", "--port", "6080"]);
    expect(plan.endpoints).toEqual([
      {
        kind: "internal",
        port: 6080,
        protocol: "http",
        name: "ui",
        primary: true,
        scan: { path: "/" },
      },
    ]);
    expect(plan.healthcheck).toMatchObject({
      kind: "command",
      target: { port: 6080, transport: "tcp" },
      startPeriodSeconds: 20,
    });
    expect(plan.readiness).toMatchObject({
      kind: "command",
      target: { port: 6080, transport: "tcp" },
      startPeriodSeconds: 20,
    });
    expect(plan.readiness?.command).toEqual(expect.arrayContaining(["xdpyinfo", "-display", ":0"]));
    expect(serviceAppMount(plan)).toBeUndefined();
    expect(plan.mounts.filter((mount) => mount.type === "bind" && mount.role === "app")).toEqual([]);
  });

  test("builds the packages, pinned noVNC viewer, and files into the image", async () => {
    // Given / When
    const plan = await planDesktop({});
    const { buildSteps } = Schema.decodeUnknownSync(BuildSteps)(
      plan.extensions["@lando/core/service-features"],
    );

    // Then
    const desktopSteps = buildSteps.filter(({ id }) => id?.startsWith("service-lando.desktop:"));
    expect(desktopSteps.map(({ id }) => id)).toEqual([
      "service-lando.desktop:packages",
      "service-lando.desktop:viewer",
      "service-lando.desktop:files",
    ]);
    expect(desktopSteps.every(({ phase }) => phase === "build")).toBe(true);
    expect(desktopSteps.every(({ user }) => user === "root")).toBe(true);
    const packages = commandText(desktopSteps[0]?.command);
    expect(packages).toContain(
      "apt-get install -y --no-install-recommends xvfb x11vnc lighttpd fluxbox x11-utils",
    );
    expect(packages).toContain("rm -rf /var/lib/apt/lists/*");

    expect(desktopSteps[1]?.acquisitions).toEqual([
      {
        kind: "file",
        url: "https://github.com/novnc/noVNC/archive/refs/tags/v1.6.0.tar.gz",
        sha256: "5066103959ef4e9b10f37e5a148627360dd8414e4cf8a7db92bdbd022e728aaa",
        contextName: "desktop-novnc-1.6.0",
        path: "/tmp/lando-novnc-1.6.0.tar.gz",
        executable: false,
      },
    ]);
    const viewer = commandText(desktopSteps[1]?.command);
    expect(viewer).toContain("tar -xzf /tmp/lando-novnc-1.6.0.tar.gz -C /tmp/lando-novnc");

    const written = writtenFiles(desktopSteps[2]?.command);
    expect(written).toContain("Xvfb :0 -screen 0 1920x1080x24 -listen tcp -ac");
    expect(written).toContain("x11vnc -display :0 -forever -shared -nopw -localhost -rfbport 5900 -quiet");
    expect(written).toContain("HOME=/etc/lando-desktop/fluxbox-home fluxbox");
    expect(written).toContain("background: unset");
    expect(written).toContain("lighttpd -D -f /etc/lando-desktop/lighttpd.conf");
    expect(written).toContain('server.document-root = "/usr/share/novnc"');
    expect(written).toContain("server.port = 6080");
    expect(written).toContain('server.errorlog = "/dev/stderr"');
    expect(written).toContain('index-file.names = ( "vnc.html" )');
    expect(written).toContain('wstunnel.frame-type = "binary"');
    expect(written).toContain('wstunnel.server = ( "" => ( ( "host" => "127.0.0.1", "port" => "5900" ) ) )');
    expect(written).toContain("wait -n");
    expect(written).toContain('"autoconnect": true');
    expect(written).toContain('"resize": "scale"');
  });

  test("moves the HTTP viewer port, healthcheck, and readiness together with port:", async () => {
    // Given / When
    const plan = await planDesktop({ port: 16080 });

    // Then
    expect(plan.command).toEqual(["/bin/bash", "/usr/local/bin/lando-desktop", "--port", "16080"]);
    expect(plan.endpoints).toContainEqual(
      expect.objectContaining({ port: 16080, protocol: "http", name: "ui", primary: true }),
    );
    expect(plan.healthcheck).toMatchObject({ target: { port: 16080, transport: "tcp" } });
    expect(plan.readiness).toMatchObject({ target: { port: 16080, transport: "tcp" } });
    const { buildSteps } = Schema.decodeUnknownSync(BuildSteps)(
      plan.extensions["@lando/core/service-features"],
    );
    const files = buildSteps.find(({ id }) => id === "service-lando.desktop:files");
    expect(writtenFiles(files?.command)).toContain("server.port = 16080");
  });

  test.each([
    [6000, "X display TCP listener"],
    [5900, "loopback VNC listener"],
  ])("rejects the reserved listener port %d", async (port, listener) => {
    await expect(planDesktop({ port })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ["port"], message: expect.stringContaining(listener) })],
    });
  });

  test("defaults appMount off and mounts an authored appMount target", async () => {
    // Given / When
    const defaultPlan = await planDesktop({});
    const mountedPlan = await planDesktop({ appMount: "/workspace" });
    const objectPlan = await planDesktop({ appMount: { target: "/workspace", readOnly: true } });

    // Then
    expect(serviceAppMount(defaultPlan)).toBeUndefined();
    expect(serviceAppMount(mountedPlan)).toMatchObject({
      source: "/srv/apps/desktop-demo",
      target: "/workspace",
      readOnly: false,
    });
    expect(mountedPlan.mounts).toContainEqual(
      expect.objectContaining({ type: "bind", role: "app", target: "/workspace" }),
    );
    expect(mountedPlan.environment.LANDO_APP_ROOT).toBe("/workspace");
    expect(serviceAppMount(objectPlan)).toMatchObject({ target: "/workspace", readOnly: true });
  });

  test("sets launcher authority when an authored command replaces the launcher", async () => {
    // Given / When
    const plan = await planDesktop({ port: 16080, command: ["custom-desktop"] });

    // Then
    expect(plan.command).toEqual(["custom-desktop"]);
    expect(plan.listenerAuthority).toEqual({
      owner: "launcher",
      daemon: "noVNC",
      port: 16080,
      setting: "--port 16080",
    });
  });
});
