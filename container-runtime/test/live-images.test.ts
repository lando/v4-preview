import { describe, expect, test } from "bun:test";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { acquirePlanImages, planImageRefs } from "./support/live-images.ts";

const plan = (artifacts: ReadonlyArray<{ kind: "ref"; ref: string } | { kind: "build" } | undefined>) => ({
  services: Object.fromEntries(
    artifacts.map((artifact, index) => {
      const name = ServiceName.make(`svc${index}`);
      return [
        name,
        makeServicePlanFixture({
          name,
          ...(artifact === undefined
            ? {}
            : artifact.kind === "ref"
              ? { artifact }
              : {
                  artifact: {
                    kind: "build" as const,
                    context: AbsolutePath.make("/tmp"),
                    dockerfile: "Dockerfile",
                  },
                }),
        }),
      ];
    }),
  ),
});

describe("live plan image acquisition", () => {
  test("collects distinct ref artifacts and skips built or missing artifacts", () => {
    const subject = plan([
      { kind: "ref", ref: "nginx:1.27" },
      { kind: "ref", ref: "nginx:1.27" },
      { kind: "build" },
      undefined,
      { kind: "ref", ref: "traefik:v3" },
    ]);
    expect(planImageRefs(subject)).toEqual(["nginx:1.27", "traefik:v3"]);
  });

  test("pulls each distinct ref once, in plan order", async () => {
    const pulled: string[] = [];
    await Effect.runPromise(
      acquirePlanImages(
        plan([
          { kind: "ref", ref: "nginx:1.27" },
          { kind: "ref", ref: "nginx:1.27" },
          { kind: "ref", ref: "traefik:v3" },
        ]),
        (ref) => Effect.sync(() => pulled.push(ref)),
      ),
    );
    expect(pulled).toEqual(["nginx:1.27", "traefik:v3"]);
  });

  test("a plan with no ref artifacts pulls nothing", async () => {
    const pulled: string[] = [];
    await Effect.runPromise(
      acquirePlanImages(plan([{ kind: "build" }, undefined]), (ref) => Effect.sync(() => pulled.push(ref))),
    );
    expect(pulled).toEqual([]);
  });
});
