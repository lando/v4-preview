// Renders route plans with the reference TypeScript implementation.
// Usage: bun reference.ts CASES_JSON OUT_JSON [REFERENCE_ROOT]
import { readFileSync, writeFileSync } from "node:fs";

const casesPath = process.argv[2];
const outPath = process.argv[3];
const base =
  process.argv[4] ??
  process.env.LANDO_REFERENCE_ROOT ??
  `${process.env.HOME}/projects/core4-worktrees/ts-oracle-main`;
const { renderTraefikDynamicConfig } = await import(`${base}/plugins/proxy-traefik/src/routing.ts`);
const { planBackendTransports } = await import(`${base}/plugins/proxy-traefik/src/backend-transport.ts`);
const { appIdentityKey } = await import(`${base}/sdk/src/schema/index.ts`);
const cases = JSON.parse(readFileSync(casesPath, "utf8"));
const out: Record<string, string> = {};
for (const entry of cases) {
  const plan = entry.plan ?? entry;
  const id = plan.id ?? entry.id;
  const owner = {
    id,
    ownerKey: plan.identity?.ownerKey ?? appIdentityKey("owner", plan.root ?? entry.root),
  };
  const routes = plan.routes ?? entry.routes ?? [];
  const backend = entry.backendRoot ? planBackendTransports(routes, owner, entry.backendRoot) : undefined;
  let config = renderTraefikDynamicConfig(routes, owner, entry.tlsFiles, backend);
  if (entry.generation) config += `# lando-certificate-generation: ${entry.generation}\n`;
  out[entry.key ?? id] = config;
}
writeFileSync(outPath, JSON.stringify(out));
