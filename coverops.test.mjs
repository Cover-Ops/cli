import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { args, commentOnPr, GROUP_BY, num, planChanges, planReport, readPlan } from "./bin/coverops.mjs";

const CLI = fileURLToPath(new URL("./bin/coverops.mjs", import.meta.url));
/** Run the CLI the way a user does, and give back the exit code with the output. */
const run = (...argv) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [CLI, ...argv], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, COVEROPS_KEY: "" } }) };
  } catch (e) {
    return { code: e.status, out: `${e.stdout}${e.stderr}` };
  }
};

test("planChanges keeps only size and region attributes, drops data sources and no-ops", () => {
  const plan = {
    resource_changes: [
      { address: "aws_instance.a", type: "aws_instance", mode: "managed", change: { actions: ["create"], before: null, after: { instance_type: "m6i.large", user_data: "SECRET", tags: { a: 1 } } } },
      { address: "data.aws_ami.x", type: "aws_ami", mode: "data", change: { actions: ["read"] } },
      { address: "aws_s3_bucket.b", type: "aws_s3_bucket", mode: "managed", change: { actions: ["no-op"] } },
    ],
  };
  const c = planChanges(plan);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].after, { instance_type: "m6i.large" });
  assert.equal(c[0].before, undefined);
});

test("planReport fails past the limit", () => {
  const d = { monthlyDelta: { inr: 6000, usd: 70 }, changes: [{ action: "create", address: "aws_instance.a", size: "m6i.large", monthlyDelta: { inr: 6000 }, basis: "average of your 1 m6i.large" }], unpriced: [] };
  assert.equal(planReport(d, 5000).over, true);
  assert.equal(planReport(d, 10000).over, false);
  assert.equal(planReport(d).over, false);
  assert.match(planReport(d).text, /\+₹6,000/);
});

test("commentOnPr posts once, then updates its own comment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cov-"));
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ pull_request: { number: 7 } }));
  const env = { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_PATH: ev };
  const calls = [];
  let existing = [];
  const http = async (url, init = {}) => {
    calls.push([init.method ?? "GET", url]);
    if (!init.method) return { ok: true, json: async () => existing };
    return { ok: true, json: async () => ({}) };
  };
  assert.equal(await commentOnPr("hi", env, http), "posted");
  assert.deepEqual(calls[1], ["POST", "https://api.github.com/repos/o/r/issues/7/comments"]);
  existing = [{ id: 99, body: "<!-- coverops-plan-check -->\nold" }];
  assert.equal(await commentOnPr("hi", env, http), "updated");
  assert.deepEqual(calls.at(-1), ["PATCH", "https://api.github.com/repos/o/r/issues/comments/99"]);
  assert.match(await commentOnPr("hi", {}, http), /skipped/);
});

test("plan-check obeys the organisation's cost gate when no --max-increase is given", () => {
  const d = { monthlyDelta: { inr: 5000 }, changes: [], unpriced: [], gate: { limitInr: 1000, increaseInr: 5000, pass: false } };
  assert.equal(planReport(d).over, true);
  assert.match(planReport(d).text, /cost gate in CoverOps/);
  assert.equal(planReport(d, 10000).over, false);
  assert.equal(planReport({ ...d, gate: null }).over, false);
  // Every change unpriced: no delta to compare, so the gate cannot fail the job.
  assert.equal(planReport({ monthlyDelta: null, changes: [], unpriced: [{}] }, 0).over, false);
});

test("commentOnPr reports a failure instead of throwing when GitHub is unreachable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cov-"));
  const ev = join(dir, "event.json");
  writeFileSync(ev, JSON.stringify({ pull_request: { number: 7 } }));
  const env = { GITHUB_TOKEN: "t", GITHUB_REPOSITORY: "o/r", GITHUB_EVENT_PATH: ev };
  const boom = async () => {
    throw new Error("fetch failed");
  };
  assert.match(await commentOnPr("hi", env, boom), /^failed: fetch failed/);
});

