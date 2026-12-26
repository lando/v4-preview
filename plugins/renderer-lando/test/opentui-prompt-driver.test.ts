import { afterEach, describe, expect, test } from "bun:test";
import type { CliRenderer } from "@opentui/core";

import { createLiveRegionController } from "../src/opentui/live-region-controller.ts";
import { resetLiveRegionModuleCacheForTests } from "../src/opentui/live-region-substrate.ts";
import { createOpenTuiPromptDriver } from "../src/opentui/prompt-driver.ts";
import { resetOpenTuiSubstrateAvailabilityForTests } from "../src/opentui/substrate-availability.ts";
import { createOpenTuiPromptTestKit } from "./opentui-prompt-test-kit.ts";

describe("OpenTUI prompt driver", () => {
  const { basePrompt, cleanup, flushInput, makeDriver, makeSetup, openTui, waitForBuild } =
    createOpenTuiPromptTestKit();

  afterEach(async () => {
    await cleanup();
    resetOpenTuiSubstrateAvailabilityForTests();
    resetLiveRegionModuleCacheForTests();
  });

  test("select returns a 1-based index after keyboard navigation", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        { value: "vanilla", label: "Vanilla" },
        { value: "chocolate", label: "Chocolate" },
      ],
    });
    await waitForBuild(testSetup);
    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);

    await expect(answer).resolves.toBe("2");
  });

  test.each([
    { omittable: false, frameRow: "▶ Strawberry" },
    { omittable: true, frameRow: "▶ Strawberry" },
  ])("select starts on the selected choice (omittable: $omittable)", async ({ omittable, frameRow }) => {
    // Enter without navigation submits the selected row, not the first one.
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const choices = [
      { value: "vanilla", label: "Vanilla" },
      { value: "chocolate", label: "Chocolate" },
      { value: "strawberry", label: "Strawberry" },
    ];
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select", choices },
      mode: "normal",
      choices,
      selected: [2],
      ...(omittable ? { omittable: true } : {}),
    });
    await waitForBuild(testSetup);
    expect(testSetup.captureCharFrame()).toContain(frameRow);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);

    await expect(answer).resolves.toBe("3");
  });

  test.each([
    { type: "secret", mode: "normal" },
    { type: "confirm", mode: "confirm" },
    { type: "text", mode: "confirm", defaultRaw: "no" },
  ] as const)("declines %j before native loading or renderer creation", async (request) => {
    // Given a loader that must not be needed by declined secret or contextual-confirm modes.
    let loads = 0;
    let creates = 0;
    const driver = createOpenTuiPromptDriver({
      loadModule: async () => {
        loads++;
        throw new TypeError("Unexpected native load");
      },
      createRenderer: async () => {
        creates++;
        throw new TypeError("Unexpected renderer creation");
      },
    });

    // When the rich driver is offered a declined prompt/mode.
    await expect(
      driver.readRaw({ ...request, prompt: { ...basePrompt, type: request.type } }),
    ).rejects.toBeInstanceOf(Error);

    // Then neither native loading nor terminal ownership is acquired.
    expect({ loads, creates }).toEqual({ loads: 0, creates: 0 });
  });

  test("confirm pre-selects its default and toggles with arrows, Tab, and y/n hotkeys", async () => {
    // Default false -> Enter submits "n"
    const setupFalse = await makeSetup();
    const driverFalse = await makeDriver(setupFalse);
    const defaultNo = driverFalse.readRaw({
      prompt: { ...basePrompt, type: "confirm", default: false },
      mode: "normal",
      defaultRaw: "false",
    });
    await waitForBuild(setupFalse);
    expect(setupFalse.captureCharFrame()).toContain("Yes");
    expect(setupFalse.captureCharFrame()).toContain("No");
    expect(setupFalse.captureCharFrame()).toContain("▬");
    setupFalse.mockInput.pressEnter();
    await flushInput(setupFalse);
    await expect(defaultNo).resolves.toBe("n");

    // Default true -> Left/Right toggles to No, then Enter submits "n"
    const setupToggle = await makeSetup();
    const driverToggle = await makeDriver(setupToggle);
    const toggled = driverToggle.readRaw({
      prompt: { ...basePrompt, type: "confirm", default: true },
      mode: "normal",
      defaultRaw: "true",
    });
    await waitForBuild(setupToggle);
    setupToggle.mockInput.pressArrow("right");
    await flushInput(setupToggle);
    setupToggle.mockInput.pressEnter();
    await flushInput(setupToggle);
    await expect(toggled).resolves.toBe("n");

    // Hotkey "y" submits immediately
    const setupHotkey = await makeSetup();
    const driverHotkey = await makeDriver(setupHotkey);
    const hotkeyYes = driverHotkey.readRaw({
      prompt: { ...basePrompt, type: "confirm", default: false },
      mode: "normal",
      defaultRaw: "false",
    });
    await waitForBuild(setupHotkey);
    await setupHotkey.mockInput.typeText("y");
    await flushInput(setupHotkey);
    await expect(hotkeyYes).resolves.toBe("y");

    // Tab cycles selection on confirm
    const setupTab = await makeSetup();
    const driverTab = await makeDriver(setupTab);
    const tabbed = driverTab.readRaw({
      prompt: { ...basePrompt, type: "confirm", default: false },
      mode: "normal",
      defaultRaw: "false",
    });
    await waitForBuild(setupTab);
    setupTab.mockInput.pressTab();
    await flushInput(setupTab);
    setupTab.mockInput.pressEnter();
    await flushInput(setupTab);
    await expect(tabbed).resolves.toBe("y");
  });

  test("omittable confirm and select offer Skip and submit empty string", async () => {
    const confirmSetup = await makeSetup();
    const confirmDriver = await makeDriver(confirmSetup);
    const skippedConfirm = confirmDriver.readRaw({
      prompt: { ...basePrompt, type: "confirm" },
      mode: "normal",
      omittable: true,
    });
    await waitForBuild(confirmSetup);
    expect(confirmSetup.captureCharFrame()).toContain("Skip");
    confirmSetup.mockInput.pressEnter();
    await flushInput(confirmSetup);
    await expect(skippedConfirm).resolves.toBe("");

    const selectSetup = await makeSetup();
    const selectDriver = await makeDriver(selectSetup);
    const skippedSelect = selectDriver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      omittable: true,
      choices: [
        { value: "vanilla", label: "Vanilla" },
        { value: "chocolate", label: "Chocolate" },
      ],
    });
    await waitForBuild(selectSetup);
    expect(selectSetup.captureCharFrame()).toContain("Skip (leave unset)");
    selectSetup.mockInput.pressEnter();
    await flushInput(selectSetup);
    await expect(skippedSelect).resolves.toBe("");
  });

  test("openSession reuses one renderer across steps and supports Shift+Tab back navigation", async () => {
    const testSetup = await makeSetup(80, 20);
    let created = 0;
    const driver = createOpenTuiPromptDriver<CliRenderer>({
      loadModule: async () => openTui,
      createRenderer: async () => {
        created += 1;
        return testSetup.renderer;
      },
      startRenderer: () => {},
    });

    const session = await driver.openSession();
    try {
      const first = session.readRaw({
        prompt: { name: "name", type: "text", message: "App name" },
        mode: "normal",
        defaultRaw: "my-site",
        step: { index: 1, total: 2, canGoBack: false, header: "Drupal CMS", summary: [] },
      });
      await waitForBuild(testSetup);
      expect(testSetup.captureCharFrame()).toContain("Drupal CMS · Step 1 of 2");
      // Shift+Tab on step 1 (canGoBack: false) does not navigate back
      testSetup.mockInput.pressTab({ shift: true });
      await flushInput(testSetup);
      testSetup.mockInput.pressEnter();
      await flushInput(testSetup);
      await expect(first).resolves.toBe("my-site");

      // Step 2 reuses the exact same renderer and handles Shift+Tab back
      const secondBack = session
        .readRaw({
          prompt: { name: "testing", type: "confirm", message: "Add PHPUnit and browser testing?" },
          mode: "normal",
          defaultRaw: "false",
          step: {
            index: 2,
            total: 2,
            canGoBack: true,
            header: "Drupal CMS",
            summary: [{ label: "App name", value: "my-site" }],
          },
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (cause: unknown) => ({ ok: false as const, cause }),
        );
      await waitForBuild(testSetup);
      const secondFrame = testSetup.captureCharFrame();
      expect(secondFrame).toContain("Drupal CMS · Step 2 of 2");
      expect(secondFrame).toContain("App name: my-site");
      expect(secondFrame).toContain("Shift+Tab back");
      testSetup.mockInput.pressTab({ shift: true });
      await flushInput(testSetup);
      expect(await secondBack).toMatchObject({ ok: false, cause: { name: "PromptGoBackError" } });

      // Step 2 again submits cleanly on the same renderer
      const secondYes = session.readRaw({
        prompt: { name: "testing", type: "confirm", message: "Add PHPUnit and browser testing?" },
        mode: "normal",
        defaultRaw: "false",
        step: {
          index: 2,
          total: 2,
          canGoBack: true,
          header: "Drupal CMS",
          summary: [{ label: "App name", value: "my-site" }],
        },
      });
      await waitForBuild(testSetup);
      await testSetup.mockInput.typeText("y");
      await flushInput(testSetup);
      await expect(secondYes).resolves.toBe("y");
    } finally {
      await session.close();
    }
    expect(created).toBe(1);
  });

  test("input accepts default on enter and typed values", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const defaultAnswer = driver.readRaw({ prompt: basePrompt, mode: "normal", defaultRaw: "vanilla" });
    await waitForBuild(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(defaultAnswer).resolves.toBe("vanilla");

    const testSetup2 = await makeSetup();
    const driver2 = await makeDriver(testSetup2);
    const typedAnswer = driver2.readRaw({ prompt: basePrompt, mode: "normal" });
    await waitForBuild(testSetup2);
    await testSetup2.mockInput.typeText("mint");
    await flushInput(testSetup2);
    testSetup2.mockInput.pressEnter();
    await flushInput(testSetup2);
    await expect(typedAnswer).resolves.toBe("mint");
  });

  test("textarea submits multi-line answers", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const answer = driver.readRaw({ prompt: { ...basePrompt, type: "textarea" }, mode: "normal" });
    await waitForBuild(testSetup);
    await testSetup.mockInput.typeText("line one");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await testSetup.mockInput.typeText("line two");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter({ meta: true });
    await flushInput(testSetup);

    await expect(answer).resolves.toBe("line one\nline two");
  });

  test("renders inline validation issue", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal", issue: "must be lowercase" });
    await waitForBuild(testSetup);

    expect(testSetup.captureCharFrame()).toContain("must be lowercase");
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await answer;
  });

  test("cancels with PromptCancelledError on Ctrl-C or Escape", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);

    const ctrlCAnswer = driver.readRaw({ prompt: basePrompt, mode: "normal" });
    await waitForBuild(testSetup);
    testSetup.mockInput.pressCtrlC();
    await flushInput(testSetup);
    await expect(ctrlCAnswer).rejects.toMatchObject({ name: "PromptCancelledError" });

    const testSetup2 = await makeSetup();
    const driver2 = await makeDriver(testSetup2);
    const escAnswer = driver2.readRaw({ prompt: basePrompt, mode: "normal" });
    await waitForBuild(testSetup2);
    testSetup2.mockInput.pressEscape();
    await flushInput(testSetup2);
    await expect(escAnswer).rejects.toMatchObject({ name: "PromptCancelledError" });
  });

  test("survives test renderer resize and still resolves", async () => {
    const testSetup = await makeSetup(40, 8);
    const driver = await makeDriver(testSetup);

    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal", defaultRaw: "resized" });
    await waitForBuild(testSetup);
    testSetup.resize(80, 16);
    await testSetup.renderOnce();
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);

    await expect(answer).resolves.toBe("resized");
  });

  test.each(["readRaw", "openSession"] as const)(
    "%s creates a main-screen renderer with OpenTUI's console, Ctrl+C exit, and signal handlers off",
    async (entry) => {
      // Given a module whose renderer factory records the config the driver passes it.
      const testSetup = await makeSetup();
      const configs: object[] = [];
      const driver = createOpenTuiPromptDriver<CliRenderer>({
        loadModule: async () => ({
          ...openTui,
          createCliRenderer: async (config: object) => {
            configs.push(config);
            return testSetup.renderer;
          },
        }),
        startRenderer: () => {},
      });
      const request = { prompt: basePrompt, mode: "normal", defaultRaw: "mint" };

      // When one prompt is answered through that entry point.
      const session = entry === "openSession" ? await driver.openSession() : undefined;
      const answer = session === undefined ? driver.readRaw(request) : session.readRaw(request);
      await waitForBuild(testSetup);
      testSetup.mockInput.pressEnter();
      await flushInput(testSetup);
      await expect(answer).resolves.toBe("mint");
      await session?.close();

      // Then the renderer config keeps OpenTUI from owning signals or opening its debug console.
      expect(configs).toEqual([
        expect.objectContaining({
          screenMode: "main-screen",
          consoleMode: "disabled",
          openConsoleOnError: false,
          exitOnCtrlC: false,
          exitSignals: [],
          useMouse: false,
        }),
      ]);
    },
  );

  test("declines secret before creating a renderer", async () => {
    let created = false;
    const driver = createOpenTuiPromptDriver<CliRenderer>({
      loadModule: async () => openTui,
      createRenderer: async () => {
        created = true;
        throw new Error("should not create renderer");
      },
    });

    await expect(
      driver.readRaw({ prompt: { ...basePrompt, type: "secret" }, mode: "normal" }),
    ).rejects.toThrow("driver declines secret");
    expect(created).toBe(false);
  });

  test("a live-region failure prevents a later prompt driver from loading OpenTUI", async () => {
    const substrateFailure = new Error("no native binding");
    let promptLoadAttempts = 0;
    const controller = await createLiveRegionController(
      {
        stdout: process.stdout,
        width: 80,
        height: 24,
      },
      {
        loadModule: async () => {
          throw substrateFailure;
        },
      },
    );
    await expect(controller.enterFullTail()).rejects.toHaveProperty(
      "name",
      "OpenTuiLiveRegionUnavailableError",
    );
    await controller.dispose().catch(() => undefined);
    const driver = createOpenTuiPromptDriver({
      loadModule: async () => {
        promptLoadAttempts += 1;
        throw new Error("prompt loader must not run");
      },
    });

    await expect(driver.readRaw({ prompt: basePrompt, mode: "normal" })).rejects.toMatchObject({
      name: "OpenTuiPromptUnavailableError",
      cause: substrateFailure,
    });
    expect(promptLoadAttempts).toBe(0);
  });
});

