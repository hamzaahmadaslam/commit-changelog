import assert from "node:assert/strict";
import test from "node:test";
import { buildSection, insertSection } from "../src/changelog.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

const entry = (firstLine, outcome, section) => ({ commit: { firstLine }, outcome, section });

const ENTRIES = [
  entry("Fix the `--since` flag *again* <script>", "listed", "fixed"),
  entry("feat(export): add a --since option", "listed", "added"),
  entry("Refactor the date helpers", "internal", "internal"),
  entry("Tweak the cache", "review", "changed"),
  entry("Escape formula characters in CSV cells", "listed", "security"),
  entry("Add CSV export", "listed", "added"),
  entry("Drop support for Node 18", "listed", "removed"),
];

test("the section: Keep a Changelog order, first lines copied exactly, Internal only when asked", () => {
  const { text, entries } = buildSection(ENTRIES, { label: "1.3.0", date: "2026-10-01" });
  assert.equal(entries, 5);
  assert.equal(
    text,
    [
      "## [1.3.0] - 2026-10-01",
      "",
      "### Added",
      "",
      "- feat(export): add a --since option",
      "- Add CSV export",
      "",
      "### Removed",
      "",
      "- Drop support for Node 18",
      "",
      "### Fixed",
      "",
      "- Fix the `--since` flag *again* <script>",
      "",
      "### Security",
      "",
      "- Escape formula characters in CSV cells",
      "",
    ].join("\n"),
  );
  // Every listed line is a commit's first line, unchanged.
  for (const listed of ENTRIES.filter((e) => e.outcome === "listed")) assert.ok(text.includes(`\n- ${listed.commit.firstLine}\n`));

  const unreleased = buildSection(ENTRIES, { includeInternal: true });
  assert.equal(unreleased.entries, 6);
  assert.ok(unreleased.text.startsWith("## [Unreleased]\n\n### Added\n"));
  assert.ok(unreleased.text.endsWith("### Internal\n\n- Refactor the date helpers\n"));
  assert.ok(!unreleased.text.includes("Tweak the cache"), "commits in review are never listed");

  assert.deepEqual(buildSection([entry("Tweak the cache", "review", "changed")], { label: "1.3.0", date: "2026-10-01" }), {
    text: null,
    entries: 0,
  });
});

test("the section of a very long history lists every commit without overflowing the stack", () => {
  const many = Array.from({ length: 200_000 }, (_, i) => entry(`fix: change ${i + 1}`, "listed", "fixed"));
  const { text, entries } = buildSection(many, { label: "1.3.0", date: "2026-10-01" });
  assert.equal(entries, 200_000);
  assert.ok(text.startsWith("## [1.3.0] - 2026-10-01\n\n### Fixed\n\n- fix: change 1\n- fix: change 2\n"));
  assert.ok(text.endsWith("\n- fix: change 200000\n"));
});

const SECTION = "## [1.3.0] - 2026-10-01\n\n### Fixed\n\n- Stop dropping the last row\n";
const KEEP_A_CHANGELOG = [
  "# Changelog",
  "",
  "All notable changes to this project will be documented in this file.",
  "",
  "## [Unreleased]",
  "",
  "### Added",
  "",
  "- Something written by hand",
  "",
  "## [1.2.0] - 2026-06-01",
  "",
  "### Added",
  "",
  "- The export command",
  "",
  "[unreleased]: https://example.com/compare/v1.2.0...HEAD",
  "",
].join("\n");

test("insertSection: a version goes below a top Unreleased section and above the newest release", () => {
  const next = insertSection(KEEP_A_CHANGELOG, SECTION, "1.3.0");
  assert.equal(
    next,
    KEEP_A_CHANGELOG.replace("## [1.2.0] - 2026-06-01", `${SECTION}\n## [1.2.0] - 2026-06-01`),
  );
  // Unreleased goes to the top of the releases; without an Unreleased section a version does too.
  const withoutUnreleased = KEEP_A_CHANGELOG.replace(/## \[Unreleased\][\s\S]*?(?=## \[1\.2\.0\])/, "");
  assert.equal(
    insertSection(withoutUnreleased, SECTION, "1.3.0"),
    withoutUnreleased.replace("## [1.2.0]", `${SECTION}\n## [1.2.0]`),
  );
  const unreleased = "## [Unreleased]\n\n### Fixed\n\n- Stop dropping the last row\n";
  assert.equal(insertSection(withoutUnreleased, unreleased, "Unreleased"), withoutUnreleased.replace("## [1.2.0]", `${unreleased}\n## [1.2.0]`));
  // A missing blank line before the first release is added, and nothing else changes.
  assert.equal(insertSection("# Changelog\n## 1.2.0\n- x\n", SECTION, "1.3.0"), `# Changelog\n\n${SECTION}\n## 1.2.0\n- x\n`);
});

test("insertSection: no release heading means the end of the file; CRLF, a byte order mark and code blocks are respected", () => {
  assert.equal(insertSection("# Changelog\n\nNotes by hand.", SECTION, "1.3.0"), `# Changelog\n\nNotes by hand.\n\n${SECTION}`);
  assert.equal(insertSection("", SECTION, "1.3.0"), SECTION);
  // A "## " heading that names no release, and one inside a code block, are passed over.
  const notes = "# Changelog\n\n## How to read this file\n\n```md\n## [1.3.0] - an example inside a code block\n```\n\n## [1.2.0] - 2026-06-01\n";
  assert.equal(insertSection(notes, SECTION, "1.3.0"), notes.replace("## [1.2.0]", `${SECTION}\n## [1.2.0]`));

  const bom = String.fromCharCode(0xfeff);
  const crlf = `${bom}# Changelog\r\n\r\n## [1.2.0] - 2026-06-01\r\n\r\n- The export command\r\n`;
  const next = insertSection(crlf, SECTION, "1.3.0");
  assert.equal(next, crlf.replace("## [1.2.0]", `${SECTION.replace(/\n/g, "\r\n")}\r\n## [1.2.0]`));
  assert.ok(next.startsWith(`${bom}# Changelog\r\n`));
  assert.ok(!/[^\r]\n/.test(next), "every line break is CRLF");
});

test("insertSection refuses a label the file already has, in any spelling of the version", () => {
  for (const heading of ["## [1.3.0] - 2026-01-01", "## [v1.3.0]", "## 1.3.0 (2026-01-01)", "## v1.3.0"]) {
    assert.throws(() => insertSection(`# Changelog\n\n${heading}\n\n- x\n`, SECTION, "1.3.0"), {
      name: "UserError",
      message: "The changelog already has a section for 1.3.0. Nothing was written.",
    });
  }
  assert.throws(() => insertSection(KEEP_A_CHANGELOG, "## [Unreleased]\n", "Unreleased"), /already has a section for Unreleased/);
});
