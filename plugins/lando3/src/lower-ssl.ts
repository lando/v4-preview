import { serviceCursor } from "./claims.ts";
import type { LoweringPatch, ServiceLoweringContext, V4Wire } from "./lowering-contract.ts";

/**
 * Lando 3's node plugin reads an integer `ssl` as the port the app itself serves
 * HTTPS on (a quoted port fails its `isInteger` check and falls back to 443);
 * every other catalog type only tests `ssl` for truthiness and uses `sport`.
 */
const nodeHttpsPort = (id: string, ssl: unknown): number | undefined =>
  id === "node" && Number.isInteger(ssl) && Number(ssl) > 0 && Number(ssl) <= 65535 ? Number(ssl) : undefined;

export const lowerLegacySsl = (service: V4Wire, ctx: ServiceLoweringContext, id: string): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const diagnostics: LoweringPatch["diagnostics"][number][] = [];
  cursor.take(["ssl"]);
  if (service.ssl) {
    cursor.take(["sport"]);
    cursor.take(["sslExpose"]);
    const published = service.sslExpose !== false;
    const appPort = nodeHttpsPort(id, service.ssl);
    if (appPort !== undefined) {
      diagnostics.push(
        cursor.rewriteTree(
          ["ssl"],
          `Lando 3's node service served HTTPS on port ${appPort} with its certificates; declared an HTTPS endpoint on that port.`,
          "Keep the app serving TLS on that port with the Lando certificates.",
        ),
      );
      return {
        patch: {
          tls: { cert: true },
          endpoints: [
            published
              ? { kind: "published", protocol: "https", port: appPort, publication: {} }
              : { kind: "internal", protocol: "https", port: appPort },
          ],
        },
        diagnostics,
        claims: cursor.claims,
      };
    }
    if (published) {
      diagnostics.push(
        cursor.reviewTree(
          ["ssl"],
          `Lando 3 published container port ${service.sport ?? 443} for SSL. Certificates or ports: alone do not configure a TLS listener in Lando 4; HTTPS uses the routes of the service.`,
          "Add an address under services.<name>.routes, or configure a TLS listener explicitly before publishing its port.",
        ),
      );
    }
    return { patch: { tls: { cert: true } }, diagnostics, claims: cursor.claims };
  }
  for (const key of ["sport", "sslExpose"]) {
    if (Object.hasOwn(service, key))
      diagnostics.push(
        cursor.dropTree(
          [key],
          "Lando 3 ignored this SSL setting because ssl was falsy.",
          "If you need HTTPS, enable SSL, or add an address under services.<name>.routes in Lando 4.",
        ),
      );
  }
  return { patch: service.ssl === false ? { tls: { cert: false } } : {}, diagnostics, claims: cursor.claims };
};
