import { describe, expect, test } from "bun:test";
import { authoredInvocationSites } from "@lando/landofile/compiled-sites";
import { AbsolutePath, AppId, type AppPlan, LANDO_HOST_EVENT_ENV, ProviderId } from "@lando/sdk/schema";
import { DateTime } from "effect";
import {
  compileEffectiveEvents,
  effectiveEventsForPlan,
  hostEventStatusesForApp,
  withEventsPlan,
} from "../../src/planner/effective-events.ts";

const plan = (): AppPlan => ({
  id: AppId.make("host-events"),
  name: "host-events",
  slug: "host-events",
  root: AbsolutePath.make("/tmp/host-events"),
  provider: ProviderId.make("test"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe("2026-10-09T00:00:00Z"), source: ".lando.yml", runtime: 4 },
  extensions: {},
});

describe("compileEffectiveEvents host steps", () => {
  test("keeps equal step bytes when their parsed authority differs", () => {
    const step = { cmd: "{{ event.value }}", service: ":host" };
    const sites = authoredInvocationSites({ "post-start": [step] }, "<host-events>").map((site) => ({
      ...site,
      path: ["hostEvents", ...site.path],
    }));
    const compiled = compileEffectiveEvents({
      landofile: { events: { "post-start": [step] } },
      hostEvents: { "post-start": [step] },
      invocationSites: sites,
    });
    expect(compiled["post-start"]?.map((entry) => entry.status)).toEqual(["active", "active"]);
  });

  test("deduplicates equivalent programs despite different source coordinates", () => {
    const step = { cmd: "{{ event.value }}", service: ":host" };
    const sites = authoredInvocationSites({ "post-start": [step] }, "<host-events>");
    const compiled = compileEffectiveEvents({
      landofile: { events: { "post-start": [step] } },
      hostEvents: { "post-start": [step] },
      invocationSites: [
        ...sites.map((site) => ({ ...site, path: ["hostEvents", ...site.path] })),
        ...sites.map((site) => ({
          ...site,
          id: `project-${site.id}`,
          source: { ...site.source, file: "/project/.lando.yml" },
          path: ["events", ...site.path],
        })),
      ],
    });
    expect(compiled["post-start"]?.map((entry) => entry.status)).toEqual(["deduped", "active"]);
  });
  test("returns host steps first and drops a canonical host duplicate", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: { "post-start": [{ cmd: "echo hi" }] } },
      hostEvents: { "post-start": ["echo hi", { cmd: "echo host", service: ":host" }] },
      services: { web: {} },
      primary: "web",
    });
    const steps = compiled["post-start"] ?? [];
    expect(steps.map((step) => [step.source, step.status])).toEqual([
      ["host", "deduped"],
      ["host", "active"],
      ["project", "active"],
    ]);
    expect(effectiveEventsForPlan(withEventsPlan(plan(), compiled))?.["post-start"]).toEqual([
      { cmd: "echo host", service: ":host" },
      { cmd: "echo hi" },
    ]);
  });

  test("canonical match treats an omitted service as the primary and keeps :host distinct", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: { "pre-stop": [{ cmd: "echo x", service: "web" }] } },
      hostEvents: {
        "pre-stop": ["echo x", { cmd: "echo x", service: ":host" }],
      },
      services: { web: {} },
      primary: "web",
    });
    expect((compiled["pre-stop"] ?? []).map((step) => step.status)).toEqual(["deduped", "active", "active"]);
  });

  test("keeps host steps when matching project commands have execution modifiers", () => {
    // Given
    const input = {
      landofile: { events: { "post-start": [{ cmd: "echo hi", if: false }] } },
      hostEvents: { "post-start": ["echo hi"] },
      services: { web: {} },
      primary: "web",
    };
    // When
    const compiled = compileEffectiveEvents(input);
    // Then
    expect(compiled["post-start"]?.[0]?.status).toBe("active");
  });

  test("skips a host step whose service is missing from the plan", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: {} },
      hostEvents: { "post-start": [{ cmd: "echo db", service: "db" }, { cmd: "echo web" }] },
      services: { web: {} },
      primary: "web",
    });
    const statuses = hostEventStatusesForApp(compiled);
    expect(statuses).toEqual([
      {
        event: "post-start",
        index: 0,
        step: { cmd: "echo db", service: "db" },
        status: "skipped",
        reason: "service db is not in the plan",
      },
      { event: "post-start", index: 1, step: { cmd: "echo web" }, status: "active" },
    ]);
  });

  test("does not treat an unmarked web service as the primary", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: {} },
      hostEvents: { "post-start": [{ cmd: "echo web" }] },
      services: { web: {} },
    });
    expect(compiled["post-start"]?.[0]).toMatchObject({
      status: "skipped",
      skipReason: "no primary service",
    });
  });

  test("never skips a :host step and marks LANDO_HOST_EVENT skips", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: {} },
      hostEvents: { "pre-start": [{ cmd: "echo host", service: ":host" }] },
      services: {},
      skipHostEvents: true,
    });
    expect(compiled["pre-start"]?.[0]).toMatchObject({
      source: "host",
      status: "skipped",
      skipReason: `${LANDO_HOST_EVENT_ENV}=1`,
    });
  });

  test("events travel with the plan value through spreads and re-attachment", () => {
    const compiled = compileEffectiveEvents({
      landofile: { events: { "pre-stop": ["echo project"] } },
      hostEvents: { "pre-stop": [{ cmd: "echo host", service: ":host" }] },
      services: { web: {} },
      primary: "web",
    });
    const fresh = withEventsPlan(plan(), compiled);
    const spread = { ...fresh, fileSync: [] };
    const cached = withEventsPlan({ ...plan(), id: AppId.make("adopted") }, fresh.events ?? {});
    for (const candidate of [fresh, spread, cached]) {
      expect(candidate.events?.["pre-stop"]?.[0]).toMatchObject({
        source: "host",
        sourceIndex: 0,
        status: "active",
      });
    }
  });
});
