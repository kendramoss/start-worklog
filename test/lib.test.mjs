import { test } from "node:test";
import assert from "node:assert/strict";
import * as lib from "../scripts/lib.mjs";

const now = new Date(2026, 2, 10, 9, 0); // Tue 10 Mar 2026, local time
const at = (day, hour = 12, month = 2) => new Date(2026, month, day, hour).toISOString();
const item = (o) => ({ kind: "issue", project: "Shop", title: "A task", flags: [], at: at(9), ...o });

test("periods do not overlap and have no gaps", () => {
  const p = lib.periods(now);
  for (let i = 0; i < p.length - 1; i++) assert.equal(p[i].from.getTime(), p[i + 1].to.getTime());
  const of = (d) => lib.periodOf(d, p);
  assert.equal(of(at(10, 0)), "today");
  assert.equal(of(at(9, 23)), "yesterday");
  assert.equal(of(at(9, 0)), "yesterday");
  assert.equal(of(at(8, 23)), "week");
  assert.equal(of(at(3, 0)), "week");
  assert.equal(of(at(2, 23)), "month");
  assert.equal(of(at(8, 0, 1)), "month");
  assert.equal(of(at(7, 23, 1)), "older");
});

test("search slices cover the whole range", () => {
  const s = lib.slices(new Date(0), new Date(9000000), 3);
  assert.equal(s.length, 3);
  for (let i = 1; i < s.length; i++) assert.equal(s[i][0] - s[i - 1][1], 1000);
});

test("skip matches a whole owner or one repo, not a similar name", () => {
  assert.ok(lib.isSkipped("acme/api", ["acme"]));
  assert.ok(lib.isSkipped("Acme/api", ["acme/*"]));
  assert.ok(lib.isSkipped("acme/api", ["acme/api"]));
  assert.ok(!lib.isSkipped("acme-labs/api", ["acme"]));
  assert.ok(!lib.isSkipped("acme/api-v2", ["acme/api"]));
});

test("only finished issues closed by or assigned to the user count as done", () => {
  const issue = (number, stateReason, closer, assignee) => ({
    number, stateReason,
    assignees: { nodes: assignee ? [{ login: assignee }] : [] },
    timelineItems: { nodes: [{ actor: closer ? { login: closer } : null }] },
  });
  const mine = lib.myFinishedIssues([
    issue(1, "COMPLETED", "Sam"), issue(2, "COMPLETED", "other", "sam"), issue(3, "COMPLETED", "other"),
    issue(4, "NOT_PLANNED", "sam"), issue(5, "DUPLICATE", "sam"), issue(6, "COMPLETED", null),
  ], ["sam"]);
  assert.deepEqual(mine.map((i) => i.number), [1, 2]);
});

test("an issue closed by a listed pull request is not counted twice", () => {
  const repository = { nameWithOwner: "a/b" };
  const prs = [{ closingIssuesReferences: { nodes: [{ number: 1, repository }] } }];
  const left = lib.dropIssuesCoveredByPrs([{ number: 1, repository }, { number: 2, repository }], prs);
  assert.deepEqual(left.map((i) => i.number), [2]);
});

test("commits from merged pull requests are hidden, direct ones are kept", () => {
  const prs = [{ mergedAt: at(1), repository: { nameWithOwner: "a/b" } }];
  const commits = [
    { repo: "a/b", at: at(9), inPr: true }, { repo: "a/b", at: at(9), inPr: false },
    { repo: "a/b", at: at(1), count: 5 }, { repo: "a/c", at: at(1), count: 5 },
  ];
  assert.deepEqual(lib.commitsWithoutPrs(commits, prs, lib.periods(now)), [commits[1], commits[3]]);
});

test("wrong settings are reported and do not stop the worklog", () => {
  const { config, problems } = lib.readConfig({ skip: "acme", users: [1], names: null, folder: "~", recaps: false });
  assert.deepEqual(config, { users: [], skip: ["acme"], names: {}, folders: ["~"], recaps: false });
  assert.equal(problems.length, 3);
  assert.deepEqual(lib.readConfig(null).problems, ["must be a JSON object"]);
  assert.deepEqual(lib.readConfig({}).problems, []);
});

test("repos that share a name stay separate", () => {
  const n = lib.projectNames(["a/api", "b/api", "a/shop", "a/web"], { "A/Shop": "Shop" });
  assert.deepEqual([...n.values()], ["a/api", "b/api", "Shop", "web"]);
});

test("pull request flags", () => {
  const flags = lib.prFlags({
    isDraft: false, mergeable: "CONFLICTING", reviewDecision: "APPROVED",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
  });
  assert.deepEqual(flags, ["checks failing", "merge conflict", "approved"]);
  assert.deepEqual(lib.prFlags({ commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }), []);
});

