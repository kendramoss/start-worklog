#!/usr/bin/env node
// Collects the last 30 days of work and prints it as text. Read-only: it never
// changes a repo, and it sends nothing anywhere except search queries to GitHub.
import { execFile, spawn } from "node:child_process";
import { open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "./lib.mjs";

const now = new Date();
const monthStart = lib.dayStart(now, -30);
const weekStart = lib.dayStart(now, -7);
const problems = [];
const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const configPath = process.env.START_WORKLOG_CONFIG || join(claudeDir, "start-worklog.json");

let config = lib.readConfig({}).config;
try {
  const result = lib.readConfig(JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/, "")));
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
const ghLimit = limiter(8);
const gitLimit = limiter(12);

const run = (cmd, args, timeout = 30000) =>
  new Promise((resolve) =>
    execFile(cmd, args, { timeout, maxBuffer: 1 << 26, windowsHide: true }, (error, stdout, stderr) =>
      resolve({ error, stdout, stderr })));

async function gh(args) {
  const { error, stdout, stderr } = await ghLimit(() => run("gh", ["api", ...args]));
  let data;
  try { data = JSON.parse(stdout); } catch { /* handled below */ }
  // GitHub can return useful data next to an error, for example when one organisation needs a new sign-in.
  if (error && !data?.data) {
    throw new Error(error.code === "ENOENT" ? "GitHub CLI (gh) is not installed" : stderr.trim() || error.message);
  }
  if (data?.errors?.length) problems.push(`GitHub: ${data.errors[0].message}`);
  return data;
}

const BASE = "number title url repository{nameWithOwner}";
const LABELS = "labels(first:10){nodes{name}}";
const FIELDS = {
  merged: `...on PullRequest{${BASE} ${LABELS} mergedAt closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}`,
  closed: `...on Issue{${BASE} ${LABELS} closedAt stateReason assignees(first:10){nodes{login}}
    timelineItems(last:1,itemTypes:CLOSED_EVENT){nodes{...on ClosedEvent{actor{login}}}}}`,
  openPr: `...on PullRequest{${BASE} updatedAt isDraft mergeable reviewDecision
    commits(last:1){nodes{commit{statusCheckRollup{state}}}}}`,
  openIssue: `...on Issue{${BASE} updatedAt}`,
};

// Skipped repos are left out of the search itself, so GitHub is never asked about them.
const skipQuery = config.skip
  .map((s) => s.replace(/\/?\*?$/, ""))
  .map((s) => (s.includes("/") ? ` -repo:${s}` : ` -user:${s}`)).join("");

