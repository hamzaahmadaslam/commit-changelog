import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanBody,
  decide,
  estimateTokens,
  MAX_BODY_CHARS,
  planCommits,
  readAnswer,
  STATE_BUDGET,
  stateEntry,
} from "../src/classify.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

/** A commit as the git reader returns it. */
const commit = (firstLine, body = "", files = []) => ({ hash: "a".repeat(40), short: "aaaaaaa", firstLine, body, files });

const SECTION_CRITERIA = {
  added: "A new feature, command, option, setting or supported platform that users did not have before.",
  changed: "A change to how existing features behave, look or perform, or to defaults or requirements, that users notice.",
  deprecated: "A feature that still works but is announced as going away in a later release.",
  removed: "A feature, option or supported platform that users had before is taken away.",
  fixed: "A bug fix: something users could run into did not work as intended and now does.",
  security: "A fix for a security vulnerability, or a change that protects users against an attack or a data leak.",
  internal:
    "Nothing users of the software notice: tests, refactoring, code style, comments, documentation, build or CI setup, development tooling or repository housekeeping.",
};
const USERS_CRITERIA = {
  true: "Users can notice it: behaviour, output, interface, options, defaults, performance, compatibility or requirements change, or a bug or vulnerability they could run into is fixed.",
  false:
    "Only developers notice it: it changes tests, code structure or style, comments, documentation, build or CI setup, or development tooling, and the software works the same for its users.",
};
const sectionQuestion = (at) =>
  `\`commits[${at}]\` is one commit from the history of a software project: its subject line, its message body when it has one, and the names of the files it changed. In which section of the project's changelog does this change belong?`;
const usersQuestion = (at) =>
  `Does the change in \`commits[${at}]\` affect the people who use the software, rather than only the people who develop it?`;

test("the request body: free-form commits as the state, two questions each; prefixed commits are not sent", () => {
  const plan = planCommits(
    [
      commit("feat: add a --since option", "", ["src/export.js"]),
      commit("Stop dropping the last row", "The writer closed the stream too early.", ["src/csv.js", "test/csv.test.js"]),
      commit("docs: explain the config file", "", ["README.md"]),
      commit("Tidy up"),
    ],
    { batch: 20, model: "jev-latest" },
  );
  assert.equal(plan.asked, 2);
  assert.deepEqual(
    plan.entries.map((entry) => [entry.decidedBy, entry.outcome, entry.section]),
    [
      ["prefix", "listed", "added"],
      ["jev", null, null],
      ["prefix", "internal", "internal"],
      ["jev", null, null],
    ],
  );
  assert.equal(plan.requests.length, 1);
  assert.deepEqual(plan.requests[0].body, {
    model: "jev-latest",
    state: {
      commits: [
        { subject: "Stop dropping the last row", body: "The writer closed the stream too early.", changed_files: ["src/csv.js", "test/csv.test.js"] },
        { subject: "Tidy up", changed_files: [] },
      ],
    },
    questions: {
      c0_section: { type: "choice", instructions: sectionQuestion(0), criteria: SECTION_CRITERIA },
      c0_users: { type: "noul", instructions: usersQuestion(0), criteria: USERS_CRITERIA },
      c1_section: { type: "choice", instructions: sectionQuestion(1), criteria: SECTION_CRITERIA },
      c1_users: { type: "noul", instructions: usersQuestion(1), criteria: USERS_CRITERIA },
    },
  });
  assert.deepEqual(Object.keys(plan.requests[0].body.questions.c0_section.criteria), [
    "added",
    "changed",
    "deprecated",
    "removed",
    "fixed",
    "security",
    "internal",
  ]);
});

test("batching: at most --batch commits per request, ids numbered across the run, the state under the budget", () => {
  const commits = Array.from({ length: 45 }, (_, i) => commit(`Change number ${i + 1}`, "", [`src/file-${i + 1}.js`]));
  commits.splice(10, 0, commit("fix: a prefixed commit in between"));
  const plan = planCommits(commits, { batch: 20 });
  assert.deepEqual(
    plan.requests.map((request) => request.targets.length),
    [20, 20, 5],
  );
  assert.deepEqual(
    plan.requests.map((request) => [request.targets[0].key, request.targets.at(-1).key]),
    [
      ["c0", "c19"],
      ["c20", "c39"],
      ["c40", "c44"],
    ],
  );
  // Positions restart in every request; ids do not.
  assert.deepEqual(
    plan.requests[1].targets.slice(0, 2).map((target) => [target.key, target.at]),
    [
      ["c20", 0],
      ["c21", 1],
    ],
  );
  assert.equal(Object.keys(plan.requests[2].body.questions).length, 10);
  assert.ok(plan.requests.every((request) => request.body.state.commits.every((entry) => !entry.subject.startsWith("fix:"))));

  // Long bodies and many files: requests split by size before they reach the batch size.
  const heavy = Array.from({ length: 50 }, (_, i) =>
    commit(`Heavy change ${i}`, "word ".repeat(400), Array.from({ length: 30 }, (_, f) => `src/some/long/folder/name/file-${f}.js`)),
  );
  const split = planCommits(heavy, { batch: 50 });
  assert.ok(split.requests.length > 1);
  for (const request of split.requests) assert.ok(estimateTokens(JSON.stringify(request.body.state)) <= STATE_BUDGET);
  assert.equal(split.requests.reduce((sum, request) => sum + request.targets.length, 0), 50);
});

