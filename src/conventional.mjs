// Reads a conventional-commit prefix ("feat: ...", "fix(parser)!: ...") from a commit's first line. A commit whose
// type is in PREFIX_SECTIONS is placed by that type, in code, and is never sent to Jev.

/** The section each conventional-commit type goes to. Other types (revert, or a team's own) are asked like any commit. */
export const PREFIX_SECTIONS = {
  feat: "added",
  fix: "fixed",
  perf: "changed",
  docs: "internal",
  style: "internal",
  refactor: "internal",
  test: "internal",
  build: "internal",
  ci: "internal",
  chore: "internal",
};

// type, optional (scope), optional !, then a colon, a space and the description.
const PREFIX = /^([A-Za-z]+)(?:\(([^()\r\n]*)\))?(!)?: \S/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE: /m;

/** The prefix of a first line as { type, scope, breaking }, or null when it has none. Types are not case sensitive. */
export function parsePrefix(firstLine) {
  const match = PREFIX.exec(firstLine);
  if (!match) return null;
  return { type: match[1].toLowerCase(), scope: match[2] ?? null, breaking: Boolean(match[3]) };
}

/**
 * The section a commit's prefix decides, as { type, scope, breaking, section }, or null when Jev should be asked.
 * A breaking change (a ! after the type, or a BREAKING CHANGE footer) always affects users, so a breaking commit
 * of an internal type such as refactor goes to changed.
 */
export function sectionFromPrefix(firstLine, body = "") {
  const prefix = parsePrefix(firstLine);
  if (!prefix || !Object.hasOwn(PREFIX_SECTIONS, prefix.type)) return null;
  const breaking = prefix.breaking || BREAKING_FOOTER.test(body);
  const section = breaking && PREFIX_SECTIONS[prefix.type] === "internal" ? "changed" : PREFIX_SECTIONS[prefix.type];
  return { ...prefix, breaking, section };
}