test("args rejects a mistyped flag and never swallows the command after a boolean flag", () => {
  assert.throws(() => args(["findings", "--tema", "x"]), /unknown flag --tema/);
  assert.throws(() => args(["cost", "--by"]), /--by needs a value/);
  assert.deepEqual(args(["--json", "cost"]), { pos: ["cost"], flags: { json: true } });
  assert.deepEqual(args(["cost", "--by=region"]).flags, { by: "region" });
  assert.deepEqual(args(["plan-check", "p.json", "--max-increase", "5000", "--comment"]).flags, { "max-increase": "5000", comment: true });
});

test("num refuses a value that is not a number, so a typo cannot drop the cost gate", () => {
  assert.throws(() => num({ "max-increase": "5o000" }, "max-increase", 0), /needs a number/);
  assert.throws(() => num({ limit: "0" }, "limit", 1), /1 or more/);
  assert.equal(num({}, "limit", 1), undefined);
  assert.equal(num({ limit: "5" }, "limit", 1), 5);
});

test("the help lists what --by takes, and --dry-run sends nothing and leaks nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "cov-"));
  const plan = join(dir, "plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      format_version: "1.2",
      resource_changes: [{ address: "aws_instance.web", type: "aws_instance", mode: "managed", change: { actions: ["create"], before: null, after: { instance_type: "m6i.large", user_data: "TOPSECRET" } } }],
    }),
  );
  const help = run("--help");
  assert.equal(help.code, 0);
  for (const g of GROUP_BY) assert.match(help.out, new RegExp(g));
  // No COVEROPS_KEY is set, so reaching the network at all would exit 2.
  const dry = run("plan-check", plan, "--dry-run");
  assert.equal(dry.code, 0, dry.out);
  assert.equal(JSON.parse(dry.out).arguments.changes[0].after.instance_type, "m6i.large");
  assert.doesNotMatch(dry.out, /TOPSECRET/);
  assert.equal(run("cost", "--by", "colour").code, 2);
  assert.match(run("cost", "--by", "colour").out, /not one of: service, account/);
});

test("readPlan says what to do when the file is missing, not JSON, or not a plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "cov-"));
  const p = (name, body) => {
    const f = join(dir, name);
    writeFileSync(f, body);
    return f;
  };
  assert.throws(() => readPlan(join(dir, "nope.json")), /no such file[\s\S]*terraform show -json/);
  assert.throws(() => readPlan(p("bad.json", "not json")), /is not JSON/);
  assert.throws(() => readPlan(p("other.json", '{"a":1}')), /not a Terraform plan/);
  // A plan with nothing to change carries no resource_changes; it is still a plan.
  assert.deepEqual(planChanges(readPlan(p("empty.json", '{"format_version":"1.2"}'))), []);
});

test("the command runs when it is started through a link, as npm installs it on Linux and macOS", () => {
  const link = join(mkdtempSync(join(tmpdir(), "cov-")), "bin");
  symlinkSync(fileURLToPath(new URL("./bin", import.meta.url)), link, "junction");
  // Before the fix this printed nothing and exited 0, so a cost gate always passed.
  assert.match(execFileSync(process.execPath, [join(link, "coverops.mjs"), "--help"], { encoding: "utf8" }), /cloud waste and costs/);
});

test("readPlan refuses a state file: it has format_version but no plan, so the gate would pass", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cov-")), "state.json");
  writeFileSync(f, '{"format_version":"1.0","values":{"root_module":{}}}');
  assert.throws(() => readPlan(f), /not a Terraform plan/);
});

test("planReport refuses an estimate without a number instead of passing the gate", () => {
  for (const monthlyDelta of [undefined, {}, { inr: null }, { inr: "abc" }]) assert.throws(() => planReport({ monthlyDelta, changes: [] }, 1000), /no estimate/);
});

test("planChanges drops random_* resources: the id of a random_string is the generated value", () => {
  const change = { actions: ["create", "delete"], before: { id: "GENERATED", result: "GENERATED" }, after: {} };
  assert.deepEqual(planChanges({ resource_changes: [{ address: "random_string.db", type: "random_string", mode: "managed", change }] }), []);
});

test("a mistyped command says so in one line and exits 2", () => {
  const r = run("waste");
  assert.equal(r.code, 2);
  assert.match(r.out, /no command "waste"/);
  assert.equal(run("help").code, 0);
});
