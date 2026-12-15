#!/usr/bin/env node
// Collects the last 30 days of work and prints it as text. Read-only: it never
// changes a repo, and it sends nothing anywhere except queries to GitHub.
import { execFile, spawn } from "node:child_process";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "./lib.mjs";

const now = new Date();
const monthStart = lib.dayStart(now, -30);
const weekStart = lib.dayStart(now, -7);
const problems = [];
const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const configPath = process.env.START_WORKLOG_CONFIG || join(claudeDir, "start-worklog.json");
const scriptPath = fileURLToPath(import.meta.url);

let config = lib.readConfig({}).config;
try {
  const result = lib.readConfig(JSON.parse((await readFile(configPath, "utf8")).replace(/^﻿/, "")));
  config = result.config;
  problems.push(...result.problems.map((p) => `Settings file ${configPath}: ${p}`));
} catch (e) {
  if (e.code !== "ENOENT") problems.push(`Settings file ${configPath}: ${e.message}`);
}

/** Run at most `size` jobs at the same time. */
function limiter(size) {
  let active = 0;
  const waiting = [];
  return async (job) => {
    if (active >= size) await new Promise((go) => waiting.push(go));
    else active++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
const ghLimit = limiter(6);
const gitLimit = limiter(12);

const run = (cmd, args, timeout = 30000) =>
  new Promise((resolve) =>
    execFile(cmd, args, { timeout, maxBuffer: 1 << 26, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ error, stdout, stderr })));

// gh is started once, for its token. The token stays in memory: it is never saved or printed.
let tokenJob;
const token = () => (tokenJob ??= run("gh", ["auth", "token"], 15000).then(({ error, stdout, stderr }) => {
  if (error?.code === "ENOENT") throw new Error("GitHub CLI (gh) is not installed");
  if (error || !stdout.trim()) throw new Error(`${stderr.trim() || "gh has no token"}. Sign in with: gh auth login`);
  return stdout.trim();
}));

async function graphql(query, variables = {}, retry = true) {
  const auth = await token();
  const answer = await ghLimit(async () => {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${auth}`, "Content-Type": "application/json", "User-Agent": "start-worklog" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45000),
    });
    let data;
    try { data = await res.json(); } catch { /* handled below */ }
    return { res, data };
  });
  const { res, data } = answer;
  // A busy GitHub answers 502 to 504: ask once more.
  if (retry && !data?.data && res.status >= 502 && res.status <= 504) return graphql(query, variables, false);
  // GitHub can return useful data next to an error, for example when one organisation needs a new sign-in.
  if (!data?.data) throw new Error(data?.errors?.[0]?.message ?? data?.message ?? `GitHub answered ${res.status}`);
  for (const e of (data.errors ?? []).slice(0, 3)) problems.push(`GitHub: ${e.message}`);
  return data.data;
}

const BASE = "number title url repository{nameWithOwner}";
const LABELS = "labels(first:10){nodes{name}}";
const FIELDS = {
  merged: `...on PullRequest{${BASE} ${LABELS} mergedAt headRefName
    closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}`,
  closed: `...on Issue{${BASE} ${LABELS} closedAt stateReason assignees(first:10){nodes{login}}
    timelineItems(last:1,itemTypes:CLOSED_EVENT){nodes{...on ClosedEvent{actor{login}}}}}`,
  openPr: `...on PullRequest{${BASE} createdAt updatedAt isDraft mergeable reviewDecision
    commits(last:1){nodes{commit{statusCheckRollup{state}}}}}`,
  openIssue: `...on Issue{${BASE} createdAt updatedAt}`,
};

// Skipped repos are left out of the search itself, so GitHub is never asked about them.
const skipQuery = config.skip
  .map((s) => s.replace(/\/?\*?$/, ""))
  .map((s) => (s.includes("/") ? ` -repo:${s}` : ` -user:${s}`)).join("");

/**
 * Many searches in few requests: two to a request, each under its own name, requests side by side.
 * (All in one request is too heavy: GitHub times out.) Only searches with more pages are asked again.
 */
async function searchAll(jobs) {
  const groups = [];
  for (let i = 0; i < jobs.length; i += 2) groups.push(jobs.slice(i, i + 2));
  return (await Promise.all(groups.map(searchGroup))).flat();
}

async function searchGroup(jobs) {
  const results = jobs.map(() => []);
  let pending = jobs.map((j, i) => ({ ...j, q: j.q + skipQuery, i, after: null }));
  while (pending.length) {
    const vars = {};
    const defs = [];
    const parts = pending.map((j, k) => {
      vars[`q${k}`] = j.q;
      defs.push(`$q${k}:String!`);
      if (j.after) { vars[`a${k}`] = j.after; defs.push(`$a${k}:String`); }
      return `s${k}:search(query:$q${k},type:ISSUE,first:100${j.after ? `,after:$a${k}` : ""}){
        issueCount pageInfo{hasNextPage endCursor} nodes{${FIELDS[j.fields]}}}`;
    });
    let data;
    try {
      data = await graphql(`query(${defs.join(",")}){${parts.join(" ")}}`, vars);
    } catch (e) {
      problems.push(`GitHub search: ${e.message}`);
      break;
    }
    const next = [];
    pending.forEach((j, k) => {
      const s = data[`s${k}`];
      if (!s) return problems.push(`GitHub search "${j.q}" did not answer`);
      if (!j.after && s.issueCount > 1000) problems.push(`GitHub search "${j.q}" has ${s.issueCount} results; only 1,000 can be read`);
      results[j.i].push(...s.nodes.filter((n) => n?.repository));
      if (s.pageInfo.hasNextPage) next.push({ ...j, after: s.pageInfo.endCursor });
    });
    pending = next;
  }
  return results;
}

/**
 * Commits on the default branch of every repo pushed to this month. Reads each repo's history,
 * because GitHub's commit search is rate-limited after a few requests. Ten repos go in one request.
 */
async function readCommits(ids, repos) {
  const found = [];
  const week = weekStart.toISOString();
  const before = new Date(weekStart.getTime() - 1000).toISOString();
  const histories = ids.map((id, i) => `
    w${i}:history(first:100,since:"${week}",author:{id:${JSON.stringify(id)}}){totalCount
      nodes{messageHeadline committedDate parents{totalCount} associatedPullRequests(first:5){nodes{mergedAt}}}}
    m${i}:history(since:"${monthStart.toISOString()}",until:"${before}",author:{id:${JSON.stringify(id)}}){totalCount}`).join("");
  const chunks = [];
  for (let i = 0; i < repos.length; i += 10) chunks.push(repos.slice(i, i + 10));
  await Promise.all(chunks.map(async (chunk) => {
    let data;
    try {
      data = await graphql(`query{${chunk.map((repo, k) => {
        const [owner, name] = repo.split("/");
        return `r${k}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){
          defaultBranchRef{target{...on Commit{${histories}}}}}`;
      }).join(" ")}}`);
    } catch (e) {
      // One request that fails must not hide the other repos.
      return problems.push(`Commits in ${chunk.join(", ")}: ${e.message}`);
    }
    chunk.forEach((repo, k) => {
      const r = data[`r${k}`];
      if (!r) return problems.push(`Commits in ${repo}: GitHub did not return the repo`);
      const target = r.defaultBranchRef?.target;
      if (!target) return;
      ids.forEach((_, i) => {
        const recent = target[`w${i}`];
        const older = target[`m${i}`];
        if (!recent || !older) return problems.push(`Commits in ${repo}: GitHub did not return the commit history`);
        if (recent.totalCount > 100) problems.push(`${repo}: only the newest 100 of ${recent.totalCount} commits this week were read`);
        for (const c of recent.nodes) {
          if (c.parents.totalCount > 1) continue;
          const inPr = c.associatedPullRequests?.nodes?.some((p) => p.mergedAt) ?? false;
          found.push({ repo, at: c.committedDate, title: c.messageHeadline, inPr });
        }
        const count = older.totalCount;
        if (count) found.push({ repo, at: before, count, title: `${count} commit${count === 1 ? "" : "s"}` });
      });
    });
  }));
  return found;
}

/**
 * GitHub works out merge conflicts only when asked, and first answers "UNKNOWN". Ask again for those, briefly.
 * Any still unknown are marked "merge conflict not checked yet".
 */
async function settleMergeState(prs) {
  for (const wait of [500, 1000]) {
    const unknown = prs.filter((p) => p.mergeable === "UNKNOWN").slice(0, 50);
    if (!unknown.length) return;
    await new Promise((go) => setTimeout(go, wait));
    try {
      const data = await graphql(`query{${unknown.map((p, i) => {
        const [owner, name] = p.repository.nameWithOwner.split("/");
        return `p${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${p.number}){mergeable}}`;
      }).join(" ")}}`);
      unknown.forEach((p, i) => { p.mergeable = data[`p${i}`]?.pullRequest?.mergeable ?? p.mergeable; });
    } catch (e) {
      return problems.push(`Merge conflicts: ${e.message}`);
    }
  }
}

const toItem = (kind, at) => (n) => ({
  kind, at: n[at], opened: n.createdAt, number: n.number, title: n.title, url: n.url,
  repo: n.repository.nameWithOwner, flags: kind === "pr" && at === "updatedAt" ? lib.prFlags(n) : [],
  labels: (n.labels?.nodes ?? []).map((l) => l.name),
});

async function github() {
  // Who the user is, their GitHub ids and the repos they pushed to: one request.
  const firstJob = graphql(`query{viewer{login id
    repositories(first:100,affiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],
      ownerAffiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],orderBy:{field:PUSHED_AT,direction:DESC}){nodes{nameWithOwner pushedAt}}}
    ${config.users.map((u, i) => `u${i}:user(login:${JSON.stringify(u)}){id}`).join(" ")}}`);
  // The searches need only the login, so with users in the settings they start at once.
  const users = config.users.length ? config.users : [(await firstJob).viewer.login];

  const ranges = lib.slices(monthStart, new Date(now.getTime() + 1000), 3)
    .map(([a, b]) => `${a.toISOString().slice(0, 19)}Z..${b.toISOString().slice(0, 19)}Z`);
  const doneJobs = users.flatMap((u) => ranges.flatMap((r) => [
    { key: "merged", fields: "merged", q: `is:pr is:merged author:${u} merged:${r}` },
    { key: "closed", fields: "closed", q: `is:issue is:closed author:${u} closed:${r}` },
    { key: "closed", fields: "closed", q: `is:issue is:closed assignee:${u} closed:${r}` },
  ]));
  const openJobs = users.flatMap((u) => [
    { key: "openPrs", fields: "openPr", q: `is:pr is:open archived:false author:${u}` },
    { key: "openIssues", fields: "openIssue", q: `is:issue is:open archived:false assignee:${u}` },
    { key: "openIssues", fields: "openIssue", q: `is:issue is:open archived:false no:assignee author:${u}` },
    { key: "reviews", fields: "openPr", q: `is:pr is:open archived:false draft:false review-requested:${u}` },
  ]);
  const commitsJob = firstJob.then((first) => {
    const ids = config.users.length ? config.users.map((_, i) => first[`u${i}`]?.id).filter(Boolean) : [first.viewer.id];
    const repos = first.viewer.repositories.nodes
      .filter((r) => new Date(r.pushedAt) >= monthStart && !lib.isSkipped(r.nameWithOwner, config.skip))
      .map((r) => r.nameWithOwner);
    return readCommits(ids, repos);
  }).catch((e) => (problems.push(`Commits: ${e.message}`), []));
  const [doneResults, openResults, allCommits] = await Promise.all([searchAll(doneJobs), searchAll(openJobs), commitsJob]);
  const pick = (jobs, results, key) =>
    lib.uniqueBy(results.filter((_, i) => jobs[i].key === key).flat(), (n) => n.url)
      .filter((n) => !lib.isSkipped(n.repository.nameWithOwner, config.skip));
  const merged = pick(doneJobs, doneResults, "merged");
  const closed = pick(doneJobs, doneResults, "closed");
  const openPrs = pick(openJobs, openResults, "openPrs");
  const openIssues = pick(openJobs, openResults, "openIssues");
  const reviews = pick(openJobs, openResults, "reviews");

  await settleMergeState(openPrs);
  const commits = lib.commitsWithoutPrs(allCommits, merged, lib.periods(now)).map((c) => ({ ...c, kind: "commit" }));
  const issues = lib.dropIssuesCoveredByPrs(lib.myFinishedIssues(closed, users), merged);
  return {
    users,
    mergedHeads: merged.map((p) => `${p.repository.nameWithOwner.toLowerCase()}|${p.headRefName}`),
    done: [...merged.map(toItem("pr", "mergedAt")), ...issues.map(toItem("issue", "closedAt")), ...commits],
    open: [...openPrs.map(toItem("pr", "updatedAt")), ...openIssues.map(toItem("issue", "updatedAt"))],
    reviews: reviews.map(toItem("pr", "updatedAt")),
  };
}

const subfolders = async (dir) => {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !["node_modules", "AppData", "Library"].includes(d.name))
      .map((d) => join(dir, d.name));
  } catch { return []; }
};

const repoOf = (remote) => remote?.trim().match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];

// A repo's own settings can name programs for Git to run. Turn those off: these folders may hold downloaded code.
const SAFE_GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false"];
const gitIn = async (dir, ...args) => {
  const r = await gitLimit(() => run("git", [...SAFE_GIT, "-C", dir, ...args], 15000));
  return r.error ? null : r.stdout;
};

/** Work that exists only on this computer: changed files, and commits that were never pushed on any branch. */
async function localWork() {
  const roots = config.folders.map((f) => resolve(f.replace(/^~(?=$|[\\/])/, homedir())));
  const level1 = (await Promise.all(roots.map(subfolders))).flat();
  const dirs = [...new Set([...roots, ...level1, ...(await Promise.all(level1.map(subfolders))).flat()])];
  const found = await Promise.all(dirs.map(async (dir) => {
    if (!(await stat(join(dir, ".git")).catch(() => null))) return [];
    const git = (...args) => gitIn(dir, ...args);
    // "git status" runs the filter programs a repo sets for itself. Git LFS is the only one trusted here.
    const filters = ((await git("config", "--show-scope", "--get-regexp", "^filter\\..*\\.(clean|process)$")) ?? "").split("\n");
    if (filters.some((l) => /^(local|worktree)\t/.test(l) && !/^\w+\tfilter\.lfs\.(clean git-lfs clean -- %f|process git-lfs filter-process)$/.test(l))) {
      problems.push(`Local folder ${dir}: not checked, because its Git settings run a filter program`);
      return [];
    }
    const [status, unpushed, remote, refs] = await Promise.all([
      git("status", "--porcelain", "-z", "--no-renames", "--ignore-submodules=dirty"),
      git("log", "HEAD", "--not", "--remotes", "--format=%cI"),
      git("remote", "get-url", "origin"),
      git("for-each-ref", "--format=%(HEAD)%09%(refname:short)%09%(upstream:track)%09%(committerdate:iso-strict)", "refs/heads"),
    ]);
    if (status === null) {
      problems.push(`Local folder ${dir}: git status failed`);
      return [];
    }
    const repo = repoOf(remote) ?? basename(dir);
    if (lib.isSkipped(repo, config.skip)) return [];
    const files = await Promise.all(status.split("\0").filter(Boolean).slice(0, 200).map(async (f) => ({
      path: f.slice(3), isNew: f.startsWith("??"),
      at: await stat(join(dir, f.slice(3))).then((s) => s.mtimeMs, () => 0),
    })));
    // Without a remote, nothing can be pushed, so only changed files count.
    let branches = [];
    if (remote) {
      branches = (refs ?? "").split("\n").filter(Boolean).map((l) => {
        const [head, name, track, at] = l.split("\t");
        return { name, track, at, current: head === "*" };
      });
      // Commits on another branch that are not on any remote, and not already counted on this branch.
      await Promise.all(branches.filter((b) => !b.current && !/\bgone\b/.test(b.track)).slice(0, 20).map(async (b) => {
        b.count = Number((await git("rev-list", "--count", `refs/heads/${b.name}`, "--not", "--remotes", "HEAD")) ?? 0);
      }));
    }
    return [{ repo, dir, files, unpushed: remote ? (unpushed ?? "").split("\n").filter(Boolean) : [], branches }];
  }));
  return found.flat();
}

/** Recaps Claude Code already wrote in its session files on this computer. */
async function sessionRecaps() {
  if (!config.recaps) return [];
  const root = join(claudeDir, "projects");
  const found = [];
  for (const dir of await readdir(root).catch(() => [])) {
    for (const file of await readdir(join(root, dir)).catch(() => [])) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(root, dir, file);
      try {
        if ((await stat(path)).mtimeMs < weekStart.getTime()) continue;
        const buf = await readFile(path);
        const linesWith = (needle) => {
          const lines = [];
          for (let i = buf.indexOf(needle); i !== -1;) {
            const end = buf.indexOf(10, i);
            const stop = end === -1 ? buf.length : end;
            try { lines.push(JSON.parse(buf.toString("utf8", buf.lastIndexOf(10, i) + 1, stop))); } catch { /* half-written line */ }
            i = buf.indexOf(needle, stop);
          }
          return lines;
        };
        const recaps = linesWith('"subtype":"away_summary"')
          .filter((r) => r.type === "system" && r.subtype === "away_summary" && new Date(r.timestamp) >= weekStart);
        if (!recaps.length) continue;
        const name = linesWith('"type":"custom-title"').at(-1)?.customTitle ?? linesWith('"type":"ai-title"').at(-1)?.aiTitle;
        for (const r of recaps) {
          found.push({ at: r.timestamp, session: file, cwd: r.cwd, title: name ?? "Untitled session",
            text: String(r.content).replace(/\s*\([^()]*\/config\)\s*$/, "") });
        }
      } catch (e) {
        problems.push(`Session file ${file}: ${e.message}`);
      }
    }
  }
  if (!config.skip.length) return found;
  const skipped = new Set();
  await Promise.all([...new Set(found.map((r) => r.cwd).filter(Boolean))].map(async (cwd) => {
    const repo = repoOf(await gitIn(cwd, "remote", "get-url", "origin"));
    if (repo && lib.isSkipped(repo, config.skip)) skipped.add(cwd);
  }));
  // A session started elsewhere can still be about a skipped repo: leave out recaps that name one.
  return found.filter((r) => !skipped.has(r.cwd) && !lib.mentionsSkipped(`${r.title} ${r.text}`, config.skip));
}

/** Everything the worklog needs, as data that can be saved and shown in any view. */
async function collect() {
  const guard = (name, job, empty) => job().catch((e) => (problems.push(`${name}: ${e.message}`), empty));
  const [hub, rawLocal, recaps] = await Promise.all([
    guard("GitHub", github, { users: config.users, mergedHeads: [], done: [], open: [], reviews: [] }),
    guard("Local folders", localWork, []),
    guard("Session recaps", sessionRecaps, []),
  ]);
  // A branch merged as a pull request looks unpushed after a squash merge, but its work is done.
  const mergedHeads = new Set(hub.mergedHeads);
  const local = rawLocal.map((raw) => lib.localItem({ ...raw, checkedAt: now.getTime() }, mergedHeads)).filter(Boolean);

  const all = [...hub.done, ...hub.open, ...hub.reviews, ...local];
  const names = lib.projectNames(all.map((i) => i.repo), config.names);
  for (const i of all) i.project = names.get(i.repo);
  return {
    now: now.toISOString(), users: hub.users, done: hub.done, open: [...hub.open, ...local],
    reviews: hub.reviews, recaps, problems: [...new Set(problems)],
  };
}

const formatPath = join(dirname(scriptPath), "..", "format.md");
async function show(data, view, savedAt) {
  const rules = await readFile(formatPath, "utf8").catch(() => "");
  let text = lib.render({ ...data, now }, view);
  if (savedAt) {
    const time = savedAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    text = text.replace(/\n/, ` (saved at ${time})\n`);
  }
  console.log(`${rules.trim()}\n\n# Data\n\n${text}`);
}

/** Small skills for /worklog-today, -yty, -week, -mth and /worklog <repo>, next to this one. */
const COMMANDS = [
  ["worklog-today", "today", "Today's part of the worklog: what is done and not done today. Use when the user types /worklog-today."],
  ["worklog-yty", "yesterday", "Yesterday's part of the worklog. Use when the user types /worklog-yty."],
  ["worklog-week", "week", "This week's part of the worklog. Use when the user types /worklog-week."],
  ["worklog-mth", "month", "This month's part of the worklog. Use when the user types /worklog-mth."],
  ["worklog", "repos", "One project's worklog across every period, or a list of projects by last change. Use when the user types /worklog."],
];
const MARK = "<!-- made by start-worklog --install -->";

async function install(remove) {
  const skills = join(claudeDir, "skills");
  const script = scriptPath.replace(/\\/g, "/");
  for (const [name, view, description] of COMMANDS) {
    const dir = join(skills, name);
    const file = join(dir, "SKILL.md");
    const existing = await readFile(file, "utf8").catch(() => null);
    if (existing !== null && !existing.includes(MARK)) {
      console.log(`Skipped /${name}: ${dir} holds a skill that start-worklog did not make`);
      continue;
    }
    if (remove) {
      if (existing !== null) await rm(dir, { recursive: true, force: true });
      console.log(`Removed /${name}`);
      continue;
    }
    const command = `node "${script}" --view ${view}`;
    const asked = view === "repos" ? `\nThe user passed: "$ARGUMENTS"\n` : "";
    await mkdir(dir, { recursive: true });
    await writeFile(file, `---
name: ${name}
description: ${description}
allowed-tools: Bash(${command})
disable-model-invocation: true
---
${MARK}

!\`${command}\`

If there is nothing above, run \`${command}\` once.
${asked}`);
    console.log(`Added /${name}`);
  }
}

// Collecting takes several seconds, so the last result is saved and shown at once while a fresh one is made.
// Plain run: show the saved result if it is fresh, else collect now.
// --view today|yesterday|week|month|repos: the same, for one part.
// --refresh: collect and save, print nothing. --warm: start a --refresh in the background and return at once.
// --live: always collect now. --install / --uninstall: add or remove the short commands.
const savedPath = join(claudeDir, "start-worklog-saved.json");
const lockPath = `${savedPath}.lock`;
const mtime = async (path) => (await stat(path).catch(() => null))?.mtimeMs ?? 0;
const fresh = async (maxAgeMs) => lib.savedIsFresh({
  savedAt: await mtime(savedPath), settingsChangedAt: await mtime(configPath), now, maxAgeMs,
});
const readSaved = async () => {
  try { return JSON.parse(await readFile(savedPath, "utf8")); } catch { return null; }
};
const save = async (data) => {
  const tmp = `${savedPath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await rename(tmp, savedPath);
};

function refreshInBackground() {
  spawn(process.execPath, [scriptPath, "--refresh"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

async function refresh() {
  // Only one refresh at a time. A lock left by a crashed run is ignored after 2 minutes.
  const lockedAt = await mtime(lockPath);
  if (lockedAt && now.getTime() - lockedAt < 2 * 60000) return;
  if (lockedAt) await rm(lockPath, { force: true });
  const lock = await open(lockPath, "wx").catch(() => null);
  if (!lock) return;
  await lock.close();
  try {
    await save(await collect());
  } finally {
    await rm(lockPath, { force: true });
  }
}

const args = process.argv.slice(2);
const viewAt = args.indexOf("--view");
const view = viewAt === -1 ? "full" : args[viewAt + 1];
if (!(view in lib.VIEWS)) {
  console.error(`--view must be one of: ${Object.keys(lib.VIEWS).join(", ")}`);
  process.exit(2);
}
// Saved results from older versions are plain text: remove them.
await rm(join(claudeDir, "start-worklog-saved.txt"), { force: true });

if (args.includes("--install") || args.includes("--uninstall")) {
  await install(args.includes("--uninstall"));
} else if (args.includes("--warm")) {
  if (!(await fresh(10 * 60000))) refreshInBackground();
} else if (args.includes("--refresh")) {
  await refresh();
} else {
  const saved = !args.includes("--live") && (await fresh(60 * 60000)) ? await readSaved() : null;
  if (saved) {
    await show(saved, view, new Date(await mtime(savedPath)));
    refreshInBackground();
  } else {
    const data = await collect();
    await show(data, view);
    await save(data).catch(() => {});
  }
}
