import { describe, expect, test } from "bun:test";
import { projectInitReviewRoutes } from "../../src/cli/commands/init-review-routes";
import { INIT_REVIEW_LIMIT } from "../../src/cli/commands/init-review-sites";
import { reviewWith } from "./init-review-fixtures";

/** The router values a loaded config.yml always has. */
const machine = { defaultDomain: "lndo.site", portHelper: true };

describe("prepared init route projection", () => {
  test("uses final recipe options and canonical ingress precedence, not the selected backend port", () => {
    const review = reviewWith({
      recipe: { options: { hostname: "chosen.example", httpsPort: 9443 } },
      router: { httpsPort: "{{ recipe.httpsPort }}" },
      services: {
        web: {
          type: "node:22",
          endpoints: [{ kind: "internal", protocol: "http", port: 3000, name: "web" }],
          routes: [
            { hostname: "{{ recipe.hostname }}", scheme: "both", endpoint: "web", pathPrefix: "/preview" },
          ],
        },
      },
    });
    const routes = projectInitReviewRoutes(review, {
      router: { ...machine, httpPort: 8088, httpsPort: 8444 },
    });
    expect(routes.candidates).toEqual([
      { service: "web", url: "http://chosen.example:8088/preview" },
      { service: "web", url: "https://chosen.example:9443/preview" },
    ]);
    expect(routes.services).toEqual([{ name: "web", type: "node:22" }]);
  });

  test.each([
    [{ services: { web: { routes: ["chosen.example"] } } }, {}, "candidate"],
    [{ services: { database: { type: "postgres" } } }, {}, "none"],
    [{ services: { web: { routes: ["{{ env.HOST }}"] } } }, {}, "unresolved"],
    [{ router: { enabled: false }, services: { web: { routes: ["chosen.example"] } } }, {}, "disabled"],
    [{ services: { web: { routes: ["chosen.example"] } } }, undefined, "unavailable"],
  ] as const)("distinguishes configured route state for %j", (source, config, status) => {
    const review = reviewWith(source);
    const result = projectInitReviewRoutes(review, config);
    expect(result.status).toBe(status);
  });

  test("uses the final app identity and invocation router domain", () => {
    const review = reviewWith({
      services: { web: { routes: ["{{ app.name }}.{{ router.defaultDomain }}"] } },
    });
    const result = projectInitReviewRoutes(review, {
      router: { ...machine, defaultDomain: "configured.test" },
    });
    expect(result.candidates).toEqual([{ service: "web", url: "https://chosen-app.configured.test" }]);
  });

  test("lets app routing enablement override global disablement", () => {
    const review = reviewWith({
      router: { enabled: true },
      services: { web: { routes: ["chosen.example"] } },
    });
    const result = projectInitReviewRoutes(review, { router: { ...machine, enabled: false } });
    expect(result.status).toBe("candidate");
  });

  test("retains source order, deduplicates URLs, and admits partial uncertainty", () => {
    const review = reviewWith({
      services: {
        second: { routes: ["two.example", "{{ env.HOST }}", "two.example"] },
        first: { routes: ["one.example", "alias.example"] },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates.map(({ url }) => url)).toEqual([
      "https://two.example",
      "https://one.example",
      "https://alias.example",
    ]);
    expect(result.unresolved).toBe(1);
  });

  test("does not treat raw option-produced binding text as a second expression", () => {
    const review = reviewWith({
      recipe: { options: { injected: "{{ app.name }}.example" } },
      services: { web: { routes: [{ hostname: "{{ recipe.injected }}" }] } },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.status).toBe("unresolved");
    expect(result.candidates).toEqual([]);
  });

  test("does not pick a backend when the authored endpoints are ambiguous", () => {
    const review = reviewWith({
      services: {
        web: {
          endpoints: [
            { kind: "internal", protocol: "http", port: 3000 },
            { kind: "internal", protocol: "http", port: 3001 },
          ],
          routes: ["chosen.example"],
        },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.status).toBe("unresolved");
  });

  test("honors an explicit numeric backend selector without exposing it as the ingress port", () => {
    const review = reviewWith({
      services: {
        web: {
          endpoints: [
            { kind: "internal", protocol: "http", port: 3000 },
            { kind: "internal", protocol: "http", port: 3001 },
          ],
          routes: ["chosen.example:3001/api"],
        },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates).toEqual([{ service: "web", url: "https://chosen.example/api" }]);
  });

  test("reports bounded truncation instead of presenting an incomplete preview as complete", () => {
    const review = reviewWith({
      services: {
        web: { routes: Array.from({ length: INIT_REVIEW_LIMIT + 1 }, (_, index) => `host-${index}.example`) },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates).toHaveLength(INIT_REVIEW_LIMIT);
    expect(result.truncated).toBe(true);
  });

  test("never guesses concrete hosts for wildcards", () => {
    const review = reviewWith({
      services: { web: { routes: ["*.example"] } },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates).toEqual([]);
    expect(result.unresolved).toBe(1);
  });

  test("decodes literal shorthand endpoints for listener selection", () => {
    const review = reviewWith({
      services: {
        web: {
          endpoints: ["web=http:3000", "http:3001"],
          routes: [{ hostname: "chosen.example", endpoint: "web" }],
        },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates).toEqual([{ service: "web", url: "https://chosen.example" }]);
  });

  test("projects published listeners without requiring resolved host-binding fields", () => {
    const review = reviewWith({
      services: {
        web: {
          endpoints: [
            {
              kind: "published",
              protocol: "http",
              port: 3000,
              name: "web",
              publication: { hostPort: "{{ env.HOST_PORT }}" },
            },
          ],
          routes: [{ hostname: "chosen.example", endpoint: "web" }],
        },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.candidates).toEqual([{ service: "web", url: "https://chosen.example" }]);
    expect(result.unresolved).toBe(0);
  });

  test("counts unresolved endpoint selectors without inventing a backend", () => {
    const review = reviewWith({
      services: {
        web: {
          endpoints: [{ kind: "internal", protocol: "http", port: 3000, name: "web" }],
          routes: [{ hostname: "chosen.example", endpoint: "{{ env.BACKEND }}" }],
        },
      },
    });
    const result = projectInitReviewRoutes(review, {});
    expect(result.status).toBe("unresolved");
    expect(result.candidates).toEqual([]);
    expect(result.unresolved).toBe(1);
  });
});
