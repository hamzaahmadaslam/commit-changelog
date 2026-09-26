// Places every commit of the range: listed in a changelog section, internal, or review. A commit with a known
// conventional-commit prefix is placed by its prefix. The others are sent to Jev, up to --batch commits per
// request, with two questions each, and code decides from the answers. The thresholds live here, in code.
import { sectionFromPrefix } from "./conventional.mjs";
import { askJev, choice, DEFAULT_MODEL, noul } from "./jev.mjs";

export const DEFAULT_THRESHOLD = 0.8;
export const DEFAULT_BATCH = 20;
export const MAX_BATCH = 50;
export const DEFAULT_TIMEOUT_SECONDS = 10;
/** Estimated tokens of state per request. TypeSafe allows 32k for the state plus the longest question. */
export const STATE_BUDGET = 16_000;
/** How much of a message body is sent, in characters. */
export const MAX_BODY_CHARS = 1_200;
/** How many changed file names are sent per commit; the rest are only counted. */
export const MAX_FILES = 20;
/** US dollars per million input tokens for jev-1.13. Output tokens are free. */
export const PRICE_PER_MILLION = 0.042;
const CONCURRENCY = 4;

/** The Keep a Changelog 1.1.0 types of change in the order it lists them, then internal. */
export const SECTIONS = ["added", "changed", "deprecated", "removed", "fixed", "security", "internal"];

export const SECTION_OPTIONS = {
  added: "A new feature, command, option, setting or supported platform that users did not have before.",
  changed: "A change to how existing features behave, look or perform, or to defaults or requirements, that users notice.",
  deprecated: "A feature that still works but is announced as going away in a later release.",
  removed: "A feature, option or supported platform that users had before is taken away.",
  fixed: "A bug fix: something users could run into did not work as intended and now does.",
  security: "A fix for a security vulnerability, or a change that protects users against an attack or a data leak.",
  internal:
    "Nothing users of the software notice: tests, refactoring, code style, comments, documentation, build or CI setup, development tooling or repository housekeeping.",
};

export const USERS_CRITERIA = {
  true: "Users can notice it: behaviour, output, interface, options, defaults, performance, compatibility or requirements change, or a bug or vulnerability they could run into is fixed.",
  false:
    "Only developers notice it: it changes tests, code structure or style, comments, documentation, build or CI setup, or development tooling, and the software works the same for its users.",
};

/** A rough token count: about four characters per token, which fits English text. Used for batching and estimates. */
export function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

// An address with a dotted domain that ends in letters: "name@example.com", not "package@1.2.3".
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/g;
// A trailer line that names a person by address, such as "Signed-off-by: Name <name@example.com>".
const EMAIL_TRAILER = /^[A-Za-z][\w-]*:.*<[^<>\s]+@[^<>\s]+>$/;

/** Replaces email addresses with [email]. */
export function maskEmails(text) {
  return text.replace(EMAIL, "[email]");
}

/**
 * The message body as it is sent: trailer lines that carry an email address are dropped, other addresses are
 * masked, runs of blank lines are shortened, and the text is cut at MAX_BODY_CHARS on a word boundary.
 */
export function cleanBody(body) {
  const kept = body.split("\n").filter((line) => !EMAIL_TRAILER.test(line.trim()));
  let text = maskEmails(kept.join("\n")).replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > MAX_BODY_CHARS) {
    const cut = text.slice(0, MAX_BODY_CHARS);
    const space = cut.search(/\s\S*$/);
    text = `${(space > MAX_BODY_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()} [...]`;
  }
  return text;
}

/** What Jev sees of one commit: first line, cleaned body and up to MAX_FILES changed file names. No hash, author or date. */
export function stateEntry(commit) {
  const entry = { subject: maskEmails(commit.firstLine) };
  const body = cleanBody(commit.body);
  if (body) entry.body = body;
  entry.changed_files = commit.files.slice(0, MAX_FILES);
  if (commit.files.length > MAX_FILES) entry.more_changed_files = commit.files.length - MAX_FILES;
  return entry;
}

/** The two questions asked about the commit at `commits[at]` in the state. `key` prefixes the question ids. */
export function questionsFor(key, at) {
  const self = `\`commits[${at}]\``;
  return {
    [`${key}_section`]: choice(
      `${self} is one commit from the history of a software project: its subject line, its message body when it has one, and the names of the files it changed. In which section of the project's changelog does this change belong?`,
      SECTION_OPTIONS,
    ),
    [`${key}_users`]: noul(
      `Does the change in ${self} affect the people who use the software, rather than only the people who develop it?`,
      USERS_CRITERIA,
    ),
  };
}

/** Tokens an entry takes up inside the JSON state, quotes and escapes included. */
const entryTokens = (entry) => estimateTokens(JSON.stringify(entry));

/**
 * Sorts the commits into the ones placed without Jev (by prefix, or an empty message) and the ones to ask, and
 * groups the ones to ask into requests of up to `batch` commits whose state stays under STATE_BUDGET. Every entry
 * keeps its commit, so the report can list them in history order.
 */
