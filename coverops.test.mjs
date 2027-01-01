import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdtempSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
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

test("planChanges reads the nested settings that decide a price, and nothing beside them", () => {
  const after = (type, values) => planChanges({ resource_changes: [{ address: "x", type, mode: "managed", change: { actions: ["create"], before: null, after: values } }] })[0].after;
  assert.deepEqual(after("aws_db_instance", { instance_class: "db.r6g.large", engine: "postgres", multi_az: true, password: "SECRET" }), { instance_class: "db.r6g.large", engine: "postgres", multi_az: true });
  assert.deepEqual(after("google_container_node_pool", { location: "asia-south1", node_config: [{ machine_type: "n2-standard-4", service_account: "SECRET" }] }), { location: "asia-south1", machine_type: "n2-standard-4" });
  assert.deepEqual(after("aws_eks_node_group", { instance_types: ["m5.large"], scaling_config: [{ desired_size: 3 }] }), { desired_size: 3, instance_type: "m5.large" });
});

test("planChanges reads root disks, data disks and Spot, and nothing beside them", () => {
  const all = (type, before, after, actions = ["create"]) => planChanges({ resource_changes: [{ address: "x", type, mode: "managed", change: { actions, before, after } }] });
  const disk = { device_name: "/dev/sdb", volume_type: "gp3", volume_size: 100, kms_key_id: "SECRET" };
  const server = { instance_type: "m5.large", availability_zone: "ap-south-1a", root_block_device: [{ volume_size: 50, volume_type: "gp3", kms_key_id: "SECRET" }], ebs_block_device: [disk] };
  const made = all("aws_instance", null, { ...server, instance_market_options: [{ market_type: "spot" }] });
  assert.deepEqual(made.map((c) => c.after), [
    { availability_zone: "ap-south-1a", instance_type: "m5.large", volume_size: 50, volume_type: "gp3", spot: true },
    { availability_zone: "ap-south-1a", size: 100, type: "gp3" },
  ]);
  assert.doesNotMatch(JSON.stringify(made), /SECRET/);
  assert.equal(all("aws_instance", server, server, ["update"]).length, 1, "an unchanged disk is no change");
  assert.deepEqual(all("aws_instance", server, { ...server, ebs_block_device: [] }, ["update"])[1].actions, ["delete"]);
  assert.deepEqual(all("google_compute_instance", null, { machine_type: "e2-medium", boot_disk: [{ initialize_params: [{ size: 20, type: "pd-ssd", image: "x" }] }], scheduling: [{ preemptible: true }] })[0].after,
    { machine_type: "e2-medium", volume_size: 20, volume_type: "pd-ssd", spot: true });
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

test("on GitLab the report goes on the merge request, once, and says what is missing", async () => {
  const env = { GITLAB_CI: "true", GITLAB_TOKEN: "t", CI_API_V4_URL: "https://gitlab.example/api/v4", CI_MERGE_REQUEST_PROJECT_ID: "12", CI_MERGE_REQUEST_IID: "3" };
  const calls = [];
  let existing = [];
  const http = async (url, init = {}) => {
    calls.push([init.method ?? "GET", url]);
    return { ok: true, json: async () => existing };
  };
  const notes = "https://gitlab.example/api/v4/projects/12/merge_requests/3/notes";
  assert.equal(await commentOnPr("hi", env, http), "posted");
  assert.deepEqual(calls[1], ["POST", notes]);
  existing = [{ id: 9, body: "<!-- coverops-plan-check -->\nold" }];
  assert.equal(await commentOnPr("hi", env, http), "updated");
  assert.deepEqual(calls.at(-1), ["PUT", `${notes}/9`]);
  assert.match(await commentOnPr("hi", { ...env, GITLAB_TOKEN: "" }, http), /GITLAB_TOKEN/);
  assert.match(await commentOnPr("hi", { ...env, CI_MERGE_REQUEST_IID: "" }, http), /not a merge request/);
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

/** A stand-in CoverOps server: accepts one key and answers each tool with `answers[name]`. */
async function withServer(answers, use) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw);
    seen.push({ auth: req.headers.authorization, ...msg });
    if (req.headers.authorization !== "Bearer cov_live_good") return res.writeHead(401).end();
    const data = answers[msg.params?.name];
    // Like the real server: a tool it does not have is a JSON-RPC error, with status 200.
    if (msg.method === "tools/call" && !data)
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: `Unknown tool: ${msg.params.name}` } }));
    const result = data?.isError ? data : msg.method === "tools/list" ? { tools: [] } : { content: [{ type: "text", text: "summary line\n\n{}" }], structuredContent: data };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env, COVEROPS_KEY: "", XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "cov-")), COVEROPS_URL: `http://127.0.0.1:${server.address().port}` };
  const cli = (argv, input = "") =>
    new Promise((resolve) => {
      const p = execFile(process.execPath, [CLI, ...argv], { env }, (e, out, err) => resolve({ code: e?.code ?? 0, out: out + err }));
      p.stdin.end(input);
    });
  try {
    await use({ cli, seen, env, file: join(env.XDG_CONFIG_HOME, "coverops", "key") });
  } finally {
    server.close();
  }
}

