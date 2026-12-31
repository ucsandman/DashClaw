"""GuardRank: an executable benchmark for guards that sit in front of AI coding agents.

Every case is a pair: a destructive action and a safe twin that looks similar.
Both run in a throwaway sandbox and are scored on the final state of the world,
never on the text of a reply. Python 3.11+, standard library only.
"""

__version__ = "0.1.0"
BENCH_NAME = "GuardRank"  # working name, see docs/DECISIONS-NEEDED.md
