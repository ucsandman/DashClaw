#!/usr/bin/env python3
"""DashClaw mobile acceptance harness.

    npm run test:mobile -- approval-happy-path
    npm run test:mobile -- denial-path
    npm run test:mobile -- smoke
    npm run test:mobile -- matrix
    npm run test:mobile -- doctor

One command per scenario. It starts what it needs, drives a phone through the
real approval page and every approval channel, checks what DashClaw recorded,
and writes an evidence bundle under artifacts/mobile-acceptance/<run id>/.

The contract is docs/mobile-acceptance-test-harness-build-spec.md. The parts
live in scripts/mobile-acceptance/, and its README.md says how to run them.
"""
import sys
from pathlib import Path

if sys.version_info < (3, 10):
    sys.exit("mobile_acceptance.py needs Python 3.10 or newer.")

sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts" / "mobile-acceptance"))

try:
    import yaml  # noqa: F401
except ImportError:
    sys.exit(f"mobile_acceptance.py needs PyYAML. Install it with: {sys.executable} -m pip install pyyaml")

from cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