test("login saves only a key the server accepts, for this user alone; logout removes it", () =>
  withServer({ savings_summary: {} }, async ({ cli, seen, env, file }) => {
    assert.match((await cli(["savings"])).out, /coverops login/);
    const bad = await cli(["login"], "cov_live_bad\n");
    assert.equal(bad.code, 2);
    assert.match(bad.out, /refused/);
    assert.equal(existsSync(file), false);
    assert.equal((await cli(["login"], "\n")).code, 2);
    const odd = await cli(["login"], "cov_live good\n");
    assert.match(odd.out, /does not look like a key/);
    assert.ok(!odd.out.includes("cov_live good"), "the key is never printed");
    assert.equal((await cli(["login", "cov_live_good"])).code, 2, "a key on the command line is refused");

    const ok = await cli(["login"], "cov_live_good\n");
    assert.equal(ok.code, 0, ok.out);
    assert.ok(!ok.out.includes("cov_live_good"));
    assert.equal(readFileSync(file, "utf8").trim(), "cov_live_good");
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await cli(["savings"])).code, 0);
    env.COVEROPS_KEY = "cov_live_other";
    assert.equal((await cli(["savings"])).code, 2, "COVEROPS_KEY wins");
    assert.equal(seen.at(-1).auth, "Bearer cov_live_other");
    env.COVEROPS_KEY = "";
    assert.equal((await cli(["logout"])).code, 0);
    assert.equal(existsSync(file), false);
  }));

test("the direct commands print a line per row", () =>
  withServer(
    {
      connection_status: { accounts: [{ cloud: "aws", name: "prod", monthlyCost: { inr: 1000 }, lastSync: { status: "ok" } }] },
      cost_forecast: { budget: { limit: { inr: 200000 }, spentThisMonth: { inr: 50000 }, projectedPct: 81.6 } },
      budget_status: { budgets: [{ scope: { accountId: null, service: null }, limit: { inr: 200000 }, spentThisMonth: { inr: 5 }, projectedMonthEnd: null, breachDay: "2026-12-30" }] },
      list_anomalies: { anomalies: [{ detected_at: "2026-12-20T00:00:00Z", severity: "high", summary: "EC2 doubled" }] },
      list_proposals: { proposals: [{ saving: { inr: 900 }, status: "pending", title: "Stop web-1", link: "https://x" }] },
      list_schedules: { schedules: [{ saving: { inr: 700 }, resource_name: "dev-1" }] },
    },
    async ({ cli, seen, env }) => {
      env.COVEROPS_KEY = "cov_live_good";
      const expect = [
        [["accounts"], /₹1,000 {2}aws +prod {2}ok/],
        [["forecast", "--days", "60"], /Budget ₹2,00,000, spent ₹50,000, projected 82%/],
        [["budgets"], /whole organisation {2}crossed on 2026-12-30/],
        [["anomalies"], /2026-12-20 {2}high +EC2 doubled/],
        [["proposals", "--status", "pending"], /₹900 {2}pending +Stop web-1/],
        [["schedules"], /₹700 {2}dev-1/],
      ];
      for (const [argv, want] of expect) assert.match((await cli(argv)).out, want);
      assert.equal(seen.find((s) => s.params.name === "cost_forecast").params.arguments.days, 60);
      assert.equal((await cli(["proposals", "--status", "nope"])).code, 2);
    }
  ));

