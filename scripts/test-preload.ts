/**
 * Bun latches proxy configuration from HTTP(S)_PROXY at fetch time and keeps
 * it after the env var is unset, so one test that exercises proxy env can
 * poison every later loopback request in the shared test process. Production
 * entries (`core/bin/lando.ts`, the host-proxy worker, the shim) install a
 * loopback NO_PROXY guard; this preload mirrors it for the test process.
 *
 * The codegen guard must run before any generated module is resolved. Static
 * ESM imports are linked together, so the guard is a separate first preload in
 * bunfig.toml and this file also imports it statically for local/preload-flag
 * use.
 */
import "./require-derived-codegen-preload.ts";
import { LIVE_TEST_ADMISSION_ENV, scrubLiveEnvironment } from "./test-live-environment.ts";
import { installProcessTestRoots } from "./test-preload-roots.ts";
import { TEST_RESULTS_DIR_ENV } from "./test-results.ts";

// The umask clears bits from every mode a fixture passes to writeFile or mkdir. Use the CI
// runners' value so those modes do not depend on the developer's shell.
process.umask(0o022);
installProcessTestRoots();
if (process.env[LIVE_TEST_ADMISSION_ENV] !== "1") {
  const { removed } = scrubLiveEnvironment(process.env);
  for (const name of removed) delete process.env[name];
  if (removed.length > 0)
    console.error(
      `[test-preload] ignored ${removed.join(", ")}; set ${LIVE_TEST_ADMISSION_ENV}=1 to admit live provider tests`,
    );
}
// Runners that tests start must not write fixture results into CI's results directory.
delete process.env[TEST_RESULTS_DIR_ENV];

// Pass process.env to CLI children. Bun.spawn defaults to the original environment.
// Fixtures that scrub LANDO_CONFIG__ must set this opt-out again.
process.env.LANDO_CONFIG__TELEMETRY__ENABLED = "0";

// Bundled plugins load the first time a test reads the engine composition, so
// a test that never reads it never evaluates them. `test:affected` relies on
// this: it attributes this lazy load only to files that name the global key.
const compositionKey = "__landoEngineCompositionInputs";
let composition: object | undefined;
const loadComposition = (): object => {
  if (composition) return composition;
  // Loading installs the composition; keep a value a test installed meanwhile.
  const installed: unknown = Reflect.get(globalThis, compositionKey);
  const loaded: {
    readonly bundledEngineCompositionInputs: object;
  } = require("../core/src/runtime/bundled-plugins.ts");
  composition = loaded.bundledEngineCompositionInputs;
  Reflect.set(globalThis, compositionKey, installed === lazyComposition ? composition : installed);
  return composition;
};
const lazyComposition = new Proxy(
  {},
  {
    get: (_target, key) => Reflect.get(loadComposition(), key),
    has: (_target, key) => Reflect.has(loadComposition(), key),
    ownKeys: () => Reflect.ownKeys(loadComposition()),
    getOwnPropertyDescriptor: (_target, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(loadComposition(), key);
      return descriptor && { ...descriptor, configurable: true };
    },
  },
);
Reflect.set(globalThis, compositionKey, lazyComposition);

const entries = (process.env.NO_PROXY ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
for (const host of ["127.0.0.1", "localhost"]) {
  if (!entries.includes(host)) entries.push(host);
}
process.env.NO_PROXY = entries.join(",");

// Bun 1.4 stores `process.env.X = undefined` as the string "undefined" on
// every platform (1.3 did this on Windows only). Tests that restore a missing
// key with assignment then leak that string into later Bun.spawn env spreads.
const env = process.env;
process.env = new Proxy(env, {
  set(target, prop, value) {
    if (typeof prop !== "string") return false;
    if (value === undefined || value === null) {
      delete target[prop];
      return true;
    }
    target[prop] = String(value);
    return true;
  },
});
