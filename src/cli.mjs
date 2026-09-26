// The command line: parses options, reads the commits, places them, and prints the report, the JSON or the dry
// run, or adds the section to a changelog file. main() takes its environment, output streams, working folder, clock
// and fetch as arguments, so tests run it without a network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildSection, checkChangelog, isUnreleased, UNRELEASED, writeChangelog } from "./changelog.mjs";
import {
  DEFAULT_BATCH,
  DEFAULT_THRESHOLD,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_BATCH,
  planCommits,
  runPlan,
} from "./classify.mjs";
import { UserError } from "./errors.mjs";
import { openRepository, readCommits, resolveRange } from "./git.mjs";
import { DEFAULT_MODEL, JevError } from "./jev.mjs";
import { dryRunJson, formatDryRun, formatReport, toJson } from "./report.mjs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const USAGE = `Usage: commit-changelog [repository] [options]

Reads the commits between two refs of a local git repository and prints a Keep a Changelog section with each
commit's own first line in the section it belongs in. A conventional-commit prefix (feat:, fix:, docs: ...) places
a commit directly; Jev is asked about the others, and commits it is unsure of are listed for review.

Options:
  --from <ref>             start after this tag, branch or commit (default: the last tag before --to)
  --to <ref>               end at this tag, branch or commit (default: HEAD)
  --version-label <text>   the version in the section heading, such as 1.3.0 (default: ${UNRELEASED})
  --date <YYYY-MM-DD>      the release date in the heading (default: today; needs --version-label)
  --include-internal       also list internal commits, under Internal
  --write <file>           add the section to this changelog file above the older releases
  --threshold <p>          confidence needed to place a commit, above 0.5 and up to 1 (default: ${DEFAULT_THRESHOLD})
  --batch <n>              commits per request, 1 to ${MAX_BATCH} (default: ${DEFAULT_BATCH})
  --timeout <seconds>      time limit for each request (default: ${DEFAULT_TIMEOUT_SECONDS})
  --json                   print JSON instead of the report
  --dry-run                print the commits, the questions and a token estimate; send and write nothing
  -h, --help               show this help
  -v, --version            show the version

Environment:
  TYPESAFE_API_KEY         your TypeSafe API key (needed when Jev is asked about a commit)
  TYPESAFE_MODEL           the model to use (default: ${DEFAULT_MODEL})

