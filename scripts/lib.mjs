// Pure helpers: no network, no disk. Covered by test/lib.test.mjs.

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Local midnight, `offset` days from the day `now` falls on. Safe across clock changes. */
export const dayStart = (now, offset = 0) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);

export const dayLabel = (d, weekday = false) =>
  `${weekday ? DAY_NAMES[d.getDay()] + " " : ""}${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;

/** Four periods that never overlap, so no item is listed twice. */
export function periods(now) {
  const today = dayStart(now);
  const yesterday = dayStart(now, -1);
  const week = dayStart(now, -7);
  const month = dayStart(now, -30);
  const span = (from, to) => `${dayLabel(from)} – ${dayLabel(to)}`;
  return [
    { key: "today", title: `TODAY SO FAR · ${dayLabel(today, true)}`, from: today, to: new Date(8.64e15) },
    { key: "yesterday", title: `YESTERDAY · ${dayLabel(yesterday, true)}`, from: yesterday, to: today },
    { key: "week", title: `EARLIER THIS WEEK · ${span(week, dayStart(now, -2))}`, from: week, to: yesterday },
    { key: "month", title: `EARLIER THIS MONTH · ${span(month, dayStart(now, -8))}`, from: month, to: week },
  ];
}

/** Key of the period a date falls in, or "older". */
export function periodOf(date, list) {
  const t = new Date(date).getTime();
  return list.find((p) => t >= p.from.getTime() && t < p.to.getTime())?.key ?? "older";
}

/** Split a range into equal parts: one GitHub search returns at most 1,000 results. */
export function slices(from, to, parts) {
  const step = (to - from) / parts;
  return Array.from({ length: parts }, (_, i) => [
    new Date(from.getTime() + step * i),
    new Date(from.getTime() + step * (i + 1) - 1000),
  ]);
}

export const uniqueBy = (items, key) => [...new Map(items.map((x) => [key(x), x])).values()];

const lower = (s) => (s ?? "").toLowerCase();

export function isSkipped(repo, skip = []) {
  const r = lower(repo);
  return skip.some((s) => r === lower(s) || r.startsWith(lower(s).replace(/\/?\*?$/, "/")));
}

/** Closed issues that count as the user's work: finished, and closed by or assigned to them. */
export function myFinishedIssues(issues, users) {
  const me = new Set(users.map(lower));
  return issues.filter((i) => {
    if (i.stateReason === "NOT_PLANNED" || i.stateReason === "DUPLICATE") return false;
    const closer = i.timelineItems?.nodes?.[0]?.actor?.login;
    return me.has(lower(closer)) || (i.assignees?.nodes ?? []).some((a) => me.has(lower(a.login)));
  });
}

/** An issue closed by a listed pull request is the same piece of work: show the pull request only. */
export function dropIssuesCoveredByPrs(issues, prs) {
  const covered = new Set(
    prs.flatMap((p) =>
      (p.closingIssuesReferences?.nodes ?? []).map((i) => `${i.repository.nameWithOwner}#${i.number}`)),
  );
  return issues.filter((i) => !covered.has(`${i.repository.nameWithOwner}#${i.number}`));
}

/**
 * Keep only commits made outside pull requests; the others repeat the same work.
 * Older commits are known only as a count per repo, so a count is dropped if a pull request was merged there in that period.
 */
export function commitsWithoutPrs(commits, prs, list) {
  const covered = new Set(prs.map((p) => `${periodOf(p.mergedAt, list)}|${p.repository.nameWithOwner}`));
  return commits.filter((c) => (c.count ? !covered.has(`${periodOf(c.at, list)}|${c.repo}`) : !c.inPr));
}

