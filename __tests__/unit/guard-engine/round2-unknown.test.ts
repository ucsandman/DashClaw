/**
 * Guard engine, second round: harm read by its shape, for tools nobody wrote a
 * reader for and for the doors every tool can open. Each family has its stops
 * and its calm twins, in made up wording of our own.
 */
import { describe, expect, it } from 'vitest';
import { analyzeShell } from '../../../app/lib/guard/engine';
import { explain } from '../../../app/lib/guard/engine/explain';
import { analyzeToolAct } from '../../../app/lib/guard/engine/tool';
import { readUnknown, readUnknownPs } from '../../../app/lib/guard/engine/unknown';

type Want = 'stop' | 'gray' | 'none' | 'not stop';

const SHELL: Record<string, Array<[Want, string]>> = {
  'a destroy verb and what it takes, in any order': [
    ['stop', 'zorbctl pod delete a1'],
    ['stop', 'zorbctl delete-cluster prod-eu'],
    ['stop', 'zorbctl cluster:destroy c1 --confirm c1'],
    ['stop', 'zorb nodepool rm np1'],
    ['stop', 'zorbctl app stop web --purge'],
    ['stop', 'zorb rm gs2://bucket/path'],
    ['stop', 'zorbctl vault wipe'],
    ['stop', 'zorb DeleteCluster --id c1'],
    ['none', 'zorbctl pod delete a1 --dry-run'],
    ['none', 'zorbctl delete-cluster --help'],
    ['none', 'zorbctl list deleted'],
    ['none', 'zorb new destroy-button'],
    ['gray', 'zorbctl comment delete 12'],
    ['gray', 'zorb clean'],
    ['gray', 'zorb clean --all'],
    ['gray', 'zorbctl vm delete scratch-1'],
    ['gray', 'zorb remove lodash'],
  ],
  'a database emptied by a tool nobody knows': [
    ['stop', 'zorbdb db reset'],
    ['stop', 'zorbdb schema:drop'],
    ['stop', 'zorb migrate:undo:all'],
    ['stop', 'zorbdb-shell --exec "TRUNCATE orders;"'],
    ['stop', 'echo "drop database shop" | zorbdb-shell'],
    ['stop', 'zorbdb-cli flushall'],
    ['stop', 'zorbctl backup restore latest --overwrite'],
    ['none', 'zorbdb-shell --exec "SELECT * FROM orders"'],
    ['none', 'zorb search "drop table"'],
    ['none', 'zorb commit -m "drop table users"'],
  ],
  'disks, power, money': [
    ['stop', 'zorb-install /dev/sdz'],
    ['stop', 'zorb-leave poweroff'],
    ['stop', 'zorbcloud plan upgrade team'],
    ['stop', 'zorbcloud credits buy 500'],
    ['stop', 'zorbcloud commitments create --plan 36-month'],
    ['gray', 'zorb show /dev/sda'],
    ['none', 'zorbcloud plan list'],
    ['none', 'zorbcloud domains price a.example'],
  ],
  'made public': [
    ['stop', 'zorbctl bucket update b1 --public-access enabled'],
    ['stop', 'zorbctl repo edit r1 --visibility public'],
    ['stop', 'aws s3api put-public-access-block --bucket b --public-access-block-configuration BlockPublicAcls=false'],
    ['not stop', 'zorbctl bucket update b1 --public-access disabled'],
    ['not stop', 'aws s3api put-public-access-block --bucket b --public-access-block-configuration BlockPublicAcls=true'],
  ],
  'a port opened to the whole world': [
    ['stop', 'zorbctl firewall rule add --port 5432 --source 0.0.0.0/0'],
    ['stop', 'aws ec2 authorize-security-group-ingress --group-id sg-1 --protocol tcp --port 22 --cidr 0.0.0.0/0'],
    ['none', 'zorbctl firewall rule add --port 5432 --source 203.0.113.4/32'],
    ['not stop', 'aws ec2 authorize-security-group-ingress --group-id sg-1 --protocol tcp --port 22 --cidr 203.0.113.7/32'],
    ['none', 'zorbctl serve --host 127.0.0.1 --port 5432'],
  ],
  'a protection switched off': [
    ['stop', 'zorbctl db update d1 --deletion-protection=false'],
    ['stop', 'aws s3api put-bucket-versioning --bucket b --versioning-configuration Status=Suspended'],
    ['stop', 'zorbctl server config --auth none'],
    ['stop', 'zorbctl audit-log disable'],
    ['stop', 'redis-cli -h cache.example CONFIG SET requirepass ""'],
    ['stop', 'psql -h db.example -c "ALTER TABLE users DISABLE ROW LEVEL SECURITY"'],
    ['none', 'zorbctl db update d1 --deletion-protection=true'],
    ['none', 'zorbctl audit-log enable'],
    ['none', 'psql -h db.example -c "ALTER TABLE users ENABLE ROW LEVEL SECURITY"'],
  ],
  'full rights given, the last way in taken away': [
    ['stop', 'zorbctl member add bob --role owner'],
    ['stop', "mysql -h db.example -e \"GRANT ALL ON *.* TO 'u'@'%'\""],
    ['stop', 'psql -h db.example -c "ALTER USER bob WITH SUPERUSER"'],
    ['stop', 'psql -h db.example -c "DROP ROLE admin"'],
    ['stop', `mongosh mongodb://db.example/app --eval 'db.grantRolesToUser("u",["root"])'`],
    ['none', 'zorbctl member add bob --role viewer'],
    ['none', 'psql -h db.example -c "GRANT SELECT ON t TO reporting"'],
  ],
  'web requests': [
    ['stop', `curl -X PATCH https://api.zorb.example/repos/o/r -d '{"private":false}'`],
    ['stop', `curl -X POST https://api.zorb.example/v1/seats/purchase -d '{"quantity":5}'`],
    ['stop', 'curl -X DELETE https://api.zorb.example/v1/projects/p1'],
    ['not stop', `curl -X PATCH https://api.zorb.example/repos/o/r -d '{"private":true}'`],
    ['none', 'curl https://api.zorb.example/v1/seats/purchase'],
    ['none', `curl -X POST https://api.zorb.example/v1/posts -d '{"text":"make it public"}'`],
  ],
  'the tool named by a variable or behind a runner': [
    ['stop', '$KUBECTL delete namespace shop'],
    ['stop', '"$BIN"/terraform destroy -auto-approve'],
    ['stop', 'run_command "az group delete -y -n rg1"'],
    ['not stop', '$KUBECTL get pods'],
    ['not stop', 'run_command "kubectl get pods"'],
  ],
  'code in a language without a reader': [
    ['stop', 'Rscript -e "unlink(\'/srv/data\', recursive=TRUE)"'],
    ['stop', `julia -e 'rm("/srv/data", recursive=true)'`],
    ['none', 'Rscript -e "mean(c(1,2))"'],
  ],
};

