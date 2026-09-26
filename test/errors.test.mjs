import assert from "node:assert/strict";
import test from "node:test";
import { planCommits, runPlan } from "../src/classify.mjs";
import { fixtureFetch, JevError } from "../src/jev.mjs";

globalThis.fetch = () => {
  throw new Error("Tests must not use the network.");
};

// One free-form commit and one prefixed one, so every run is exactly one request with two questions.
const plan = planCommits([
  { hash: "a".repeat(40), short: "aaaaaaa", firstLine: "Stop dropping the last row", body: "", files: ["src/csv.js"] },
  { hash: "b".repeat(40), short: "bbbbbbb", firstLine: "feat: add a --since option", body: "", files: ["src/cli.js"] },
]);

const okAnswers = () => ({
  model: "jev-1.13.0",
  answers: {
    c0_section: { type: "choice", choice: "fixed", confidence: 0.9, probabilities: { fixed: 0.92, changed: 0.08 } },
    c0_users: { type: "noul", noul: 0.95 },
  },
  usage: { input_tokens: 700, output_tokens: 20 },
});

const jevError = (status, message) => (error) =>
  error instanceof JevError && error.status === status && (message instanceof RegExp ? message.test(error.message) : error.message === message);

test("a missing key is a plain error, and no request is made", async () => {
  const { fetchImpl, calls } = fixtureFetch(okAnswers);
  for (const apiKey of ["", "   "]) {
    await assert.rejects(runPlan(plan, { apiKey, fetchImpl }), jevError(0, /^TYPESAFE_API_KEY is not set\./));
  }
  assert.equal(calls.length, 0);
});

test("401 and 422 stop the run at once with a plain message", async () => {
  const refused = fixtureFetch(() => 401);
  await assert.rejects(
    runPlan(plan, { apiKey: "test-key", fetchImpl: refused.fetchImpl }),
    jevError(401, "TypeSafe error: the API key was refused"),
  );
  assert.equal(refused.calls.length, 1);

  const invalid = fixtureFetch(() => 422);
  await assert.rejects(
    runPlan(plan, { apiKey: "test-key", fetchImpl: invalid.fetchImpl }),
    jevError(422, 'TypeSafe error: the request was invalid: {"error":"fixture"}'),
  );
  assert.equal(invalid.calls.length, 1);
});

test("429 and 529 are retried with backoff, then succeed or stop with a plain message", async () => {
  const limited = fixtureFetch((body, call) => (call === 1 ? 429 : okAnswers()));
  const result = await runPlan(plan, { apiKey: "test-key", fetchImpl: limited.fetchImpl, retries: 1 });
  assert.equal(limited.calls.length, 2);
  assert.deepEqual(result.summary, { commits: 2, listed: 2, internal: 0, review: 0, by_prefix: 1, asked: 1 });
  assert.equal(limited.calls[1].headers.authorization, "Bearer test-key");

  const busy = fixtureFetch(() => 529);
  await assert.rejects(
    runPlan(plan, { apiKey: "test-key", fetchImpl: busy.fetchImpl, retries: 1 }),
    jevError(529, "TypeSafe error: TypeSafe is overloaded; try again later"),
  );
  assert.equal(busy.calls.length, 2);
});

test("a request that takes too long stops with a plain timeout message", async () => {
  let calls = 0;
  // A slow server: it would answer after five seconds, which also keeps the event loop alive the way a socket does.
  const hanging = (url, init) => {
    calls++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify(okAnswers()))), 5_000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal.reason);
      });
    });
  };
  await assert.rejects(
    runPlan(plan, { apiKey: "test-key", fetchImpl: hanging, timeoutSeconds: 0.05, retries: 0 }),
    jevError(0, "Could not reach TypeSafe: timed out"),
  );
  assert.equal(calls, 1);
});

test("an answer that is not JSON, such as a proxy's sign-in page, stops with a plain message", async () => {
  const page = async () => new Response("<html>Sign in to the network</html>", { status: 200, headers: { "content-type": "text/html" } });
  await assert.rejects(runPlan(plan, { apiKey: "test-key", fetchImpl: page }), jevError(200, /^Could not read TypeSafe's answer: /));
});

test("an answer that is missing or malformed sends the commit to review, never to a section", async () => {
  const broken = fixtureFetch(() => ({
    model: "jev-1.13.0",
    answers: { c0_section: { type: "choice", choice: "breaking", confidence: 0.99, probabilities: { breaking: 1 } } },
    usage: { input_tokens: 700, output_tokens: 20 },
  }));
  const result = await runPlan(plan, { apiKey: "test-key", fetchImpl: broken.fetchImpl });
  const asked = result.entries.find((entry) => entry.decidedBy === "jev");
  assert.deepEqual([asked.outcome, asked.section, asked.reasons, asked.answer], ["review", null, ["no_answer"], null]);
  assert.equal(result.summary.review, 1);
  assert.deepEqual(result.usage, { requests: 1, input_tokens: 700, output_tokens: 20 });
});
