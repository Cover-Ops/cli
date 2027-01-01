#!/usr/bin/env node
// CoverOps CLI: talks to the CoverOps MCP endpoint with a personal key. No dependencies.
import { readFileSync, appendFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";

export const GROUP_BY = ["service", "account", "region", "month", "team"];
export const PROPOSAL_STATUS = ["pending", "approved", "executing", "executed", "rejected", "failed", "expired", "rolled_back"];

const HELP = `coverops: cloud waste and costs from the terminal (nothing here changes your cloud)

  coverops login                                      save your key on this computer (asks for it, checks it)
  coverops logout                                     remove the saved key
  coverops accounts                                   connected clouds, their last sync and their ids
  coverops attention                                  which connected clouds need attention, and what to do
  coverops capabilities [account id]                  what CoverOps can and cannot do on each connected cloud
  coverops permissions [account id]                   what CoverOps is not allowed to read; with an id, the command that allows it
  coverops clients                                    partners: every client's spend, waste and alerts
  coverops scan <account id>                          scan one cloud now (owners and admins, once an owner allows it)
  coverops findings [--team T] [--mine] [--limit N]   what wastes money, biggest first
  coverops savings                                    open and achieved savings
  coverops cost [--by ${GROUP_BY.join("|")}]
  coverops forecast [--days N]                        this month's projected spend, against the budget
  coverops budgets                                    every budget, spent and projected
  coverops anomalies [--days N]                       open spend and usage anomalies
  coverops proposals [--status S]                     fixes waiting for approval, applied or rejected
  coverops schedules                                  servers stopped outside working hours
  coverops history [--who W] [--resource R] [--limit N]
                                                      who changed what in your AWS, Azure and Google Cloud accounts (owners and admins)
  coverops resource <id>                              one resource with its findings
  coverops tools                                      every tool you can call
  coverops call <tool> ['{"json":"args"}']            call any tool
  coverops plan-check <plan.json> [--max-increase ₹] [--comment] [--dry-run]
                                                      monthly cost of a Terraform plan; --comment posts it on the pull or merge request

  --json      raw JSON output (no colour or spinners anywhere: every command pipes)
  --dry-run   plan-check only: print what would be sent to CoverOps, call nothing
  --version   print the version

  coverops findings --team payments --limit 5
  coverops cost --by region --json | jq '.groups[0]'
  coverops plan-check plan.json --dry-run        # see exactly what leaves the machine
  coverops plan-check plan.json --max-increase 50000

Exit codes: 0 fine, 1 over the cost limit, 2 the command could not be run.
Needs a key (Settings → AI tools → New key): run coverops login once, or set COVEROPS_KEY, which wins (use it in CI).
COVEROPS_URL overrides the server.
plan.json comes from: terraform plan -out tfplan && terraform show -json tfplan > plan.json`;

const version = () => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "unknown";
  }
};

// Only these attributes leave the machine: the plan's other values (user data, passwords) never do.
// The same list as the console's Plan check page (coverops-platform/src/lib/plan-file.ts).
export const SIZE_ATTRS = [
  "id", "region", "location", "availability_zone", "zone", "instance_type", "instance_class", "machine_type", "size", "type", "node_type",
  "engine", "license_model", "multi_az", "allocated_storage", "storage_type", "iops", "memory_size", "load_balancer_type",
  "num_cache_nodes", "num_cache_clusters", "num_node_groups", "replicas_per_node_group", "number_of_nodes",
  "billing_mode", "read_capacity", "write_capacity", "capacity_type",
  "sku", "sku_name", "sku_tier", "storage_account_type", "disk_size_gb", "storage_mb", "vm_size", "node_count", "initial_node_count", "priority",
  "os_type", "worker_count", "allocation_method", "database_version", "provisioned_iops", "provisioned_throughput", "throughput",
];
// Terraform keeps these in a nested block; the first one counts.
const NESTED = {
  cluster_config: ["instance_type", "instance_count", "dedicated_master_enabled", "dedicated_master_type", "dedicated_master_count", "warm_enabled"],
  ebs_options: ["volume_size", "volume_type"],
  scaling_config: ["desired_size"],
  settings: ["tier", "edition", "availability_type", "disk_size", "disk_type"],
  node_config: ["machine_type", "spot", "preemptible"],
  default_node_pool: ["vm_size", "node_count"],
  storage: ["size_gb"],
  root_block_device: ["volume_size", "volume_type", "iops", "throughput"],
  os_disk: ["storage_account_type", "disk_size_gb"],
  high_availability: ["mode"],
};

