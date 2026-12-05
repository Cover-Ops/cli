import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentOnPr, planChanges, planReport } from "./bin/coverops.mjs";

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
});
