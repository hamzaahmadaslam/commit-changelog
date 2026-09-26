// Reproduces the README example without a TypeSafe key: builds the synthetic history in history.json as a throwaway
// git repository in a temporary folder, runs commit-changelog on it, and answers every question from the
// hand-written probabilities in fixture-answers.json. Nothing leaves the machine, and the folder is deleted after.
//   node examples/run.mjs              the report (examples/report.txt)
//   node examples/run.mjs --json       the JSON (examples/report.json)
//   node examples/run.mjs --dry-run    the dry run (examples/dry-run.txt)
// The tests use the same helpers to build their own throwaway repositories.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { estimateTokens } from "../src/classify.mjs";
import { main } from "../src/cli.mjs";
import { fixtureFetch } from "../src/jev.mjs";

export const HISTORY = JSON.parse(readFileSync(new URL("./history.json", import.meta.url), "utf8"));
const FIXTURE = JSON.parse(readFileSync(new URL("./fixture-answers.json", import.meta.url), "utf8"));

/** The options the example runs with. */
export const EXAMPLE_ARGS = ["--version-label", "1.3.0", "--date", "2026-10-01"];

/** A fixed moment in September 2026. Fixed dates and a fixed author make the commit hashes the same on every machine. */
const BASE_TIME = 1_790_000_000;

/** Variables that point git at another repository, as a git hook sets them. They must not reach a throwaway repository. */
const GIT_LOCATION = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

/** Removes GIT_LOCATION from this process, so git run by the tool reads the repository it is pointed at. */
export function forgetOuterRepository() {
  for (const name of GIT_LOCATION) delete process.env[name];
}

/** Makes a temporary folder for throwaway repositories. */
export function makeRoot() {
  return mkdtempSync(path.join(os.tmpdir(), "commit-changelog-"));
}

/**
 * A git runner for a throwaway repository in `dir`: no global or system configuration (so no signing, hooks or line
 * ending conversion), the synthetic author, and a clock that moves one hour per call. Returns git's output.
 */
export function throwawayGit(root, dir) {
  const config = path.join(root, "empty.gitconfig");
  if (!existsSync(config)) writeFileSync(config, "");
  let tick = 0;
  return (args, input = "") => {
    const time = `@${BASE_TIME + 3600 * tick++} +0000`;
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: time,
      GIT_COMMITTER_DATE: time,
    };
    for (const name of GIT_LOCATION) delete env[name];
    return execFileSync("git", args, { cwd: dir, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  };
}

/**
 * Builds a repository at `root/name` with one commit per entry of `commits` ({ message, files, tag }): each listed
 * file gets one more line, then the commit is made and tagged when a tag is given. Returns { dir, git }.
 */
export function buildRepository(root, commits, name = "repo") {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  const git = throwawayGit(root, dir);
  git(["init", "-q", "-b", "main"]);
  commits.forEach((commit, n) => {
    for (const file of commit.files ?? []) {
      const full = path.join(dir, file);
      mkdirSync(path.dirname(full), { recursive: true });
      appendFileSync(full, `change ${n + 1}\n`);
    }
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "--allow-empty-message", "--no-verify", "-F", "-"], commit.message);
    if (commit.tag) git(["tag", commit.tag]);
  });
  return { dir, git };
}

/** A choice answer shaped like TypeSafe's, with the confidence approximation from TypeSafe's confidence page. */
function choiceAnswer(probabilities, options) {
  const offered = Object.fromEntries(options.map((option) => [option, probabilities[option] ?? 0]));
  const total = Object.values(offered).reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - 1) > 0.001) throw new Error(`Fixture probabilities for ${options.join(", ")} add up to ${total}.`);
  const choice = options.reduce((best, option) => (offered[option] > offered[best] ? option : best));
  const k = options.length;
  const confidence = Math.min(1, Math.max(0, (k * offered[choice] - 1) / (k - 1)));
  return { type: "choice", choice, probabilities: offered, confidence: Math.round(confidence * 100) / 100 };
}

/** A fetch stand-in that answers from fixture-answers.json, finding each commit by the subject it is asked about. */
export function exampleFetch() {
  return fixtureFetch((body) => {
    const answers = {};
    for (const [key, question] of Object.entries(body.questions)) {
      const at = Number(/`commits\[(\d+)\]`/.exec(question.instructions)[1]);
      const subject = body.state.commits[at].subject;
      const fixture = FIXTURE.answers[subject];
      if (!fixture) throw new Error(`No fixture answer for "${subject}".`);
      answers[key] =
        question.type === "choice"
          ? choiceAnswer(fixture.section, Object.keys(question.criteria))
          : { type: "noul", noul: fixture.users };
    }
    return { model: FIXTURE.model, answers, usage: { input_tokens: estimateTokens(JSON.stringify(body)), output_tokens: 0 } };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  forgetOuterRepository();
  const root = makeRoot();
  try {
    const { dir } = buildRepository(root, HISTORY.commits);
    const flags = process.argv.slice(2).filter((flag) => flag === "--json" || flag === "--dry-run");
    process.exitCode = await main([dir, ...EXAMPLE_ARGS, ...flags], {
      env: { TYPESAFE_API_KEY: "fixture" },
      fetchImpl: exampleFetch().fetchImpl,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