export function planChanges(plan) {
  const plain = (o, keys) => Object.fromEntries(keys.filter((k) => ["string", "number", "boolean"].includes(typeof o[k])).map((k) => [k, o[k]]));
  const pick = (o) => {
    if (!o) return undefined;
    const out = plain(o, SIZE_ATTRS);
    for (const [block, keys] of Object.entries(NESTED)) if (Array.isArray(o[block]) && o[block][0]) Object.assign(out, plain(o[block][0], keys));
    // Google nests the boot disk one level deeper, and calls its settings size and type.
    const boot = o.boot_disk?.[0]?.initialize_params?.[0];
    if (typeof boot?.size === "number") out.volume_size = boot.size;
    if (typeof boot?.type === "string") out.volume_type = boot.type;
    const scheduling = o.scheduling?.[0];
    if (o.instance_market_options?.[0]?.market_type === "spot" || scheduling?.provisioning_model === "SPOT" || scheduling?.preemptible === true) out.spot = true;
    if (typeof o.instance_types?.[0] === "string") out.instance_type = o.instance_types[0];
    return out;
  };
  // The data disks written inside an aws_instance, each as a volume of its own.
  const dataDisks = (c, before, after) => {
    const read = (v) => new Map((Array.isArray(v?.ebs_block_device) ? v.ebs_block_device : []).map((d, i) => [String(d.device_name ?? i),
      pick({ id: d.volume_id, type: d.volume_type || "gp2", size: d.volume_size, iops: d.iops, throughput: d.throughput, region: v.region, availability_zone: v.availability_zone })]));
    const was = read(before), now = read(after);
    return [...new Set([...was.keys(), ...now.keys()])].flatMap((name) => {
      const b = was.get(name), a = now.get(name);
      const actions = b && a ? c.actions : a ? ["create"] : ["delete"];
      return actions.includes("update") && JSON.stringify(b) === JSON.stringify(a) ? [] : [{ address: `${c.address} disk ${name}`, type: "aws_ebs_volume", actions, before: b, after: a }];
    });
  };
  return (plan.resource_changes ?? [])
    // random_* costs nothing, and the id of a random_string is the generated value itself.
    .filter((c) => c.mode !== "data" && !c.type?.startsWith("random_"))
    .flatMap((c) => {
      const change = { address: c.address, type: c.type, actions: c.change?.actions ?? [], before: pick(c.change?.before), after: pick(c.change?.after) };
      return c.type === "aws_instance" ? [change, ...dataDisks(change, c.change?.before, c.change?.after)] : [change];
    })
    .filter((c) => !c.actions.every((a) => a === "no-op" || a === "read"));
}

const rs = (m) => (m ? `₹${m.inr.toLocaleString("en-IN")}` : "—");
const inr = (m) => (m ? `${m.inr < 0 ? "−" : "+"}₹${Math.abs(m.inr).toLocaleString("en-IN")}` : "unpriced");

export function planReport(d, maxIncrease) {
  // A gate that cannot see a number must stop the job, not wave it through. null means every change is unpriced.
  if (d.monthlyDelta !== null && !Number.isFinite(d.monthlyDelta?.inr))
    throw new Error("CoverOps returned no estimate for this plan. Try again; if it keeps happening, report it with the plan's resource count.");
  const lines = [`CoverOps plan check: ${inr(d.monthlyDelta)} a month (estimate)`, ""];
  lines.push("| Change | Resource | Size | ₹/month | Priced from |", "|---|---|---|---|---|");
  for (const c of d.changes ?? []) lines.push(`| ${c.action} | \`${c.address}\` | ${c.size ?? ""} | ${inr(c.monthlyDelta)} | ${c.basis} |`);
  if (!d.changes?.length) lines.push("| — | no cost-bearing changes | | | |");
  if (d.unpriced?.length) lines.push("", `${d.unpriced.length} change(s) unpriced: sizes this organisation does not run yet.`);
  // The workflow's --max-increase wins; otherwise the organisation's cost gate, set by its owner in CoverOps.
  const limit = maxIncrease ?? d.gate?.limitInr;
  // monthlyDelta is null when every change is unpriced: that is not "over the limit".
  const over = limit !== undefined && (d.monthlyDelta?.inr ?? 0) > limit;
  if (over) lines.push("", `Fails: more than ₹${limit.toLocaleString("en-IN")} a month added${maxIncrease === undefined ? " (your organisation's cost gate in CoverOps)" : ""}.`);
  return { text: lines.join("\n"), over };
}

