/**
 * `UrlScanner` service interface.
 *
 * URL scanner behaviors:
 * - The active `UrlScanner` probes the host-facing URLs its caller supplies; it never discovers
 *   endpoints or reads provider state.
 * - Scanner config: `enabled`, `retry`, `delay`, `timeout`, `okCodes`, `maxRedirects`.
 * - Per-service overrides under `services.<name>.scanner:`.
 * - Results are reported as green/yellow/red with optional structured detail.
 *   The default scanner lives in `live.ts`, builds `retry`/`delay`/`timeout`
 *   behavior on `@lando/sdk/probe`'s `runProbe`, and redacts probe failure
 *   details before surfacing them.
 * - This module keeps the explicit degraded-mode layer for contexts where no
 *   runtime provider is available.
 */

import { ScannerError } from "@lando/sdk/errors";
import { UrlScanner } from "@lando/sdk/services";
import { Layer } from "effect";
import { UNAVAILABLE_ID, unavailableOperation } from "../unavailable.ts";

export { UrlScanner };

const SCANNER_UNAVAILABLE_MESSAGE =
  "UrlScanner requires a running provider. Run `lando setup` to install the provider.";

export const layerUnavailable = Layer.succeed(
  UrlScanner,
  UrlScanner.of({
    id: UNAVAILABLE_ID,
    scan: unavailableOperation(
      () =>
        new ScannerError({
          message: SCANNER_UNAVAILABLE_MESSAGE,
          scannerId: UNAVAILABLE_ID,
          remediation:
            "Start the app services and ensure a scanner implementation is installed, then re-run URL checks.",
        }),
    ),
  }),
);
