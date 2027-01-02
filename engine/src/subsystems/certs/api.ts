/**
 * `CertificateAuthority` service interface.
 *
 * Core owns certificate intent. `CertificateAuthority` plugins own issuance
 * and host trust.
 *
 * Required behaviors:
 * - A dev CA can be generated and trusted via `lando setup`.
 * - Service certs include SANs for the service id, the canonical internal
 *   alias, configured `hostnames:`, proxied hostnames, `localhost`, and
 *   `127.0.0.1`.
 * - Cert/key paths are exposed as `LANDO_SERVICE_CERT` and
 *   `LANDO_SERVICE_KEY` in service env.
 * - Corporate/custom CA injection via `tls.ca.certs` is supported; the
 *   install-to-trust-store path is plugin-implemented.
 * - Trust-store install is `PrivilegeService`-aware on platforms that
 *   require elevation.
 * - An authority may refresh browser trust at activation without elevation.
 */

import { CaError } from "@lando/sdk/errors";
import { CertificateAuthority } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { UNAVAILABLE_ID, unavailableOperation } from "../unavailable.ts";

export { CertificateAuthority };

const CA_UNAVAILABLE_MESSAGE =
  "CertificateAuthority requires @lando/ca-mkcert. Run `lando setup` to install the CA.";

const unavailableError = () =>
  new CaError({
    message: CA_UNAVAILABLE_MESSAGE,
    caId: UNAVAILABLE_ID,
    remediation:
      "Install a certificate-authority plugin with `lando setup` and select it as the active CA, then re-run.",
  });

export const layerUnavailable = Layer.succeed(
  CertificateAuthority,
  CertificateAuthority.of({
    id: UNAVAILABLE_ID,
    setup: unavailableOperation(unavailableError),
    root: Effect.failSync(unavailableError),
    trustStores: Effect.failSync(unavailableError),
    issueCert: unavailableOperation(unavailableError),
  }),
);