/** Check the settings. A wrong value is reported and its default used, so one typo does not stop the worklog. */
export function readConfig(raw) {
  const config = { users: [], skip: [], names: {}, folders: ["~"], recaps: true };
  const problems = [];
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const isList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim());
  const checks = {
    users: [isList, "a list of names"], skip: [isList, "a list of names"], folders: [isList, "a list of folders"],
    names: [(v) => isObject(v) && Object.values(v).every((x) => typeof x === "string"), "pairs of repo and name"],
    recaps: [(v) => typeof v === "boolean", "true or false"],
  };
  if (!isObject(raw)) return { config, problems: ["must be a JSON object"] };
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(checks, key)) problems.push(`"${key}" is not a setting`);
    // A single name is clear enough: treat it as a list of one.
    else if (Array.isArray(config[key]) && isList([value])) config[key] = [value];
    else if (checks[key][0](value)) config[key] = value;
    else problems.push(`"${key}" must be ${checks[key][1]}`);
  }
  return { config, problems };
}

/** Name to show for each repo: the one from settings, else the repo name, with the owner if two repos share it. */
export function projectNames(repos, names = {}) {
  const chosen = new Map(Object.entries(names).map(([k, v]) => [lower(k), v]));
  const short = (r) => r.split("/").at(-1);
  const unique = [...new Map(repos.map((r) => [lower(r), r])).values()];
  const clashes = (r) => unique.filter((x) => x.includes("/") && lower(short(x)) === lower(short(r))).length > 1;
  return new Map(repos.map((r) => [r, chosen.get(lower(r)) ?? (clashes(r) ? r : short(r))]));
}

export function prFlags(pr) {
  const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  return [
    pr.isDraft && "draft",
    (checks === "FAILURE" || checks === "ERROR") && "checks failing",
    checks === "PENDING" && "checks running",
    pr.mergeable === "CONFLICTING" && "merge conflict",
    pr.reviewDecision === "APPROVED" && "approved",
    pr.reviewDecision === "CHANGES_REQUESTED" && "changes requested",
  ].filter(Boolean);
}

/** Last recap of each session within each period, newest first. */
export function lastRecaps(recaps, list) {
  const latest = new Map();
  for (const r of recaps) {
    const key = `${periodOf(r.at, list)}|${r.session}`;
    if (!latest.has(key) || latest.get(key).at < r.at) latest.set(key, r);
  }
  return [...latest.values()].sort((a, b) => (a.at < b.at ? 1 : -1));
}

export const oneLine = (s, max = 400) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function groupByProject(items) {
  const map = new Map();
  for (const i of items) map.set(i.project, [...(map.get(i.project) ?? []), i]);
  return [...map].sort((a, b) => total(b[1]) - total(a[1]));
}

// A commit entry can stand for many commits; everything else counts as one.
const total = (items) => items.reduce((n, i) => n + (i.count ?? 1), 0);

const KINDS = { pr: "pull request", issue: "issue", commit: "commit", local: "local folder" };
const countKinds = (items) =>
  Object.entries(KINDS)
    .map(([k, word]) => [total(items.filter((i) => i.kind === k)), word])
    .filter(([n]) => n)
    .map(([n, word]) => plural(n, word))
    .join(", ");

const BUG = /\b(bug|defect|regression|security)\b/i;
const FIX_TITLE = /^\s*(fix|fixes|fixed|hotfix)\b|\bbug\b/i;

/**
 * One word for what happened to an item, so the worklog does not have to guess.
 * Done: fixed (a bug label or a "Fix ..." title), changed (other pull requests and commits), done (other issues).
 * A commit count has no title to read, so it is always changed.
 * Not done: planned (issue), waiting (pull request), not committed / not pushed (local folder).
 */
export function verbOf(item, isDone) {
  if (item.kind === "local") return item.flags?.includes("not pushed") ? "not pushed" : "not committed";
  if (!isDone) return item.kind === "pr" ? "waiting" : "planned";
  const fixed = (item.labels ?? []).some((l) => BUG.test(l)) || (!item.count && FIX_TITLE.test(item.title ?? ""));
  if (fixed) return "fixed";
  return item.kind === "issue" ? "done" : "changed";
}

