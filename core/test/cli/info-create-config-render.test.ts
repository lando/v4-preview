import { expect, test } from "bun:test";
import type { InfoAppService } from "@lando/sdk/app";
import { createConfigFields } from "../../src/cli/commands/info-create-config-render.ts";
import { service } from "./info-storage-fixtures.ts";

const SUPERVISOR = "/run/lando/helper/lando-service-run";

type Described = Extract<NonNullable<InfoAppService["createConfig"]>, { readonly status: "described" }>;
type Process = Pick<Described, "entrypointSource" | "entrypoint" | "supervision">;

const describedService = (process: Process): InfoAppService =>
  service("e2e", undefined, {
    createConfig: {
      status: "described",
      source: "desired",
      engineApi: "libpod",
      name: "demo-app-e2e",
      hostname: "e2e",
      image: { kind: "ref", ref: "cypress/included:16.6.0" },
      ...process,
      commandSource: "plan",
      command: ["tail", "-f", "/dev/null"],
      userSource: "image",
      environment: [],
      labels: { user: [], lando: 3 },
      exposedPorts: [],
      ports: [],
      tmpfs: [],
      healthcheck: { source: "image" },
      stop: { enforcedBy: "engine" },
      networks: [],
      completedAtStart: [],
      mounts: [],
    },
  });

const supervised = (wrapped: ReadonlyArray<string>): Process => ({
  entrypointSource: "supervised",
  entrypoint: [SUPERVISOR, "2", "5", "--", ...wrapped],
  supervision: { helper: "lando-service-run", executable: SUPERVISOR, wraps: "plan" },
});

const cases: ReadonlyArray<readonly [string, Process, string]> = [
  ["inherits the image entrypoint", { entrypointSource: "image" }, "image default"],
  ["clears the image entrypoint", { entrypointSource: "plan", entrypoint: [] }, "none"],
  [
    "plans its own entrypoint",
    { entrypointSource: "plan", entrypoint: ["docker-entrypoint.sh"] },
    "docker-entrypoint.sh",
  ],
  ["supervises a cleared entrypoint", supervised([]), "lando-service-run"],
  [
    "supervises a planned entrypoint",
    supervised(["docker-entrypoint.sh"]),
    "lando-service-run wraps docker-entrypoint.sh",
  ],
];

test.each(cases)("names the entrypoint when the request %s", (_, process, text) => {
  // Given a described create request, when rendering its human fields
  const fields = createConfigFields(describedService(process));
  // Then the entrypoint row says what the container runs first, never an empty value
  expect(fields.filter((field) => field.label === "entrypoint")).toEqual([
    { label: "entrypoint", value: text },
  ]);
});

test("says an environment value extends the image's own", () => {
  const info = describedService({ entrypointSource: "image" });
  if (info.createConfig?.status !== "described") throw new Error("expected a described request");
  const environment = [
    { name: "PLAIN", kind: "literal" as const },
    { name: "APP_PATH", kind: "extends-image" as const },
  ];
  const fields = createConfigFields({ ...info, createConfig: { ...info.createConfig, environment } });
  expect(fields).toContainEqual({ label: "env", value: "PLAIN, APP_PATH (extends-image)" });
});
