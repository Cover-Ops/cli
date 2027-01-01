# CoverOps CLI and plan check

Cloud waste and costs from the terminal, and the monthly cost of a Terraform plan
in CI, priced from what the same sizes already cost you. Nothing here changes your cloud. No dependencies.

```
npm i -g github:Cover-Ops/cli    # needs Node.js 18 or newer
coverops login                     # paste a key from Settings → AI tools → New key
coverops findings --team payments
coverops cost --by service
coverops forecast
coverops proposals --status pending
coverops attention                 # which connected clouds need attention, and what to do
coverops capabilities              # what CoverOps can and cannot do on each one
coverops scan <account id>         # scan one now; ids are in coverops accounts
coverops history --who asha        # who changed what in your AWS, Azure and Google Cloud accounts
coverops permissions               # which reads your cloud refused, and the line that allows them
coverops clients                   # partners: every client's spend and waste in one answer
coverops plan-check plan.json --max-increase 50000
```

`plan.json` is `terraform show -json tfplan`. Only each resource's Terraform address
(`aws_db_instance.main`), type, actions, id, region and the settings that decide its price (size, engine, disks, node count, Spot) are sent
to CoverOps; every other value — passwords, user_data, tags — never leaves the runner.
`coverops plan-check plan.json --dry-run` prints that payload and calls nothing, so you can
check it yourself. Sizes your organisation doesn't run yet are reported as unpriced, never guessed.

`coverops login` checks the key and saves it in `~/.config/coverops/key`, readable only by you on
Linux and macOS. `coverops logout` removes it. In CI, set `COVEROPS_KEY` instead; it wins over a saved key.
`coverops --help` lists every command.

`coverops scan` works for owners and admins, after an owner turns on "Let AI tools raise tickets, set budgets
and start scans" in Settings → AI tools. It only reads your cloud, and an account waits 5 minutes between scans.

`--json` on any command gives the raw result for scripts. Exit codes: 0 fine, 1 over the cost
limit, 2 the command could not be run.

## GitHub Action

```yaml
permissions:
  contents: read
  pull-requests: write   # for the cost comment

steps:
- run: terraform plan -out tfplan && terraform show -json tfplan > plan.json
- uses: Cover-Ops/cli@v1
  with:
    plan-json: plan.json
    max-increase-inr: "50000"      # optional: fail past ₹50,000 a month
    coverops-key: ${{ secrets.COVEROPS_KEY }}
```

The table goes to the job summary and a pull-request comment (updated on each push; `comment: "false"` turns it off); `monthly-delta-inr` is an output.
Sizes your organisation doesn't run are priced at on-demand list price when CoverOps knows it.

## GitLab CI

Save the plan as `plan.json` in your own job, then:

```yaml
include:
  - remote: https://raw.githubusercontent.com/Cover-Ops/cli/v1/gitlab-plan-check.yml

coverops-plan-check:
  needs: [plan]
  variables:
    COVEROPS_MAX_INCREASE: "50000"   # optional
```

Add two masked CI/CD variables: `COVEROPS_KEY`, and `GITLAB_TOKEN`, a project access token with the `api` scope, which writes the table on the merge request. Without `GITLAB_TOKEN` the table stays in the job log.

## License

MIT