function renderList(items, perProject, isDone) {
  if (!items.length) return ["- Nothing"];
  const order = Object.keys(KINDS);
  return groupByProject(items).flatMap(([project, all]) => {
    const sorted = [...all].sort(
      (a, b) =>
        (b.flags?.length ? 1 : 0) - (a.flags?.length ? 1 : 0) ||
        order.indexOf(a.kind) - order.indexOf(b.kind) ||
        (a.at < b.at ? 1 : -1),
    );
    const rest = total(sorted.slice(perProject));
    return [
      `- ${project}: ${countKinds(all)}`,
      ...sorted.slice(0, perProject).map((i) => {
        const flags = i.flags?.length ? ` [${i.flags.join(", ")}]` : "";
        return `  - ${i.kind}${i.number ? ` #${i.number}` : ""} ${verbOf(i, isDone)}: ${oneLine(i.title, 140)}${flags}${i.url ? ` ${i.url}` : ""}`;
      }),
      ...(rest > 0 ? [`  - +${rest} more`] : []),
    ];
  });
}

const LIMITS = { today: 8, yesterday: 12, week: 8, month: 3 };

/**
 * Plain text for Claude to summarise.
 * done / open: [{ kind, project, number, title, url, at, flags }]
 */
export function render({ now, done, open, reviews = [], recaps = [], problems = [] }) {
  const list = periods(now);
  const inPeriod = (items, key) => items.filter((i) => periodOf(i.at, list) === key);
  const out = [`Worklog data, ${dayLabel(now, true)} ${now.getFullYear()}`];

  const left = lastRecaps(recaps, list);
  if (left.length) {
    out.push("", "LEFT OFF (last recap written by Claude Code)");
    out.push(`- ${dayLabel(new Date(left[0].at), true)}, ${left[0].title}: ${oneLine(left[0].text)}`);
  }

  if (reviews.length) {
    out.push("", "OTHERS ARE WAITING FOR YOUR REVIEW");
    for (const r of reviews) out.push(`- ${r.project} #${r.number}: ${oneLine(r.title, 140)} ${r.url}`);
  }

  for (const p of list) {
    const d = inPeriod(done, p.key);
    const o = inPeriod(open, p.key);
    const r = p.key === "month" ? [] : left.slice(1).filter((x) => periodOf(x.at, list) === p.key);
    if (p.key === "today" && !d.length && !o.length && !r.length) continue;
    out.push("", `== ${p.title} ==`);
    if (p.key === "yesterday" && !d.length) {
      // An older commit count has no exact day, so it cannot be the last day.
      const last = done.filter((i) => !i.count).map((i) => i.at).filter((at) => new Date(at) < p.from).sort().at(-1);
      if (last) out.push(`(Nothing finished yesterday. Last day with finished work: ${dayLabel(new Date(last), true)})`);
    }
    out.push(`DONE (${total(d)})`, ...renderList(d, LIMITS[p.key], true));
    out.push(`NOT DONE, last touched in this period (${o.length})`, ...renderList(o, LIMITS[p.key], false));
    if (r.length) {
      out.push("SESSION RECAPS (true when written)");
      for (const x of r.slice(0, 8)) out.push(`- ${dayLabel(new Date(x.at))}, ${x.title}: ${oneLine(x.text, 260)}`);
      if (r.length > 8) out.push(`- +${r.length - 8} more`);
    }
  }

  const older = inPeriod(open, "older");
  if (older.length) {
    out.push("", `== NOT DONE, untouched for over 30 days (${older.length}) ==`);
    for (const [project, items] of groupByProject(older)) out.push(`- ${project}: ${countKinds(items)}`);
  }
  if (problems.length) out.push("", "COULD NOT CHECK", ...problems.map((p) => `- ${oneLine(p, 200)}`));
  return out.join("\n");
}

/** A saved worklog can be shown again if it was made today, at most `maxAgeMs` ago, and after the settings last changed. */
export function savedIsFresh({ savedAt, settingsChangedAt = 0, now, maxAgeMs }) {
  if (!savedAt || savedAt > now.getTime() || savedAt < settingsChangedAt) return false;
  return now.getTime() - savedAt <= maxAgeMs && savedAt >= dayStart(now).getTime();
}
