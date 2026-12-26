import { expect, test } from "bun:test";
import {
  LIVE_TEST_ADMISSION_ENV,
  scrubLiveEnvironment,
  withLiveTestAdmission,
} from "../../../scripts/test-live-environment.ts";

test("scrubLiveEnvironment removes only the live-provider opt-ins and reports them", () => {
  const variables = {
    LANDO_GUIDE_E2E: "1",
    LANDO_SCENARIO_E2E_BINARY: "/tmp/lando",
    LANDO_TEST_PODMAN_SOCKET: "/tmp/podman.sock",
    LANDO_TEST_DOCKER_SOCKET: "/tmp/docker.sock",
    LANDO_TEST_WINDOWS_DOCKER_SOCKET: "//./pipe/docker_engine",
  };
  const caller = {
    ...variables,
    [LIVE_TEST_ADMISSION_ENV]: "1",
    LANDO_TEST_USE_REAL_ROOTS: "1",
    PATH: "/bin",
  };

  const result = scrubLiveEnvironment(caller);

  const removed: readonly string[] = result.removed.toSorted();
  expect(removed).toEqual(Object.keys(variables).sort());
  expect(result.env).toEqual({
    [LIVE_TEST_ADMISSION_ENV]: "1",
    LANDO_TEST_USE_REAL_ROOTS: "1",
    PATH: "/bin",
  });
  expect(caller).toEqual({
    ...variables,
    [LIVE_TEST_ADMISSION_ENV]: "1",
    LANDO_TEST_USE_REAL_ROOTS: "1",
    PATH: "/bin",
  });
});

test("withLiveTestAdmission explicitly sets or clears the marker without mutating the caller", () => {
  const caller = { PATH: "/bin" };

  expect(withLiveTestAdmission(caller, true)).toEqual({ PATH: "/bin", [LIVE_TEST_ADMISSION_ENV]: "1" });
  expect(withLiveTestAdmission({ ...caller, [LIVE_TEST_ADMISSION_ENV]: "1" }, false)).toEqual({
    PATH: "/bin",
    [LIVE_TEST_ADMISSION_ENV]: undefined,
  });
  expect(caller).toEqual({ PATH: "/bin" });
});
