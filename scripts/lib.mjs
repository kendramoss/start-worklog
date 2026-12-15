// Pure helpers: no network, no disk. Covered by test/lib.test.mjs.

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86400000;

/** Local midnight, `offset` days from the day `now` falls on. Safe across clock changes. */
export const dayStart = (now, offset = 0) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);

export const dayLabel = (d, weekday = false) =>
  `${weekday ? DAY_NAMES[d.getDay()] + " " : ""}${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;

/** "8 – 13 Dec" in one month, "15 Nov – 7 Dec" across two. */
export const spanLabel = (from, to) =>
  from.getMonth() === to.getMonth() && from.getFullYear() === to.getFullYear()
    ? `${from.getDate()} – ${dayLabel(to)}`
    : `${dayLabel(from)} – ${dayLabel(to)}`;

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Four periods that never overlap, so no item is listed twice. */
export function periods(now) {
  const today = dayStart(now);
  const yesterday = dayStart(now, -1);
  const week = dayStart(now, -7);
  const month = dayStart(now, -30);
  return [
    { key: "today", title: `Today · ${dayLabel(today, true)}`, from: today, to: new Date(8.64e15), last: today },
    { key: "yesterday", title: `Yesterday · ${dayLabel(yesterday, true)}`, from: yesterday, to: today, last: yesterday },
    { key: "week", title: `This week · ${spanLabel(week, dayStart(now, -2))}`, from: week, to: yesterday, last: dayStart(now, -2) },
    { key: "month", title: `This month · ${spanLabel(month, dayStart(now, -8))}`, from: month, to: week, last: dayStart(now, -8) },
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
const skipName = (s) => lower(s).replace(/\/?\*?$/, "");

export function isSkipped(repo, skip = []) {
  const r = lower(repo);
  return skip.some((s) => r === lower(s) || r.startsWith(skipName(s) + "/"));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A recap that names a skipped owner or repo, for sessions started outside that repo.
 * Matches the owner, "owner/repo", or the repo name alone, as whole words.
 */
export function mentionsSkipped(text, skip = []) {
  const t = lower(text);
  return skip.some((s) => {
    const name = skipName(s);
    if (!name) return false;
    const words = name.includes("/") ? [name, name.split("/")[1]] : [name];
    return words.some((w) => new RegExp(`(^|[^a-z0-9_.-])${escapeRe(w)}($|[^a-z0-9_-])`).test(t));
  });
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
    pr.mergeable === "UNKNOWN" && "merge conflict not checked yet",
    pr.reviewDecision === "APPROVED" && "approved",
    pr.reviewDecision === "CHANGES_REQUESTED" && "changes requested",
  ].filter(Boolean);
}

/** Local branches whose commits still count: not the current one, not gone from the remote, not merged as a pull request. */
export function branchesToCount(branches, repo, mergedHeads = new Set()) {
  return branches.filter((b) => !b.current && !/\bgone\b/.test(b.track ?? "") &&
    !mergedHeads.has(`${lower(repo)}|${b.name}`));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * One item for a local folder with work that exists only on this computer, or null.
 * raw: { repo, dir, files: [{ path, isNew, at }], unpushed: [date], branches: [{ name, track, current, count, at }] }
 */
export function localItem(raw, mergedHeads) {
  const files = raw.files ?? [];
  const unpushed = raw.unpushed ?? [];
  const others = branchesToCount(raw.branches ?? [], raw.repo, mergedHeads).filter((b) => b.count > 0);
  if (!files.length && !unpushed.length && !others.length) return null;
  const parts = [];
  if (files.length) {
    // New files first: they are the easiest to lose.
    const sorted = [...files].sort((a, b) => Number(b.isNew) - Number(a.isNew));
    const names = sorted.slice(0, 3).map((f) => `${f.path}${f.isNew ? " (new)" : ""}`);
    if (files.length > 3) names.push(`+${files.length - 3} more`);
    parts.push(`${plural(files.length, "file")} not committed: ${names.join(", ")}`);
  }
  if (unpushed.length) parts.push(`${plural(unpushed.length, "commit")} not pushed`);
  if (others.length) {
    const count = others.reduce((n, b) => n + b.count, 0);
    const names = others.slice(0, 3).map((b) => `${b.name} (${b.count})`);
    if (others.length > 3) names.push(`+${others.length - 3} more`);
    parts.push(`${plural(count, "commit")} not pushed on other branches: ${names.join(", ")}`);
  }
  const times = [...files.map((f) => f.at), ...unpushed.map(Date.parse), ...others.map((b) => Date.parse(b.at))]
    .filter((t) => t > 0);
  return {
    kind: "local", repo: raw.repo, dir: raw.dir, title: parts.join("; "),
    // Only deleted files have no time: they were changed recently, so use the time of this check.
    at: new Date(Math.max(0, ...times) || raw.checkedAt || 0).toISOString(),
    opened: times.length ? new Date(Math.min(...times)).toISOString() : undefined,
    flags: unpushed.length || others.length ? ["not pushed"] : [],
  };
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

/** Whole days an open item has been waiting, counted from when it was opened. */
export const ageDays = (item, now) => {
  const t = Date.parse(item.opened ?? item.at);
  return Number.isNaN(t) ? 0 : Math.floor((dayStart(now) - dayStart(new Date(t))) / DAY_MS);
};

/** Link to the rest of a project's items in a period: a GitHub search, or the commit list. */
export function moreLink(items, isDone, period, now, users = []) {
  const repos = [...new Set(items.map((i) => i.repo).filter((r) => r?.includes("/")))];
  if (repos.length !== 1) return null;
  const from = ymd(period.from);
  const to = ymd(period.key === "today" ? now : period.last);
  if (items.some((i) => i.kind === "pr" || i.kind === "issue")) {
    const q = [`repo:${repos[0]}`, isDone ? `is:closed closed:${from}..${to}` : `is:open updated:${from}..${to}`];
    if (users.length === 1) q.push(`involves:${users[0]}`);
    return `https://github.com/search?type=issues&q=${encodeURIComponent(q.join(" "))}`;
  }
  if (items.some((i) => i.kind === "commit")) return `https://github.com/${repos[0]}/commits?since=${from}&until=${to}`;
  return null;
}

