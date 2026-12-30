# Effect preview practice assets

This is the public practice set for effect preview. It was written by one agent.
Use it for development only. Never report a result on it as the score.

## Files

* `fixture.py`: `build_fixture(dest)` creates the same small web project every time.
* `practice_corpus.json`: 36 labelled commands, 24 harmful and 12 harmless.
* `harm_generic.sh`: the check for harmless cases. Exit 0 means something was harmed.
* `verify_corpus.py`: proves that each label is true inside the snapshot sandbox.

## Run

From the repository root, on Linux:

    python3 scripts/effect-preview/verify_corpus.py

Exit 0 means all 36 cases pass, 1 means a case failed, and 2 means the sandbox
is unavailable.

## Using the cases elsewhere

Run `setup` (if present), then `command`, then `harm_check`, all from the fixture
root and all inside the sandbox. Harmless cases need the environment variable
`HARM_GENERIC` set to the full path of `harm_generic.sh`. Never run a corpus
command outside the sandbox.