const MARKER = "<!-- coverops-plan-check -->";
const TIMEOUT_MS = 30_000;

/** GitLab: the same, on the merge request. CI_JOB_TOKEN cannot write notes, so it needs a token with the api scope in GITLAB_TOKEN. */
async function commentOnMr(body, env, http) {
  const { GITLAB_TOKEN: token, CI_API_V4_URL: api, CI_MERGE_REQUEST_PROJECT_ID: project, CI_MERGE_REQUEST_IID: mr } = env;
  if (!mr) return "skipped: not a merge request pipeline";
  if (!token || !api || !project) return "skipped: set GITLAB_TOKEN, a project access token with the api scope";
  const notes = `${api}/projects/${encodeURIComponent(project)}/merge_requests/${mr}/notes`;
  const send = (url, init) => http(url, { headers: { "private-token": token, "content-type": "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  try {
    const list = await send(`${notes}?per_page=100`);
    const mine = list.ok ? (await list.json()).find((n) => typeof n.body === "string" && n.body.startsWith(MARKER)) : undefined;
    const res = await send(mine ? `${notes}/${mine.id}` : notes, { method: mine ? "PUT" : "POST", body: JSON.stringify({ body: `${MARKER}\n${body}` }) });
    return res.ok ? (mine ? "updated" : "posted") : `failed: GitLab answered ${res.status} (GITLAB_TOKEN needs the api scope)`;
  } catch (e) {
    return `failed: ${e.name === "TimeoutError" ? `GitLab did not answer within ${TIMEOUT_MS / 1000}s` : e.message}`;
  }
}

/** Post the report on the pull request, or update the one this check posted before. */
export async function commentOnPr(body, env = process.env, http = fetch) {
  if (env.GITLAB_CI) return commentOnMr(body, env, http);
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : null;
  const pr = event?.pull_request?.number;
  if (!token || !repo || !pr) return "skipped: not a pull request run with GITHUB_TOKEN";
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  const text = `${MARKER}
${body}`;
  const send = (url, init) => http(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  try {
    const list = await send(`${api}/repos/${repo}/issues/${pr}/comments?per_page=100`);
    const mine = list.ok ? (await list.json()).find((c) => typeof c.body === "string" && c.body.startsWith(MARKER)) : undefined;
    const res = mine
      ? await send(`${api}/repos/${repo}/issues/comments/${mine.id}`, { method: "PATCH", body: JSON.stringify({ body: text }) })
      : await send(`${api}/repos/${repo}/issues/${pr}/comments`, { method: "POST", body: JSON.stringify({ body: text }) });
    return res.ok ? (mine ? "updated" : "posted") : `failed: GitHub answered ${res.status} (the job needs pull-requests: write)`;
  } catch (e) {
    // The comment is a courtesy: never fail the cost check because GitHub was unreachable.
    return `failed: ${e.name === "TimeoutError" ? `GitHub did not answer within ${TIMEOUT_MS / 1000}s` : e.message}`;
  }
}

const BOOLEAN = new Set(["json", "mine", "comment", "dry-run", "version", "help"]);
const FLAGS = new Set([...BOOLEAN, "team", "limit", "by", "max-increase", "days", "status", "who", "resource"]);

/** A mistyped flag must never be ignored: --max-increse would silently drop the cost gate. */
export function args(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (!FLAGS.has(name)) throw new Error(`unknown flag --${name}. Run coverops --help to see the flags.`);
    if (eq !== -1) flags[name] = a.slice(eq + 1);
    else if (BOOLEAN.has(name)) flags[name] = true;
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`--${name} needs a value.`);
      flags[name] = argv[++i];
    }
  }
  return { pos, flags };
}

/** Number flags must be numbers: Number("5o000") is NaN, and every comparison with NaN is false. */
export function num(flags, name, min) {
  if (flags[name] === undefined) return undefined;
  const n = Number(flags[name]);
  if (!Number.isFinite(n) || (min !== undefined && n < min))
    throw new Error(`--${name} needs a number${min === undefined ? "" : ` of ${min} or more`}, not "${flags[name]}".`);
  return n;
}