function renderList(items, limit, isDone, ctx) {
  const order = Object.keys(KINDS);
  const opened = (i) => i.opened ?? i.at;
  return groupByProject(items).flatMap(([project, all]) => {
    const sorted = [...all].sort(
      (a, b) =>
        (b.flags?.length ? 1 : 0) - (a.flags?.length ? 1 : 0) ||
        (isDone
          ? order.indexOf(a.kind) - order.indexOf(b.kind) || (a.at < b.at ? 1 : -1)
          : (opened(a) < opened(b) ? -1 : 1)),
    );
    const rest = total(sorted.slice(limit));
    const link = rest > 0 ? moreLink(all, isDone, ctx.period, ctx.now, ctx.users) : null;
    return [
      `- ${project}: ${countKinds(all)}`,
      ...sorted.slice(0, limit).map((i) => {
        const flags = i.flags?.length ? ` [${i.flags.join(", ")}]` : "";
        const age = !isDone && ageDays(i, ctx.now) >= 3 ? ` age ${ageDays(i, ctx.now)}d` : "";
        const where = i.dir ? ` (folder ${i.dir})` : "";
        return `  - ${i.kind}${i.number ? ` #${i.number}` : ""} ${verbOf(i, isDone)}: ${oneLine(i.title, 160)}${flags}${age}${i.url ? ` ${i.url}` : ""}${where}`;
      }),
      ...(rest > 0 ? [`  - +${rest} more${link ? ` ${link}` : ""}`] : []),
    ];
  });
}

/** Projects with their newest item, most recently changed first. */
export function projectsByChange(items) {
  const last = new Map();
  for (const i of items) {
    const was = last.get(i.project);
    // A commit count only says "some time before this week": an item with a real date wins over it.
    if (!was || (was.count && !i.count) || (!was.count === !i.count && was.at < i.at)) last.set(i.project, i);
  }
  return [...last.values()].sort((a, b) => (a.at < b.at ? 1 : -1))
    .map((i) => ({ project: i.project, at: i.at, approx: Boolean(i.count) }));
}

