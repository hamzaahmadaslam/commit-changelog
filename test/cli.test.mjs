import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildRepository, EXAMPLE_ARGS, exampleFetch, forgetOuterRepository, HISTORY, makeRoot } from "../examples/run.mjs";
import * as classifyModule from "../src/classify.mjs";
import { main, USAGE } from "../src/cli.mjs";
import { fixtureFetch } from "../src/jev.mjs";
import * as reportModule from "../src/report.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

const KEY = "test-key-never-printed";
const example = (name) => readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// The example history and a few small histories, built once as throwaway repositories with the synthetic author.
forgetOuterRepository();
let root;
let repo;
before(() => {
  root = makeRoot();
  repo = buildRepository(root, HISTORY.commits).dir;
});
after(() => rmSync(root, { recursive: true, force: true }));

/** Runs the CLI in this process with captured output. The default fetch fails, so nothing can reach the network. */
async function run(args, { env = {}, fetchImpl = globalThis.fetch, cwd } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, {
    env,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
    fetchImpl,
    cwd,
    now: () => new Date(2026, 9, 1, 12, 0, 0),
  });
  return { code, stdout, stderr };
}

/** Answers every question with the same confident values: the given section, and a users answer to match it. */
function confidentFetch(section) {
  return fixtureFetch((body) => ({
    model: "jev-1.13.0",
    answers: Object.fromEntries(
      Object.entries(body.questions).map(([key, question]) => [
        key,
        question.type === "noul"
          ? { type: "noul", noul: section === "internal" ? 0.04 : 0.96 }
          : { type: "choice", choice: section, confidence: 0.93, probabilities: { [section]: 0.94, changed: 0.06 } },
      ]),
    ),
    usage: { input_tokens: 1000, output_tokens: 0 },
  }));
}

test("tests cannot reach the network: the global fetch is replaced", async () => {
  await assert.rejects(async () => globalThis.fetch("https://api.typesafe.ai/v1/systemone"), /must not use the network/);
});

test("the example in examples/ reproduces report.txt, report.json and dry-run.txt exactly", async () => {
  const report = await run([repo, ...EXAMPLE_ARGS], { env: { TYPESAFE_API_KEY: KEY }, fetchImpl: exampleFetch().fetchImpl });
  assert.equal(report.code, 1, "two commits to review, so the exit code is 1");
  assert.equal(report.stdout, example("report.txt"));
  assert.equal(report.stderr, "");

  const json = await run([repo, ...EXAMPLE_ARGS, "--json"], { env: { TYPESAFE_API_KEY: KEY }, fetchImpl: exampleFetch().fetchImpl });
  assert.equal(json.stdout, example("report.json"));
  assert.deepEqual(JSON.parse(json.stdout).summary, { commits: 14, listed: 8, internal: 4, review: 2, by_prefix: 4, asked: 10 });

  const dry = await run([repo, ...EXAMPLE_ARGS, "--dry-run"]);
  assert.equal(dry.stdout, example("dry-run.txt"));

  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(readme.includes(example("report.txt")), "the README shows examples/report.txt exactly");
  for (const output of [report, json, dry]) assert.ok(!(output.stdout + output.stderr).includes(KEY), "the key is never printed");
});

test("no price anywhere: every output gives token counts only, and the code holds no rate or dollar amount", async () => {
  const env = { TYPESAFE_API_KEY: KEY };
  const [text, json, dry, dryJson] = [
    await run([repo, ...EXAMPLE_ARGS], { env, fetchImpl: exampleFetch().fetchImpl }),
    await run([repo, ...EXAMPLE_ARGS, "--json"], { env, fetchImpl: exampleFetch().fetchImpl }),
    await run([repo, ...EXAMPLE_ARGS, "--dry-run"]),
    await run([repo, ...EXAMPLE_ARGS, "--dry-run", "--json"]),
  ].map((output) => output.stdout);
  assert.ok(text.includes("\nModel jev-1.13.0, 1 request, 4,413 input tokens, threshold 0.8\n"));
  assert.ok(dry.includes("\n1 request to jev-latest, about 4,413 input tokens\n"));
  for (const output of [text, json, dry, dryJson]) {
    assert.ok(!output.includes("$"), "no dollar sign");
    assert.doesNotMatch(output, /cost|price|usd|per million/i);
  }
  assert.deepEqual(Object.keys(JSON.parse(json).usage), ["requests", "input_tokens", "output_tokens"]);
  assert.equal(JSON.parse(dryJson).estimated_input_tokens, 4413);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /\$\s?\d|per million|^## Cost/im, "the README states no price");

  for (const module of [classifyModule, reportModule]) {
    assert.deepEqual(Object.keys(module).filter((name) => /price|cost|money/i.test(name)), []);
  }
  for (const name of readdirSync(new URL("../src/", import.meta.url))) {
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /price|per million|dollar|_usd\b/i, `src/${name}`);
  }
});

