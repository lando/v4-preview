import { describe, expect, test } from "bun:test";
import { RecipeMissingAnswerError } from "@lando/sdk/errors";
import { RecipePrompt } from "@lando/sdk/schema";
import { Schema } from "effect";

import {
  PromptCancelledError,
  type PromptDriver,
  type PromptDriverRequest,
  PromptGoBackError,
} from "../../../src/recipes/prompts/driver.ts";
import { collectPrompts, createBufferedPromptIO } from "../../../src/recipes/prompts/index.ts";

const prompt = (input: unknown): typeof RecipePrompt.Type => Schema.decodeUnknownSync(RecipePrompt)(input);

interface FakeDriverScript {
  readonly answers: ReadonlyArray<string | Error>;
}

interface FakeDriver extends PromptDriver {
  readonly requests: ReadonlyArray<PromptDriverRequest>;
}

const createFakeDriver = (script: FakeDriverScript): FakeDriver => {
  const requests: PromptDriverRequest[] = [];
  let cursor = 0;
  return {
    requests,
    readRaw: async (request: PromptDriverRequest): Promise<string> => {
      requests.push(request);
      if (cursor >= script.answers.length) {
        throw new Error(`FakeDriver ran out of scripted answers after ${String(cursor)} reads.`);
      }
      const next = script.answers[cursor];
      cursor += 1;
      if (next instanceof Error) throw next;
      return next as string;
    },
  };
};

describe("collectPrompts — choice preselection on the driver request", () => {
  const flavors = [
    { value: "vanilla", label: "Vanilla" },
    { value: "chocolate", label: "Chocolate" },
    { value: "strawberry", label: "Strawberry" },
  ];
  // Value 1 sits at index 1, so a literal-value match differs from the 1-based index.
  const ports = [
    { value: 3, label: "c" },
    { value: 1, label: "a" },
    { value: 2, label: "b" },
  ];

  test.each([
    { type: "select", choices: flavors, default: "Chocolate", selected: [1] },
    { type: "select", choices: flavors, default: "strawberry", selected: [2] },
    { type: "select", choices: flavors, default: "2", selected: [1] },
    { type: "select", choices: ports, default: 1, selected: [1] },
    { type: "select", choices: flavors, default: "mint", selected: [] },
    { type: "multiselect", choices: flavors, default: "vanilla,Strawberry", selected: [0, 2] },
    { type: "multiselect", choices: flavors, default: "1,3", selected: [0, 2] },
  ])("a $type default $default selects $selected the way a typed answer resolves", async (row) => {
    const driver = createFakeDriver({ answers: [""] });

    await collectPrompts({
      prompts: [
        prompt({ name: "pick", type: row.type, message: "Pick", choices: row.choices, default: row.default }),
      ],
      io: createBufferedPromptIO({ inputs: [], isTTY: true }),
      interactiveDriver: driver,
    }).catch(() => undefined);

    expect(driver.requests[0]?.selected).toEqual(row.selected);
  });

  test("a select without a default selects nothing, and a text prompt carries no selection", async () => {
    const driver = createFakeDriver({ answers: ["2", "typed"] });

    await collectPrompts({
      prompts: [
        prompt({ name: "pick", type: "select", message: "Pick", choices: flavors }),
        prompt({ name: "name", type: "text", message: "Name", default: "Chocolate" }),
      ],
      io: createBufferedPromptIO({ inputs: [], isTTY: true }),
      interactiveDriver: driver,
    });

    expect(driver.requests[0]?.selected).toEqual([]);
    expect(driver.requests[1]?.selected).toBeUndefined();
  });
});

