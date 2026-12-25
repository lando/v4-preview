import { afterEach, describe, expect, test } from "bun:test";

import { createOpenTuiPromptTestKit } from "./opentui-prompt-test-kit.ts";

describe.each([{ described: false }, { described: true }])("single-select filtering %j", ({ described }) => {
  const { basePrompt, cleanup, flushInput, makeDriver, makeSetup, waitForBuild } =
    createOpenTuiPromptTestKit();
  afterEach(cleanup);

  const choices = ["Vanilla", "Chocolate", "Café", "한글", "👩🏽‍💻"].map((label, index) => ({
    value: `value-${index}`,
    label,
    ...(described ? { description: `${label} description` } : {}),
  }));

  test("labels filtering and submits the original index after ranking and resize", async () => {
    const setup = await makeSetup(50, 14);
    const driver = await makeDriver(setup);
    const answer = driver.readRaw({ prompt: { ...basePrompt, type: "select" }, mode: "normal", choices });
    await waitForBuild(setup);
    expect(setup.captureCharFrame()).toContain("Type to filter (5)");
    await setup.mockInput.typeText("cho");
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain("Filter: cho");
    expect(setup.captureCharFrame()).toContain("1/5");
    expect(setup.captureCharFrame()).toContain("Chocolate");
    expect(setup.captureCharFrame()).not.toContain("Vanilla");
    setup.mockInput.pressBackspace();
    setup.mockInput.pressBackspace();
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain("2/5");
    setup.mockInput.pressArrow("down");
    await flushInput(setup);
    setup.resize(80, 24);
    await setup.renderOnce();
    setup.mockInput.pressEnter();
    await flushInput(setup);
    await expect(answer).resolves.toBe("3");
  });

  test("explains no matches, ignores Enter, and restores the unfiltered highlight", async () => {
    const setup = await makeSetup(40, 10);
    const driver = await makeDriver(setup);
    let resolved = false;
    const answer = driver
      .readRaw({ prompt: { ...basePrompt, type: "select" }, mode: "normal", choices })
      .then((value) => {
        resolved = true;
        return value;
      });
    await waitForBuild(setup);
    setup.mockInput.pressArrow("down");
    await flushInput(setup);
    await setup.mockInput.typeText("zzz");
    await flushInput(setup);
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Filter: zzz");
    expect(frame).toContain("0/5");
    expect(frame).toContain("Esc clears");
    expect(frame).toContain("No matches");
    setup.mockInput.pressEnter();
    await flushInput(setup);
    expect(resolved).toBe(false);
    setup.mockInput.pressEscape();
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain("Type to filter");
    setup.mockInput.pressEnter();
    await flushInput(setup);
    await expect(answer).resolves.toBe("2");
  });

  test.each([
    { query: "Cafe\u0301", remaining: "Caf" },
    { query: "한글", remaining: "한" },
    { query: "👩🏽‍💻", remaining: "" },
  ])("accepts Unicode and removes one grapheme %j", async ({ query, remaining }) => {
    const setup = await makeSetup(40, 10);
    const driver = await makeDriver(setup);
    const answer = driver.readRaw({ prompt: { ...basePrompt, type: "select" }, mode: "normal", choices });
    await waitForBuild(setup);
    // The native mock's typeText splits UTF-16 units; send complete code points.
    for (const character of query) setup.mockInput.pressKey(character);
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain("1/5");
    setup.mockInput.pressBackspace();
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain(remaining === "" ? "Type to filter" : `Filter: ${remaining}`);
    setup.mockInput.pressCtrlC();
    await flushInput(setup);
    await expect(answer).rejects.toMatchObject({ name: "PromptCancelledError" });
  });

  test("Escape clears once, then cancels", async () => {
    const setup = await makeSetup(40, 8);
    const driver = await makeDriver(setup);
    const answer = driver.readRaw({ prompt: { ...basePrompt, type: "select" }, mode: "normal", choices });
    await waitForBuild(setup);
    await setup.mockInput.typeText("cho");
    await flushInput(setup);
    setup.mockInput.pressEscape();
    await flushInput(setup);
    expect(setup.captureCharFrame()).toContain("Type to filter");
    setup.mockInput.pressEscape();
    await flushInput(setup);
    await expect(answer).rejects.toMatchObject({ name: "PromptCancelledError" });
  });

  test("keeps status, recovery, and navigation visible in a 24x8 terminal", async () => {
    const setup = await makeSetup(24, 8);
    const driver = await makeDriver(setup);
    const answer = driver.readRaw({ prompt: { ...basePrompt, type: "select" }, mode: "normal", choices });
    await waitForBuild(setup);
    expect(setup.captureCharFrame()).toContain("Type to filter");
    await setup.mockInput.typeText("z".repeat(50));
    await flushInput(setup);
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Filter:");
    expect(frame).toContain("0/5 Esc");
    expect(frame).toContain("No matches");
    expect(frame).toContain("╰");
    for (const line of frame.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
    setup.mockInput.pressEscape();
    await flushInput(setup);
    setup.mockInput.pressArrow("down");
    await flushInput(setup);
    setup.mockInput.pressEnter();
    await flushInput(setup);
    await expect(answer).resolves.toBe("2");
  });

  test.each([
    { rows: 8, issue: "Try another choice" },
    { rows: 9, issue: "Try another choice" },
    { rows: 10, issue: "Please choose a different flavor" },
  ])("fits validation and filtering in a short terminal %j", async ({ rows, issue }) => {
    const setup = await makeSetup(24, rows);
    const driver = await makeDriver(setup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices,
      issue,
    });
    await waitForBuild(setup);
    const browsing = setup.captureCharFrame();
    expect(browsing).toContain(issue.startsWith("Try") ? issue : "different flavor");
    expect(browsing).toContain("Type to filter");
    expect(browsing).toContain("Vanilla");
    expect(browsing).toContain("Chocolate");
    expect(browsing).toContain("╰");
    await setup.mockInput.typeText("zzz");
    await flushInput(setup);
    const empty = setup.captureCharFrame();
    expect(empty).toContain("Filter: zzz 0/5 Esc");
    expect(empty).toContain("No matches");
    expect(empty).toContain("╰");
    setup.resize(80, rows);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(issue);
    expect(setup.captureCharFrame()).toContain("╰");
    setup.resize(24, rows);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("No matches");
    expect(setup.captureCharFrame()).toContain("╰");
    setup.mockInput.pressEscape();
    await flushInput(setup);
    setup.mockInput.pressEnter();
    await flushInput(setup);
    await expect(answer).resolves.toBe("1");
  });
});
