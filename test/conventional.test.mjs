import assert from "node:assert/strict";
import test from "node:test";
import { parsePrefix, PREFIX_SECTIONS, sectionFromPrefix } from "../src/conventional.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

test("a known conventional-commit type places the commit without Jev; other first lines are asked", () => {
  const cases = [
    ["feat: add a --since option", "", "added"],
    ["feat(api)!: remove the v1 endpoints", "", "added"],
    ["fix(parser): handle empty files", "", "fixed"],
    ["Fix: crash when the folder is missing", "", "fixed"],
    ["perf: cache parsed files", "", "changed"],
    ["docs: fix a typo in the README", "", "internal"],
    ["style: format with prettier", "", "internal"],
    ["test: cover the parser", "", "internal"],
    ["build(deps): bump esbuild", "", "internal"],
    ["ci: run on Node 22", "", "internal"],
    ["chore(release): 1.2.0", "", "internal"],
    // A breaking change always affects users, so an internal type goes to changed.
    ["refactor!: rename the config keys", "", "changed"],
    ["chore: drop the old loader", "Users must switch.\n\nBREAKING CHANGE: the old loader is gone", "changed"],
    ["refactor: split the parser", "BREAKING-CHANGE: parse() is async now", "changed"],
    ["refactor: split the parser", "Not breaking change: none", "internal"],
    // Not a known type, or not a prefix at all: Jev is asked.
    ["revert: feat: add a --since option", "", null],
    ["security: escape user names", "", null],
    ['Revert "feat: add a --since option"', "", null],
    ["feat:missing space after the colon", "", null],
    ["feat (api): space before the scope", "", null],
    ["Merge branch 'main' into topic", "", null],
    ["Add a --since option", "", null],
    ["2.0: the next release", "", null],
  ];
  for (const [firstLine, body, expected] of cases) {
    assert.equal(sectionFromPrefix(firstLine, body)?.section ?? null, expected, firstLine);
  }
  assert.deepEqual(sectionFromPrefix("feat(api)!: remove the v1 endpoints"), {
    type: "feat",
    scope: "api",
    breaking: true,
    section: "added",
  });
  assert.deepEqual(parsePrefix("CHORE(Release): 1.2.0"), { type: "chore", scope: "Release", breaking: false });
  assert.deepEqual(Object.keys(PREFIX_SECTIONS), ["feat", "fix", "perf", "docs", "style", "refactor", "test", "build", "ci", "chore"]);
});
