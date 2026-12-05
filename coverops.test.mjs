import { test } from "node:test";
import assert from "node:assert/strict";
import { planChanges, planReport } from "./bin/coverops.mjs";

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
