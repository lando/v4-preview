import { afterEach, describe, expect, test } from "bun:test";

import { createOpenTuiPromptTestKit } from "./opentui-prompt-test-kit.ts";

describe("prompt chrome", () => {
  const { basePrompt, cleanup, flushInput, makeDriver, makeSetup, waitForBuild } =
    createOpenTuiPromptTestKit();

  afterEach(cleanup);

  test("baseline: message renders, answer semantics and inline validation are preserved", async () => {
    const selectSetup = await makeSetup();
    const selectDriver = await makeDriver(selectSetup);
    const selectAnswer = selectDriver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        { value: "vanilla", label: "Vanilla" },
        { value: "chocolate", label: "Chocolate" },
      ],
    });
    await waitForBuild(selectSetup);
    expect(selectSetup.captureCharFrame()).toContain("Choose a flavor");
    selectSetup.mockInput.pressArrow("down");
    await flushInput(selectSetup);
    selectSetup.mockInput.pressEnter();
    await flushInput(selectSetup);
    await expect(selectAnswer).resolves.toBe("2");

    const issueSetup = await makeSetup();
    const issueDriver = await makeDriver(issueSetup);
    const issueAnswer = issueDriver.readRaw({
      prompt: basePrompt,
      mode: "normal",
      issue: "must be lowercase",
    });
    await waitForBuild(issueSetup);
    expect(issueSetup.captureCharFrame()).toContain("must be lowercase");
    issueSetup.mockInput.pressEnter();
    await flushInput(issueSetup);
    await issueAnswer;
  });

  test("carries the message on the accented border title, not a separate interior row", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal", defaultRaw: "vanilla" });
    await waitForBuild(testSetup);

    const [titleRow, ...bodyRows] = testSetup.captureCharFrame().split("\n");
    expect(titleRow).toContain("╭");
    expect(titleRow).toContain("Choose a flavor");
    const interiorMessageRows = bodyRows.filter(
      (row) => row.includes("Choose a flavor") && !row.includes("╭"),
    );
    expect(interiorMessageRows).toEqual([]);

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await answer;
  });

  test("prefilled text default is selected so typing replaces it", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal", defaultRaw: "vanilla" });
    await waitForBuild(testSetup);

    await testSetup.mockInput.typeText("x");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("x");
  });

  test("renders caller-supplied help under the input", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);
    const help = "HELP_TOKEN_site-id";
    const answer = driver.readRaw({ prompt: basePrompt, mode: "normal", help });
    await waitForBuild(testSetup);

    expect(testSetup.captureCharFrame()).toContain(help);

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await answer;
  });

  test("live footer updates from the current input value", async () => {
    const testSetup = await makeSetup();
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: basePrompt,
      mode: "normal",
      defaultRaw: "alpha",
      footer: [{ id: "slug", render: (raw: string) => `slug:${raw}` }],
    });
    await waitForBuild(testSetup);
    expect(testSetup.captureCharFrame()).toContain("slug:alpha");

    await testSetup.mockInput.typeText("beta");
    await flushInput(testSetup);
    expect(testSetup.captureCharFrame()).toContain("slug:beta");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("beta");
  });

  test("select shows an explicit indicator on the highlighted row and lists every choice", async () => {
    const selectIndicator = "▶";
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

    const rows = testSetup.captureCharFrame().split("\n");
    const vanillaRow = rows.find((row) => row.includes("Vanilla"));
    expect(vanillaRow).toBeDefined();
    expect(vanillaRow).toContain(selectIndicator);
    expect(rows.some((row) => row.includes("Chocolate"))).toBe(true);
    expect(rows.some((row) => /^\W*\d+\W*$/.test(row.trim()) && row.trim().length > 0)).toBe(false);

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await answer;
  });

  test("keeps a Korean+emoji title visible and within width at 40 columns", async () => {
    const testSetup = await makeSetup(40, 10);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { name: "n", type: "text", message: "한글 제목 매우 길어요 정말로 길다 🙂 끝" },
      mode: "normal",
    });
    await waitForBuild(testSetup);

    const titleRow = testSetup
      .captureCharFrame()
      .split("\n")
      .find((row) => row.includes("╭"));
    expect(titleRow).toBeDefined();
    expect(Bun.stringWidth((titleRow ?? "").replace(/\s+$/, ""))).toBeLessThanOrEqual(40);
    expect(titleRow).toContain("한글 제목");

    testSetup.mockInput.pressCtrlC();
    await flushInput(testSetup);
    await expect(answer).rejects.toMatchObject({ name: "PromptCancelledError" });
  });

  const describedChoices = [
    { label: "Vanilla", description: "cold" },
    { label: "Chocolate", description: "rich" },
  ];

  const readDescribed = (driver: Awaited<ReturnType<typeof makeDriver>>) =>
    driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: describedChoices,
    });

  test("described select shows titles and selected preview, then submits original index", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = readDescribed(driver);
    await waitForBuild(testSetup);

    const first = testSetup.captureCharFrame();
    expect(first).toContain("Vanilla");
    expect(first).toContain("Chocolate");
    expect(first).toContain("cold");
    expect(first).not.toContain("Vanilla —");

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    const afterDown = testSetup.captureCharFrame();
    expect(afterDown).toContain("rich");
    expect(afterDown).not.toContain("cold");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("pages a long plain description without changing the selected answer", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        { label: "Vanilla", description: "first\nsecond\nthird\nfourth\nfifth\nlast" },
        { label: "Chocolate", description: "rich" },
      ],
    });
    await waitForBuild(testSetup);
    const frame = () => testSetup.captureCharFrame();
    expect(frame()).toContain("first");
    expect(frame()).toContain("PgUp/Dn 1-2/6");
    expect(frame()).not.toContain("last");

    testSetup.mockInput.pressKey("\u001b[6~"); // Page Down
    await flushInput(testSetup);
    expect(frame()).toContain("third");
    expect(frame()).not.toContain("first");
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("last");
    expect(frame()).toContain("PgUp/Dn 5-6/6");

    testSetup.mockInput.pressKey("\u001b[5~"); // Page Up
    await flushInput(testSetup);
    expect(frame()).toContain("third");
    expect(frame()).not.toContain("last");
    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    expect(frame()).toContain("rich");
    expect(frame()).not.toContain("PgUp/Dn");
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("rich");
    testSetup.mockInput.pressArrow("up");
    await flushInput(testSetup);
    expect(frame()).toContain("first");
    expect(frame()).toContain("PgUp/Dn 1-2/6");
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("resets and resizes preview pages without changing filtered selection identity", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        {
          label: "Vanilla",
          description: "vanilla-one\nvanilla-two\nvanilla-three\nvanilla-four\nvanilla-five",
        },
        { label: "Chocolate", description: "choc-one\nchoc-two\nchoc-three\nchoc-four\nchoc-five" },
      ],
    });
    await waitForBuild(testSetup);
    const frame = () => testSetup.captureCharFrame();
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("vanilla-three");
    await testSetup.mockInput.typeText("cho");
    await flushInput(testSetup);
    expect(frame()).toContain("choc-one");
    expect(frame()).not.toContain("vanilla-three");

    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    testSetup.resize(50, 24);
    await testSetup.renderOnce();
    expect(frame()).toContain("choc-five");
    expect(frame()).toContain("PgUp/Dn 3-5/5");
    testSetup.resize(50, 12);
    await testSetup.renderOnce();
    expect(frame()).not.toContain("PgUp/Dn");
    testSetup.mockInput.pressKey("\u001b[5~");
    await flushInput(testSetup);
    testSetup.resize(80, 24);
    await testSetup.renderOnce();
    expect(frame()).toContain("choc-three");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("keeps a single long titled choice pageable when the preview shrinks and expands", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        {
          label: "First title line\nSecond title line\nThird title line",
          description: "body-one\nbody-two\nbody-three\nbody-four",
        },
      ],
    });
    await waitForBuild(testSetup);
    const frame = () => testSetup.captureCharFrame();
    expect(frame()).toContain("body-one");
    expect(frame()).toContain("PgUp/Dn 1-1/4");
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("body-two");

    testSetup.resize(80, 8);
    await testSetup.renderOnce();
    expect(frame()).toContain("body-two");
    expect(frame()).toContain("PgUp/Dn 2-2/4");
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("body-three");

    testSetup.resize(80, 24);
    await testSetup.renderOnce();
    expect(frame()).toContain("body-three");
    expect(frame()).toContain("PgUp/Dn 3-3/4");
    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("body-four");
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("side preview repeats a list-clipped title above the description", async () => {
    const longTitle = "Node + programmatic Landofile";
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        { label: longTitle, description: "advanced demo" },
        { label: "Toolbox", description: "tool runner" },
      ],
    });
    await waitForBuild(testSetup);

    const frame = testSetup.captureCharFrame();
    expect(frame).toContain(longTitle);
    expect(frame).toContain("advanced demo");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("stacked described select puts the preview below titles", async () => {
    const testSetup = await makeSetup(50, 24);
    const driver = await makeDriver(testSetup);
    const answer = readDescribed(driver);
    await waitForBuild(testSetup);

    const rows = testSetup.captureCharFrame().split("\n");
    const titleRow = Math.max(
      rows.findIndex((row) => row.includes("Vanilla")),
      rows.findIndex((row) => row.includes("Chocolate")),
    );
    const previewRow = rows.findIndex((row) => row.includes("cold"));
    expect(titleRow).toBeGreaterThanOrEqual(0);
    expect(previewRow).toBeGreaterThan(titleRow);

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("pages a short list's stacked preview in a short narrow terminal", async () => {
    const testSetup = await makeSetup(50, 13);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { ...basePrompt, type: "select" },
      mode: "normal",
      choices: [
        { label: "Vanilla", description: "first\nsecond\nthird\nfourth\nfifth\nlast" },
        { label: "Chocolate", description: "rich" },
      ],
    });
    await waitForBuild(testSetup);
    const frame = () => testSetup.captureCharFrame();
    expect(frame()).toContain("Vanilla");
    expect(frame()).toContain("Chocolate");
    expect(frame()).toContain("first");
    expect(frame()).toContain("PgUp/Dn 1-3/6");

    testSetup.mockInput.pressKey("\u001b[6~");
    await flushInput(testSetup);
    expect(frame()).toContain("last");
    expect(frame()).not.toContain("first");
    expect(frame()).toContain("PgUp/Dn 4-6/6");

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    expect(frame()).toContain("rich");
    expect(frame()).not.toContain("PgUp/Dn");
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("hidden described select keeps titles and omits the preview", async () => {
    const testSetup = await makeSetup(60, 12);
    const driver = await makeDriver(testSetup);
    const answer = readDescribed(driver);
    await waitForBuild(testSetup);

    const frame = testSetup.captureCharFrame();
    expect(frame).toContain("Vanilla");
    expect(frame).not.toContain("cold");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("undescribed select stays titles-only without a planted preview word", async () => {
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

    expect(testSetup.captureCharFrame()).not.toContain("cold");

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("resize keeps the highlighted described choice", async () => {
    const testSetup = await makeSetup(50, 24);
    const driver = await makeDriver(testSetup);
    const answer = readDescribed(driver);
    await waitForBuild(testSetup);

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    testSetup.resize(80, 24);
    await testSetup.renderOnce();

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("type-to-filter ranks titles and submits the original index", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = readDescribed(driver);
    await waitForBuild(testSetup);

    await testSetup.mockInput.typeText("cho");
    await flushInput(testSetup);
    const frame = testSetup.captureCharFrame();
    expect(frame).toContain("Chocolate");
    expect(frame).not.toContain("Vanilla");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("empty filter does not submit and backspace restores the catalog", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    let resolved = false;
    const answer = readDescribed(driver).then((value) => {
      resolved = true;
      return value;
    });
    await waitForBuild(testSetup);

    await testSetup.mockInput.typeText("zzz");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    expect(resolved).toBe(false);

    testSetup.mockInput.pressBackspace();
    testSetup.mockInput.pressBackspace();
    testSetup.mockInput.pressBackspace();
    await flushInput(testSetup);
    const restored = testSetup.captureCharFrame();
    expect(restored).toContain("Vanilla");
    expect(restored).toContain("Chocolate");

    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("1");
  });

  test("wizard header, breadcrumbs, and hint adapt to resize and short terminals", async () => {
    const testSetup = await makeSetup(80, 20);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: { name: "db", type: "select", message: "Database" },
      mode: "normal",
      choices: [
        { value: "mariadb:11.4", label: "mariadb:11.4" },
        { value: "mysql:8.0", label: "mysql:8.0" },
        { value: "postgres:16", label: "postgres:16" },
      ],
      step: {
        index: 4,
        total: 8,
        canGoBack: true,
        header: "Drupal CMS",
        summary: [
          { label: "App name", value: "my-site" },
          { label: "PHP version", value: "8.4" },
          { label: "Web server", value: "nginx" },
        ],
      },
    });
    await waitForBuild(testSetup);
    const wide = testSetup.captureCharFrame();
    expect(wide).toContain("Drupal CMS · Step 4 of 8");
    expect(wide).toContain("App name: my-site · PHP version: 8.4 · Web server: nginx");
    expect(wide).toContain("Shift+Tab back");

    // Narrowing trims breadcrumbs from the left, keeping the most recent answer visible
    testSetup.resize(40, 20);
    await testSetup.renderOnce();
    const narrow = testSetup.captureCharFrame();
    expect(narrow).toContain("… · Web server: nginx");
    expect(narrow).toContain("mariadb:11.4");

    // Shortening hides optional breadcrumbs/hint before sacrificing select rows
    testSetup.resize(40, 10);
    await testSetup.renderOnce();
    const shortFrame = testSetup.captureCharFrame();
    expect(shortFrame).not.toContain("Web server: nginx");
    expect(shortFrame).not.toContain("Shift+Tab back");
    expect(shortFrame).toContain("mariadb:11.4");

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");
  });

  test("short wizard terminals hide optional chrome before shrinking select list or overflowing textarea", async () => {
    // 6-choice select at height 13: hides breadcrumbs and hint so all 6 choices stay visible
    const selectSetup = await makeSetup(80, 13);
    const selectDriver = await makeDriver(selectSetup);
    const selectAnswer = selectDriver.readRaw({
      prompt: { name: "php", type: "select", message: "PHP version" },
      mode: "normal",
      choices: ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"],
      step: {
        index: 2,
        total: 8,
        canGoBack: true,
        header: "Drupal CMS",
        summary: [{ label: "App name", value: "my-site" }],
      },
    });
    await waitForBuild(selectSetup);
    const selectFrame = selectSetup.captureCharFrame();
    expect(selectFrame).toContain("8.1");
    expect(selectFrame).toContain("8.6");
    expect(selectFrame).not.toContain("Shift+Tab back");
    selectSetup.mockInput.pressEnter();
    await flushInput(selectSetup);
    await expect(selectAnswer).resolves.toBe("1");

    // Textarea in a short 10-row wizard terminal fits within height and survives resize
    const taSetup = await makeSetup(60, 10);
    const taDriver = await makeDriver(taSetup);
    const taAnswer = taDriver.readRaw({
      prompt: { name: "notes", type: "textarea", message: "Notes" },
      mode: "normal",
      step: {
        index: 2,
        total: 3,
        canGoBack: true,
        header: "Template",
        summary: [{ label: "Name", value: "demo" }],
      },
    });
    await waitForBuild(taSetup);
    const rowsBefore = taSetup
      .captureCharFrame()
      .split("\n")
      .filter((line) => line.trim() !== "");
    expect(rowsBefore.length).toBeLessThanOrEqual(10);
    taSetup.resize(40, 14);
    await taSetup.renderOnce();
    await taSetup.mockInput.typeText("ok");
    await flushInput(taSetup);
    taSetup.mockInput.pressEnter({ meta: true });
    await flushInput(taSetup);
    await expect(taAnswer).resolves.toBe("ok");
  });

  test("multi-line prompt messages keep the first line as the border title and render body lines inside the panel", async () => {
    const testSetup = await makeSetup(80, 24);
    const driver = await makeDriver(testSetup);
    const answer = driver.readRaw({
      prompt: {
        name: "trust",
        type: "select",
        message: [
          "Trust @repro/post@1.0.0 as host code?",
          "This plugin will run as TRUSTED HOST CODE on every Lando command.",
          "Postinstall script: bun -e 'console.log(1)'",
        ].join("\n"),
      },
      mode: "normal",
      choices: [
        { value: "cancel", label: "Cancel" },
        { value: "once", label: "Install this version only" },
        { value: "trust", label: "Install and trust @repro/post for future updates" },
      ],
    });
    await waitForBuild(testSetup);

    const frame = testSetup.captureCharFrame();
    const [titleRow] = frame.split("\n");
    expect(titleRow).toContain("╭");
    expect(titleRow).toContain("Trust @repro/post@1.0.0 as host code?");
    expect(frame).toContain("TRUSTED HOST CODE");
    expect(frame).toContain("Postinstall script: bun -e 'console.log(1)'");
    expect(frame).toContain("Install this version only");

    testSetup.resize(52, 24);
    await testSetup.renderOnce();
    const narrowFrame = testSetup.captureCharFrame();
    expect(narrowFrame).toContain("Postinstall script:");
    expect(narrowFrame).toContain("Install this version only");

    testSetup.mockInput.pressArrow("down");
    await flushInput(testSetup);
    testSetup.mockInput.pressEnter();
    await flushInput(testSetup);
    await expect(answer).resolves.toBe("2");

    // Short narrow 40x12 terminal truncates overflowing body lines cleanly so choices remain visible
    const shortSetup = await makeSetup(40, 12);
    const shortDriver = await makeDriver(shortSetup);
    const shortAnswer = shortDriver.readRaw({
      prompt: {
        name: "trust",
        type: "select",
        message: [
          "Trust @repro/post@1.0.0 as host code?",
          "This plugin will run as TRUSTED HOST CODE on every Lando command until removed, starting with its postinstall script.",
          "Postinstall script: bun -e 'console.log(1234567890)'",
        ].join("\n"),
      },
      mode: "normal",
      choices: [
        { value: "cancel", label: "Cancel" },
        { value: "once", label: "Install this version only" },
        { value: "trust", label: "Install and trust" },
      ],
    });
    await waitForBuild(shortSetup);
    const shortFrame = shortSetup.captureCharFrame();
    expect(shortFrame).toContain("Cancel");
    expect(shortFrame).toContain("Install this version only");
    shortSetup.mockInput.pressArrow("down");
    await flushInput(shortSetup);
    shortSetup.mockInput.pressEnter();
    await flushInput(shortSetup);
    await expect(shortAnswer).resolves.toBe("2");
  });
});
