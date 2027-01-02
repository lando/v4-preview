import { describe, expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { buildKeyForService } from "@lando/engine/services/build-key";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { LandofileShape, ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { mailpitServiceType } from "../src/services/mailpit.ts";
import { compileTestLandofile } from "./support/compiled-landofile.ts";

const first = ServiceName.make("first");

const planEffect = (
  mailFrom: unknown,
  php = true,
  firstOverrides: Record<string, unknown> = {},
  more: Record<string, unknown> = {},
) =>
  planWithCapabilities(
    compileTestLandofile(
      Schema.decodeUnknownSync(LandofileShape)({
        name: "mail-demo",
        services: {
          mail: { type: "mailpit", ...(mailFrom === undefined ? {} : { mailFrom }) },
          ...(php
            ? {
                first: {
                  type: "php:8.3",
                  via: "cli",
                  composer: false,
                  dbClient: false,
                  ...firstOverrides,
                },
                second: { type: "php:8.3", via: "cli", composer: false, dbClient: false },
              }
            : {}),
          cache: { type: "redis" },
          ...more,
        },
      }),
    ),
    TestRuntimeProvider.capabilities,
  ).pipe(
    Effect.provide(AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths())))),
    Effect.provide(PluginRegistryLayer.layer),
  );
const plan = (mailFrom: unknown, php = true, firstOverrides: Record<string, unknown> = {}) =>
  Effect.runPromise(planEffect(mailFrom, php, firstOverrides));

const sendmailMounts = (service: ServicePlan | undefined) =>
  (service?.mounts ?? []).flatMap((mount) =>
    mount.type === "inline" && mount.content.includes("sendmail_path")
      ? [{ target: String(mount.target), content: mount.content }]
      : [],
  );

describe("Mailpit selected PHP senders", () => {
  test.each([
    "mail';touch /tmp/pwned;#",
    "mail$(id)",
    "mail\ninjected",
    "mail --tls=on",
    "mail`id`",
    'mail"',
    "",
    "-mail",
  ])("rejects unsafe SMTP service names at resolution: %j", async (name) => {
    // Given
    const service = Schema.decodeUnknownSync(ServiceConfig)({ type: "mailpit" });
    // When
    const result = await Effect.runPromise(
      Effect.result(
        mailpitServiceType.resolve({
          appName: "myapp",
          name,
          service,
          appRoot: "/srv/mail-demo",
          metadata: { runtime: 4, resolvedAt: "2026-09-13T00:00:00Z", source: "/srv/mail-demo/.lando.yml" },
        }),
      ),
    );
    // Then
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ServiceTypeError" } });
  });
  test("deduplicates mailFrom by first occurrence without sorting authored order", async () => {
    // Given
    const service = Schema.decodeUnknownSync(ServiceConfig)({
      type: "mailpit",
      mailFrom: ["second", "first", "second", "first"],
    });
    // When
    const result = await Effect.runPromise(
      mailpitServiceType.resolve({
        appName: "myapp",
        name: "mail",
        service,
        appRoot: "/srv/mail-demo",
        metadata: { runtime: 4, resolvedAt: "2026-09-13T00:00:00Z", source: "/srv/mail-demo/.lando.yml" },
      }),
    );
    // Then
    expect(result.normalizedConfig.mailFrom).toEqual([ServiceName.make("second"), ServiceName.make("first")]);
  });
  test.each([
    [undefined, ["first", "second"]],
    [false, []],
    [[], []],
    [["second", "second"], ["second"]],
  ])("wires exactly the selected services for %j", async (mailFrom, expected) => {
    // Given / When
    const result = await plan(mailFrom);
    // Then
    const wired = Object.values(result.services).filter(
      (service) => service.environment.LANDO_MAIL_HOST === "mail",
    );
    expect(wired.map((service) => String(service.name))).toEqual(expected);
    for (const service of wired) {
      expect(sendmailMounts(service)).toEqual([
        {
          target: "/usr/local/etc/php/conf.d/zz-lando-mailpit.ini",
          content:
            'sendmail_path = "/run/lando/helper/engines/lando-sendmail sendmail --host mail --port 1025 -t -i"\n',
        },
      ]);
      expect(service.dependsOn).toContainEqual({
        service: ServiceName.make("mail"),
        condition: "service_started",
        required: true,
      });
    }
    const selected = new Set<string>(expected);
    for (const service of Object.values(result.services)) {
      if (selected.has(String(service.name))) continue;
      expect(sendmailMounts(service)).toEqual([]);
    }
  });

  test.each([["missing"], ["cache"], ["second", "missing"]])(
    "rejects invalid targets before returning a provider plan: %j",
    async (...targets) => {
      // Given / When / Then
      const result = await Effect.runPromise(Effect.result(planEffect(targets)));
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "LandofileValidationError" } });
    },
  );

  test("accepts omitted targets when no PHP service resolves", async () => {
    // Given / When
    const result = await plan(undefined, false);
    // Then
    expect(Object.values(result.services).flatMap(sendmailMounts)).toEqual([]);
  });

  test("refuses a mount over the directory that holds the mail settings, unless mailFrom leaves the service out", async () => {
    // Given
    const mounts = ["./conf.d:/usr/local/etc/php/conf.d"];
    // When / Then
    const refused = await Effect.runPromise(Effect.result(planEffect(undefined, true, { mounts })));
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: { issues: [{ path: ["services", "first"], reason: "settings.reserved-mount" }] },
    });
    expect(sendmailMounts((await plan(["second"], true, { mounts })).services[first])).toEqual([]);
  });

  test("keeps a sender on the image it has without mail", async () => {
    // Given / When
    const keyOf = async (mailFrom: unknown) => {
      const service = (await plan(mailFrom)).services[first];
      if (service === undefined) throw new Error("missing planned service first");
      return Effect.runPromise(buildKeyForService(TestRuntimeProvider, service));
    };
    // Then
    expect(await keyOf(["first"])).toBe(await keyOf(false));
  });

  test("refuses a PHP service that two inboxes select", async () => {
    // Given / When
    const refused = await Effect.runPromise(
      Effect.result(planEffect(undefined, true, {}, { other: { type: "mailpit" } })),
    );
    // Then
    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: {
        context: { _tag: "MutationConflict", service: "first", field: "mailFrom" },
        message: expect.stringMatching(/mail and other.*first/u),
        remediation: expect.stringContaining("services.mail.mailFrom and services.other.mailFrom"),
      },
    });
  });
});
