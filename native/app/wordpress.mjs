// Test-only comparison. No router service or provider session.
import assert from "node:assert/strict";
import { ProxyAuthority, routeHostnameUrlProblem } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { lowerRouteText } from "../../container-runtime/src/recorded-route-urls.ts";
import { authorizedRouteFacts } from "../../engine/src/lifecycle/route-url-bindings.ts";
import { primaryConcreteRoute } from "../../engine/src/operations/connection-url.ts";
import { asciiAppSlug } from "../../sdk/src/schema/physical-names.ts";
import { reference, rendered } from "./reference.mjs";

const [fixture, inspect] = process.argv.slice(2);
const doc = await rendered("wordpress");
const { observation } = await reference(doc, true, {}, (plan) => ({
  route: primaryConcreteRoute(plan.routes, "appserver"),
  text: plan.services.appserver.environment.WP_HOME,
}));
assert.equal(observation.route.scheme, "https");
assert.equal(observation.route.hostname, "fixture.example.test");
assert.equal(observation.route.pathPrefix ?? "", "");
assert.equal(observation.text._tag, "RouteText");
const recipeId = "wordpress";
const route = {
  name: "fixture",
  domain: "example.test",
  hostname: observation.route.hostname,
  scheme: "https",
  port: 443,
};
function invoke(binary, input, status = 0) {
  const result = Bun.spawnSync([binary], { stdin: Buffer.from(JSON.stringify(input)), env: {} });
  assert.equal(result.exitCode, status);
  if (status && !result.stdout.length) {
    assert.equal(result.stderr.toString(), '"Unsupported"\n');
    return undefined;
  }
  assert.equal(result.stderr.length, 0);
  return JSON.parse(result.stdout.toString());
}
const preview = invoke(inspect, { recipeId }, 2);
assert.equal(preview.conclusive, false);
assert.deepEqual(preview.requirements, [
  { service: "appserver", field: "environment.WP_HOME", adapter: "route" },
]);
for (const port of [1, 80, 443, 8443, 65535, 9443]) {
  const name = port === 9443 ? "other-site" : route.name;
  const domain = port === 9443 ? "123.test" : route.domain;
  const hostname = `${asciiAppSlug(name)}.${domain}`;
  const planned = { ...observation.route, hostname };
  const supplied = {
    ...route,
    port,
    name,
    domain,
    hostname: port === 8443 ? hostname.toUpperCase() : hostname,
  };
  const authority = Schema.decodeUnknownSync(ProxyAuthority)(supplied);
  const proof = authorizedRouteFacts(planned, [authority]);
  const expected = Result.getOrThrow(
    lowerRouteText(observation.text, (service) => (service === "appserver" ? proof.facts : undefined)),
  );
  const profile = invoke(fixture, supplied);
  assert.deepEqual(profile.services.find((s) => s.name === "appserver").settings.environment, [
    { key: "WP_HOME", value: expected },
  ]);
  assert.deepEqual(invoke(inspect, { recipeId, route: supplied }), {
    ...preview,
    conclusive: true,
    requirements: [],
  });
}
const invalid = [
  { domain: "", hostname: "fixture." },
  { domain: "example.test.", hostname: "fixture.example.test." },
  { port: 0 },
  { port: 65536 },
  { port: undefined },
  { port: "443" },
  { scheme: "http" },
  { hostname: "*.example.test" },
  { hostname: "other.example.test" },
  { hostname: "fixture.example.test/path" },
  { hostname: "user@fixture.example.test" },
  { domain: "bad..test", hostname: "fixture.bad..test" },
  { domain: "bad-.test", hostname: "fixture.bad-.test" },
  { name: "{{env.X}}" },
  ...["a".repeat(58), "my--app", "global", "scratch-site-123abc", "global-1234567890abcdef"].map((name) => ({
    name,
    hostname: `${name}.example.test`,
  })),
  { pathPrefix: "/blog" },
  { service: "database" },
];
for (const suffix of ["123", "0x", "0xff"]) {
  const hostname = `fixture.example.${suffix}`;
  assert(routeHostnameUrlProblem(hostname));
  invalid.push({ domain: `example.${suffix}`, hostname });
}
for (const patch of invalid)
  assert.equal(invoke(inspect, { recipeId, route: { ...route, ...patch } }, 2), undefined);
assert.equal(invoke(inspect, { recipeId: "bedrock", route }, 2), undefined);
console.log(`WordPress route passed: 6 resolved profiles, ${invalid.length + 1} refusals.`);