test("what is sent: no trailer lines that name a person, masked addresses, at most 20 file names, bodies cut", () => {
  const body = [
    "The export now streams rows.",
    "",
    "Reported by jane.doe@example.org in the forum; needs lodash@4.17.21.",
    "",
    "Signed-off-by: Test Author <test@example.com>",
    "Reviewed-by: Someone Else <someone@example.net>",
    "Refs: #12",
  ].join("\n");
  const files = Array.from({ length: 25 }, (_, i) => `src/file-${i}.js`);
  const entry = stateEntry(commit("Stream rows (thanks bob@example.com)", body, files));
  assert.deepEqual(entry, {
    subject: "Stream rows (thanks [email])",
    body: "The export now streams rows.\n\nReported by [email] in the forum; needs lodash@4.17.21.\n\nRefs: #12",
    changed_files: files.slice(0, 20),
    more_changed_files: 5,
  });

  const long = cleanBody(`Start ${"lorem ipsum ".repeat(300)}end`);
  assert.ok(long.length <= MAX_BODY_CHARS + 6, `cut to about ${MAX_BODY_CHARS} characters, not ${long.length}`);
  assert.ok(long.endsWith(" [...]") && long.startsWith("Start lorem"));
  assert.equal(cleanBody("\n\nOne.\n\n\n\nTwo.\n"), "One.\n\nTwo.");
  assert.deepEqual(stateEntry(commit("Only a subject")), { subject: "Only a subject", changed_files: [] });
});

const answer = (choice, confidence, users) => ({ section: { choice, confidence, probabilities: { [choice]: confidence } }, users });

test("decide: listed, internal and review at, above and below the threshold", () => {
  const listed = (section) => ({ outcome: "listed", section, reasons: [] });
  const review = (section, ...reasons) => ({ outcome: "review", section, reasons });
  // At the threshold counts; float noise on 1 - users does not move an answer that sits on it.
  assert.deepEqual(decide(answer("fixed", 0.8, 0.8), 0.8), listed("fixed"));
  assert.deepEqual(decide(answer("internal", 0.8, 0.2), 0.8), { outcome: "internal", section: "internal", reasons: [] });
  // Just below it goes to review, with the reason.
  assert.deepEqual(decide(answer("fixed", 0.79, 0.95), 0.8), review("fixed", "unsure_section"));
  assert.deepEqual(decide(answer("fixed", 0.95, 0.79), 0.8), review("fixed", "unsure_users"));
  assert.deepEqual(decide(answer("internal", 0.95, 0.21), 0.8), review("internal", "unsure_users"));
  assert.deepEqual(decide(answer("changed", 0.5, 0.5), 0.8), review("changed", "unsure_section", "unsure_users"));
  // Confident answers that contradict each other go to review.
  assert.deepEqual(decide(answer("internal", 0.95, 0.92), 0.8), review("internal", "answers_disagree"));
  assert.deepEqual(decide(answer("added", 0.95, 0.05), 0.8), review("added", "answers_disagree"));
  // A stricter threshold sends the same answer to review; a looser one lists it.
  assert.equal(decide(answer("security", 0.85, 0.9), 0.9).outcome, "review");
  assert.equal(decide(answer("security", 0.85, 0.9), 0.85).outcome, "listed");
});

test("readAnswer rejects missing, unknown or out-of-range answers", () => {
  const good = {
    c3_section: { type: "choice", choice: "fixed", confidence: 0.9, probabilities: { fixed: 0.92, changed: 0.08 } },
    c3_users: { type: "noul", noul: 0.94 },
  };
  assert.deepEqual(readAnswer(good, "c3"), {
    section: { choice: "fixed", confidence: 0.9, probabilities: { fixed: 0.92, changed: 0.08 } },
    users: 0.94,
  });
  assert.equal(readAnswer(good, "c4"), null);
  assert.equal(readAnswer({ ...good, c3_users: { type: "noul", noul: 1.2 } }, "c3"), null);
  assert.equal(readAnswer({ ...good, c3_section: { ...good.c3_section, choice: "breaking" } }, "c3"), null);
  assert.equal(readAnswer({ ...good, c3_section: { ...good.c3_section, probabilities: null } }, "c3"), null);
  assert.equal(readAnswer(undefined, "c3"), null);
});