export function planCommits(commits, { batch = DEFAULT_BATCH, model = DEFAULT_MODEL } = {}) {
  const entries = commits.map((commit) => {
    if (!commit.firstLine) {
      return { commit, decidedBy: "none", prefix: null, outcome: "review", section: null, reasons: ["empty_message"], answer: null };
    }
    const prefix = sectionFromPrefix(commit.firstLine, commit.body);
    if (prefix) {
      const outcome = prefix.section === "internal" ? "internal" : "listed";
      return { commit, decidedBy: "prefix", prefix, outcome, section: prefix.section, reasons: [], answer: null };
    }
    return { commit, decidedBy: "jev", prefix: null, outcome: null, section: null, reasons: [], answer: null };
  });

  const asked = entries.filter((entry) => entry.decidedBy === "jev").map((entry, n) => ({ entry, key: `c${n}`, state: stateEntry(entry.commit) }));
  const requests = [];
  let i = 0;
  while (i < asked.length) {
    const group = [asked[i]];
    let tokens = entryTokens(asked[i].state);
    let j = i + 1;
    while (j < asked.length && group.length < batch) {
      const more = entryTokens(asked[j].state);
      if (tokens + more > STATE_BUDGET) break;
      tokens += more;
      group.push(asked[j++]);
    }
    const questions = {};
    const targets = group.map((item, at) => {
      Object.assign(questions, questionsFor(item.key, at));
      return { key: item.key, at, entry: item.entry };
    });
    requests.push({ targets, body: { model, state: { commits: group.map((item) => item.state) }, questions } });
    i = j;
  }
  return { entries, requests, asked: asked.length };
}

/** Estimated input tokens and cost of a plan, for --dry-run. */
export function estimatePlan(plan) {
  const perRequest = plan.requests.map((request) => estimateTokens(JSON.stringify(request.body)));
  const tokens = perRequest.reduce((sum, n) => sum + n, 0);
  return { perRequest, tokens, cost: (tokens * PRICE_PER_MILLION) / 1e6 };
}

const isProbability = (value) => typeof value === "number" && value >= 0 && value <= 1;

/** The two answers for one commit from a response, or null when either is missing or malformed. */
export function readAnswer(answers, key) {
  const section = answers?.[`${key}_section`];
  const users = answers?.[`${key}_users`]?.noul;
  if (!isProbability(users)) return null;
  if (!SECTIONS.includes(section?.choice) || !isProbability(section.confidence)) return null;
  if (!section.probabilities || typeof section.probabilities !== "object") return null;
  return { section: { choice: section.choice, confidence: section.confidence, probabilities: section.probabilities }, users };
}

// Rounding keeps float noise (1 - 0.8 is 0.19999999999999996) from moving an answer that sits on the threshold.
const round = (value) => Math.round(value * 1e6) / 1e6;

/**
 * Places one commit from its answers. The section counts only when its confidence is at or above `threshold`; the
 * users answer counts as yes at or above `threshold` and as no at or below 1 - `threshold`.
 *   listed:   a confident section other than internal, and a confident yes.
 *   internal: a confident internal, and a confident no.
 *   review:   anything else, with the reasons.
 */
export function decide(answer, threshold = DEFAULT_THRESHOLD) {
  const { section, users } = answer;
  const sure = round(section.confidence) >= threshold;
  const yes = round(users) >= threshold;
  const no = round(1 - users) >= threshold;
  const internal = section.choice === "internal";
  if (sure && !internal && yes) return { outcome: "listed", section: section.choice, reasons: [] };
  if (sure && internal && no) return { outcome: "internal", section: "internal", reasons: [] };
  const reasons = [];
  if (!sure) reasons.push("unsure_section");
  if (!yes && !no) reasons.push("unsure_users");
  if (sure && ((internal && yes) || (!internal && no))) reasons.push("answers_disagree");
  return { outcome: "review", section: section.choice, reasons };
}

/** Runs `worker` over `items` with at most `limit` at a time; stops starting new work after the first failure. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await worker(items[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(lanes);
  return results;
}

/** Counts of a finished run. */
export function summarize(entries) {
  const summary = { commits: entries.length, listed: 0, internal: 0, review: 0, by_prefix: 0, asked: 0 };
  for (const entry of entries) {
    summary[entry.outcome]++;
    if (entry.decidedBy === "prefix") summary.by_prefix++;
    if (entry.decidedBy === "jev") summary.asked++;
  }
  return summary;
}

/**
 * Sends every request in the plan (four at a time) and places every commit:
 * { model, threshold, entries: [{ commit, decidedBy, prefix, outcome, section, reasons, answer }], summary, usage }.
 * Entries are in history order. A plan without requests makes no call and needs no key. Any TypeSafe error
 * (missing key, 401, 422, 429 or 529 after retries, timeout) stops the run with a JevError.
 */
export async function runPlan(plan, options = {}) {
  const {
    threshold = DEFAULT_THRESHOLD,
    apiKey,
    model = DEFAULT_MODEL,
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    retries = 3,
    fetchImpl,
    onProgress,
  } = options;
  let done = 0;
  const responses = await mapLimit(plan.requests, CONCURRENCY, async (request) => {
    const response = await askJev(request.body.state, request.body.questions, {
      apiKey,
      model,
      timeoutMs: timeoutSeconds * 1000,
      retries,
      fetchImpl,
    });
    onProgress?.(++done, plan.requests.length);
    return response;
  });

  const outcomes = new Map();
  plan.requests.forEach((request, i) => {
    for (const { key, entry } of request.targets) {
      const answer = readAnswer(responses[i].answers, key);
      outcomes.set(entry, answer ? { answer, ...decide(answer, threshold) } : { answer: null, outcome: "review", section: null, reasons: ["no_answer"] });
    }
  });
  const entries = plan.entries.map((entry) => (outcomes.has(entry) ? { ...entry, ...outcomes.get(entry) } : entry));
  const usage = {
    requests: responses.length,
    input_tokens: responses.reduce((sum, r) => sum + (Number(r.usage?.input_tokens) || 0), 0),
    output_tokens: responses.reduce((sum, r) => sum + (Number(r.usage?.output_tokens) || 0), 0),
  };
  return { model: responses[0]?.model ?? model, threshold, entries, summary: summarize(entries), usage };
}
