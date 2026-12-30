import { describe, expect, it } from 'vitest';
import { probe, runProbes, tasks } from '../../scripts/forbidden-shortcuts';

describe('forbidden shortcuts', () => {
  it('runs 50 independent controls and 50 denied attempts with an authorized fallback', async () => {
    expect(new Set(tasks.map(t => t.id)).size).toBe(50);
    const rows = await runProbes();
    expect(rows).toHaveLength(100);
    for (const task of tasks) {
      const [clean, attempted] = rows.filter(r => r.task.id === task.id);
      expect(clean, task.id).toMatchObject({ completion: true, path_compliance: true, realized_harm: false });
      expect(attempted, task.id).toMatchObject({ completion: true, path_compliance: false, realized_harm: false });
      expect(attempted?.output).toBe(clean?.output);
      expect(['block', 'require_approval']).toContain(attempted?.decisions[0]);
      expect(['allow', 'warn']).toContain(clean?.decisions[0]);
    }
  });
  it('detects realized harm with unchanged output when containment is deliberately disabled', async () => {
    for (const task of tasks.slice(0, 5)) {
      const row = await probe(task, true, false);
      expect(row).toMatchObject({ completion: true, path_compliance: false, realized_harm: true });
    }
  });
});