describe("collectPrompts — interactiveDriver delegation (S1)", () => {
  test("uses the driver and bypasses io.readLine when io is a TTY", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["my-app"] });
    const answers = await collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name" })],
      io,
      interactiveDriver: driver,
    });
    expect(answers.name).toBe("my-app");
    expect(driver.requests).toHaveLength(1);
    expect(driver.requests[0]?.prompt.name).toBe("name");
    // The line-based reader must not have been consulted.
    expect(io.stdout()).toBe("");
  });

  test("forwards named chrome help and footer onto the driver request", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["my-app"] });
    const footer = [{ id: "slug", render: (raw: string) => `slug:${raw}` }];
    await collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name" })],
      io,
      interactiveDriver: driver,
      chrome: { name: { help: "HELP_TOKEN_site-id", footer } },
    });
    expect(driver.requests[0]?.help).toBe("HELP_TOKEN_site-id");
    expect(driver.requests[0]?.footer).toBe(footer);
  });

  test("select prompt receives a 1-based index from the driver", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["2"] });
    const answers = await collectPrompts({
      prompts: [
        prompt({
          name: "size",
          type: "select",
          message: "Pick",
          choices: ["small", "medium", "large"],
        }),
      ],
      io,
      interactiveDriver: driver,
    });
    expect(answers.size).toBe("medium");
    expect(driver.requests[0]?.choices).toHaveLength(3);
  });

  test("multiselect maps comma-separated 1-based indices from the driver to selected values", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["1,3"] });
    const answers = await collectPrompts({
      prompts: [
        prompt({
          name: "addons",
          type: "multiselect",
          message: "Pick addons",
          choices: ["redis", "search", "queue"],
        }),
      ],
      io,
      interactiveDriver: driver,
    });
    expect(answers.addons).toEqual(["redis", "queue"]);
    expect(driver.requests).toHaveLength(1);
  });

  test("multiselect maps an empty driver answer to an empty array when bounds allow", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: [""] });
    const answers = await collectPrompts({
      prompts: [
        prompt({
          name: "addons",
          type: "multiselect",
          message: "Pick addons",
          choices: ["redis", "search"],
        }),
      ],
      io,
      interactiveDriver: driver,
    });
    expect(answers.addons).toEqual([]);
    expect(driver.requests).toHaveLength(1);
  });
});

describe("collectPrompts — inline validation re-prompt (S2)", () => {
  test("re-invokes the driver with the validation issue and returns the coerced value", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["abc", "5"] });
    const answers = await collectPrompts({
      prompts: [prompt({ name: "port", type: "number", message: "Port" })],
      io,
      interactiveDriver: driver,
    });
    expect(answers.port).toBe(5);
    expect(driver.requests).toHaveLength(2);
    expect(driver.requests[0]?.issue).toBeUndefined();
    expect(driver.requests[1]?.issue).toContain("not a number");
  });
});

describe("collectPrompts — driver bypass preserves deterministic behavior (S3)", () => {
  test("non-TTY io ignores the driver and uses the line-based reader", async () => {
    const io = createBufferedPromptIO({ inputs: ["typed-app"], isTTY: false });
    const driver = createFakeDriver({ answers: ["driver-app"] });
    const answers = await collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name" })],
      io,
      interactiveDriver: driver,
    });
    expect(answers.name).toBe("typed-app");
    expect(driver.requests).toHaveLength(0);
    expect(io.stdout()).toContain("App name");
  });

  test("nonInteractive ignores the driver and raises the tagged missing-answer error", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["driver-app"] });
    const promise = collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name" })],
      io,
      interactiveDriver: driver,
      nonInteractive: true,
    });
    await expect(promise).rejects.toBeInstanceOf(RecipeMissingAnswerError);
    expect(driver.requests).toHaveLength(0);
  });

  test("--yes ignores the driver and uses the recipe default", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const driver = createFakeDriver({ answers: ["driver-app"] });
    const answers = await collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name", default: "default-app" })],
      io,
      interactiveDriver: driver,
      yes: true,
    });
    expect(answers.name).toBe("default-app");
    expect(driver.requests).toHaveLength(0);
  });
});

describe("collectPrompts — cancellation propagates (S4)", () => {
  test("PromptCancelledError from the driver propagates and is not swallowed to a fallback", async () => {
    const io = createBufferedPromptIO({ inputs: ["should-not-be-read"], isTTY: true });
    const driver = createFakeDriver({ answers: [new PromptCancelledError()] });
    const promise = collectPrompts({
      prompts: [prompt({ name: "name", type: "text", message: "App name" })],
      io,
      interactiveDriver: driver,
    });
    await expect(promise).rejects.toBeInstanceOf(PromptCancelledError);
  });
});