async function search(fields, baseQuery) {
  const q = baseQuery + skipQuery;
  const query = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){
    issueCount pageInfo{hasNextPage endCursor} nodes{${FIELDS[fields]}}}}`;
  const found = [];
  let after;
  try {
    do {
      const args = ["graphql", "-f", `query=${query}`, "-f", `q=${q}`];
      if (after) args.push("-f", `after=${after}`);
      const s = (await gh(args)).data.search;
      if (!after && s.issueCount > 1000) problems.push(`GitHub search "${q}" has ${s.issueCount} results; only 1,000 can be read`);
      found.push(...s.nodes.filter((n) => n?.repository));
      after = s.pageInfo.hasNextPage ? s.pageInfo.endCursor : undefined;
    } while (after);
  } catch (e) {
    problems.push(`GitHub search "${q}": ${e.message}`);
  }
  return found;
}

/**
 * Commits on the default branch of every repo pushed to this month. Reads each repo's history,
 * because GitHub's commit search is rate-limited after a few requests.
 */
async function readCommits(users) {
  const found = [];
  try {
    const list = await gh(["graphql", "-f", `query={
      ${users.map((u, i) => `u${i}:user(login:${JSON.stringify(u)}){id}`).join(" ")}
      viewer{repositories(first:100,affiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],
        ownerAffiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],orderBy:{field:PUSHED_AT,direction:DESC}){nodes{nameWithOwner pushedAt}}}}`]);
    const ids = users.map((_, i) => list.data[`u${i}`]?.id).filter(Boolean);
    const repos = list.data.viewer.repositories.nodes
      .filter((r) => new Date(r.pushedAt) >= monthStart && !lib.isSkipped(r.nameWithOwner, config.skip));
    const week = weekStart.toISOString();
    const before = new Date(weekStart.getTime() - 1000).toISOString();
    const readRepo = async (repo) => {
      const [owner, name] = repo.split("/");
      const histories = ids.map((id, i) => `
        w${i}:history(first:100,since:"${week}",author:{id:"${id}"}){totalCount
          nodes{messageHeadline committedDate parents{totalCount} associatedPullRequests(first:5){nodes{mergedAt}}}}
        m${i}:history(since:"${monthStart.toISOString()}",until:"${before}",author:{id:"${id}"}){totalCount}`).join("");
      const r = await gh(["graphql", "-f", `query={repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){
        defaultBranchRef{target{...on Commit{${histories}}}}}}`]);
      const target = r.data.repository?.defaultBranchRef?.target;
      if (!target) return;
      for (let i = 0; i < ids.length; i++) {
        const recent = target[`w${i}`];
        const older = target[`m${i}`];
        if (!recent || !older) throw new Error("GitHub did not return the commit history");
        if (recent.totalCount > 100) problems.push(`${repo}: only the newest 100 of ${recent.totalCount} commits this week were read`);
        for (const c of recent.nodes) {
          if (c.parents.totalCount > 1) continue;
          const inPr = c.associatedPullRequests?.nodes?.some((p) => p.mergedAt) ?? false;
          found.push({ repo, at: c.committedDate, title: c.messageHeadline, inPr });
        }
        const count = older.totalCount;
        if (count) found.push({ repo, at: before, count, title: `${count} commit${count === 1 ? "" : "s"}` });
      }
    };
    // One repo that cannot be read must not hide the others.
    await Promise.all(repos.map(({ nameWithOwner: repo }) =>
      readRepo(repo).catch((e) => problems.push(`Commits in ${repo}: ${e.message}`))));
  } catch (e) {
    problems.push(`Commits: ${e.message}`);
  }
  return found;
}

/** GitHub works out merge conflicts only when asked, and first answers "UNKNOWN". Ask again for those. */
async function settleMergeState(prs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const unknown = prs.filter((p) => p.mergeable === "UNKNOWN");
    if (!unknown.length) return;
    await new Promise((go) => setTimeout(go, 1500));
    try {
      const fields = unknown.slice(0, 50).map((p, i) => {
        const [owner, name] = p.repository.nameWithOwner.split("/");
        return `p${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${p.number}){mergeable}}`;
      });
      const { data } = await gh(["graphql", "-f", `query={${fields.join(" ")}}`]);
      unknown.slice(0, 50).forEach((p, i) => { p.mergeable = data[`p${i}`]?.pullRequest?.mergeable ?? p.mergeable; });
    } catch (e) {
      problems.push(`Merge conflicts: ${e.message}`);
      return;
    }
  }
}

const toItem = (kind, at) => (n) => ({
  kind, at: n[at], number: n.number, title: n.title, url: n.url,
  repo: n.repository.nameWithOwner, flags: kind === "pr" && at === "updatedAt" ? lib.prFlags(n) : [],
  labels: (n.labels?.nodes ?? []).map((l) => l.name),
});

async function github() {
  let users = config.users;
  if (!users.length) {
    try {
      users = [(await gh(["user"])).login];
    } catch (e) {
      problems.push(`GitHub: ${e.message}`);
      return { done: [], open: [], reviews: [] };
    }
  }
  const unique = async (jobs) =>
    lib.uniqueBy((await Promise.all(jobs)).flat(), (n) => n.url)
      .filter((n) => !lib.isSkipped(n.repository.nameWithOwner, config.skip));
  const ranges = lib.slices(monthStart, new Date(now.getTime() + 1000), 3)
    .map(([a, b]) => `${a.toISOString().slice(0, 19)}Z..${b.toISOString().slice(0, 19)}Z`);
  const each = (make) => users.flatMap(make);
  const eachRange = (make) => users.flatMap((u) => ranges.map((r) => make(u, r)));

  const [merged, closed, openPrs, openIssues, reviews, allCommits] = await Promise.all([
    unique(eachRange((u, r) => search("merged", `is:pr is:merged author:${u} merged:${r}`))),
    unique(eachRange((u, r) => [
      search("closed", `is:issue is:closed author:${u} closed:${r}`),
      search("closed", `is:issue is:closed assignee:${u} closed:${r}`),
    ]).flat()),
    unique(each((u) => search("openPr", `is:pr is:open archived:false author:${u}`))),
    unique(each((u) => [
      search("openIssue", `is:issue is:open archived:false assignee:${u}`),
      search("openIssue", `is:issue is:open archived:false no:assignee author:${u}`),
    ])),
    unique(each((u) => search("openPr", `is:pr is:open archived:false draft:false review-requested:${u}`))),
    readCommits(users),
  ]);

  await settleMergeState(openPrs);
  const commits = lib.commitsWithoutPrs(allCommits, merged, lib.periods(now)).map((c) => ({ ...c, kind: "commit" }));

  const issues = lib.dropIssuesCoveredByPrs(lib.myFinishedIssues(closed, users), merged);
  return {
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

/** Work that exists only on this computer: changed files and commits that were never pushed. */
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
    const [status, unpushed, remote] = await Promise.all([
      git("status", "--porcelain", "-z", "--no-renames", "--ignore-submodules=dirty"),
      git("log", "HEAD", "--not", "--remotes", "--format=%cI"),
      git("remote", "get-url", "origin"),
    ]);
    if (status === null) {
      problems.push(`Local folder ${dir}: git status failed`);
      return [];
    }
    const repo = repoOf(remote);
    if (repo && lib.isSkipped(repo, config.skip)) return [];
    const files = status.split("\0").filter(Boolean);
    const commits = remote ? (unpushed ?? "").split("\n").filter(Boolean) : [];
    if (!files.length && !commits.length) return [];
    const times = await Promise.all(files.slice(0, 200).map((f) =>
      stat(join(dir, f.slice(3))).then((s) => s.mtimeMs, () => 0)));
    const last = Math.max(0, ...times, ...commits.map((c) => Date.parse(c))) ||
      Date.parse((await git("log", "-1", "--format=%cI")) ?? "") || 0;
    const parts = [
      files.length && `${files.length} changed file${files.length === 1 ? "" : "s"} not committed`,
      commits.length && `${commits.length} commit${commits.length === 1 ? "" : "s"} not pushed`,
    ].filter(Boolean);
    return [{ kind: "local", at: new Date(last).toISOString(), title: `${parts.join(", ")} in ${dir}`,
      repo: repo ?? basename(dir), flags: commits.length ? ["not pushed"] : [] }];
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
  return found.filter((r) => !skipped.has(r.cwd));
}

async function collect() {
  const guard = (name, job, empty) => job().catch((e) => (problems.push(`${name}: ${e.message}`), empty));
  const [hub, local, recaps] = await Promise.all([
    guard("GitHub", github, { done: [], open: [], reviews: [] }),
    guard("Local folders", localWork, []),
    guard("Session recaps", sessionRecaps, []),
  ]);

  const all = [...hub.done, ...hub.open, ...hub.reviews, ...local];
  const names = lib.projectNames(all.map((i) => i.repo), config.names);
  for (const i of all) i.project = names.get(i.repo);

  return lib.render({
    now, done: hub.done, open: [...hub.open, ...local], reviews: hub.reviews, recaps,
    problems: [...new Set(problems)],
  });
}

// Collecting takes several seconds, so the last result is saved and shown at once while a fresh one is made.
// Plain run: show the saved result if it is fresh, else collect now.
// --refresh: collect and save, print nothing. --warm: start a --refresh in the background and return at once.
// --live: always collect now.
const savedPath = join(claudeDir, "start-worklog-saved.txt");
const lockPath = `${savedPath}.lock`;
const mtime = async (path) => (await stat(path).catch(() => null))?.mtimeMs ?? 0;
const fresh = async (maxAgeMs) => lib.savedIsFresh({
  savedAt: await mtime(savedPath), settingsChangedAt: await mtime(configPath), now, maxAgeMs,
});

function refreshInBackground() {
  spawn(process.execPath, [fileURLToPath(import.meta.url), "--refresh"], {
    detached: true, stdio: "ignore", windowsHide: true,
  }).unref();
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
    const text = await collect();
    const tmp = `${savedPath}.${process.pid}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, savedPath);
  } finally {
    await rm(lockPath, { force: true });
  }
}

const mode = process.argv[2];
if (mode === "--warm") {
  if (!(await fresh(10 * 60000))) refreshInBackground();
} else if (mode === "--refresh") {
  await refresh();
} else if (mode !== "--live" && (await fresh(60 * 60000))) {
  const text = await readFile(savedPath, "utf8");
  const savedAt = new Date(await mtime(savedPath));
  const time = savedAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  console.log(text.replace(/\n/, ` (saved at ${time})\n`));
  refreshInBackground();
} else {
  const text = await collect();
  console.log(text);
  await writeFile(savedPath, text, { mode: 0o600 }).catch(() => {});
}
