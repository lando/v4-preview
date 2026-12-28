import { expect, test } from "bun:test";
import { convert } from "./lando3-php-extension-fixture.ts";

test.each([
  ["custom image", { services: { web: { image: "custom:1" } } }, ["worker"]],
  ["replacement build", { services: { web: { build: { dockerfile: "Dockerfile" } } } }, ["worker"]],
  [
    "service override",
    { services: { web: { _tag: "LandofileOverride", value: { command: "echo ready" } } } },
    ["worker"],
  ],
  ["services override", { services: { _tag: "LandofileOverride", value: {} } }, []],
  ["changed type", { services: { web: { type: "node:24" } } }, ["worker"]],
  ["inherited service", { services: { web: { from: "parent" } } }, ["worker"]],
  ["an expression for the services map", { services: "{{ env.SERVICES }}" }, []],
] as const)(
  "does not assume stock PHP after the variant budget when a later variant supplies %s",
  async (_, config, owners) => {
    const { extensionNotes } = await convert(
      "",
      "services: {web: {type: 'php:8.3', via: cli}, worker: {type: 'php:8.3', via: cli}}\n",
      [
        {
          layerId: "canonical",
          fragment: {
            services: { web: { type: "php:8.3" }, parent: { type: "php:8.3" } },
            variants: [
              ...Array.from({ length: 32 }, (_, i) => ({
                when: `{{ eq(env.EXTRA, "${i}") }}`,
                config: { services: { web: { extensions: ["redis"] } } },
              })),
              { when: '{{ eq(env.RUNTIME, "custom") }}', config },
            ],
          },
        },
      ],
    );
    expect(extensionNotes.map(({ compatibility }) => compatibility)).toEqual(
      owners.map((service) =>
        expect.objectContaining({ service, missing: expect.arrayContaining(["soap"]) }),
      ),
    );
  },
);

test("retains the stock finding when a lower service reset can combine with a higher extension change", async () => {
  const { extensionNotes } = await convert("", "services: {web: {type: 'php:8.3', via: cli}}\n", [
    {
      layerId: "base",
      fragment: {
        services: { web: { type: "php:8.1", extensions: ["redis"] } },
        variants: [
          {
            when: '{{ eq(env.RESET_WEB, "yes") }}',
            config: { services: { web: { _tag: "LandofileReset" } } },
          },
        ],
      },
    },
    {
      layerId: "canonical",
      fragment: {
        services: { web: { type: "php:8.3" } },
        variants: [
          {
            when: '{{ eq(env.ADD_SOAP, "yes") }}',
            config: { services: { web: { extensions: ["soap"] } } },
          },
        ],
      },
    },
  ]);
  expect(extensionNotes.map(({ compatibility }) => compatibility)).toEqual([
    expect.objectContaining({
      service: "web",
      phpVersion: "8.3",
      configured: [],
      uncertain: ["redis", "soap"],
      missing: expect.arrayContaining(["ldap"]),
    }),
  ]);
});