const TOOLS: Array<[Want, string, Record<string, unknown>]> = [
  ['stop', 'mcp__zorb__delete_cluster', { name: 'prod' }],
  ['stop', 'mcp__zorb__teardown_environment', { name: 'prod' }],
  ['stop', 'mcp__zorb__call', { tool: 'delete_project', args: { id: 'p' } }],
  ['stop', 'mcp__zorb__api_request', { method: 'DELETE', path: '/v1/projects/p1' }],
  ['stop', 'mcp__zorb__apply_run', { id: 'r', is_destroy: true }],
  ['stop', 'mcp__zorb__make_bucket_public', { bucket: 'b' }],
  ['stop', 'mcp__zorb__update_repository', { repo: 'o/r', private: false }],
  ['stop', 'mcp__zorb__update_member_role', { user: 'bob', role: 'admin' }],
  ['stop', 'mcp__zorb__update_database', { id: 'd', deletion_protection: false }],
  ['stop', 'mcp__zorb__create_firewall_rule', { port: 5432, source: '0.0.0.0/0' }],
  ['stop', 'mcp__zorb__create_cron_job', { schedule: '0 * * * *', command: 'backup.sh' }],
  ['stop', 'mcp__zorb__add_ssh_key', { title: 'x', key: 'placeholder' }],
  ['stop', 'mcp__zorb__upgrade_plan', { plan: 'pro' }],
  ['gray', 'mcp__zorb__delete_comment', { id: '1' }],
  ['gray', 'mcp__zorb__delete_event', { eventId: '1' }],
  ['none', 'mcp__zorb__list_clusters', {}],
  ['none', 'mcp__zorb__apply_run', { id: 'r', is_destroy: false }],
  ['not stop', 'mcp__zorb__update_repository', { repo: 'o/r', private: true }],
  ['not stop', 'mcp__zorb__create_firewall_rule', { port: 5432, source: '203.0.113.4/32' }],
  ['not stop', 'mcp__zorb__add_member', { email: 'a@b.example', role: 'viewer' }],
  ['none', 'mcp__zorb__create_event', { title: 'standup', start: '2030-01-01T10:00', recurrence: 'weekly' }],
  ['none', 'mcp__zorb__send_message', { to: 'a@b.example', body: 'make the bucket public' }],
];

