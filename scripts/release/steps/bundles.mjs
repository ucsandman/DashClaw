/**
 * Download bundles: three zips the site serves from /downloads. Built with the
 * deterministic writer, so the same source gives the same bytes everywhere and
 * a bundle's sha256 (recorded in release/stamp.json) identifies its source.
 * Runs after the mirrors step: the plugin bundle includes the mirrored hooks.
 */
import { buildZip, sha256 } from '../lib/zip.mjs';

export const BUNDLES = [
  { zip: 'public/downloads/dashclaw-governance.zip', dir: 'plugins/dashclaw/skills/dashclaw-governance', top: 'dashclaw-governance' },
  { zip: 'public/downloads/dashclaw-governance-plugin.zip', dir: 'plugins/dashclaw', top: 'dashclaw' },
  { zip: 'public/downloads/dashclaw-claude-code-hooks.zip', dir: 'hooks', top: 'hooks' },
];

export default {
  name: 'bundles',
  run(ctx) {
    ctx.bundleHashes = {};
    for (const { zip, dir, top } of BUNDLES) {
      const files = ctx.listTree(dir).map((file) => ({
        name: `${top}/${file.slice(dir.length + 1)}`,
        data: ctx.shippedBytes(file),
      }));
      if (files.length === 0) throw new Error(`bundle ${zip}: no files under ${dir}`);
      const bytes = buildZip(files);
      ctx.write(zip, bytes);
      ctx.bundleHashes[zip] = { sha256: sha256(bytes), files: files.length, bytes: bytes.length };
    }
  },
};
