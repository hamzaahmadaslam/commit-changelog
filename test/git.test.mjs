import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildRepository, forgetOuterRepository, makeRoot } from "../examples/run.mjs";
import { openRepository, parseLog, readCommits, resolveRange, splitMessage } from "../src/git.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

// Every repository here is a throwaway one in a temporary folder, made with the synthetic author.
forgetOuterRepository();
let root;
let ceiling;
before(() => {
  root = makeRoot();
  // git must not find a repository above the temporary folder, such as a home folder kept in git.
  ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
});
after(() => {
  if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = ceiling;
  rmSync(root, { recursive: true, force: true });
});

const firstLines = (commits) => commits.map((commit) => commit.firstLine);

test("reads each commit's first line, the rest of its message and its changed files, oldest first, without merges", async () => {
  const { dir, git } = buildRepository(
    root,
    [
      { message: "Initial commit", files: ["README.md"], tag: "v1.0.0" },
      {
        message: "Add the parser\n\nIt reads the whole file at once.\n\nSigned-off-by: Test Author <test@example.com>",
        files: ["src/parse.js", "docs/notes with space é.md"],
      },
    ],
    "read",
  );
  const change = (file, message) => {
    appendFileSync(path.join(dir, file), "more\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-F", "-"], message);
  };
  git(["checkout", "-q", "-b", "topic"]);
  change("src/topic.js", "Work on the topic branch");
  git(["checkout", "-q", "main"]);
  change("src/main.js", "Work on main");
  git(["merge", "-q", "--no-ff", "--no-edit", "topic"]);
  git(["commit", "-q", "--allow-empty", "-m", "An empty commit"]);

  const repo = await openRepository(dir);
  const commits = await readCommits(repo, await resolveRange(repo));
  assert.deepEqual(firstLines(commits), ["Add the parser", "Work on the topic branch", "Work on main", "An empty commit"]);
  assert.deepEqual(commits[0].files, ["docs/notes with space é.md", "src/parse.js"]);
  assert.equal(commits[0].body, "It reads the whole file at once.\n\nSigned-off-by: Test Author <test@example.com>");
  assert.deepEqual(commits[3].files, []);
  assert.equal(commits[3].body, "");
  assert.match(commits[0].hash, /^[0-9a-f]{40}$/);
  assert.equal(commits[0].short, commits[0].hash.slice(0, 7));
});

test("the range starts at the last tag, at the tag before it when HEAD is tagged, or at the first commit", async () => {
  const { dir, git } = buildRepository(
    root,
    [
      { message: "One", files: ["a.txt"] },
      { message: "Two", files: ["a.txt"], tag: "v1.0.0" },
      { message: "Three", files: ["a.txt"] },
      { message: "Four", files: ["a.txt"] },
    ],
    "range",
  );
  const repo = await openRepository(dir);
  const read = async (options) => {
    const range = await resolveRange(repo, options);
    return { range, lines: firstLines(await readCommits(repo, range)) };
  };

  let { range, lines } = await read();
  assert.deepEqual([range.from, range.to, range.fromSource], ["v1.0.0", "HEAD", "last_tag"]);
  assert.deepEqual(lines, ["Three", "Four"]);

  // Tagging the release (an annotated tag here) keeps the range on the commits that release holds.
  git(["tag", "-a", "v1.1.0", "-m", "Release 1.1.0"]);
  ({ range, lines } = await read());
  assert.deepEqual([range.from, range.fromSource], ["v1.0.0", "last_tag"]);
  assert.deepEqual(lines, ["Three", "Four"]);

  assert.deepEqual((await read({ from: "v1.1.0" })).lines, []);
  assert.deepEqual((await read({ from: "HEAD~3", to: "v1.0.0" })).lines, ["Two"]);
  ({ range, lines } = await read({ to: "v1.0.0" }));
  assert.deepEqual([range.fromSource, lines], ["none", ["One", "Two"]]);
  assert.equal(range.fromCommit, null);

  const untagged = buildRepository(root, [{ message: "First", files: ["a.txt"] }, { message: "Second", files: ["a.txt"] }], "untagged");
  const other = await openRepository(untagged.dir);
  const whole = await resolveRange(other);
  assert.deepEqual([whole.from, whole.fromSource], [null, "none"]);
  assert.deepEqual(firstLines(await readCommits(other, whole)), ["First", "Second"]);
});

test("the folder and the refs are checked before git log runs: no option injection, plain messages", async () => {
  await assert.rejects(openRepository(path.join(root, "missing")), /there is no such folder\.$/);
  const file = path.join(root, "file.txt");
  writeFileSync(file, "not a folder");
  await assert.rejects(openRepository(file), /is not a folder\. Give the folder of a git repository\.$/);
  const plain = path.join(root, "plain");
  mkdirSync(plain);
  await assert.rejects(openRepository(plain), /plain is not inside a git repository\.$/);

  const { dir } = buildRepository(root, [{ message: "Only commit", files: ["a.txt"], tag: "v1.0.0" }], "refs");
  const repo = await openRepository(dir);
  await assert.rejects(resolveRange(repo, { from: "--output=pwned.txt" }), {
    name: "UserError",
    message: '--from must be a tag, branch or commit such as v1.2.0 or HEAD, not "--output=pwned.txt".',
  });
  await assert.rejects(resolveRange(repo, { to: "-p" }), /^UserError: --to must be a tag, branch or commit/);
  await assert.rejects(resolveRange(repo, { from: "v1.0.0\nHEAD" }), /--from must be a tag, branch or commit/);
  await assert.rejects(resolveRange(repo, { from: " " }), /--from needs a ref, such as v1\.2\.0 or HEAD\./);
  await assert.rejects(resolveRange(repo, { from: "v9.9.9" }), { message: 'Cannot find "v9.9.9" (--from) in this repository.' });
  await assert.rejects(resolveRange(repo, { to: "no-such-branch" }), { message: 'Cannot find "no-such-branch" (--to) in this repository.' });
  assert.equal(existsSync(path.join(dir, "pwned.txt")), false);
});

test("parseLog and splitMessage: file names kept as they are, commits without files, leading blank lines", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const output = `\x1e${a}\x1fFix the parser\r\n\r\nBody line\n\x1f\0\nsrc/parse.js\0dir with space/é.md\0\x1e${b}\x1f\n\nFirst line after blanks\nsecond line\x1f\0`;
  assert.deepEqual(parseLog(output), [
    { hash: a, short: "aaaaaaa", firstLine: "Fix the parser", body: "Body line", files: ["src/parse.js", "dir with space/é.md"] },
    { hash: b, short: "bbbbbbb", firstLine: "First line after blanks", body: "second line", files: [] },
  ]);
  assert.deepEqual(splitMessage(""), { firstLine: "", body: "" });
  assert.deepEqual(splitMessage("  Trim me  \n"), { firstLine: "Trim me", body: "" });
});
