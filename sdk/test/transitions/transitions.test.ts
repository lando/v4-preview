import { describe, expect, test } from "bun:test";
import { defineTransitions, illegalTransitionMessage } from "@lando/sdk/transitions";

const journal = defineTransitions<"absent" | "open" | "closed">()({
  open: { from: ["absent"], to: "open", settledIn: ["open", "closed"] },
  touch: { from: ["open"] },
  close: { from: ["open"], to: "closed" },
});

describe("defineTransitions", () => {
  test("advances only along a declared edge, including an in-place rewrite", () => {
    expect(journal.step("open", "absent")).toEqual({ _tag: "Advance", from: "absent", to: "open" });
    expect(journal.step("touch", "open")).toEqual({ _tag: "Advance", from: "open", to: "open" });
    expect(journal.step("close", "absent")).toEqual({
      _tag: "Illegal",
      from: "absent",
      to: "closed",
      accepts: ["open"],
    });
  });

  test("treats a repeated operation as settled where its effect already holds", () => {
    expect(journal.step("open", "closed")).toEqual({ _tag: "Settled", from: "closed" });
    expect(journal.step("close", "closed")._tag).toBe("Illegal");
  });

  test("refuses an edge that lists a state in both from and settledIn, where Settled could never apply", () => {
    // Given an edge whose settled state is also one it may leave
    const overlapping = {
      open: { from: ["absent"], to: "open", settledIn: ["open"] },
      retire: { from: ["open", "absent"], to: "absent", settledIn: ["absent"] },
    } as const;
    // When the table is defined
    const define = () => defineTransitions<"absent" | "open">()(overlapping);
    // Then the definition fails, naming the edge and the overlapping state
    expect(define).toThrow(/retire.*absent/);
  });

  test("names the rejected edge and the accepted sources", () => {
    const verdict = journal.step("close", "absent");
    if (verdict._tag !== "Illegal") throw new Error("expected an illegal verdict");
    expect(illegalTransitionMessage("Journal j1", "close", verdict)).toBe(
      "Journal j1 cannot close while absent; close only moves open to closed.",
    );
    const rewrite = journal.step("touch", "closed");
    if (rewrite._tag !== "Illegal") throw new Error("expected an illegal verdict");
    expect(illegalTransitionMessage("Journal j1", "touch", rewrite)).toBe(
      "Journal j1 cannot touch while closed; touch only applies while open.",
    );
  });
});