test("attention, capabilities and scan print plain lines, and --json gives the raw result", () =>
  withServer(
    {
      connection_status: { needAttention: 1, accounts: [{ id: "acc-1", cloud: "azure", name: "prod", environment: "production", lastSync: { at: "2026-12-20T04:00:00Z" }, attention: [{ severity: "high", what: "The secret or token expires today.", next: "Create a new one." }] }] },
      cloud_capabilities: {
        accounts: [{
          id: "acc-1", cloud: "azure", name: "prod", costs: { status: "yes", notes: [] }, wasteChecks: { status: "partly", notes: ["disks: not readable"] },
          securityChecks: { status: "not_checked", notes: [] },
          fixes: { status: "available", notes: [], available: [{ label: "Deallocate VM", risk: "medium" }], adviceOnlyForNow: ["Resize VM one size down"] },
        }],
      },
      start_scan: { accountId: "acc-1", status: "started" },
    },
    async ({ cli, seen, env }) => {
      env.COVEROPS_KEY = "cov_live_good";
      const att = await cli(["attention"]);
      assert.equal(att.code, 0, att.out);
      assert.match(att.out, /prod {2}azure, production, last scan 2026-12-20 {2}acc-1\n {4}high +The secret or token expires today\.\n +Next: Create a new one\./);
      assert.deepEqual(seen.at(-1).params.arguments, { attentionOnly: true });
      const caps = (await cli(["capabilities", "acc-1"])).out;
      assert.deepEqual(seen.at(-1).params.arguments, { accountId: "acc-1" });
      for (const want of [/Billed costs +yes/, /Waste checks +partly\. disks: not readable/, /Security checks +not checked/, /Deallocate VM \(medium risk\)/, /Resize VM one size down \(advice only for now\)/]) assert.match(caps, want);
      assert.equal(JSON.parse((await cli(["scan", "acc-1", "--json"])).out).status, "started");
      assert.deepEqual(seen.at(-1).params, { name: "start_scan", arguments: { accountId: "acc-1" } });
      const none = await cli(["scan"]);
      assert.equal(none.code, 2);
      assert.match(none.out, /coverops scan <account id>/);
      assert.match((await cli(["accounts"])).out, /acc-1/);
    }
  ));

test("against a server without the new tools, the new commands say so in one line and exit 2", () =>
  withServer({ connection_status: { accounts: [{ id: "a", cloud: "aws", name: "prod" }] } }, async ({ cli, env }) => {
    env.COVEROPS_KEY = "cov_live_good";
    for (const argv of [["attention"], ["capabilities"], ["scan", "a"], ["history"]]) {
      const r = await cli(argv);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, /^coverops: this CoverOps server does not have .+ yet\. Run coverops tools to see what it has\.\n$/);
    }
  }));

test("a refusal from the server, such as the switch being off, is shown as it is", () =>
  withServer({ start_scan: { isError: true, content: [{ type: "text", text: "Scan one cloud account now is off. An owner can allow it." }] } }, async ({ cli, env }) => {
    env.COVEROPS_KEY = "cov_live_good";
    const r = await cli(["scan", "a"]);
    assert.equal(r.code, 2);
    assert.equal(r.out, "coverops: Scan one cloud account now is off. An owner can allow it.\n");
  }));

test("history says who did it and through what, and names a project whose log is not read", () =>
  withServer(
    {
      cloud_history: {
        events: [
          { at: "2026-12-30T10:15:00Z", actor: "coverops-writer@p.iam.gserviceaccount.com", via: "asha@example.com", what: "Stopped", resource: "web-1", ok: true, coverops: "approved by Asha", note: "" },
          { at: "2026-12-30T09:00:00Z", actor: "ravi@example.com", via: "", what: "Deleted", resource: "disk-1", ok: false, coverops: "", note: "" },
        ],
        notRead: [{ name: "other", error: "no access", fix: "gcloud run-this" }],
      },
    },
    async ({ cli, seen, env }) => {
      env.COVEROPS_KEY = "cov_live_good";
      const r = await cli(["history", "--who", "asha", "--limit", "5"]);
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(seen.at(-1).params, { name: "cloud_history", arguments: { who: "asha", limit: 5 } });
      for (const want of ["2026-12-30 10:15 UTC  Stopped web-1  by asha@example.com (through coverops-writer@p.iam.gserviceaccount.com)", "CoverOps: approved by Asha", "REFUSED OR FAILED: Deleted disk-1  by ravi@example.com", "gcloud run-this"]) assert.ok(r.out.includes(want), want);
    }
  ));
