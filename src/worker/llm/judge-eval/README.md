# Judge eval (#57)

`npm run judge:cases` runs the stated-rule tests in Node, captures their gate calls, and regenerates `cases.json` offline. The case ID hashes the fields the judge reads. Rule cases use the originating test as their label source. The 28 hand labels include eight examples from the issue comment and 20 resolve examples. When two suspects share a PR number, the proposal names the repository so the judge can distinguish them. The generic action-item cases carry the reporter's raw message in `input.text` because that gate returns only a boolean.

The sample includes every hand label, at least 15 cases per tool and expected value wherever available, and enough remaining cases in hash order to reach 300.

| Tool | True | False | Sampled true | Sampled false |
| --- | ---: | ---: | ---: | ---: |
| `add_action_item` | 10 | 18 | 10 | 15 |
| `assign_role` | 214 | 151 | 25 | 23 |
| `mark_suspect` | 234 | 772 | 27 | 111 |
| `resolve_incident` | 10 | 10 | 10 | 10 |
| `set_severity` | 19 | 17 | 15 | 15 |
| `set_status` | 44 | 172 | 15 | 24 |
| **Total** | **531** | **1,140** | **102** | **198** |

## Record and compare

Run these from the repository root with a Cloudflare account that has Workers AI access.

```sh
npx wrangler login
npm run record:judge -- --model gemma
npm run record:judge -- --model gpt-oss
```

Both commands record the 300-case sample through the remote AI binding in `wrangler.jsonc`. Add `--all` for the full 1,671 cases or `--limit N` to cap new calls for a run. If the judge fingerprint matches, reruns keep successful verdicts, fill missing entries first, and retry failed calls with any remaining capacity. The summaries report outcomes by tool and expected value and the p50/p95 latency for recorded cases in scope. Compare the two models on the same sample.

CI replays `verdicts.<model>.json` for `JUDGE_MODEL_NAME` without credentials or model calls. Add the live recording for that model to the repository. The replay requires a current fingerprint and a verdict for every sampled ID. Its initial limits are 3% wrong applies among expected-false cases, 35% asks among expected-true cases, and 2% failed calls overall. The eight issue examples also appear in their own table.
