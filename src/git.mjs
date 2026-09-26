// Reads commits from a local git repository with read-only git commands (rev-parse, describe, log). git runs as a
// child process with its arguments passed as an array, never through a shell. Every ref the user gives is checked,
// then resolved to a commit hash, and only hashes reach `git log`.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { UserError } from "./errors.mjs";

/** A git failure the user can act on: git's own first line of explanation. */
function gitFailure(stderr) {
  const line = stderr.split(/\r?\n/).find((text) => text.trim()) ?? "no message";
  return new UserError(`git failed: ${line.trim()}`);
}

/**
 * Runs `git <args>` in `cwd` and resolves { code, stdout, stderr }. It rejects only when git cannot be started.
 * GIT_OPTIONAL_LOCKS=0 keeps git from refreshing the index or taking any lock it does not need.
 */
export function runGit(args, { cwd }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(
        error?.code === "ENOENT"
          ? new UserError("git was not found. Install git and make sure it is on your PATH.")
          : new UserError(`Could not run git: ${error?.message ?? error}`),
      );
    };
    let child;
    try {
      child = spawn("git", args, {
        cwd,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      fail(error);
      return;
    }
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", fail);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

/** Checks that `input` is a folder inside a git repository. Returns { dir } with the absolute path. */
export async function openRepository(input = ".", { cwd = process.cwd() } = {}) {
  const dir = path.resolve(cwd, input);
  let stats;
  try {
    stats = statSync(dir);
  } catch {
    throw new UserError(`Cannot read ${input}: there is no such folder.`);
  }
  if (!stats.isDirectory()) throw new UserError(`${input} is not a folder. Give the folder of a git repository.`);
  const { code, stderr } = await runGit(["rev-parse", "--git-dir"], { cwd: dir });
  if (code !== 0) {
    if (/not a git repository/i.test(stderr)) throw new UserError(`${input} is not inside a git repository.`);
    throw gitFailure(stderr);
  }
  return { dir };
}

/**
 * Rejects a ref that git could read as an option (it starts with "-") or that holds control characters. Anything
 * else is left to `git rev-parse --verify`, which accepts only names of existing objects.
 */
export function checkRef(ref, option) {
  if (typeof ref !== "string" || !ref.trim()) throw new UserError(`${option} needs a ref, such as v1.2.0 or HEAD.`);
  if (ref.startsWith("-") || /[\u0000-\u001f\u007f]/.test(ref)) {
    throw new UserError(`${option} must be a tag, branch or commit such as v1.2.0 or HEAD, not "${ref}".`);
  }
}

/** The commit hash `ref` names, or null when there is no such commit. */
async function commitOf(repo, ref) {
  const { code, stdout, stderr } = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: repo.dir });
  if (code === 0) return stdout.trim();
  if (code === 1) return null;
  throw gitFailure(stderr);
}

async function resolveCommit(repo, ref, option) {
  checkRef(ref, option);
  const commit = await commitOf(repo, ref);
  if (!commit) throw new UserError(`Cannot find "${ref}" (${option}) in this repository.`);
  return commit;
}

/** The nearest tag reachable from `commit`, as { name, commit }, or null when there is none. */
async function nearestTag(repo, commit) {
  const { code, stdout } = await runGit(["describe", "--tags", "--abbrev=0", commit], { cwd: repo.dir });
  const name = code === 0 ? stdout.trim() : "";
  if (!name) return null;
  const tagged = await commitOf(repo, `refs/tags/${name}`);
  return tagged ? { name, commit: tagged } : null;
}

/**
 * The last tag before `toCommit`: the nearest tag reachable from it. When that tag is on `toCommit` itself (the
 * release is already tagged), the nearest tag reachable from its first parent instead, so the range covers the
 * release that tag marks.
 */
export async function lastTag(repo, toCommit) {
  const tag = await nearestTag(repo, toCommit);
  if (!tag || tag.commit !== toCommit) return tag;
  const parent = await commitOf(repo, `${toCommit}^`);
  return parent ? nearestTag(repo, parent) : null;
}

/**
 * Resolves the range to read. `to` defaults to HEAD; `from` defaults to the last tag before `to`, and when there is
 * no tag the range is every commit reachable from `to`.
 */
export async function resolveRange(repo, { from, to = "HEAD" } = {}) {
  const toCommit = await resolveCommit(repo, to, "--to");
  if (from !== undefined) {
    return { from, to, fromCommit: await resolveCommit(repo, from, "--from"), toCommit, fromSource: "option" };
  }
  const tag = await lastTag(repo, toCommit);
  if (!tag) return { from: null, to, fromCommit: null, toCommit, fromSource: "none" };
  return { from: tag.name, to, fromCommit: tag.commit, toCommit, fromSource: "last_tag" };
}

// One record per commit: a header item (hash, raw message) and then its changed files, each item ended by NUL.
const FORMAT = "%x1e%H%x1f%B%x1f";
const HEADER = /^\x1e([0-9a-f]{40}|[0-9a-f]{64})\x1f([\s\S]*)\x1f$/;

/** Splits a raw commit message into its first line and the rest. Leading blank lines are skipped. */
export function splitMessage(message) {
  const lines = message.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  return { firstLine: (lines[0] ?? "").trim(), body: lines.slice(1).join("\n").trim() };
}

/** Parses the output of `git log -z --name-only --format=FORMAT` into commits, newest first as git prints them. */
export function parseLog(output) {
  const commits = [];
  let current = null;
  for (const item of output.split("\0")) {
    const header = HEADER.exec(item);
    if (header) {
      current = { hash: header[1], short: header[1].slice(0, 7), ...splitMessage(header[2]), files: [] };
      commits.push(current);
    } else if (current && item) {
      // git puts a newline between a commit's header and its first file name.
      current.files.push(current.files.length === 0 && item.startsWith("\n") ? item.slice(1) : item);
    }
  }
  return commits;
}

/**
 * Reads the commits in the range, oldest first: hash, first line, the rest of the message, and the names of the
 * files each one changed. Merge commits are skipped.
 */
export async function readCommits(repo, range) {
  const revisions = range.fromCommit ? [`${range.fromCommit}..${range.toCommit}`] : [range.toCommit];
  const args = [
    "log",
    "-z",
    "--no-merges",
    "--no-color",
    "--no-show-signature",
    "--encoding=UTF-8",
    "--name-only",
    `--format=${FORMAT}`,
    ...revisions,
    "--",
  ];
  const { code, stdout, stderr } = await runGit(args, { cwd: repo.dir });
  if (code !== 0) throw gitFailure(stderr);
  return parseLog(stdout).reverse();
}