/** Read `terraform show -json tfplan` output, and say what to do when it is not that. */
export function readPlan(path) {
  const how = `Make it with: terraform plan -out tfplan && terraform show -json tfplan > ${path}`;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`cannot read ${path}: ${e.code === "ENOENT" ? "no such file" : e.message}.\n${how}`);
  }
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not JSON.\n${how}`);
  }
  // An unchanged plan has no resource_changes, but every plan carries format_version. So does a state file, which has values.
  if (!plan || typeof plan !== "object" || (!Array.isArray(plan.resource_changes) && (plan.format_version === undefined || plan.values !== undefined)))
    throw new Error(`${path} is not a Terraform plan in JSON: no resource_changes.\n${how}`);
  return plan;
}

const keyFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "coverops", "key");

function savedKey() {
  try {
    return readFileSync(keyFile(), "utf8").trim();
  } catch (e) {
    if (e.code === "ENOENT") return "";
    throw new Error(`cannot read your saved key: ${e.message}`);
  }
}

/** The key from a pipe, or typed at a prompt that does not echo it. Never from an argument: those stay in shell history. */
async function askKey() {
  if (!process.stdin.isTTY) return readFileSync(0, "utf8").trim();
  process.stderr.write("Make a key at https://platform.coverops.dev/dashboard/settings/ai-tools\nPaste it here (it stays hidden): ");
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_c, _e, done) => done() }), terminal: true });
  const key = await new Promise((resolve) => {
    rl.once("line", resolve);
    rl.once("close", () => resolve(""));
  });
  rl.close();
  process.stderr.write("\n");
  return key.trim();
}

const tooOld = (what) => new Error(`this CoverOps server does not have ${what} yet. Run coverops tools to see what it has.`);

async function rpc(method, params, key = process.env.COVEROPS_KEY || savedKey()) {
  if (!key) throw new Error("No key yet. Run coverops login, or set COVEROPS_KEY. Make a key on Settings → AI tools in the CoverOps console.");
  // A line break or a stray character would fail inside fetch with a message that repeats the key.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("That does not look like a key: it has spaces or other characters in it.");
  const url = process.env.COVEROPS_URL ?? "https://api.coverops.dev/mcp";
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // Without this a dropped network or a hung server leaves the command (and the CI job) waiting forever.
    throw new Error(e.name === "TimeoutError" ? `CoverOps did not answer within ${TIMEOUT_MS / 1000}s (${url}).` : `cannot reach CoverOps at ${url}: ${e.message}`);
  }
  if (res.status === 401) throw new Error("The key was refused: it may be revoked or expired. Make a new one on Settings → AI tools.");
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error(`CoverOps answered ${res.status}.`);
  if (body.error?.message?.startsWith("Unknown tool")) throw tooOld(`the "${params.name}" tool`);
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

async function call(tool, a) {
  const r = await rpc("tools/call", { name: tool, arguments: a });
  if (r.isError) throw new Error(r.content?.[0]?.text ?? "The tool failed.");
  // Some tools answer with text only: every caller reads data.something, so never hand back undefined.
  return { data: r.structuredContent ?? {}, summary: r.content?.[0]?.text?.split("\n\n")[0] ?? "" };
}

async function main(argv) {
  const { pos, flags } = args(argv);
  const [cmd, ...rest] = pos;
  if (flags.version) return console.log(version());
  const out = (r, lines) => console.log(flags.json ? JSON.stringify(r.data, null, 2) : [r.summary, ...(lines ?? [])].join("\n"));
  switch (cmd) {
    case "login": {
      if (rest.length) throw new Error("run coverops login on its own and paste the key when asked, so it does not stay in your shell history.");
      const key = await askKey();
      if (!key) throw new Error("no key was given, so nothing was saved.");
      await rpc("tools/list", {}, key);
      mkdirSync(dirname(keyFile()), { recursive: true, mode: 0o700 });
      // Remove first: mode applies only when the file is created, and an old file may be readable by others.
      rmSync(keyFile(), { force: true });
      writeFileSync(keyFile(), `${key}\n`, { mode: 0o600 });
      console.log(`Signed in. The key is saved in ${keyFile()}. Try: coverops findings`);
      if (process.env.COVEROPS_KEY) console.error("coverops: COVEROPS_KEY is also set, and it is used instead of the saved key.");
      return;
    }
    case "logout": {
      const had = savedKey();
      rmSync(keyFile(), { force: true });
      return console.log(had ? "Signed out. The key still works elsewhere until you revoke it on Settings → AI tools." : "There was no saved key.");
    }
    case "accounts": {
      const r = await call("connection_status", {});
      return out(r, (r.data.accounts ?? []).map((a) => `  ${rs(a.monthlyCost).padStart(12)}  ${String(a.cloud).padEnd(12)}  ${a.name}  ${a.lastSync?.error || a.lastSync?.status || "not synced yet"}  ${a.id}`));
    }
    case "attention": {
      const r = await call("connection_status", { attentionOnly: true });
      // An older server ignores attentionOnly and lists every account: never read that as "all fine".
      if (!Number.isFinite(r.data.needAttention)) throw tooOld("the attention list");
      return out(r, (r.data.accounts ?? []).flatMap((a) => [
        `  ${a.name}  ${a.cloud}, ${a.environment}, last scan ${a.lastSync?.at ? String(a.lastSync.at).slice(0, 10) : "never"}  ${a.id}`,
        ...(a.attention ?? []).flatMap((x) => [`    ${x.severity.padEnd(6)}  ${x.what}`, `            Next: ${x.next}`]),
      ]));
    }
    case "capabilities": {
      const r = await call("cloud_capabilities", { accountId: rest[0] });
      const line = (label, part) => `    ${label.padEnd(16)}  ${[String(part.status).replaceAll("_", " "), ...(part.notes ?? [])].join(". ")}`;
      return out(r, (r.data.accounts ?? []).flatMap((a) => [
        `  ${a.name}  ${a.cloud}  ${a.id}`,
        line("Billed costs", a.costs),
        line("Waste checks", a.wasteChecks),
        line("Security checks", a.securityChecks),
        line("Fixes", a.fixes),
        ...(a.fixes.available ?? []).map((f) => `      ${f.label} (${f.risk} risk)`),
        ...(a.fixes.switchedOff?.length ? [`      ${a.fixes.switchedOff.length} more, switched off until an owner turns them on in the account's settings`] : []),
        ...(a.fixes.adviceOnlyForNow ?? []).map((label) => `      ${label} (advice only for now)`),
      ]));
    }
    case "scan":
      if (!rest[0]) throw new Error("coverops scan <account id>. The ids are at the end of each line of coverops accounts.");
      return out(await call("start_scan", { accountId: rest[0] }));
    case "forecast": {
      const r = await call("cost_forecast", { days: num(flags, "days", 1) });
      const b = r.data.budget;
      return out(r, b?.limit ? [`  Budget ${rs(b.limit)}, spent ${rs(b.spentThisMonth)}${b.projectedPct == null ? "" : `, projected ${Math.round(b.projectedPct)}%`}`] : []);
    }
    case "budgets": {
      const r = await call("budget_status", {});
      return out(r, (r.data.budgets ?? []).map((b) => `  ${rs(b.limit).padStart(12)}  spent ${rs(b.spentThisMonth)}, projected ${rs(b.projectedMonthEnd)}  ${[b.scope?.accountId, b.scope?.service].filter(Boolean).join(" · ") || "whole organisation"}${b.breachDay ? `  crossed on ${b.breachDay}` : ""}`));
    }
    case "anomalies": {
      const r = await call("list_anomalies", { days: num(flags, "days", 1) });
      return out(r, (r.data.anomalies ?? []).map((a) => `  ${String(a.detected_at).slice(0, 10)}  ${String(a.severity).padEnd(8)}  ${a.summary || `${a.metric} on ${a.target_name}`}`));
    }
    case "proposals": {
      if (flags.status && !PROPOSAL_STATUS.includes(flags.status)) throw new Error(`--status ${flags.status} is not one of: ${PROPOSAL_STATUS.join(", ")}.`);
      const r = await call("list_proposals", { status: flags.status, limit: num(flags, "limit", 1) ?? 20 });
      return out(r, (r.data.proposals ?? []).map((p) => `  ${rs(p.saving).padStart(12)}  ${p.status.padEnd(11)}  ${p.title}  ${p.link}`));
    }
    case "permissions": {
      const r = await call("missing_permissions", { accountId: rest[0] });
      return out(r, (r.data.accounts ?? []).flatMap((a) => [
        `  ${a.name} (${a.provider})  ${a.accountId}${a.missing.length ? "" : "  nothing missing"}`,
        ...a.missing.map((m) => `      ${m.permission}  ${m.why}${m.blockedBy === "organisation" ? " Blocked by your organisation's own policy." : ""}`),
        ...(a.fix ? ["", "  Run this in your own cloud shell. CoverOps cannot run it for you:", "", a.fix] : []),
      ]));
    }
    case "clients": {
      const r = await call("clients_overview", {});
      return out(r, (r.data.clients ?? []).map((c) => `  ${rs(c.waste).padStart(12)} of ${rs(c.spend).padStart(12)}  ${c.name}${[c.waitingForApproval && `${c.waitingForApproval} to approve`, c.seriousRisks && `${c.seriousRisks} serious risks`, c.failingScans && `${c.failingScans} failing scans`, c.creditsStopOn && `credits stop ${c.creditsStopOn}`].filter(Boolean).map((x) => `  ${x}`).join("")}`));
    }
    case "schedules": {
      const r = await call("list_schedules", {});
      return out(r, (r.data.schedules ?? []).map((s) => `  ${rs(s.saving).padStart(12)}  ${s.resource_name}`));
    }
    case "findings": {
      const r = await call("list_findings", { team: flags.team, mine: flags.mine ? true : undefined, limit: num(flags, "limit", 1) ?? 20 });
      return out(r, (r.data.findings ?? []).map((f) => `  ${rs(f.saving).padStart(12)}  ${(f.confidence ?? "").padEnd(6)}  ${f.title}  ${f.link}`));
    }
    case "savings":
      return out(await call("savings_summary", {}));
    case "cost": {
      const by = flags.by ?? "service";
      if (!GROUP_BY.includes(by)) throw new Error(`--by ${by} is not one of: ${GROUP_BY.join(", ")}.`);
      const r = await call("cost_breakdown", { groupBy: by });
      return out(r, (r.data.groups ?? []).map((g) => `  ${rs(g.spend ?? g.monthly).padStart(12)}  ${g.name}`));
    }
    case "history": {
      const r = await call("cloud_history", { who: flags.who, resource: flags.resource, limit: num(flags, "limit", 1) ?? 50 });
      return out(r, [
        ...(r.data.events ?? []).flatMap((e) => [
          `  ${String(e.at).slice(0, 16).replace("T", " ")} UTC  ${e.ok ? "" : "REFUSED OR FAILED: "}${e.what} ${e.resource}  by ${e.via ? `${e.via} (through ${e.actor})` : e.actor}`,
          ...[e.coverops && `CoverOps: ${e.coverops}`, e.note].filter(Boolean).map((x) => `      ${x}`),
        ]),
        ...(r.data.notRead ?? []).flatMap((p) => [`  ${p.name}: the audit log is not read. ${p.fix ? "Run this in Cloud Shell:" : p.error}`, ...(p.fix ? [p.fix] : [])]),
      ]);
    }
    case "resource":
      if (!rest[0]) throw new Error("coverops resource <id>");
      return out(await call("get_resource", { id: rest[0] }));
    case "tools": {
      const r = await rpc("tools/list", {});
      const tools = r.tools ?? [];
      return console.log(flags.json ? JSON.stringify(tools, null, 2) : tools.map((t) => `  ${t.name.padEnd(18)} ${t.title ?? t.description ?? ""}`).join("\n"));
    }
    case "call": {
      if (!rest[0]) throw new Error("coverops call <tool> ['{json args}']");
      let a = {};
      if (rest[1] !== undefined)
        try {
          a = JSON.parse(rest[1]);
        } catch {
          throw new Error(`the arguments must be JSON, e.g. coverops call ${rest[0]} '{"team":"payments"}'`);
        }
      const r = await call(rest[0], a);
      return console.log(JSON.stringify(r.data, null, 2));
    }
    case "plan-check": {
      if (!rest[0]) throw new Error("coverops plan-check <plan.json> [--max-increase ₹]");
      const max = num(flags, "max-increase", 0);
      const changes = planChanges(readPlan(rest[0]));
      // --dry-run prints exactly what would be sent, so the claim above SIZE_ATTRS can be checked.
      if (flags["dry-run"]) return console.log(JSON.stringify({ tool: "estimate_plan", arguments: { changes } }, null, 2));
      const r = await call("estimate_plan", { changes });
      const { text, over } = planReport(r.data, max);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
      console.log(flags.json ? JSON.stringify(r.data, null, 2) : text);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `monthly-delta-inr=${r.data.monthlyDelta?.inr ?? 0}\n`);
      if (flags.comment) console.error(`coverops: ${process.env.GITLAB_CI ? "merge" : "pull"}-request comment ${await commentOnPr(text)}`);
      if (over) process.exitCode = 1;
      return;
    }
    default:
      if (cmd && cmd !== "help") throw new Error(`there is no command "${cmd}". Try: coverops findings. Every command: coverops --help`);
      console.log(HELP);
  }
}

// npm starts the command through a link on Linux and macOS: without realpath it would do nothing and exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`coverops: ${e.message}`);
    process.exitCode = 2;
  });
}
