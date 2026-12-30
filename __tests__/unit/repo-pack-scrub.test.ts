import { describe, expect, it } from 'vitest';
import { scanSensitiveData } from '@/lib/security';
import { scrubCommandText } from '@/lib/repo-pack/scrub';

// Every member of the org can read the stored text of a stopped call.
describe('scrubCommandText', () => {
  it('blanks the three the token scanner leaves', () => {
    for (const command of ['DB_PASSWORD=hunter2 npm run migrate', 'mysql -h db.prod -u root -p hunter2 orders', 'curl -u admin:hunter2 https://api.example.com/reset']) {
      expect(scanSensitiveData(command).redacted, command).toContain('hunter2');
      expect(scrubCommandText(command), command).not.toContain('hunter2');
    }
    expect(scrubCommandText('DB_PASSWORD=hunter2 npm run migrate')).toBe('DB_PASSWORD=[REDACTED] npm run migrate');
    expect(scrubCommandText('mysql -h db.prod -u root -p hunter2 orders')).toBe('mysql -h db.prod -u root -p [REDACTED] orders');
    expect(scrubCommandText('curl -u admin:hunter2 https://api.example.com/reset')).toBe('curl -u admin:[REDACTED] https://api.example.com/reset');
  });

  it.each([
    'PGPASSWORD=hunter2 psql -h db.prod -c "drop table x"',
    'export STRIPE_KEY=hunter2',
    'export AppSecret="hunter2 with spaces" && deploy',
    "env MYSQL_PWD='hunter2' mysqldump orders",
    'mysql -uroot -phunter2 orders',
    'mysqldump -u root -p"hunter2" orders > x.sql',
    'docker exec -i shop-db mysql -u root -phunter2 orders',
    'docker login -u bot -p hunter2 ghcr.io',
    'sshpass -p hunter2 ssh deploy@10.0.0.4 reboot',
    'some-cli -p hunter2 push',
    'redis-cli -h cache.prod -a hunter2 flushall',
    'sqlcmd -S db.prod -U sa -P hunter2 -Q "drop database x"',
    'ldapmodify -D cn=admin -w hunter2 -f x.ldif',
    'mysql --password=hunter2 orders',
    'helm upgrade api --set db.password=hunter2',
    'heroku config:set SESSION_SECRET=hunter2 -a shop',
    'vault login --token hunter2',
    'deploy --api-key hunter2 --yes',
    'curl -H "X-Api-Key: hunter2" https://api.example.com',
    'curl -H "Authorization: Basic hunter2" https://api.example.com',
    'curl -H "Authorization: hunter2" https://api.example.com',
    'curl --user "admin:hunter2" https://api.example.com',
    'curl -uadmin:hunter2 https://api.example.com',
    `psql -c "ALTER USER app PASSWORD 'hunter2'"`,
    `mysql -e "CREATE USER a IDENTIFIED BY 'hunter2'"`,
    `DB_PASSWORD='$hunter2' npm run migrate`,
    'mcp__db__connect {"password":"$hunter2"}',
    'openssl enc -d -aes256 -pass pass:hunter2 -in x',
    'mcp__db__connect {"host":"db.prod","password":"hunter2"}',
    'mcp__db__run {"env":"{\\"DB_PASSWORD\\":\\"hunter2\\"}"}',
    'printf "API_TOKEN=hunter2\\n" >> .env',
    '`DB_PASSWORD=hunter2 npm run migrate` names production host: db.prod',
  ])('blanks %s', (command) => {
    const scrubbed = scrubCommandText(command);
    expect(scrubbed).not.toContain('hunter2');
    expect(scrubbed).toContain('[REDACTED');
  });

  it.each([
    'mkdir -p src/app && cp -p a b',
    'docker run -p 8080:80 -p 127.0.0.1:5432:5432/tcp -u 1000:1000 nginx',
    'ssh -p 2222 deploy@web1 uptime',
    'psql -h db.prod -p 5432 -U app orders',
    'npx tsc -p tsconfig.json',
    'kubectl delete namespace live',
    'find . -path ./dist -prune -print',
    'git push origin main --force',
    'PGPASSWORD=$PROD_PASSWORD psql -h db.prod',
    'mysql -p"$MYSQL_PASSWORD" orders',
    'curl -u "$USER:$PASS" https://api.example.com',
    'aws secretsmanager delete-secret --secret-id prod/db',
    'aws s3api delete-object --bucket prod --key exports/a.csv',
    'docker login ghcr.io --password-stdin',
    'echo done: http://auth:8080/health',
    'NODE_ENV=production npm run deploy',
  ])('keeps %s readable', (command) => {
    expect(scrubCommandText(command)).toBe(command);
  });

  it('stays fast on the longest command the guard accepts', () => {
    const started = performance.now();
    for (const piece of ['a', 'a_', '-', '-p ', 'pass', '"', "\\'", 'a=', '$(', '\\', ':', 'password ']) scrubCommandText(piece.repeat(8192 / piece.length));
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('blanks once, also when it is run on its own output', () => {
    const once = scrubCommandText('DB_PASSWORD=hunter2 mysql -u root -phunter2 -h db && curl -u a:hunter2 https://x.example');
    expect(once).not.toContain('hunter2');
    expect(scrubCommandText(once)).toBe(once);
  });
});
