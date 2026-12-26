import type { UiDocument, UiRow, UiSection } from "@lando/sdk/ui";

export const docSections = (doc: UiDocument): ReadonlyArray<UiSection> => doc.sections ?? [];

export const findSection = (doc: UiDocument, title: string): UiSection | undefined =>
  docSections(doc).find((section) => section.title === title);

export const sectionRows = (section: UiSection | undefined): ReadonlyArray<UiRow> =>
  section === undefined ? [] : section.blocks.flatMap((block) => (block._tag === "rows" ? block.rows : []));

export const allSectionRows = (doc: UiDocument): ReadonlyArray<UiRow> =>
  docSections(doc).flatMap((section) => sectionRows(section));

export const sectionNotes = (section: UiSection | undefined): ReadonlyArray<string> =>
  section === undefined
    ? []
    : section.blocks.flatMap((block) =>
        block._tag === "list" ? block.items.map((item) => (typeof item === "string" ? item : item.text)) : [],
      );
