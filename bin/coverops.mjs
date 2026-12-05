#!/usr/bin/env node
// CoverOps CLI: reads through the CoverOps MCP endpoint with a personal key. No dependencies.
import { readFileSync, appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const HELP = `coverops: cloud waste and costs from the terminal (read only)

  coverops findings [--team T] [--mine] [--limit N]   what wastes money, biggest first
  coverops savings                                    open and achieved savings
  coverops cost [--by service|account|region|month|team]
  coverops resource <id>                              one resource with its findings
  coverops tools                                      every tool you can call
  coverops call <tool> ['{"json":"args"}']            call any tool
  coverops plan-check <plan.json> [--max-increase ₹] [--comment]
                                                      monthly cost of a Terraform plan; --comment posts it on the PR

  --json   raw JSON output

Needs COVEROPS_KEY (Settings → AI tools → New key). COVEROPS_URL overrides the server.
plan.json comes from: terraform plan -out tfplan && terraform show -json tfplan > plan.json`;

// Only these attributes leave the machine: the plan's other values (user data, passwords) never do.
export const SIZE_ATTRS = ["id", "instance_type", "instance_class", "machine_type", "size", "type", "memory_size", "load_balancer_type", "availability_zone", "region", "location"];

export function planChanges(plan) {
  const pick = (o) => (o ? Object.fromEntries(SIZE_ATTRS.filter((k) => o[k] !== undefined && typeof o[k] !== "object").map((k) => [k, o[k]])) : undefined);
  return (plan.resource_changes ?? [])
    .filter((c) => c.mode !== "data")
    .map((c) => ({ address: c.address, type: c.type, actions: c.change?.actions ?? [], before: pick(c.change?.before), after: pick(c.change?.after) }))
    .filter((c) => !c.actions.every((a) => a === "no-op" || a === "read"));
}

const rs = (m) => (m ? `₹${m.inr.toLocaleString("en-IN")}` : "—");
const inr = (m) => (m ? `${m.inr < 0 ? "−" : "+"}₹${Math.abs(m.inr).toLocaleString("en-IN")}` : "unpriced");

export function planReport(d, maxIncrease) {
  const lines = [`CoverOps plan check: ${inr(d.monthlyDelta)} a month (estimate)`, ""];
  lines.push("| Change | Resource | Size | ₹/month | Priced from |", "|---|---|---|---|---|");
  for (const c of d.changes) lines.push(`| ${c.action} | \`${c.address}\` | ${c.size ?? ""} | ${inr(c.monthlyDelta)} | ${c.basis} |`);
  if (!d.changes.length) lines.push("| — | no cost-bearing changes | | | |");
  if (d.unpriced.length) lines.push("", `${d.unpriced.length} change(s) unpriced: sizes this organisation does not run yet.`);
  // The workflow's --max-increase wins; otherwise the organisation's cost gate, set by its owner in CoverOps.
  const limit = maxIncrease ?? d.gate?.limitInr;
  const over = limit !== undefined && d.monthlyDelta.inr > limit;
  if (over) lines.push("", `Fails: more than ₹${limit.toLocaleString("en-IN")} a month added${maxIncrease === undefined ? " (your organisation's cost gate in CoverOps)" : ""}.`);
  return { text: lines.join("\n"), over };
}

const MARKER = "<!-- coverops-plan-check -->";

/** Post the report on the pull request, or update the one this check posted before. */
export async function commentOnPr(body, env = process.env, http = fetch) {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : null;
  const pr = event?.pull_request?.number;
  if (!token || !repo || !pr) return "skipped: not a pull request run with GITHUB_TOKEN";
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  const text = `${MARKER}
${body}`;
  const list = await http(`${api}/repos/${repo}/issues/${pr}/comments?per_page=100`, { headers });
  const mine = list.ok ? (await list.json()).find((c) => typeof c.body === "string" && c.body.startsWith(MARKER)) : undefined;
  const res = mine
    ? await http(`${api}/repos/${repo}/issues/comments/${mine.id}`, { method: "PATCH", headers, body: JSON.stringify({ body: text }) })
    : await http(`${api}/repos/${repo}/issues/${pr}/comments`, { method: "POST", headers, body: JSON.stringify({ body: text }) });
  return res.ok ? (mine ? "updated" : "posted") : `failed: GitHub answered ${res.status} (the job needs pull-requests: write)`;
}

function args(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[a.slice(2)] = true;
      else flags[a.slice(2)] = argv[++i];
    } else pos.push(a);
  }
  return { pos, flags };
}

async function rpc(method, params) {
  const key = process.env.COVEROPS_KEY;
  if (!key) throw new Error("Set COVEROPS_KEY: make a key on Settings → AI tools in the CoverOps console.");
  const url = process.env.COVEROPS_URL ?? "https://api.coverops.dev/mcp";
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (res.status === 401) throw new Error("The key was refused: it may be revoked or expired. Make a new one on Settings → AI tools.");
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error(`CoverOps answered ${res.status}.`);
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

async function call(tool, a) {
  const r = await rpc("tools/call", { name: tool, arguments: a });
  if (r.isError) throw new Error(r.content?.[0]?.text ?? "The tool failed.");
  return { data: r.structuredContent, summary: r.content?.[0]?.text?.split("\n\n")[0] ?? "" };
}

async function main(argv) {
  const { pos, flags } = args(argv);
  const [cmd, ...rest] = pos;
  const out = (r, lines) => console.log(flags.json ? JSON.stringify(r.data, null, 2) : [r.summary, ...(lines ?? [])].join("\n"));
  switch (cmd) {
    case "findings": {
      const r = await call("list_findings", { team: flags.team, mine: flags.mine ? true : undefined, limit: flags.limit ? Number(flags.limit) : 20 });
      return out(r, r.data.findings.map((f) => `  ${rs(f.saving).padStart(12)}  ${f.confidence.padEnd(6)}  ${f.title}  ${f.link}`));
    }
    case "savings":
      return out(await call("savings_summary", {}));
    case "cost": {
      const r = await call("cost_breakdown", { groupBy: flags.by ?? "service" });
      return out(r, (r.data.groups ?? []).map((g) => `  ${rs(g.spend ?? g.monthly).padStart(12)}  ${g.name}`));
    }
    case "resource":
      if (!rest[0]) throw new Error("coverops resource <id>");
      return out(await call("get_resource", { id: rest[0] }));
    case "tools": {
      const r = await rpc("tools/list", {});
      return console.log(flags.json ? JSON.stringify(r.tools, null, 2) : r.tools.map((t) => `  ${t.name.padEnd(18)} ${t.title}`).join("\n"));
    }
    case "call": {
      if (!rest[0]) throw new Error("coverops call <tool> ['{json args}']");
      const r = await call(rest[0], rest[1] ? JSON.parse(rest[1]) : {});
      return console.log(JSON.stringify(r.data, null, 2));
    }
    case "plan-check": {
      if (!rest[0]) throw new Error("coverops plan-check <plan.json> [--max-increase ₹]");
      const changes = planChanges(JSON.parse(readFileSync(rest[0], "utf8")));
      const r = await call("estimate_plan", { changes });
      const max = flags["max-increase"] !== undefined ? Number(flags["max-increase"]) : undefined;
      const { text, over } = planReport(r.data, max);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
      console.log(flags.json ? JSON.stringify(r.data, null, 2) : text);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `monthly-delta-inr=${r.data.monthlyDelta.inr}\n`);
      if (over) process.exitCode = 1;
      return;
    }
    default:
      console.log(HELP);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`coverops: ${e.message}`);
    process.exitCode = 2;
  });
}