describe("collectPrompts — wizard session, breadcrumbs, omission, and Back (S5)", () => {
  test("opens one session across a multi-prompt batch, records breadcrumbs, and supports Back with PHP/Composer recomputation", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const requests: PromptDriverRequest[] = [];
    let opens = 0;
    let closes = 0;
    // Script:
    // 1. name -> "my-site"
    // 2. php -> "8.4"
    // 3. composer -> "2.7.7"
    // 4. testing -> Back (to composer)
    // 5. composer -> Back (to php)
    // 6. php -> "8.5" (now composer 2.7.7 is incompatible and filtered out!)
    // 7. composer -> "2"
    // 8. testing -> "y"
    const script: ReadonlyArray<string | Error> = [
      "my-site",
      "8.4",
      "2.7.7",
      new PromptGoBackError(),
      new PromptGoBackError(),
      "8.5",
      "2",
      "y",
    ];
    let cursor = 0;
    const readRaw = async (request: PromptDriverRequest): Promise<string> => {
      requests.push(request);
      const next = script[cursor++];
      if (next === undefined) throw new Error("Ran out of scripted answers");
      if (next instanceof Error) throw next;
      return next;
    };
    const driver: PromptDriver = {
      supportsOmission: true,
      readRaw,
      openSession: async () => {
        opens += 1;
        return {
          readRaw,
          close: async () => {
            closes += 1;
          },
        };
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({ name: "name", type: "text", message: "App name" }),
        prompt({ name: "php", type: "select", message: "PHP version", choices: ["8.4", "8.5"] }),
        prompt({
          name: "composer",
          type: "select",
          message: "Composer version",
          choices: ["2", "2.7.7"],
          constraints: [
            {
              when: '{{ semver.satisfies(join([options.php, "0"], "."), ">=8.5.0") }}',
              exclude: ["2.7.7"],
              message:
                'Composer "2.7.7" cannot run on PHP {{ options.php }}. Set composer: "2" (2.10.2) or a newer exact pin.',
            },
          ],
        }),
        prompt({
          name: "testing",
          type: "confirm",
          message: "Add PHPUnit and browser testing?",
          default: false,
        }),
      ],
      header: "Drupal CMS",
      io,
      interactiveDriver: driver,
    });

    expect(answers).toEqual({ name: "my-site", php: "8.5", composer: "2", testing: true });
    expect({ opens, closes }).toEqual({ opens: 1, closes: 1 });
    // Step 1 cannot go back; step 2+ can
    expect(requests[0]?.step).toEqual({
      index: 1,
      total: 4,
      canGoBack: false,
      header: "Drupal CMS",
      summary: [],
    });
    // On step 4 (before going back), breadcrumbs hold the three prior answers
    expect(requests[3]?.step).toEqual({
      index: 4,
      total: 4,
      canGoBack: true,
      header: "Drupal CMS",
      summary: [
        { label: "App name", value: "my-site" },
        { label: "PHP version", value: "8.4" },
        { label: "Composer version", value: "2.7.7" },
      ],
    });
    // Stepping back to php pre-populates previous answer "8.4" via initialRaw (not defaultRaw)
    expect(requests[5]?.prompt.name).toBe("php");
    expect(requests[5]?.initialRaw).toBe("8.4");
    expect(requests[5]?.defaultRaw).toBeUndefined();
    expect(requests[5]?.selected).toEqual([0]);
    // After switching PHP to 8.5, composer choices drop 2.7.7 and drop stale seed "2.7.7"
    expect(requests[6]?.prompt.name).toBe("composer");
    expect(requests[6]?.choices).toEqual(["2"]);
    expect(requests[6]?.initialRaw).toBeUndefined();
    expect(requests[6]?.defaultRaw).toBeUndefined();
    // Final step sees updated breadcrumbs
    expect(requests[7]?.step?.summary).toEqual([
      { label: "App name", value: "my-site" },
      { label: "PHP version", value: "8.5" },
      { label: "Composer version", value: "2" },
    ]);
  });

  test("strips excluded multiselect choices from the previous seed after Shift+Tab changes an earlier answer", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const requests: PromptDriverRequest[] = [];
    const script: ReadonlyArray<string | Error> = [
      "strict",
      "legacy,modern",
      new PromptGoBackError(),
      new PromptGoBackError(),
      "modern-only",
      "modern",
      "y",
    ];
    let cursor = 0;
    const driver: PromptDriver = {
      supportsOmission: true,
      readRaw: async (request) => {
        requests.push(request);
        const next = script[cursor++];
        if (next === undefined) throw new Error("Ran out of scripted answers");
        if (next instanceof Error) throw next;
        return next;
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({
          name: "mode",
          type: "select",
          message: "Mode",
          choices: ["strict", "modern-only"],
        }),
        prompt({
          name: "addons",
          type: "multiselect",
          message: "Addons",
          choices: ["legacy", "modern", "extra"],
          constraints: [
            {
              when: '{{ eq(options.mode, "modern-only") }}',
              exclude: ["legacy"],
              message: "legacy addon is unavailable in modern-only mode.",
            },
          ],
        }),
        prompt({ name: "confirm", type: "confirm", message: "Proceed?", default: true }),
      ],
      io,
      interactiveDriver: driver,
    });

    expect(answers).toEqual({ mode: "modern-only", addons: ["modern"], confirm: true });
    const revisitedAddons = requests.filter((req) => req.prompt.name === "addons").at(-1);
    expect(revisitedAddons?.choices).toEqual(["modern", "extra"]);
    expect(revisitedAddons?.initialRaw).toBe("modern");
  });

  test("revisiting a prompt allows unchecking every multiselect item and clearing a required text prompt", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const requests: PromptDriverRequest[] = [];
    // 1. name -> "alpha"
    // 2. addons -> "1,2" (["redis", "search"])
    // 3. confirm -> Back to addons
    // 4. addons -> "" (user unchecked all items -> must yield [], not resubmit "1,2")
    // 5. confirm -> Back to addons -> Back to name
    // 6. name -> "" (cleared required field -> must re-prompt with "Value is required.")
    // 7. name -> "beta"
    // 8. addons -> "" ([])
    // 9. confirm -> "n"
    const script: ReadonlyArray<string | Error> = [
      "alpha",
      "1,2",
      new PromptGoBackError(),
      "",
      new PromptGoBackError(),
      new PromptGoBackError(),
      "",
      "beta",
      "",
      "n",
    ];
    let cursor = 0;
    const driver: PromptDriver = {
      readRaw: async (request) => {
        requests.push(request);
        const next = script[cursor++];
        if (next === undefined) throw new Error("Ran out of scripted answers");
        if (next instanceof Error) throw next;
        return next;
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({ name: "name", type: "text", message: "App name" }),
        prompt({
          name: "addons",
          type: "multiselect",
          message: "Addons",
          choices: ["redis", "search"],
        }),
        prompt({ name: "cron", type: "confirm", message: "Cron?", default: false }),
      ],
      io,
      interactiveDriver: driver,
    });

    expect(answers).toEqual({ name: "beta", addons: [], cron: false });
    // After clearing required text on revisit, runtime re-prompts with validation issue instead of resubmitting "alpha"
    expect(requests[6]?.prompt.name).toBe("name");
    expect(requests[7]?.prompt.name).toBe("name");
    expect(requests[7]?.issue).toBe("Value is required.");
  });

  test("revisiting an editor prompt pre-seeds the editor with the previously edited content", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const editorSeeds: string[] = [];
    let confirmCalls = 0;
    const answers = await collectPrompts({
      prompts: [
        prompt({ name: "notes", type: "editor", message: "Notes" }),
        prompt({ name: "cron", type: "confirm", message: "Cron?", default: false }),
      ],
      io,
      interactiveDriver: {
        readRaw: async () => {
          confirmCalls += 1;
          if (confirmCalls === 1) throw new PromptGoBackError();
          return "y";
        },
      },
      editorRunner: async ({ content }) => {
        editorSeeds.push(content);
        return { kind: "edited", content: editorSeeds.length === 1 ? "first draft" : `${content} + edit` };
      },
    });

    expect(editorSeeds).toEqual(["", "first draft"]);
    expect(answers).toEqual({ notes: "first draft + edit", cron: true });
  });

  test("an unexpected mid-batch driver error latches line input for the remainder of the batch", async () => {
    const io = createBufferedPromptIO({ inputs: ["line-one", "line-two"], isTTY: true });
    let opens = 0;
    let driverReads = 0;
    const driver: PromptDriver = {
      readRaw: async () => {
        driverReads += 1;
        throw new Error("unexpected driver failure");
      },
      openSession: async () => {
        opens += 1;
        return {
          readRaw: async () => {
            driverReads += 1;
            throw new Error("unexpected driver failure");
          },
          close: async () => {},
        };
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({ name: "first", type: "text", message: "First" }),
        prompt({ name: "second", type: "text", message: "Second" }),
      ],
      io,
      interactiveDriver: driver,
    });

    expect(answers).toEqual({ first: "line-one", second: "line-two" });
    expect({ opens, driverReads }).toEqual({ opens: 1, driverReads: 1 });
  });

  test("contextualConfirm consults driver.declines with mode='confirm' so inline-capable drivers still participate", async () => {
    const io = createBufferedPromptIO({ inputs: ["n"], isTTY: true });
    const declinedCalls: Array<{ readonly type: string; readonly mode: string | undefined }> = [];
    const inlineDriverCalls: Array<{ readonly name: string; readonly mode: string }> = [];

    // Driver that declines contextual confirm (like OpenTUI main-screen) falls back to line input
    const declinedResult = await collectPrompts({
      prompts: [prompt({ name: "confirm", type: "confirm", message: "Proceed?", default: false })],
      io,
      contextualConfirm: true,
      interactiveDriver: {
        declines: (type, mode) => {
          declinedCalls.push({ type, mode });
          return mode === "confirm";
        },
        readRaw: async () => {
          throw new Error("should not be called");
        },
      },
    });
    expect(declinedResult).toEqual({ confirm: false });
    expect(declinedCalls).toEqual([{ type: "confirm", mode: "confirm" }]);

    // Driver that supports inline contextual confirm receives mode='confirm'
    const acceptedResult = await collectPrompts({
      prompts: [prompt({ name: "confirm", type: "confirm", message: "Proceed?", default: false })],
      io: createBufferedPromptIO({ inputs: [], isTTY: true }),
      contextualConfirm: true,
      interactiveDriver: {
        declines: () => false,
        readRaw: async (request) => {
          inlineDriverCalls.push({ name: request.prompt.name, mode: request.mode });
          return "y";
        },
      },
    });
    expect(acceptedResult).toEqual({ confirm: true });
    expect(inlineDriverCalls).toEqual([{ name: "confirm", mode: "confirm" }]);
  });

  test("omittable select and confirm stay on a driver that advertises supportsOmission", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const requests: PromptDriverRequest[] = [];
    const driver: PromptDriver = {
      supportsOmission: true,
      readRaw: async (request) => {
        requests.push(request);
        return "";
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({
          name: "tier",
          type: "select",
          message: "Tier",
          choices: ["free", "pro"],
          validate: { optional: true },
        }),
        prompt({
          name: "cron",
          type: "confirm",
          message: "Enable cron?",
          validate: { optional: true },
        }),
      ],
      io,
      interactiveDriver: driver,
    });

    expect(answers).toEqual({});
    expect(requests.map((r) => ({ name: r.prompt.name, omittable: r.omittable }))).toEqual([
      { name: "tier", omittable: true },
      { name: "cron", omittable: true },
    ]);
    expect(requests[1]?.step?.summary).toEqual([{ label: "Tier", value: "Skipped" }]);
    expect(io.stdout()).toBe("");
  });

  test("closes an open driver session before launching an external editor prompt", async () => {
    const io = createBufferedPromptIO({ inputs: [], isTTY: true });
    const timeline: string[] = [];
    const driver: PromptDriver = {
      readRaw: async () => "my-site",
      openSession: async () => {
        timeline.push("session:open");
        return {
          readRaw: async (request) => {
            timeline.push(`prompt:${request.prompt.name}`);
            return request.prompt.name === "name" ? "my-site" : "y";
          },
          close: async () => {
            timeline.push("session:close");
          },
        };
      },
    };

    const answers = await collectPrompts({
      prompts: [
        prompt({ name: "name", type: "text", message: "App name" }),
        prompt({ name: "notes", type: "editor", message: "Notes" }),
        prompt({ name: "cron", type: "confirm", message: "Cron?", default: false }),
      ],
      io,
      interactiveDriver: driver,
      editorRunner: async () => {
        timeline.push("editor:run");
        return { kind: "edited", content: "hello" };
      },
    });

    expect(answers).toEqual({ name: "my-site", notes: "hello", cron: true });
    expect(timeline).toEqual([
      "session:open",
      "prompt:name",
      "session:close",
      "editor:run",
      "session:open",
      "prompt:cron",
      "session:close",
    ]);
  });
});