describe("OpenTUI prompt driver — keyboard layouts", () => {
  const { basePrompt, cleanup, flushInput, makeDriver, makeSetup, waitForBuild } =
    createOpenTuiPromptTestKit();

  afterEach(async () => {
    await cleanup();
    resetOpenTuiSubstrateAvailabilityForTests();
  });

  // Kitty keyboard protocol: CSI <typed code point>::<US-layout code point> ; <1 + Ctrl> u
  const kittyCtrl = (typed: string, physical: string): string =>
    `\x1b[${typed.codePointAt(0)}::${physical.codePointAt(0)};5u`;

  // A prompt that ignores the key never settles; bound the wait so a regression fails instead of hanging.
  const settledWithin = <T>(answer: Promise<T>, ms: number): Promise<T> =>
    Promise.race([
      answer,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`the prompt did not settle within ${ms}ms`)), ms).unref();
      }),
    ]);

  test("Ctrl+C typed on a Cyrillic layout cancels the prompt", async () => {
    // Given
    const testSetup = await makeSetup(60, 12, { kittyKeyboard: true });
    const driver = await makeDriver(testSetup);
    const abandon = new AbortController();
    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal" }, abandon.signal);
    try {
      await waitForBuild(testSetup);

      // When
      testSetup.renderer.stdin.emit("data", Buffer.from(kittyCtrl("с", "c")));
      await flushInput(testSetup);

      // Then
      await expect(settledWithin(answer, 2000)).rejects.toMatchObject({ name: "PromptCancelledError" });
    } finally {
      abandon.abort();
    }
  });

  test("a Latin Ctrl chord on the physical C key does not cancel the prompt", async () => {
    // Given: Dvorak types `j` on the US-layout C key.
    const testSetup = await makeSetup(60, 12, { kittyKeyboard: true });
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal" });
    await waitForBuild(testSetup);

    // When
    testSetup.renderer.stdin.emit("data", Buffer.from(kittyCtrl("j", "c")));
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);

    // Then
    await expect(answer).resolves.toBe("");
  });
});