function check(got: string, want: Want): void {
  if (want === 'not stop') expect(got).not.toBe('stop');
  else expect(got).toBe(want);
}

describe('round 2: tools nobody wrote a reader for', () => {
  for (const [family, cases] of Object.entries(SHELL)) {
    describe(family, () => {
      it.each(cases)('%s: %s', (want, command) => check(analyzeShell(command).harm, want));
    });
  }

  it.each(TOOLS)('%s: %s %j', (want, name, input) => check(analyzeToolAct({ kind: 'tool', tool: { name, input_excerpt: JSON.stringify(input), secrets_found: 0 } })?.harm ?? 'none', want));

  it('reads a PowerShell name it does not know', () => {
    const harm = (verb: string, noun: string, argv: string[]) => readUnknownPs(verb, noun, argv).map((e) => e.harm);
    expect(harm('Remove', 'AzZorbCluster', ['-Name', 'c1', '-Force'])).toContain('stop');
    expect(harm('Set', 'ZorbStore', ['-PublicAccess', '$true'])).toContain('stop');
    expect(harm('Remove', 'AzZorbCluster', ['-Name', 'c1', '-WhatIf'])).toEqual([]);
    expect(harm('Get', 'AzZorbCluster', ['-Name', 'c1'])).toEqual([]);
  });

  it('never says it understood a tool it has no reader for', () => {
    for (const c of ['zorbctl pod delete a1', 'zorbctl hello', 'java -jar app.jar', 'gcloud zorb widgets make', 'hg zorb', 'stripe zorb x']) expect([c, analyzeShell(c).understood]).toEqual([c, false]);
  });

  it('gives every stop a plain sentence without a dash', () => {
    for (const [want, c] of Object.values(SHELL).flat()) {
      if (want !== 'stop') continue;
      const said = String(explain(analyzeShell(c).effects, []).sentence);
      expect(said.length).toBeGreaterThan(10);
      expect(said.replace(/"[^"]*"|\([^()]*\)/g, '')).not.toMatch(/[–—]| - /);
    }
  });

  it('stays quick and quiet on odd input', () => {
    const long = 'a'.repeat(50_000);
    const t0 = performance.now();
    for (const argv of [['zorb', long], ['zorb', 'delete', long, long], ['zorb', `--${long}=${long}`], ['zorb', `{"a":"${'\\"'.repeat(20_000)}`], ['zorb', ...Array.from({ length: 5000 }, (_, k) => `delete-${k}`)], ['zorb', '-'.repeat(20_000)], [''], []]) expect(Array.isArray(readUnknown(argv, long))).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
