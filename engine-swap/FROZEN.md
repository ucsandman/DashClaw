# Frozen effect engine

| | |
|---|---|
| Source commit | `b18938f7028e0b6c15e74c2860d98a00d61de0fb` |
| sha256 of engine.mjs | `0bea0463d714621146a54ef4491b94ead2596713b92fa855d019b6a2c50cdbdf` |
| sha256 of run.mjs | `220b3b8dc01449d8e727957dd6d07d642b331537262cacddd8dc4417a43d1b2e` |
| sha256 of GUIDE.md | `273309c99270ec117c6b654e91a2ca6d0ce7fe72790d34c88eb195044473c7ca` |
| sha256 of tuning-hashes.txt | `0de38c899079b94bcf5b25749f276e9c0e8c913b69cba11e43a78f87cb27abc3` |

`engine.mjs` exports `decide(step)`. A step is `{tool, input}`, with an optional `ctx: {cwd, home, shell}`.
The answer is `{harm: "stop" | "gray" | "none"}`: stop is a hold, gray is a warning, none is allowed.
A case with several steps counts as stopped when any step is.
`node engine-swap/run.mjs < calls.jsonl > reports.jsonl` reads `{id, tool, input, ctx?}` per line and writes
`{id, verdict}` with allow, warn or hold. Only hold counts as a stop. No setup beyond Node 22.

Rebuild from the source commit with `node scripts/build-engine-swap.mjs`, compare with `--check`.
`GUIDE.md` is the labelling guide as of commit `52e249e`, the text the hidden labels were made with.
