import { rankFuzzy } from "@lando/sdk/fuzzy";

import { choiceLabel, selectedChoiceIndex } from "./prompt-choice.ts";
import type { SelectOptionLike } from "./prompt-driver-types.ts";

export type SelectFilterState = {
  readonly catalog: SelectOptionLike[];
  readonly options: SelectOptionLike[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly catalogHighlight: number;
};

export const createSelectFilterState = (
  choices: readonly unknown[],
  defaultRaw: string | undefined,
  omittable = false,
): SelectFilterState => {
  const mapped = choices.map((choice, index) => ({
    name: choiceLabel(choice),
    description: "",
    value: String(index + 1),
  }));
  const catalog = omittable
    ? [{ name: "Skip (leave unset)", description: "", value: "" }, ...mapped]
    : mapped;
  const selectedIndex = selectedChoiceIndex(choices, defaultRaw, omittable);
  return { catalog, options: catalog, query: "", selectedIndex, catalogHighlight: selectedIndex };
};

export const filterSelectChoices = (state: SelectFilterState, query: string): SelectFilterState => ({
  ...state,
  query,
  options:
    query === ""
      ? state.catalog
      : rankFuzzy(query.normalize("NFC"), state.catalog, (option) => option.name.normalize("NFC")).map(
          (hit) => hit.item,
        ),
  selectedIndex: query === "" ? state.catalogHighlight : 0,
});

export const highlightSelectChoice = (state: SelectFilterState, index: number): SelectFilterState => ({
  ...state,
  selectedIndex: index,
  catalogHighlight: state.query === "" ? index : state.catalogHighlight,
});