Exit codes: 0 every commit placed, 1 at least one commit to review, 2 error.
`;

const pad = (n) => String(n).padStart(2, "0");

/** A YYYY-MM-DD date that exists in the calendar, or a UserError. */
export function checkDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return value;
  }
  throw new UserError(`--date must be a date written as YYYY-MM-DD, such as 2026-10-01, not "${value}".`);
}

function checkLabel(value) {
  const label = value.trim();
  if (!label || label.length > 100 || /[[\]\u0000-\u001f\u007f]/.test(label)) {
    throw new UserError(`--version-label must be a short version such as 1.3.0, without brackets, not "${value}".`);
  }
  return label;
}

function parseOptions(argv, now) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        from: { type: "string" },
        to: { type: "string" },
        "version-label": { type: "string" },
        date: { type: "string" },
        "include-internal": { type: "boolean", default: false },
        write: { type: "string" },
        threshold: { type: "string" },
        batch: { type: "string" },
        timeout: { type: "string" },
        json: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    throw new UserError(`${error.message} Run commit-changelog --help for the options.`);
  }
  const { values, positionals } = parsed;
  if (values.help || values.version) return { help: values.help, version: values.version };
  if (positionals.length > 1) {
    throw new UserError("Give at most one repository folder. Run commit-changelog --help for usage.");
  }

  const threshold = values.threshold === undefined ? DEFAULT_THRESHOLD : Number(values.threshold);
  if (!(threshold > 0.5 && threshold <= 1)) {
    throw new UserError(`--threshold must be a number above 0.5 and at most 1, not "${values.threshold}".`);
  }
  const batch = values.batch === undefined ? DEFAULT_BATCH : Number(values.batch);
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_BATCH) {
    throw new UserError(`--batch must be a whole number from 1 to ${MAX_BATCH}, not "${values.batch}".`);
  }
  const timeoutSeconds = values.timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(values.timeout);
  if (!(timeoutSeconds > 0 && timeoutSeconds <= 600)) {
    throw new UserError(`--timeout must be a number of seconds above 0 and at most 600, not "${values.timeout}".`);
  }
  const label = values["version-label"] === undefined ? UNRELEASED : checkLabel(values["version-label"]);
  let date = null;
  if (isUnreleased(label)) {
    if (values.date !== undefined) throw new UserError("--date needs --version-label: an Unreleased section has no date.");
  } else {
    const today = now();
    date = values.date === undefined ? `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}` : checkDate(values.date);
  }
  if (values.write !== undefined && !values.write.trim()) throw new UserError("--write needs a file name, such as CHANGELOG.md.");
  return {
    repository: positionals[0] ?? ".",
    from: values.from,
    to: values.to ?? "HEAD",
    label: isUnreleased(label) ? UNRELEASED : label,
    date,
    includeInternal: values["include-internal"],
    write: values.write,
    threshold,
    batch,
    timeoutSeconds,
    json: values.json,
    dryRun: values["dry-run"],
  };
}

/** Runs the tool. Returns the exit code: 0 every commit placed, 1 at least one commit to review, 2 an error. */
export async function main(argv, io = {}) {
  const {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = globalThis.fetch,
    cwd = process.cwd(),
    now = () => new Date(),
  } = io;
  const write = (stream, text) => stream.write(text.endsWith("\n") ? text : `${text}\n`);
  // True while the progress line on a terminal waits for its line break, so an error starts on a line of its own.
  let progressOpen = false;
  try {
    const options = parseOptions(argv, now);
    if (options.help || options.version) {
      write(stdout, options.help ? USAGE : VERSION);
      return 0;
    }

    const repo = await openRepository(options.repository, { cwd });
    const range = await resolveRange(repo, { from: options.from, to: options.to });
    const commits = await readCommits(repo, range);
    const model = env.TYPESAFE_MODEL?.trim() || DEFAULT_MODEL;
    const plan = planCommits(commits, { batch: options.batch, model });
    const meta = {
      version: VERSION,
      range,
      label: options.label,
      date: options.date,
      heading: `[${options.label}]`,
      includeInternal: options.includeInternal,
      batch: options.batch,
      model,
      writeFile: options.write ?? null,
    };

    if (options.dryRun) {
      write(stdout, options.json ? JSON.stringify(dryRunJson(plan, meta), null, 2) : formatDryRun(plan, meta));
      return 0;
    }

    // A --write that would fail anyway fails now, before any token is spent.
    const target = options.write ? path.resolve(cwd, options.write) : null;
    if (target) checkChangelog(target, options.label);
    const apiKey = env.TYPESAFE_API_KEY?.trim();
    if (plan.requests.length && !apiKey) {
      throw new UserError(
        `TYPESAFE_API_KEY is not set, and Jev has to be asked about ${plan.asked} ${plan.asked === 1 ? "commit" : "commits"} ` +
          "not placed by a conventional-commit prefix. Get a key at https://typesafe.ai and export it first, or use " +
          "--dry-run to see what would be sent.",
      );
    }
    const progress = stderr.isTTY
      ? (done, total) => {
          progressOpen = done < total;
          stderr.write(`\rasked ${done} of ${total} ${total === 1 ? "request" : "requests"}${progressOpen ? "" : "\n"}`);
        }
      : undefined;
    const result = await runPlan(plan, {
      threshold: options.threshold,
      apiKey,
      model,
      timeoutSeconds: options.timeoutSeconds,
      fetchImpl,
      onProgress: progress,
    });
    const section = buildSection(result.entries, { label: options.label, date: options.date, includeInternal: options.includeInternal });
    const written = target && section.text ? writeChangelog(target, section.text, options.label) : null;
    const outcome = { ...meta, section, written };
    write(stdout, options.json ? JSON.stringify(toJson(result, outcome), null, 2) : formatReport(result, outcome));
    return result.summary.review > 0 ? 1 : 0;
  } catch (error) {
    if (progressOpen) stderr.write("\n");
    const known = error instanceof UserError || error instanceof JevError;
    write(stderr, `commit-changelog: ${known ? error.message : `unexpected error: ${error?.message ?? error}`}`);
    return 2;
  }
}