test("done and not done stay apart, and nothing is dropped silently", () => {
  const done = Array.from({ length: 15 }, (_, i) => item({ number: i, title: `Done ${i}` }));
  const text = lib.render({ now, done, open: [item({ kind: "pr", title: "Open one", flags: ["checks failing"] })] });
  const yesterday = text.slice(text.indexOf("YESTERDAY"), text.indexOf("EARLIER THIS WEEK"));
  assert.match(yesterday, /DONE \(15\)/);
  assert.match(yesterday, /\+3 more/);
  assert.ok(yesterday.indexOf("Done 1") < yesterday.indexOf("NOT DONE"));
  assert.ok(yesterday.indexOf("Open one [checks failing]") > yesterday.indexOf("NOT DONE"));
});

test("a commit entry can stand for many commits", () => {
  const text = lib.render({ now, open: [], done: [item({ kind: "commit", count: 40, at: at(1), title: "40 commits" })] });
  assert.match(text, /DONE \(40\)\n- Shop: 40 commits/);
});

test("an empty yesterday points to the last day with finished work", () => {
  const text = lib.render({ now, done: [item({ at: at(6) })], open: [] });
  assert.match(text, /Nothing finished yesterday\. Last day with finished work: Fri 6 Mar/);
});

test("a commit count is never used as the last day with finished work", () => {
  const text = lib.render({ now, open: [], done: [item({ kind: "commit", count: 40, at: at(2) }), item({ at: at(1) })] });
  assert.match(text, /Last day with finished work: Sun 1 Mar/);
});

test("today's recaps are shown even if nothing else happened today", () => {
  const recaps = ["one", "two"].map((s, i) => ({ at: at(10, 7 + i), session: s, title: s, text: `text ${s}` }));
  assert.match(lib.render({ now, done: [], open: [], recaps }), /TODAY SO FAR[\s\S]*text one/);
});

test("the newest recap is where the user left off, one per session", () => {
  const recaps = [
    { at: at(9, 10), session: "a", title: "Cart", text: "old" },
    { at: at(9, 11), session: "a", title: "Cart", text: "newer" },
    { at: at(9, 18), session: "b", title: "Login", text: "latest" },
  ];
  const text = lib.render({ now, done: [], open: [], recaps });
  assert.match(text, /LEFT OFF.*\n- Mon 9 Mar, Login: latest/);
  assert.match(text, /Cart: newer/);
  assert.doesNotMatch(text, /Cart: old/);
});

test("problems are reported", () => {
  assert.match(lib.render({ now, done: [], open: [], problems: ["GitHub: offline"] }), /COULD NOT CHECK\n- GitHub: offline/);
});

test("a saved worklog is reused only if it is from today, recent, and newer than the settings", () => {
  const t = (h, m = 0, day = 10) => new Date(2026, 2, day, h, m).getTime();
  const fresh = (savedAt, settingsChangedAt) => lib.savedIsFresh({ savedAt, settingsChangedAt, now, maxAgeMs: 60 * 60000 });
  assert.equal(fresh(t(8, 30)), true);
  assert.equal(fresh(t(7, 59)), false); // over an hour old
  const justAfterMidnight = new Date(2026, 2, 10, 0, 10);
  assert.equal(lib.savedIsFresh({ savedAt: t(23, 50, 9), now: justAfterMidnight, maxAgeMs: 60 * 60000 }), false); // yesterday: the periods have moved
  assert.equal(fresh(t(8, 30), t(8, 45)), false); // settings changed since
  assert.equal(fresh(t(9, 30)), false); // from the future
  assert.equal(fresh(undefined), false);
});

test("each item says what happened to it", () => {
  const v = (o, done = true) => lib.verbOf(item(o), done);
  assert.equal(v({ kind: "pr", title: "Fix the cart" }), "fixed");
  assert.equal(v({ kind: "pr", title: "Quieter emails", labels: ["bug"] }), "fixed");
  assert.equal(v({ kind: "pr", title: "Quieter emails" }), "changed");
  assert.equal(v({ kind: "issue", title: "Card errors are unclear", labels: ["Type: Bug"] }), "fixed");
  assert.equal(v({ kind: "issue", title: "Add a dark mode" }), "done");
  assert.equal(v({ kind: "commit", title: "Fix typo" }), "fixed");
  assert.equal(v({ kind: "commit", title: "Add a page" }), "changed");
  assert.equal(v({ kind: "commit", count: 5, title: "5 commits" }), "changed");
  assert.equal(v({ kind: "issue" }, false), "planned");
  assert.equal(v({ kind: "pr" }, false), "waiting");
  assert.equal(v({ kind: "local", flags: ["not pushed"] }, false), "not pushed");
  assert.equal(v({ kind: "local" }, false), "not committed");
});

test("the data line carries the word", () => {
  const text = lib.render({ now, done: [item({ number: 4, title: "Fix the cart" })], open: [item({ number: 5, title: "Dark mode" })] });
  assert.match(text, /issue #4 fixed: Fix the cart/);
  assert.match(text, /issue #5 planned: Dark mode/);
});
