import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";
import { XHGUI_IMAGE } from "../src/services/xhgui.ts";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";

const plan = async (input: Readonly<Record<string, unknown>> = {}) => {
  const name = ServiceName.make("profiles");
  const app = await planApp({
    [name]: Schema.decodeUnknownSync(ServiceConfig)({ type: "xhgui", ...input }),
  });
  const service = app.services[name];
  if (service === undefined) throw new Error("planned XHGui service missing");
  return { app, service };
};

describe("type: xhgui", () => {
  test("serves the pinned image over HTTP under any service name", async () => {
    const { service } = await plan();

    expect(service.artifact).toEqual({ kind: "ref", ref: XHGUI_IMAGE });
    expect(service.endpoints).toEqual([
      expect.objectContaining({ port: 80, protocol: "http", primary: true }),
    ]);
  });

  test("keeps its database in its own volume and mounts no app source", async () => {
    const { app, service } = await plan();

    const targets = service.mounts.map((mount) => String(mount.target));
    expect(targets).toContain("/var/lib/xhgui");
    expect(targets.filter((target) => target.startsWith("/app"))).toEqual([]);
    expect(service.environment.XHGUI_PDO_DSN).toBe("sqlite:/var/lib/xhgui/xhgui.sqlite");
    expect(app.stores.map(({ name }) => String(name))).toContainEqual(expect.stringContaining("xhgui-data"));
  });

  test("follows an authored port in its site, endpoint and healthcheck", async () => {
    const { service } = await plan({ port: 8142 });
    const site = service.mounts.find(
      (mount) => mount.type === "inline" && String(mount.target) === "/etc/nginx/http.d/default.conf",
    );

    expect(site?.type === "inline" ? site.content : "").toContain("listen 8142;");
    expect(service.endpoints).toEqual([expect.objectContaining({ port: 8142 })]);
    expect(JSON.stringify(service.healthcheck)).toContain("http://127.0.0.1:8142/");
  });

  test("refuses the port its own PHP-FPM listens on", async () => {
    await expect(plan({ port: 9000 })).rejects.toMatchObject({
      issues: [expect.objectContaining({ message: expect.stringContaining("9000") })],
    });
  });

  test("lets the author replace its settings", async () => {
    const { service } = await plan({
      image: "acme/xhgui:1",
      environment: { XHGUI_PDO_DSN: "sqlite:/tmp/x" },
    });

    expect(service.artifact).toEqual({ kind: "ref", ref: "acme/xhgui:1" });
    expect(service.environment.XHGUI_PDO_DSN).toBe("sqlite:/tmp/x");
  });

  test.each([
    { volumes: ["./site.conf:/etc/nginx/http.d/default.conf"] },
    { volumes: ["./nginx:/etc/nginx"] },
    { image: "acme/xhgui:1" },
    { build: { context: "." } },
  ])("tells the author to set the port when %j owns the nginx site", async (authored) => {
    const { service } = await plan({ port: 8142, ...authored });

    expect(service.listenerAuthority).toMatchObject({
      owner: "image",
      daemon: "XHGui",
      port: 8142,
      setting: "listen 8142;",
      file: "/etc/nginx/http.d/default.conf",
    });
  });

  test.each([{}, { image: XHGUI_IMAGE }, { command: ["custom-command"] }, { volumes: ["./notes:/notes"] }])(
    "claims no authority while Lando's site sets the port: %j",
    async (authored) => {
      const { service } = await plan({ port: 8142, ...authored });

      expect(service.listenerAuthority).toBeUndefined();
    },
  );
});
