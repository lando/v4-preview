import { expect, test } from "bun:test";
import { PostDownloadEvent, PreDownloadEvent } from "@lando/sdk/events";
import { DateTime } from "effect";
import { trackScenarioDownloads } from "../../src/testing/scenario-downloads.ts";

const timestamp = DateTime.makeUnsafe(0);
const start = (urlOrigin: string) =>
  PreDownloadEvent.make({ eventName: "pre-download", urlOrigin, timestamp });
const finish = (urlOrigin: string) =>
  PostDownloadEvent.make({
    eventName: "post-download",
    urlOrigin,
    timestamp,
    fromCache: false,
    outcome: "success",
  });

test("interruption names only pending origins, even when two downloads share one host", () => {
  const controller = new AbortController();
  const origins: string[] = [];
  const tracker = trackScenarioDownloads(controller.signal, (origin) => origins.push(origin));
  try {
    tracker.observe(start("https://github.com"));
    tracker.observe(finish("https://github.com"));
    tracker.observe(start("https://getcomposer.org"));
    tracker.observe(start("https://getcomposer.org"));
    tracker.observe(finish("https://getcomposer.org"));
    expect(origins).toEqual([]);
    controller.abort();
    expect(origins).toEqual(["https://getcomposer.org"]);
  } finally {
    tracker.dispose();
  }
});

test("ignores private hosts and malformed or credential-bearing origins", () => {
  const controller = new AbortController();
  const origins: string[] = [];
  const tracker = trackScenarioDownloads(controller.signal, (origin) => origins.push(origin));
  try {
    tracker.observe(start("https://secret-token.artifacts.test"));
    tracker.observe(start("https://getcomposer.org.private.test"));
    tracker.observe(start("invalid url"));
    tracker.observe(start("file:///private"));
    tracker.observe(start("https://user:pass@getcomposer.org/private?token=secret"));
    controller.abort();
    expect(origins).toEqual([]);
  } finally {
    tracker.dispose();
  }
});

test("a slow download is reported only once even if the command later aborts", async () => {
  const controller = new AbortController();
  const origins: string[] = [];
  const tracker = trackScenarioDownloads(controller.signal, (origin) => origins.push(origin), 0);
  tracker.observe(start("https://registry.npmjs.org"));
  await Bun.sleep(10);
  expect(origins).toEqual(["https://registry.npmjs.org"]);
  controller.abort();
  tracker.dispose();
  expect(origins).toEqual(["https://registry.npmjs.org"]);
});

test("ending a command removes pending timers and its abort listener", async () => {
  const controller = new AbortController();
  const origins: string[] = [];
  const tracker = trackScenarioDownloads(controller.signal, (origin) => origins.push(origin), 0);
  tracker.observe(start("https://github.com"));
  tracker.dispose();
  controller.abort();
  await Bun.sleep(10);
  expect(origins).toEqual([]);
});
