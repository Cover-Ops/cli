# CoverOps CLI and plan check

Cloud waste and costs from the terminal, and the monthly cost of a Terraform plan
in CI, priced from what the same sizes already cost you. Read only. No dependencies.

```
npm i -g github:Cover-Ops/cli    # needs Node.js 18 or newer
export COVEROPS_KEY=cov_...        # Settings → AI tools → New key
coverops findings --team payments
coverops cost --by service
coverops plan-check plan.json --max-increase 50000
```

`plan.json` is `terraform show -json tfplan`. Only each resource's Terraform address
(`aws_db_instance.main`), type, actions, id and its size and region attributes are sent
to CoverOps; every other value — passwords, user_data, tags — never leaves the runner.
`coverops plan-check plan.json --dry-run` prints that payload and calls nothing, so you can
check it yourself. Sizes your organisation doesn't run yet are reported as unpriced, never guessed.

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

## License

MIT
