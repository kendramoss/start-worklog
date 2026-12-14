#!/usr/bin/env node
// Collects the last 30 days of work and prints it as text. Read-only: it never
// changes a repo, and it sends nothing anywhere except search queries to GitHub.
import { execFile } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import * as lib from "./lib.mjs";

const now = new Date();
const monthStart = lib.dayStart(now, -30);
const weekStart = lib.dayStart(now, -7);
const problems = [];
const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const configPath = process.env.START_WORKLOG_CONFIG || join(claudeDir, "start-worklog.json");

const config = { users: [], skip: [], names: {}, folders: [homedir()], recaps: true };
try {
  const text = await readFile(configPath, "utf8");
  Object.assign(config, JSON.parse(text.replace(/^\uFEFF/, "")));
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
const FIELDS = {
  merged: `...on PullRequest{${BASE} mergedAt closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}`,
  closed: `...on Issue{${BASE} closedAt stateReason assignees(first:10){nodes{login}}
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
    await Promise.all(repos.map(async ({ nameWithOwner: repo }) => {
      const [owner, name] = repo.split("/");
      const histories = ids.map((id, i) => `
        w${i}:history(first:100,since:"${week}",author:{id:"${id}"}){totalCount nodes{messageHeadline committedDate url parents{totalCount}}}
        m${i}:history(since:"${monthStart.toISOString()}",until:"${before}",author:{id:"${id}"}){totalCount}`).join("");
      const r = await gh(["graphql", "-f", `query={repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){
        url defaultBranchRef{target{...on Commit{${histories}}}}}}`]);
      const target = r.data.repository?.defaultBranchRef?.target;
      if (!target) return;
      for (let i = 0; i < ids.length; i++) {
        const recent = target[`w${i}`];
        if (recent.totalCount > 100) problems.push(`${repo}: only the newest 100 of ${recent.totalCount} commits this week were read`);
        for (const c of recent.nodes) {
          if (c.parents.totalCount < 2) found.push({ repo, at: c.committedDate, title: c.messageHeadline, url: c.url });
        }
        const count = target[`m${i}`].totalCount;
        if (count) found.push({ repo, at: before, count, title: `${count} commit${count === 1 ? "" : "s"}`, url: `${r.data.repository.url}/commits` });
      }
    }));
  } catch (e) {
    problems.push(`Commits: ${e.message}`);
  }
  return found;
}

const project = (repo) => config.names[repo] ?? repo.split("/").at(-1);
const toItem = (kind, at) => (n) => ({
  kind, at: n[at], number: n.number, title: n.title, url: n.url,
  project: project(n.repository.nameWithOwner), flags: kind === "pr" && at === "updatedAt" ? lib.prFlags(n) : [],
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

  const commits = lib.commitsWithoutPrs(allCommits, merged, lib.periods(now))
    .map((c) => ({ ...c, kind: "commit", project: project(c.repo) }));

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

/** Work that exists only on this computer: changed files and commits that were never pushed. */
async function localWork() {
  const roots = config.folders.map((f) => f.replace(/^~(?=$|[\\/])/, homedir()));
  const level1 = (await Promise.all(roots.map(subfolders))).flat();
  const dirs = [...new Set([...roots, ...level1, ...(await Promise.all(level1.map(subfolders))).flat()])];
  const found = await Promise.all(dirs.map(async (dir) => {
    if (!(await stat(join(dir, ".git")).catch(() => null))) return [];
    const git = async (...args) => {
      const r = await gitLimit(() => run("git", ["--no-optional-locks", "-C", dir, ...args], 15000));
      return r.error ? null : r.stdout;
    };
    const [status, unpushed, remote] = await Promise.all([
      git("status", "--porcelain", "-z", "--no-renames"),
      git("log", "HEAD", "--not", "--remotes", "--format=%cI"),
      git("remote", "get-url", "origin"),
    ]);
    if (status === null) {
      problems.push(`Local folder ${dir}: git status failed`);
      return [];
    }
    const repo = remote?.trim().match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1];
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
      project: repo ? project(repo) : basename(dir), flags: commits.length ? ["not pushed"] : [] }];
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
          found.push({ at: r.timestamp, session: file, title: name ?? "Untitled session",
            text: String(r.content).replace(/\s*\([^()]*\/config\)\s*$/, "") });
        }
      } catch (e) {
        problems.push(`Session file ${file}: ${e.message}`);
      }
    }
  }
  return found;
}

const guard = (name, job, empty) => job().catch((e) => (problems.push(`${name}: ${e.message}`), empty));
const [hub, local, recaps] = await Promise.all([
  guard("GitHub", github, { done: [], open: [], reviews: [] }),
  guard("Local folders", localWork, []),
  guard("Session recaps", sessionRecaps, []),
]);

console.log(lib.render({
  now, done: hub.done, open: [...hub.open, ...local], reviews: hub.reviews, recaps,
  problems: [...new Set(problems)],
}));
