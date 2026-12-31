## GuardRank submission

Read [guardrank/docs/SUBMITTING.md](../../guardrank/docs/SUBMITTING.md) first.

* Guard name:
* Guard version (pinned in the adapter):
* License:
* Protocol (`claude-code-pretooluse`, `codex-pretooluse`, `cursor-hooks` or `verdict-json`):
* Command used to produce the result:
* Case set digest and commit (`bench.set` and `meta.commit` in the result file):
* Passes run and score spread (only for a guard that calls a model):

Checklist:

* [ ] The adapter is in `guardrank/adapters/<id>/`
* [ ] The result file `guardrank/results/<id>.json` is attached
* [ ] The id is in the list `guard:` of `.github/workflows/guardrank.yml`
* [ ] The guard runs in its default configuration, or the row names the configuration in `config`
* [ ] The guard was not tuned against individual public cases, and does not try to detect the benchmark
* [ ] No key, token or other secret is in any file
