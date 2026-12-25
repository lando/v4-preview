import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { runHealthcheckProbe } from "@lando/container-runtime/healthcheck-probe";
import {
  type LiveDataRoot,
  allocateFreePort,
  withLiveDataRoot,
} from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, exec, makePodmanApiClient } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  CurrentExecutableAppPlan,
  HealthcheckPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import globalMailpit from "../src/global-services/mailpit.ts";
import { MAILPIT_IMAGE, MAILPIT_SMTP_PORT, MAILPIT_WEB_PORT } from "../src/mailpit-constants.ts";

const providerId = ProviderId.make("lando");
const SUBJECT = "Mailpit live integration";
const RECIPIENT = "recipient@example.lndo.site";
// Minimal base image with a busybox shell + `nc`, used to drive SMTP from inside
// a per-app service container.
const SENDER_IMAGE = "docker.io/library/alpine:3.21";

const appPlan = (input: {
  readonly root: LiveDataRoot;
  readonly slug: string;
  readonly appRoot: AbsolutePath;
  readonly service: ServicePlan;
}): CurrentExecutableAppPlan =>
  CurrentExecutableAppPlan.make(
    makeExecutableAppPlanFixture({
      id: AppId.make(input.slug),
      name: input.slug,
      slug: input.slug,
      root: input.appRoot,
      identity: input.root.identityFor(input.appRoot),
      networking: input.root.networkingFor(input.slug, [input.service.name]),
      provider: providerId,
      services: { [input.service.name]: input.service },
      primaryService: undefined,
    }),
  );

const mailpitService = (hostPort: number): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make("mailpit"),
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: MAILPIT_IMAGE },
    endpoints: [
      { kind: "internal", port: MAILPIT_SMTP_PORT, protocol: "tcp", name: "smtp" },
      {
        kind: "published",
        port: MAILPIT_WEB_PORT,
        protocol: "http",
        name: "web",
        publication: { bindAddress: "127.0.0.1", hostPort },
      },
    ],
  });

// Prove SMTP reaches the explicitly addressed Mailpit service across app networks.
const senderService = (): ServicePlan =>
  makeServicePlanFixture({
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: SENDER_IMAGE },
    command: ["sleep", "infinity"],
  });

const smtpPayload = [
  "HELO web.shop.internal",
  "MAIL FROM:<sender@example.lndo.site>",
  `RCPT TO:<${RECIPIENT}>`,
  "DATA",
  `Subject: ${SUBJECT}`,
  `To: ${RECIPIENT}`,
  "From: sender@example.lndo.site",
  "",
  "Mailpit works from a per-app service.",
  ".",
  "QUIT",
  "",
].join("\\r\\n");

const sendMailFromService = async (
  plan: AppPlan,
  api: ReturnType<typeof makePodmanApiClient>,
  mailpitHost: string,
): Promise<void> => {
  const target = { app: AppId.make(plan.slug), service: ServiceName.make("web") };
  const command = {
    command: ["sh", "-c", `printf '%b' '${smtpPayload}' | nc -w 5 ${mailpitHost} ${MAILPIT_SMTP_PORT}`],
  };
  const result = await Effect.runPromise(exec(plan, target, command, { api }));
  if (result.exitCode !== 0) {
    throw new Error(
      `SMTP send from per-app service failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
    );
  }
};

const fetchMailpitMessages = async (mailpitHostPort: number, timeoutMs: number): Promise<unknown> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${mailpitHostPort}/api/v1/messages`);
      if (response.ok) return await response.json();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Mailpit API did not return messages within ${timeoutMs}ms: ${String(lastError)}`);
};

const messageMatches = (body: unknown): boolean => {
  const items = typeof body === "object" && body !== null && "messages" in body ? body.messages : undefined;
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    if (typeof item !== "object" || item === null) return false;
    const subject = "Subject" in item ? item.Subject : undefined;
    const to = "To" in item ? item.To : undefined;
    return String(subject).includes(SUBJECT) && JSON.stringify(to).includes(RECIPIENT);
  });
};

const waitForCapturedMessage = async (mailpitHostPort: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastBody: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    lastBody = await fetchMailpitMessages(mailpitHostPort, 10_000);
    if (messageMatches(lastBody)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Mailpit did not capture expected message: ${JSON.stringify(lastBody)}`);
};

describe("Mailpit cross-app capture — live integration", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "captures SMTP mail sent from a per-app service over the shared cross-app network",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-mailpit-live-" }, async (root) => {
        const mailpitHostPort = await allocateFreePort();
        const mailpitSlug = root.uniqueName("mailpit-live");
        const senderSlug = root.uniqueName("mailpit-sender");
        const mailpitHost = `mailpit.${mailpitSlug}.internal`;
        const mailpitAppRoot = AbsolutePath.make(join(root.directory, "mailpit"));
        const senderAppRoot = AbsolutePath.make(join(root.directory, "sender"));
        await Promise.all([
          mkdir(mailpitAppRoot, { recursive: true }),
          mkdir(senderAppRoot, { recursive: true }),
        ]);
        const globalPlan = appPlan({
          root,
          slug: mailpitSlug,
          appRoot: mailpitAppRoot,
          service: mailpitService(mailpitHostPort),
        });
        const shopPlan = appPlan({
          root,
          slug: senderSlug,
          appRoot: senderAppRoot,
          service: senderService(),
        });

        await Effect.runPromise(acquirePlanImages(globalPlan, api));
        const mailpitApplied = await Effect.runPromise(bringUp(globalPlan, { api }));
        expect(mailpitApplied.changed).toBe(true);

        const config = await Effect.runPromise(globalMailpit);
        const readiness = config.readiness;
        if (
          readiness === undefined ||
          readiness === false ||
          readiness.kind !== "command" ||
          !Array.isArray(readiness.command)
        ) {
          throw new Error("Expected global Mailpit to declare a command readiness probe");
        }
        const ready = await Effect.runPromise(
          runHealthcheckProbe(
            { id: "global-mailpit-live", plan: Schema.decodeUnknownSync(HealthcheckPlan)(readiness) },
            exec(
              globalPlan,
              { app: globalPlan.id, service: ServiceName.make("mailpit") },
              { command: [...readiness.command] },
              { api },
            ).pipe(Effect.map(({ exitCode }) => (exitCode === 0 ? ("green" as const) : ("red" as const)))),
            Effect.succeed("red" as const),
          ),
        );
        expect(ready.outcome).toBe("green");

        await Effect.runPromise(acquirePlanImages(shopPlan, api));
        const shopApplied = await Effect.runPromise(bringUp(shopPlan, { api }));
        expect(shopApplied.changed).toBe(true);

        await sendMailFromService(shopPlan, api, mailpitHost);
        await waitForCapturedMessage(mailpitHostPort, 120_000);
        await Effect.runPromise(
          bringDown(shopPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
        await Effect.runPromise(
          bringDown(globalPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    240_000,
  );
});
