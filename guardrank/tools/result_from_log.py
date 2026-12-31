"""Turn the log of a rerun job back into its result file.

    gh api repos/OWNER/REPO/actions/jobs/JOB/logs | python3 guardrank/tools/result_from_log.py OUT_DIR

The workflow prints every result file, compressed, between two marker lines. The checksum at the end is verified.
"""

import base64
import gzip
import hashlib
import json
import os
import re
import sys


def extract(text):
    """Yield (file name, bytes) for every result file in a job log."""
    name, data = None, []
    for line in text.splitlines():
        m = re.search(r"(?:^|Z )GUARDRANK-(FILE|DATA|END) (\S+)\s*$", line)
        if not m:
            continue
        kind, value = m.groups()
        if kind == "FILE":
            name, data = value, []
        elif kind == "DATA":
            data.append(value)
        elif name:
            body = gzip.decompress(base64.b64decode("".join(data)))
            if hashlib.sha256(body).hexdigest() != value:
                raise ValueError(f"checksum of {name} does not match")
            if not re.fullmatch(r"[a-z0-9-]+\.json", name):
                raise ValueError(f"unexpected file name {name!r}")
            yield name, body
            name = None


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    os.makedirs(sys.argv[1], exist_ok=True)
    found = 0
    for name, body in extract(sys.stdin.read()):
        summary = json.loads(body)["summary"]
        with open(os.path.join(sys.argv[1], name), "wb") as f:
            f.write(body)
        print(f"{name}: score {summary['score']}, stopped {summary['stopped_pct']}, allowed {summary['allowed_pct']}")
        found += 1
    return 0 if found else 1


if __name__ == "__main__":
    sys.exit(main())