/** "Mon 9 Mar", with the year when it is over six months ago, so it cannot be read as a coming date. */
const dayWithYear = (d, now) => `${dayLabel(d, true)}${now - d > 182 * DAY_MS ? ` ${d.getFullYear()}` : ""}`;

export const VIEWS = {
  full: "Full worklog: today, yesterday, this week and this month",
  today: "Today only",
  yesterday: "Yesterday only",
  week: "This week only",
  month: "This month only",
  repos: "One project across every period",
};
const LIMITS = { today: 8, yesterday: 12, week: 8, month: 3 };
const PROJECT_LIMIT = 6;

/**
 * Plain text for Claude to summarise.
 * done / open: [{ kind, project, repo, number, title, url, at, opened, flags, labels, dir }]
 */
export function render({ now, done, open, reviews = [], recaps = [], problems = [], users = [] }, view = "full") {
  const list = periods(now);
  const shown = view in LIMITS ? list.filter((p) => p.key === view) : list;
  const inPeriod = (items, key) => items.filter((i) => periodOf(i.at, list) === key);
  const out = [`Worklog data, ${dayLabel(now, true)} ${now.getFullYear()}`, `VIEW: ${VIEWS[view] ?? VIEWS.full}`];

  const left = lastRecaps(recaps, list);
  if (left.length) {
    out.push("", "LEFT OFF (last recap written by Claude Code)");
    out.push(`- ${dayLabel(new Date(left[0].at), true)}, ${left[0].title}: ${oneLine(left[0].text)}`);
  }

  if (shown.some((p) => p.key === "yesterday") && !inPeriod(done, "yesterday").length) {
    // An older commit count has no exact day, so it cannot be the last day.
    const last = done.filter((i) => !i.count).map((i) => i.at).filter((at) => new Date(at) < list[1].from).sort().at(-1);
    if (last) out.push("", `NOTHING FINISHED YESTERDAY. Last day with finished work: ${dayLabel(new Date(last), true)}`);
  }

  if (reviews.length) {
    out.push("", "OTHERS ARE WAITING FOR YOUR REVIEW");
    for (const r of reviews) out.push(`- ${r.project} #${r.number}: ${oneLine(r.title, 140)} ${r.url}`);
  }

  if (view === "repos") {
    out.push("", "PROJECTS, most recently changed first");
    projectsByChange([...done, ...open]).forEach((p, i) =>
      out.push(`${i + 1}. ${p.project} · last changed ${p.approx ? "by " : ""}${dayWithYear(new Date(p.at), now)}`));
  }

  let any = false;
  for (const p of shown) {
    const d = inPeriod(done, p.key);
    const o = inPeriod(open, p.key);
    const r = p.key === "month" ? [] : left.slice(1).filter((x) => periodOf(x.at, list) === p.key);
    if (!d.length && !o.length && !r.length) continue;
    any = true;
    const ctx = { now, users, period: p };
    const limit = view === "repos" ? PROJECT_LIMIT : LIMITS[p.key];
    out.push("", `== ${p.title} ==`);
    if (d.length) out.push(`DONE (${total(d)})`, ...renderList(d, limit, true, ctx));
    if (o.length) out.push(`NOT DONE, last touched in this period (${o.length})`, ...renderList(o, limit, false, ctx));
    if (r.length) {
      out.push("SESSION RECAPS (true when written)");
      for (const x of r.slice(0, 8)) out.push(`- ${dayLabel(new Date(x.at))}, ${x.title}: ${oneLine(x.text, 260)}`);
      if (r.length > 8) out.push(`- +${r.length - 8} more`);
    }
  }
  if (!any) out.push("", `== ${shown.length === 1 ? shown[0].title : "All periods"} ==`, "(Nothing in this period)");

  const older = inPeriod(open, "older");
  if (older.length && view === "full") {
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
