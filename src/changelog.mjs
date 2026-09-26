// Assembles a Keep a Changelog 1.1.0 section from the placed commits and adds it to a changelog file. Every entry
// is a commit's own first line, copied as it is. Adding the section to a file changes nothing else in the file.
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SECTIONS } from "./classify.mjs";
import { UserError } from "./errors.mjs";

export const UNRELEASED = "Unreleased";

export const SECTION_TITLES = {
  added: "Added",
  changed: "Changed",
  deprecated: "Deprecated",
  removed: "Removed",
  fixed: "Fixed",
  security: "Security",
  internal: "Internal",
};

/** The first lines of a new changelog file, when --write names a file that does not exist yet. */
export const NEW_FILE_HEADER =
  "# Changelog\n\nAll notable changes to this project are documented in this file. The format is based on " +
  "[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).\n\n";

export const isUnreleased = (label) => label.toLowerCase() === UNRELEASED.toLowerCase();

/** The section heading: "## [1.3.0] - 2026-10-01", or "## [Unreleased]" without a date. */
export function heading(label, date) {
  return isUnreleased(label) ? `## [${UNRELEASED}]` : `## [${label}] - ${date}`;
}

/**
 * The section as Markdown, or null when no commit is listed. Listed commits go under their section in Keep a
 * Changelog order, in history order within a section; internal commits go under Internal only with
 * `includeInternal`. Returns { text, entries }.
 */
export function buildSection(entries, { label = UNRELEASED, date, includeInternal = false } = {}) {
  const groups = Object.fromEntries(SECTIONS.map((section) => [section, []]));
  for (const entry of entries) {
    if (entry.outcome === "listed" || (entry.outcome === "internal" && includeInternal)) {
      groups[entry.section].push(entry.commit.firstLine);
    }
  }
  const lines = [heading(label, date)];
  let count = 0;
  for (const section of SECTIONS) {
    if (!groups[section].length) continue;
    lines.push("", `### ${SECTION_TITLES[section]}`, "");
    // One push per entry: spreading a long history into push() overflows the call stack.
    for (const line of groups[section]) lines.push(`- ${line}`);
    count += groups[section].length;
  }
  return { text: count ? `${lines.join("\n")}\n` : null, entries: count };
}

/**
 * What a "## ..." heading names, for comparing: { key, release }. The key drops brackets, a leading v before a digit
 * and anything after the name. A release heading is bracketed, starts with a digit, or is Unreleased.
 */
function readHeading(text) {
  const bracketed = /^\[([^\]]*)\]/.exec(text);
  const name = bracketed ? bracketed[1] : (text.split(/\s/)[0] ?? "");
  const key = name.trim().replace(/^v(?=\d)/i, "").toLowerCase();
  return { key, release: Boolean(bracketed) || /^\d/.test(key) || key === UNRELEASED.toLowerCase() };
}

const BOM = String.fromCharCode(0xfeff);
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LEVEL_TWO = /^ {0,3}##[ \t]+(.*?)[ \t#]*$/;

/** The release headings of a changelog, outside fenced code blocks, as { index, key } with the offset of each line. */
function releaseHeadings(body) {
  const headings = [];
  let fence = null;
  // In multiline mode `.` stops before \r as well as \n, so CRLF files give an extra empty line that matches nothing.
  for (const match of body.matchAll(/^.*$/gm)) {
    const line = match[0];
    const opener = FENCE.exec(line);
    if (fence) {
      if (opener && opener[1][0] === fence[0] && opener[1].length >= fence.length && !opener[2].trim()) fence = null;
      continue;
    }
    if (opener) {
      fence = opener[1];
      continue;
    }
    const found = LEVEL_TWO.exec(line);
    if (!found) continue;
    const { key, release } = readHeading(found[1]);
    if (release) headings.push({ index: match.index, key });
  }
  return headings;
}

/**
 * Adds `section` to the changelog `text` and returns the new text. The section goes above the first release
 * heading, so the newest release comes first; a version goes below an [Unreleased] section that sits at the top.
 * Without a release heading it goes at the end. Line endings and a byte order mark are kept. Throws a UserError when
 * the file already has a section with the same label, and changes nothing.
 */
export function insertSection(text, section, label) {
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = text.slice(bom.length);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const { key } = readHeading(`[${label}]`);
  const headings = releaseHeadings(body);

  if (headings.some((h) => h.key === key)) {
    const hint = isUnreleased(label) ? " Pass --version-label to add a release section, or edit that section by hand." : "";
    throw new UserError(`The changelog already has a section for ${label}. Nothing was written.${hint}`);
  }
  const unreleasedFirst = headings[0]?.key === UNRELEASED.toLowerCase();
  const at = unreleasedFirst && !isUnreleased(label) ? headings[1]?.index : headings[0]?.index;
  const block = section.replace(/\n/g, eol);

  if (at === undefined) {
    // No release heading after the insertion point: add the section at the end, after a blank line.
    let before = body;
    if (before && !before.endsWith(eol)) before += eol;
    if (before && !before.endsWith(eol + eol)) before += eol;
    return bom + before + block;
  }
  // A heading starts a line, so `before` is empty or ends with a line break; add one more unless a blank line is there.
  const before = body.slice(0, at);
  const gap = before.trim() && !before.endsWith(eol + eol) ? eol : "";
  return bom + before + gap + block + eol + body.slice(at);
}

/** The text of the changelog at `file`, or null when there is no such file. */
function readChangelog(file) {
  try {
    if (statSync(file, { throwIfNoEntry: false })?.isDirectory()) throw new Error("it is a folder");
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new UserError(`Cannot read ${file}: ${error.message}`);
  }
}

/**
 * Throws the UserError --write would end with, before anything is sent: an unreadable file, a missing folder for a
 * new file, or the label already there.
 */
export function checkChangelog(file, label) {
  const existing = readChangelog(file);
  if (existing !== null) {
    insertSection(existing, "", label);
    return;
  }
  const folder = path.dirname(file);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UserError(`Cannot write ${file}: the folder ${folder} does not exist.`);
  }
}

/**
 * Adds the section to the changelog at `file`, or creates the file with a short header when it does not exist.
 * Returns { created }. Reading or writing errors become a UserError.
 */
export function writeChangelog(file, section, label) {
  const existing = readChangelog(file);
  const next = existing === null ? NEW_FILE_HEADER + section : insertSection(existing, section, label);
  try {
    writeFileSync(file, next);
  } catch (error) {
    throw new UserError(`Cannot write ${file}: ${error.message}`);
  }
  return { created: existing === null };
}