test("--dry-run prints the questions and a token estimate without a key and without a request", async () => {
  const { fetchImpl, calls } = fixtureFetch(() => 500);
  const text = await run([repo, "--dry-run"], { fetchImpl });
  assert.equal(text.code, 0);
  assert.match(text.stdout, /^Dry run: nothing was sent to TypeSafe and nothing was written\./);
  assert.match(text.stdout, /1 request to jev-latest, about [\d,]+ input tokens/);
  assert.match(text.stdout, /c0_section \(choice: added, changed, deprecated, removed, fixed, security, internal\)/);

  const json = await run([repo, "--dry-run", "--json", "--batch", "4"], { env: { TYPESAFE_MODEL: "jev-1.13.0" }, fetchImpl });
  const data = JSON.parse(json.stdout);
  assert.equal(data.dry_run, true);
  assert.deepEqual(data.summary, { commits: 14, by_prefix: 4, to_ask: 10, requests: 3 });
  assert.deepEqual(
    data.requests.map((request) => request.commits.length),
    [4, 4, 2],
  );
  assert.equal(data.requests[0].body.model, "jev-1.13.0");
  assert.equal(Object.keys(data.requests[0].body.questions).length, 8);
  assert.equal(data.estimated_input_tokens, data.requests.reduce((sum, request) => sum + request.estimated_tokens, 0));
  // Prefixed commits are placed in code and never sent.
  const sent = data.requests.flatMap((request) => request.body.state.commits.map((commit) => commit.subject));
  assert.ok(sent.every((subject) => !/^(feat|fix|docs|chore)[(:]/.test(subject)));
  assert.equal(calls.length, 0);
});

test("a history of conventional commits needs no key and sends nothing; exit 0 when nothing needs review", async () => {
  const { dir } = buildRepository(
    root,
    [
      { message: "chore: initial commit", files: ["README.md"], tag: "v0.1.0" },
      { message: "feat: add the export command", files: ["src/export.js"] },
      { message: "fix(export): keep the last row", files: ["src/export.js"] },
      { message: "test: cover the export", files: ["test/export.test.js"] },
    ],
    "conventional",
  );
  const { fetchImpl, calls } = fixtureFetch(() => 500);
  const { code, stdout, stderr } = await run([dir], { fetchImpl });
  assert.equal(code, 0);
  assert.equal(stderr, "");
  assert.equal(calls.length, 0);
  assert.match(stdout, /^commit-changelog: 3 commits in v0\.1\.0\.\.HEAD \(merge commits skipped\)\nNo request was sent to TypeSafe/);
  assert.ok(stdout.includes("## [Unreleased]\n\n### Added\n\n- feat: add the export command\n\n### Fixed\n\n- fix(export): keep the last row\n"));
  assert.ok(stdout.includes("1 internal commit not listed."));

  const internal = await run([dir, "--include-internal"], { fetchImpl });
  assert.ok(internal.stdout.includes("### Internal\n\n- test: cover the export\n"));
  assert.ok(!internal.stdout.includes("not listed"));

  const empty = await run([dir, "--from", "HEAD"], { fetchImpl });
  assert.deepEqual(empty, { code: 0, stdout: "commit-changelog: 0 commits in HEAD..HEAD (merge commits skipped)\n", stderr: "" });
  const nothing = await run([dir, "--from", "HEAD", "--write", "NEW.md"], { fetchImpl, cwd: root });
  assert.equal(nothing.stdout, "commit-changelog: 0 commits in HEAD..HEAD (merge commits skipped)\nNothing was written to NEW.md.\n");
  assert.equal(existsSync(path.join(root, "NEW.md")), false);
});

test("a commit without a message goes to review without being sent, and the exit code is 1", async () => {
  const { dir } = buildRepository(
    root,
    [
      { message: "chore: initial commit", files: ["README.md"], tag: "v0.1.0" },
      { message: "", files: ["notes.txt"] },
      { message: "fix: keep the last row", files: ["src/export.js"] },
    ],
    "no-message",
  );
  const { fetchImpl, calls } = fixtureFetch(() => 500);
  const { code, stdout } = await run([dir, "--json"], { fetchImpl });
  assert.equal(code, 1);
  assert.equal(calls.length, 0);
  const data = JSON.parse(stdout);
  assert.deepEqual(data.summary, { commits: 2, listed: 1, internal: 0, review: 1, by_prefix: 1, asked: 0 });
  assert.deepEqual(
    data.commits.map((c) => [c.first_line, c.decided_by, c.outcome, c.reasons]),
    [
      ["", "none", "review", ["empty_message"]],
      ["fix: keep the last row", "prefix", "listed", []],
    ],
  );
  const text = await run([dir], { fetchImpl });
  assert.match(text.stdout, /\n {2}[0-9a-f]{7} {2}\(no message\)\n {6}the commit has no message\n/);
});

test("--write adds the section above the older releases, creates a missing file, and never writes twice or into nowhere", async () => {
  const file = path.join(root, "CHANGELOG.md");
  const fetchImpl = () => exampleFetch().fetchImpl;
  const env = { TYPESAFE_API_KEY: KEY };

  // Dry run: nothing written.
  await run([repo, ...EXAMPLE_ARGS, "--dry-run", "--write", file]);
  assert.equal(existsSync(file), false);

  // A new file gets a short header and the section.
  const created = await run([repo, ...EXAMPLE_ARGS, "--write", file], { env, fetchImpl: fetchImpl() });
  assert.equal(created.code, 1);
  assert.match(created.stdout, /Created .*CHANGELOG\.md: added the \[1\.3\.0\] section with 8 entries\./);
  assert.ok(created.stdout.includes("Review: these commits were not placed."));
  const section = JSON.parse(example("report.json")).section;
  assert.equal(
    readFileSync(file, "utf8"),
    `# Changelog\n\nAll notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).\n\n${section}`,
  );

  // An existing file keeps every byte; the new section goes above the newest release.
  const before = "# Changelog\r\n\r\nNotes kept by hand.\r\n\r\n## [1.2.0] - 2026-06-01\r\n\r\n### Added\r\n\r\n- The export command\r\n";
  writeFileSync(file, before);
  const updated = await run([repo, ...EXAMPLE_ARGS, "--write", "CHANGELOG.md", "--json"], { env, fetchImpl: fetchImpl(), cwd: root });
  assert.equal(JSON.parse(updated.stdout).written, "CHANGELOG.md");
  const after = readFileSync(file, "utf8");
  assert.equal(after, before.replace("## [1.2.0]", `${section.replace(/\n/g, "\r\n")}\r\n## [1.2.0]`));

  // The same label again: exit 2 with one plain line before anything is sent, and the file unchanged.
  const counted = exampleFetch();
  const again = await run([repo, ...EXAMPLE_ARGS, "--write", file], { env, fetchImpl: counted.fetchImpl });
  assert.equal(again.code, 2);
  assert.equal(again.stderr, "commit-changelog: The changelog already has a section for 1.3.0. Nothing was written.\n");
  assert.equal(counted.calls.length, 0);
  assert.equal(readFileSync(file, "utf8"), after);

  // A new file in a folder that does not exist: exit 2 before anything is sent, so no tokens are spent on it.
  const nowhere = path.join(root, "no-such-folder", "CHANGELOG.md");
  const unsent = exampleFetch();
  const missing = await run([repo, ...EXAMPLE_ARGS, "--write", nowhere], { env, fetchImpl: unsent.fetchImpl });
  assert.equal(missing.code, 2);
  assert.equal(missing.stderr, `commit-changelog: Cannot write ${nowhere}: the folder ${path.dirname(nowhere)} does not exist.\n`);
  assert.equal(unsent.calls.length, 0);
  assert.equal(existsSync(path.dirname(nowhere)), false);
});

test("usage errors, bad refs and a missing key exit 2 with one plain line and no stack trace", async () => {
  const plain = path.join(root, "not-a-repository");
  writeFileSync(path.join(root, "a-file.txt"), "text");
  const cases = [
    [[repo, "--threshold", "0.4"], '--threshold must be a number above 0.5 and at most 1, not "0.4".'],
    [[repo, "--threshold", "high"], /--threshold must be a number above 0\.5/],
    [[repo, "--batch", "0"], '--batch must be a whole number from 1 to 50, not "0".'],
    [[repo, "--timeout", "0"], '--timeout must be a number of seconds above 0 and at most 600, not "0".'],
    [[repo, "--version-label", "1.3.0", "--date", "2026-02-30"], '--date must be a date written as YYYY-MM-DD, such as 2026-10-01, not "2026-02-30".'],
    [[repo, "--date", "2026-10-01"], "--date needs --version-label: an Unreleased section has no date."],
    [[repo, "--version-label", "[1.3.0]"], /--version-label must be a short version such as 1\.3\.0, without brackets/],
    [[repo, "--write", " "], "--write needs a file name, such as CHANGELOG.md."],
    [[repo, "--frobnicate"], /Unknown option '--frobnicate'.*Run commit-changelog --help/],
    [[repo, "second-folder"], "Give at most one repository folder. Run commit-changelog --help for usage."],
    [[plain], /not-a-repository: there is no such folder\.$/],
    [[path.join(root, "a-file.txt")], /a-file\.txt is not a folder\./],
    [[repo, "--from=--output=pwned.txt"], '--from must be a tag, branch or commit such as v1.2.0 or HEAD, not "--output=pwned.txt".'],
    [[repo, "--to", "v9.9.9"], 'Cannot find "v9.9.9" (--to) in this repository.'],
    [[repo], /^TYPESAFE_API_KEY is not set, and Jev has to be asked about 10 commits not placed by a conventional-commit prefix\./],
  ];
  for (const [args, expected] of cases) {
    const { code, stdout, stderr } = await run(args, { env: { TYPESAFE_API_KEY: "  " } });
    const label = args.join(" ");
    assert.equal(code, 2, label);
    assert.equal(stdout, "", label);
    assert.equal(stderr.split("\n").length, 2, `one line for ${label}`);
    assert.ok(stderr.startsWith("commit-changelog: "), label);
    const message = stderr.slice("commit-changelog: ".length).trimEnd();
    if (typeof expected === "string") assert.equal(message, expected, label);
    else assert.match(message, expected, label);
  }
  assert.equal(existsSync(path.join(repo, "pwned.txt")), false);
});

test("--help, --version, the default date, and the repository defaulting to the working folder", async () => {
  assert.deepEqual(await run(["--help"]), { code: 0, stdout: USAGE, stderr: "" });
  assert.deepEqual(await run(["-v"]), { code: 0, stdout: "1.0.0\n", stderr: "" });

  const { fetchImpl } = confidentFetch("fixed");
  const dated = await run(["--version-label", "2.0.0"], { env: { TYPESAFE_API_KEY: KEY }, fetchImpl, cwd: repo });
  assert.equal(dated.code, 0);
  assert.match(dated.stdout, /^commit-changelog: 14 commits in v1\.2\.0\.\.HEAD/);
  assert.ok(dated.stdout.includes("\n## [2.0.0] - 2026-10-01\n\n### Added\n\n- feat(export): add a --since option\n\n### Fixed\n\n"));
  assert.match(dated.stdout, /listed 12 {3}internal 2 {3}review 0/);
});

test("on a terminal, stderr shows the progress, and an error after it starts on a line of its own", async () => {
  const terminal = (onWrite = () => {}) => {
    const stream = {
      isTTY: true,
      text: "",
      write: (text) => {
        stream.text += text;
        onWrite();
      },
    };
    return stream;
  };
  const quiet = { write: () => {} };
  const env = { TYPESAFE_API_KEY: KEY };

  const finished = terminal();
  await main([repo], { env, stdout: quiet, stderr: finished, fetchImpl: exampleFetch().fetchImpl });
  assert.equal(finished.text, "\rasked 1 of 1 request\n");

  // Two requests: the second one is refused, but only once the first one's progress is on the screen.
  let shown;
  const progressShown = new Promise((resolve) => {
    shown = resolve;
  });
  const { fetchImpl } = fixtureFetch(async (body, call) => {
    if (call === 1) return { model: "jev-1.13.0", answers: {}, usage: { input_tokens: 1000, output_tokens: 0 } };
    await progressShown;
    return 401;
  });
  const failed = terminal(() => shown());
  assert.equal(await main([repo, "--batch", "5"], { env, stdout: quiet, stderr: failed, fetchImpl }), 2);
  assert.equal(failed.text, "\rasked 1 of 2 requests\ncommit-changelog: TypeSafe error: the API key was refused\n");
});

test("a very long history: the dry run lists the first commits and counts the rest without overflowing the stack", () => {
  const commits = Array.from({ length: 200_000 }, (_, i) => ({
    hash: "a".repeat(40),
    short: "aaaaaaa",
    firstLine: `fix: change ${i + 1}`,
    body: "",
    files: [],
  }));
  const plan = classifyModule.planCommits(commits);
  const text = reportModule.formatDryRun(plan, { range: { fromSource: "none", to: "HEAD" }, model: "jev-latest" });
  assert.ok(text.includes("\n  200,000 placed by their conventional-commit prefix:\n    aaaaaaa  Fixed  fix: change 1\n"));
  assert.ok(text.includes("\n    aaaaaaa  Fixed  fix: change 20\n    and 199,980 more commits\n"));
  assert.ok(text.endsWith("\nNo request would be sent: no commit needs Jev.\n"));
});
