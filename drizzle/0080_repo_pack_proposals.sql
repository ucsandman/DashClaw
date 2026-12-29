-- Repository pack proposals (spec docs/superpowers/specs/2026-12-29-repo-pack-generator.md).
-- One row per org and checkout: the pack written from that repository's
-- digest, its replay against the repository's recorded sessions, and the
-- owner's verdict (proposed | applied | dismissed). A newer digest for the
-- same checkout replaces the row in place.
-- The row is a proposal only. Nothing here is read by the guard; a policy is
-- created or changed only when the owner clicks "Turn on this pack"
-- (POST /api/policies/import, admin).
-- ON DELETE CASCADE: repository facts must not outlive the org they belong to,
-- and the hosted-workspace cleanup finds child tables through this FK.
CREATE TABLE IF NOT EXISTS repo_pack_proposals (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  root_hash TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  digest_hash TEXT,
  proposal JSONB NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by TEXT,
  CONSTRAINT repo_pack_proposals_org_root_unique UNIQUE (org_id, root_hash)
);
