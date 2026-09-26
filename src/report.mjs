// Formats results for people (the report, the dry run) and for programs (JSON). Every word printed comes from the
// commits or from the fixed text in this file; Jev returns only probabilities.
import { estimatePlan, PRICE_PER_MILLION, SECTIONS } from "./classify.mjs";
import { SECTION_TITLES } from "./changelog.mjs";

const REASONS = {
  unsure_section: "unclear which section",
  unsure_users: "unclear if users notice it",
  answers_disagree: "the section and the users answer disagree",
  empty_message: "the commit has no message",
  no_answer: "no answer from TypeSafe",
};

const LIST_LIMIT = 20;

const count = (n) => n.toLocaleString("en-US");
const plural = (n, word) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
const p2 = (value) => value.toFixed(2);
const round6 = (value) => Math.round(value * 1e6) / 1e6;

/** Dollars, with enough decimals to show a cost that is usually a fraction of a cent. */
export function money(cost) {
  if (cost === 0) return "$0";
  if (cost < 0.0001) return "under $0.0001";
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** "in v1.2.0..HEAD", or "up to HEAD (no tag before it)" when the range starts at the first commit. */
export function describeRange(range) {
  return range.fromSource === "none" ? `up to ${range.to} (no tag before it)` : `in ${range.from}..${range.to}`;
}

/** The sections Jev leaned to, highest first: the top one, and the others at 0.05 or more, at most three. */
function sectionAnswer(section) {
  const ranked = Object.entries(section.probabilities)
    .filter(([, value]) => typeof value === "number")
    .sort((a, b) => b[1] - a[1] || SECTIONS.indexOf(a[0]) - SECTIONS.indexOf(b[0]));
  const shown = ranked.filter(([, value], i) => i === 0 || value >= 0.05).slice(0, 3);
  return `${shown.map(([name, value]) => `${name} ${p2(value)}`).join(", ")} (confidence ${p2(section.confidence)})`;
}

function reviewLines(entry) {
  const lines = [`  ${entry.commit.short}  ${entry.commit.firstLine || "(no message)"}`];
  if (entry.answer) lines.push(`      ${sectionAnswer(entry.answer.section)} | affects users ${p2(entry.answer.users)}`);
  lines.push(`      ${entry.reasons.map((reason) => REASONS[reason] ?? reason).join(", ")}`);
  return lines;
}

function header(result, meta) {
  const { summary, usage } = result;
  const lines = [`commit-changelog: ${plural(summary.commits, "commit")} ${describeRange(meta.range)} (merge commits skipped)`];
  if (!summary.commits) return lines;
  if (usage.requests) {
    const cost = (usage.input_tokens * PRICE_PER_MILLION) / 1e6;
    lines.push(
      `Model ${result.model}, ${plural(usage.requests, "request")}, ${count(usage.input_tokens)} input tokens ` +
        `(about ${money(cost)}), threshold ${result.threshold}`,
    );
  } else if (summary.asked === 0) {
    lines.push("No request was sent to TypeSafe: no commit needed Jev.");
  }
  lines.push(
    "",
    `listed ${summary.listed}   internal ${summary.internal}   review ${summary.review}` +
      `   (${summary.by_prefix} placed by their conventional-commit prefix, ${summary.asked} asked)`,
  );
  return lines;
}

/**
 * The human-readable report: counts, the changelog section (or where it was written), the commits to review with
 * their probabilities, and a note on internal commits.
 */
export function formatReport(result, meta) {
  const { summary } = result;
  const lines = header(result, meta);
  if (!summary.commits) {
    if (meta.writeFile) lines.push(`Nothing was written to ${meta.writeFile}.`);
    return `${lines.join("\n")}\n`;
  }

  lines.push("");
  if (!meta.section.text) {
    lines.push(`No commit was listed, so there is no changelog section${meta.writeFile ? ` and nothing was written to ${meta.writeFile}` : ""}.`);
  } else if (meta.written) {
    lines.push(
      `${meta.written.created ? "Created" : "Updated"} ${meta.writeFile}: added the ${meta.heading} section with ` +
        `${count(meta.section.entries)} ${meta.section.entries === 1 ? "entry" : "entries"}.`,
    );
  } else {
    lines.push(meta.section.text.trimEnd());
  }

  const review = result.entries.filter((entry) => entry.outcome === "review");
  if (review.length) {
    lines.push("", "Review: these commits were not placed. Add them to the section by hand if they belong.");
    for (const entry of review) lines.push(...reviewLines(entry));
  }
  if (summary.internal && !meta.includeInternal) {
    lines.push("", `${plural(summary.internal, "internal commit")} not listed. --include-internal lists them under Internal.`);
  }
  return `${lines.join("\n")}\n`;
}

function commitJson(entry) {
  return {
    hash: entry.commit.hash,
    short: entry.commit.short,
    first_line: entry.commit.firstLine,
    files_changed: entry.commit.files.length,
    decided_by: entry.decidedBy,
    prefix: entry.prefix ? { type: entry.prefix.type, scope: entry.prefix.scope, breaking: entry.prefix.breaking } : null,
    outcome: entry.outcome,
    section: entry.section,
    reasons: entry.reasons,
    section_probabilities: entry.answer?.section.probabilities ?? null,
    section_confidence: entry.answer?.section.confidence ?? null,
    affects_users: entry.answer?.users ?? null,
  };
}

function rangeJson(range) {
  return {
    from: range.from,
    to: range.to,
    from_commit: range.fromCommit,
    to_commit: range.toCommit,
    from_source: range.fromSource,
  };
}

/** The report as JSON: the range, the section, every commit with its outcome and the raw probabilities. */
export function toJson(result, meta) {
  const cost = (result.usage.input_tokens * PRICE_PER_MILLION) / 1e6;
  return {
    tool: "commit-changelog",
    version: meta.version,
    range: rangeJson(meta.range),
    label: meta.label,
    date: meta.date,
    threshold: result.threshold,
    batch: meta.batch,
    include_internal: meta.includeInternal,
    model: result.model,
    summary: result.summary,
    usage: { ...result.usage, estimated_cost_usd: round6(cost) },
    section: meta.section.text,
    written: meta.written ? meta.writeFile : null,
    commits: result.entries.map(commitJson),
  };
}

/** What --dry-run prints: how each commit would be placed, the requests, the token estimate and one commit's questions. */
export function formatDryRun(plan, meta) {
  const estimate = estimatePlan(plan);
  const byPrefix = plan.entries.filter((entry) => entry.decidedBy === "prefix");
  const toAsk = plan.entries.filter((entry) => entry.decidedBy === "jev");
  const empty = plan.entries.filter((entry) => entry.decidedBy === "none");
  const lines = [
    "Dry run: nothing was sent to TypeSafe and nothing was written.",
    "",
    `${plural(plan.entries.length, "commit")} ${describeRange(meta.range)} (merge commits skipped)`,
  ];
  const width = Math.max(0, ...byPrefix.map((entry) => SECTION_TITLES[entry.section].length));
  const list = (entries, show) => {
    for (const entry of entries.slice(0, LIST_LIMIT)) lines.push(`    ${entry.commit.short}  ${show(entry)}`);
    if (entries.length > LIST_LIMIT) lines.push(`    and ${plural(entries.length - LIST_LIMIT, "more commit")}`);
  };
  if (byPrefix.length) {
    lines.push(`  ${count(byPrefix.length)} placed by their conventional-commit prefix:`);
    list(byPrefix, (entry) => `${SECTION_TITLES[entry.section].padEnd(width)}  ${entry.commit.firstLine}`);
  }
  if (empty.length) {
    lines.push(`  ${count(empty.length)} without a message, listed for review:`);
    list(empty, () => "(no message)");
  }
  if (toAsk.length) {
    lines.push(`  ${count(toAsk.length)} to ask Jev:`);
    list(toAsk, (entry) => entry.commit.firstLine);
  }
  lines.push("");
  if (!plan.requests.length) {
    lines.push("No request would be sent: no commit needs Jev.");
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    `${plural(plan.requests.length, "request")} to ${meta.model}, about ${count(estimate.tokens)} input tokens ` +
      `(${money(estimate.cost)} at $${PRICE_PER_MILLION} per million)`,
    "",
  );
  const [request] = plan.requests;
  const [target] = request.targets;
  lines.push(`Each commit sent gets two questions. For ${target.entry.commit.short}, which is \`commits[${target.at}]\` in its request:`);
  for (const suffix of ["section", "users"]) {
    const id = `${target.key}_${suffix}`;
    const question = request.body.questions[id];
    const options = question.type === "choice" ? `: ${Object.keys(question.criteria).join(", ")}` : "";
    lines.push(`  ${id} (${question.type}${options})`, `    ${question.instructions}`);
  }
  lines.push("", "Run with --dry-run --json to see every request body.");
  return `${lines.join("\n")}\n`;
}

/** What --dry-run --json prints: how each commit would be placed, the estimate, and every request body as it would be sent. */
export function dryRunJson(plan, meta) {
  const estimate = estimatePlan(plan);
  return {
    tool: "commit-changelog",
    version: meta.version,
    dry_run: true,
    range: rangeJson(meta.range),
    batch: meta.batch,
    model: meta.model,
    summary: {
      commits: plan.entries.length,
      by_prefix: plan.entries.filter((entry) => entry.decidedBy === "prefix").length,
      to_ask: plan.asked,
      requests: plan.requests.length,
    },
    estimated_input_tokens: estimate.tokens,
    estimated_cost_usd: round6(estimate.cost),
    commits: plan.entries.map((entry) => ({
      hash: entry.commit.hash,
      short: entry.commit.short,
      first_line: entry.commit.firstLine,
      decided_by: entry.decidedBy,
      section: entry.section,
    })),
    requests: plan.requests.map((request, i) => ({
      commits: request.targets.map((target) => target.entry.commit.short),
      estimated_tokens: estimate.perRequest[i],
      body: request.body,
    })),
  };
}
