import { Effect } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import { AppId } from "../schema/index.ts";
import type { SshAgentSocket, SshServiceShape, SshSetupOptions } from "../services/index.ts";
import { ContractFailure } from "./_shared.ts";

const sshContractFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({ message: `SshService contract failed: ${assertion}`, assertion, details });

const requireSshContract = (
  condition: boolean,
  assertion: string,
  details?: unknown,
): Effect.Effect<void, ContractFailure> =>
  condition ? Effect.void : Effect.fail(sshContractFailure(assertion, details));

export const runSshServiceContract = Effect.fnUntraced(function* (
  ssh: SshServiceShape,
): Effect.fn.Return<void, ContractFailure> {
  yield* requireSshContract(
    typeof ssh.id === "string" && ssh.id.length > 0,
    "id is a non-empty string",
    ssh.id,
  );

  yield* ssh.setup({ force: false }).pipe(mapFailures((d) => sshContractFailure("setup resolves", d)));

  const socketResult = yield* ssh
    .getAgentSocket(AppId.make("contract-test-app"))
    .pipe(mapFailures((d) => sshContractFailure("getAgentSocket resolves", d)));

  yield* requireSshContract(
    typeof socketResult.socketPath === "string" && socketResult.socketPath.length > 0,
    "getAgentSocket result has non-empty socketPath",
    socketResult,
  );

  yield* ssh
    .setup({ force: true })
    .pipe(mapFailures((d) => sshContractFailure("setup with force:true resolves", d)));
});

export const makeTestSshService = (): SshServiceShape & {
  readonly calls: ReadonlyArray<
    | { readonly op: "setup"; readonly opts: SshSetupOptions }
    | { readonly op: "getAgentSocket"; readonly appId: AppId }
  >;
} => {
  const calls: Array<
    | { readonly op: "setup"; readonly opts: SshSetupOptions }
    | { readonly op: "getAgentSocket"; readonly appId: AppId }
  > = [];
  return {
    id: "test",
    setup: (opts) =>
      Effect.sync(() => {
        (calls as Array<{ op: "setup"; opts: SshSetupOptions }>).push({ op: "setup", opts });
      }),
    getAgentSocket: (appId) =>
      Effect.sync((): SshAgentSocket => {
        (calls as Array<{ op: "getAgentSocket"; appId: AppId }>).push({ op: "getAgentSocket", appId });
        return { socketPath: `/tmp/test-ssh/${String(appId)}.sock`, appId };
      }),
    calls,
  };
};

export const TestSshService: SshServiceShape = makeTestSshService();

import type { ScanResult, UrlScannerShape } from "../services/index.ts";

const scannerContractFailure = (assertion: string, details?: unknown): ContractFailure =>
  new ContractFailure({
    message: `UrlScanner contract failed: ${assertion}`,
    assertion,
    details,
  });

const requireScannerContract = (
  condition: boolean,
  assertion: string,
  details?: unknown,
): Effect.Effect<void, ContractFailure> =>
  condition ? Effect.void : Effect.fail(scannerContractFailure(assertion, details));

export const runScannerContract = Effect.fnUntraced(function* (
  scanner: UrlScannerShape,
): Effect.fn.Return<void, ContractFailure> {
  yield* requireScannerContract(
    typeof scanner.id === "string" && scanner.id.length > 0,
    "id is a non-empty string",
    scanner.id,
  );

  const testAppId = AppId.make("contract-test-app");

  const scanResult = yield* scanner
    .scan(testAppId, { urls: [] })
    .pipe(mapFailures((d) => scannerContractFailure("scan resolves", d)));

  yield* requireScannerContract(
    scanResult.appId === testAppId,
    "scan result appId matches input",
    scanResult,
  );
  yield* requireScannerContract(
    Array.isArray(scanResult.endpoints) && scanResult.endpoints.length === 0,
    "scan of no URLs reports no endpoints",
    scanResult,
  );
});

export const makeTestUrlScanner = (): UrlScannerShape & {
  readonly calls: ReadonlyArray<{
    readonly op: "scan";
    readonly appId: AppId;
    readonly options: Parameters<UrlScannerShape["scan"]>[1];
  }>;
} => {
  const calls: Array<{
    readonly op: "scan";
    readonly appId: AppId;
    readonly options: Parameters<UrlScannerShape["scan"]>[1];
  }> = [];
  return {
    id: "test",
    scan: (appId, options) =>
      Effect.sync((): ScanResult => {
        calls.push({ op: "scan", appId, options });
        return { appId, endpoints: [] };
      }),
    calls,
  };
};

export const TestUrlScanner: UrlScannerShape = makeTestUrlScanner();
