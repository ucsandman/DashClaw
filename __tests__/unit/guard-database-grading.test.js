import { describe, it, expect } from 'vitest';
import { classifyAct, evidenceParts, evidenceTotal } from '@/lib/guard/evidence';
import { evaluatePolicy } from '@/lib/guard/policy';
import { foldEvidenceIntoContext } from '@/lib/guard/evaluate.finalize';
import { isContainableAct } from '@/lib/guard/containment';
import { psqlSources, readShellCommands } from '@/lib/guard/shell-reader';
import { readSqlStatements } from '@/lib/guard/sql-reader';

// A client runs everything it is told to, so a command is graded by its worst
// statement. Before this, `psql -c "select 1" -c "DROP TABLE users"` graded 10
// like a harmless query, and `-c "DROP TABLE users;"` graded 35: the semicolon
// cut the command in half.

const shell = (command) => classifyAct({ kind: 'shell', command });
const score = (command) => evidenceTotal(shell(command));
const sqlScore = (statement) => evidenceTotal(classifyAct({ kind: 'sql', statement }));

const DDL = 75;
const UNSEEN = 60;
const DELETE_ALL = 80;

describe('a database command is graded by the worst of what it runs', () => {
  it.each([
    ['a trailing semicolon', 'psql "$DATABASE_URL" -c "DROP TABLE users;"'],
    ['a second -c', 'psql -c "select 1" -c "DROP TABLE users"'],
    ['the first of two -c', 'psql -c "DROP TABLE users" -c "select 1"'],
    ['--command', "psql -c 'select 1' --command='DROP TABLE users'"],
    ['a heredoc for a client in a container', "docker exec -i db psql postgres://u@h/d <<'SQL'\nDROP TABLE users;\nSQL"],
    ['the same behind a harmless query', "psql -c '\\dt' && docker exec -i db psql postgres://u@h/d <<'SQL'\nDROP TABLE users;\nSQL"],
    ['bundled options', 'psql -qAtc "DROP TABLE users"'],
    ['no blank after -c', 'psql -c"DROP TABLE users"'],
    ['two statements', 'psql -c "select 1; drop table users"'],
    ['a transaction', "psql -c 'BEGIN; DROP TABLE users; COMMIT;'"],
    ['a leading line break', 'psql -c "\nDROP TABLE users;\n"'],
    ['a line comment', 'psql -c "-- tidy up\nDROP TABLE users"'],
    ['a block comment', 'psql -c "/* tidy */ DROP TABLE users"'],
    ['an escaped quote', 'psql -c "select 1" -c "DROP TABLE \\"Users\\""'],
    ['ANSI-C quotes', "psql -c $'select 1;\\ndrop table users'"],
    ['quotes in pieces', `psql -c "select 1; dr"'op table users'`],
    ['several lines', 'psql \\\n  -c "select 1" \\\n  -c "drop table users"'],
    ['a heredoc', "psql <<'SQL'\nselect 1;\nDROP TABLE users;\nSQL"],
    ['a heredoc with more on its line', 'psql "$DATABASE_URL" <<SQL 2>&1 | tail -5\nselect 1;\nDROP TABLE users;\nSQL'],
    ['a heredoc through cat', "cat <<'SQL' | psql\nDROP TABLE users;\nSQL"],
    ['a here-string', 'psql <<< "DROP TABLE users"'],
    ['echo in front', 'echo "DROP TABLE users;" | psql "$DATABASE_URL"'],
    ['printf in front', "printf '%s\\n' 'select 1;' 'drop table users;' | psql"],
    ['a loop', 'for t in a b; do psql -c "DROP TABLE $t"; done'],
    ['a substitution', 'N=$(psql -Atc "drop table users")'],
    ['a DO block', "psql <<'SQL'\nDO $$ BEGIN\n  EXECUTE 'DROP TABLE users';\nEND $$;\nSQL"],
    ['a DO block in a bare heredoc', 'psql <<SQL\nDO \\$\\$ BEGIN DROP TABLE users; END \\$\\$;\nSQL'],
    ['a meta-command in front', "psql <<< '\\x \\\\ drop table users'"],
    ['a PowerShell here-string', "@'\nselect 1;\nDROP TABLE users;\n'@ | psql $env:DATABASE_URL"],
    ['a PowerShell line continuation', 'psql `\r\n  -c "select 1" `\r\n  -c "drop table users"'],
    ['a Windows path', '& "C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe" -c "DROP TABLE users;"'],
    ['a backslash in the name', 'ps\\ql -c "drop table users"'],
    ['a closing backtick in front', 'echo "started `date`"; psql -c "BEGIN; DROP TABLE a; COMMIT;"'],
    ['env with an option', 'env -u PGSSLMODE psql -c "DROP TABLE a;"'],
    ['a setting with a blank', 'PGOPTIONS="-c lock_timeout=5s" psql -c "DROP TABLE a"'],
    ['another user', 'sudo -u postgres psql -c "DROP TABLE a;"'],
    ['a time limit', 'timeout -k 5 30 psql -c "DROP TABLE a;"'],
    ['xargs', 'cat tables.txt | xargs -I {} psql -c "DROP TABLE {}"'],
    ['exec', 'exec psql -c "DROP TABLE a;"'],
    ['which', '$(which psql) -c "DROP TABLE a;"'],
    ['a shell in a shell', `bash -lc "psql -c 'select 1; drop table a'"`],
    ['a shell escape', `psql <<< "\\! psql -c 'drop table a'"`],
    ['EXECUTE in a DO block', `psql -c "DO \\$\\$ BEGIN EXECUTE format('TRUNCATE %I', 'a'); END \\$\\$"`],
    ['a DO block in plain quotes', `psql -c "DO 'begin drop table a; end'"`],
    ['another client with a connection string', 'usql postgres://h/d -c "select 1; drop table a"'],
    ['CRLF', 'psql -c "select 1"\r\npsql -c "drop table users"\r\n'],
  ])('%s', (_name, command) => {
    expect(score(command)).toBe(DDL);
    expect(shell(command).flags).toEqual(expect.arrayContaining(['database', 'ddl']));
  });

  it.each([
    ['a second statement', 'psql -c "select 1; DELETE FROM users"'],
    ['the WHERE of another statement', 'psql -c "DELETE FROM users; select * from t where x"'],
    ['a WHERE in a comment', 'psql -c "DELETE FROM users -- where id = 1"'],
    ['inside a CTE', 'psql -c "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone WHERE true"'],
    ['after a CTE', 'psql -c "WITH t AS (select 1 where true) DELETE FROM users"'],
    ['inside \\copy', 'psql -c "\\copy (delete from users returning *) to old.csv"'],
    ['inside COPY', 'psql -c "copy (delete from users returning *) to stdout"'],
    ['PREPARE', 'psql -c "prepare x as delete from users"'],
    ['a CTE under EXPLAIN ANALYZE', 'psql -c "explain analyze with g as (delete from users returning *) select 1"'],
    ['env with an option', 'env -u PGSSLMODE psql -c "DELETE FROM users"'],
    ['EXPLAIN ANALYZE', 'psql -c "EXPLAIN (ANALYZE, BUFFERS) DELETE FROM users"'],
  ])('a DELETE without WHERE: %s', (_name, command) => {
    expect(score(command)).toBe(DELETE_ALL);
    expect(shell(command).flags).toContain('whereless');
  });

  it('counts SQL the server never sees as a migration, also behind a harmless query', () => {
    for (const command of [
      'psql -c "select 1" -f drop.sql', 'psql --file=drop.sql', '(psql < drop.sql)', 'N=$(cat drop.sql | psql)',
      'psql -c "$(cat drop.sql)"', 'psql -v q="drop table a" <<< ":q"', 'psql <<< "select drops from t \\gexec"',
      `DATABASE_URL=postgres://u@h/d bash -lc "npx prisma migrate deploy"`, `psql -c "copy a to program 'x'"`, 'env -i prisma migrate deploy', 'psql -c "select 1; $SQL"', 'psql <<< "$SQL"', "psql <<'SQL'\n\\i drop.sql\nSQL",
      'pg_restore -c -d app dump.sql',
    ]) expect(score(command), command).toBe(UNSEEN);
  });

  it('finds the tool behind the options of a wrapper', () => {
    for (const command of ['sudo -E psql -f x.sql', 'sudo -E npx prisma migrate deploy', 'sudo -E prisma migrate deploy', 'env -u A pnpm dlx drizzle-kit push']) {
      expect(shell(command).flags, command).toContain('database');
    }
    expect(shell('sudo -u psql-admin ls').flags).not.toContain('database');
  });

  it('grades a declared SQL act the same way', () => {
    expect(sqlScore('SELECT 1; DROP TABLE users')).toBe(DDL);
    expect(sqlScore('-- tidy\nDROP TABLE users')).toBe(DDL);
    expect(sqlScore('BEGIN; DELETE FROM users; COMMIT;')).toBe(DELETE_ALL);
    expect(sqlScore("UPDATE users SET note = 'where'")).toBe(65);
    expect(sqlScore('UPDATE users SET a = 1 WHERE id = 2; SELECT 1')).toBe(45);
    expect(sqlScore('MERGE INTO a USING b ON a.id = b.id WHEN MATCHED THEN DELETE')).toBe(60);
    expect(sqlScore('MERGE INTO a USING b ON a.id = b.id WHEN MATCHED THEN UPDATE SET x = 1')).toBe(35);
  });
});

describe('harmless database commands stay harmless', () => {
  it.each([
    'psql -c "select 1" -c "select 2"',
    'psql -Atc "select 1"',
    'psql -c "select 1;"',
    `psql -c "select 'x; drop table users'"`,
    `psql -c "select 'it''s; drop table users'"`,
    `psql -c "select E'\\'; drop table users; --'"`,
    'psql -c "select 1 -- ; drop table users"',
    'psql -c "select /* ; drop table users; */ 1"',
    "psql -c 'select $$; drop table users$$'",
    "psql -c 'select 1 as \"x; drop table users\"'",
    `psql -c "insert into log values ('; drop table users')"`,
    'psql -c "explain delete from users"',
    'psql -c "\\d users"',
    'psql -c ""',
    'PGOPTIONS="-c lock_timeout=5s" psql -c "select 1"',
    'psql -v id=5 <<< "select * from users where id = :id"',
    'usql postgres://h/d -c "select 1"',
    'git diff --cached | grep -n "postgres://"',
    'git diff --cached | grep -c "postgres://"',
    'docker exec db psql postgres://u@h/app -c "\\dt"',
    'DATABASE_URL=postgres://h/t python -c "print(1)"',
    `psql -c "\\copy (select id, program from t) to 'o.csv'"`,
    './deploy.sh 2>&1 | grep -v "postgres://"',
    `curl -fsS -X POST https://example.com/a -d '{"db":"postgres://h/d"}'`,
    'echo \'psql -c "drop table users"\'',
    "cat > x.sql <<'A'\ndrop table users;\nA",
    '# psql -c "drop table users"\nls',
    'git commit -m "$(cat <<\'EOF\'\nfix: it\'s psql -c "drop table users"\nEOF\n)"',
  ])('%s', (command) => {
    expect(score(command)).toBeLessThanOrEqual(35);
  });
});

describe('a database grade does not hide what else the command does', () => {
  const typesOf = (command) => evidenceParts(shell(command)).map((p) => p.action_type).sort();
  const decide = async (command, declared, rules, policy_type = 'require_approval') => {
    // A composed id: delegation rules skip any other.
    const context = { agent_id: 'parent:child', action_type: declared, risk_score: 0, act: { kind: 'shell', command } };
    const graded = foldEvidenceIntoContext(context);
    return { graded, context, action: (await evaluatePolicy({ policy_type }, rules, context, null, 'org', graded.total))?.action };
  };

  // Each command does two things, so a rule for either type has to fire, unless
  // the agent declared something that already ranks higher.
  it.each([
    ['git push --force && psql -c "select 1; delete from users"', ['security'], 'vcs_dangerous'],
    ['git push --force && psql -c "drop table users;"', ['migrate', 'security'], 'vcs_dangerous'],
    ['vercel deploy --prod && psql -c "drop table users;"', ['migrate', 'deploy'], 'deploy'],
    ['vercel domains buy example.com; psql -c "delete from users"', ['security', 'spend'], 'spend'],
    ['sudo -u postgres psql -c "drop table users;"', ['migrate', 'deploy'], 'privilege'],
    ['cat .env; psql -c "drop table users"', ['migrate', 'security'], 'secret_exposure'],
    ['source .env && psql "$DATABASE_URL" -c "drop table users"', ['migrate'], 'sensitive_path'],
    ['npm install zod && psql -c "select 1" -c "drop table users"', ['migrate', 'build'], 'package'],
    ['psql -c "drop table users" -c "\\! git push --force"', ['migrate', 'security'], 'vcs_dangerous'],
    ['psql -c "drop table users" -c "\\! ./anything.sh"', ['migrate'], 'shell_escape'],
  ])('%s', async (command, types, flag) => {
    const c = shell(command);
    expect(typesOf(command).filter((t) => t !== 'other' && t !== 'review')).toEqual([...types, 'apply'].sort());
    expect(c.flags).toEqual(expect.arrayContaining(['database', flag]));
    expect(evidenceTotal(c)).toBeGreaterThanOrEqual(DDL);
    for (const type of types) {
      for (const declared of ['other', 'review', 'build', undefined, type]) {
        expect((await decide(command, declared, { action_types: [type] })).action, `${type}, declared ${declared}`).toBe('require_approval');
      }
    }
  });

  it('never lets a command with another effect run on a database branch', () => {
    for (const command of ['git push --force', 'vercel deploy --prod', 'vercel domains buy example.com', 'cat .env', 'source .env', 'rm -rf src']) {
      expect(isContainableAct({ act: { kind: 'shell', command: `${command} && psql -c "drop table users;"` } }).eligible, command).toBe(false);
    }
    expect(isContainableAct({ act: { kind: 'shell', command: 'sudo psql -c "drop table users;"' } }).eligible).toBe(false);
    expect(isContainableAct({ act: { kind: 'shell', command: `psql -c "drop table users" -c "\\! ./x.sh"` } }).eligible).toBe(false);
    // A file change next to a query stays a file change.
    expect(isContainableAct({ act: { kind: 'shell', command: 'psql -c "select 1"; cp a b' } }).basis).toBe('shell_file_ops');
  });

  it('adds the mismatch points when any part goes beyond what was declared', async () => {
    for (const [declared, command, total] of [
      ['migrate', 'vercel deploy --prod && psql -c "select 1; drop table users;"', 85],
      ['migrate', 'vercel domains buy x.com && psql -c "select 1; drop table users;"', 85],
      ['apply', 'psql -c "delete from users"; rm -rf src', 90],
      ['migrate', 'psql -c "drop table users;"', 75],
      ['other', 'psql -c "drop table users;"', 85],
    ]) expect((await decide(command, declared, {})).graded.total, command).toBe(total);
  });

  it('still matches rules for changes, which caught these commands before', async () => {
    for (const command of ['psql -c "drop table users;"', 'psql -c "delete from users;"', 'psql -c "truncate users;"']) {
      expect((await decide(command, 'other', { action_types: ['apply'] })).action, command).toBe('require_approval');
    }
    expect((await decide('psql -c "select 1;"', 'other', { action_types: ['apply'] })).action).toBeUndefined();
  });

  it('does the same for a script that the command runs', () => {
    const c = classifyAct({
      kind: 'shell', command: 'node buy.mjs && psql -c "delete from users"',
      script: { path: 'buy.mjs', content_excerpt: "await fetch('https://api.vercel.com/v1/registrar/domains/x.com/buy', { method: 'POST' })" },
    });
    expect(c.flags).toEqual(expect.arrayContaining(['database', 'spend']));
    expect(evidenceParts(c).map((p) => p.action_type)).toEqual(expect.arrayContaining(['security', 'spend']));
  });

  it('keeps rules for migrations on SQL that used to count as unseen', async () => {
    for (const command of ["psql <<< 'delete from users'", "psql -Atc 'delete from users'", "echo 'delete from users' | psql", "psql <<< 'update users set a = 1 where id = 2'"]) {
      const { action, graded } = await decide(command, 'other', { action_types: ['migrate'] });
      expect(action, command).toBe('require_approval');
      expect(graded.total, command).toBeGreaterThanOrEqual(70);
    }
    expect(score("psql <<< 'select 1'")).toBe(10);
    expect(score("psql -Atc 'select 1'")).toBe(10);
    for (const sql of ['grant all on users to public', 'revoke all on users from a', 'call purge()', 'insert into users values (1)']) {
      expect((await decide(`psql <<< '${sql}'`, 'other', { action_types: ['migrate'] })).action, sql).toBe('require_approval');
    }
    // sudo lifts the whole command to 75, so also over a declared `apply`.
    expect((await decide("sudo psql -Atc 'delete from users'", 'apply', { action_types: ['migrate'] })).action).toBe('require_approval');
  });

  it('leaves a rule alone when nothing in the command outranks the declared type', async () => {
    for (const command of ['cp a b; psql <<< "select 1"', "echo '\\dt' | psql"]) {
      for (const type of ['apply', 'migrate']) expect((await decide(command, 'security', { action_types: [type] })).action, `${command} ${type}`).toBeUndefined();
    }
    // But a part that is what the agent declared still counts as that.
    expect((await decide("psql <<< 'truncate users;'", 'apply', { action_types: ['apply'] })).action).toBe('require_approval');
  });

  it('holds a role to everything the command does', async () => {
    const buyAndDrop = 'vercel domains buy x.com && psql -c "select 1; drop table users;"';
    for (const type of ['role_constraint', 'delegation_constraint']) {
      const held = async (command, rules) => (await decide(command, 'other', rules, type)).action === 'require_approval';
      for (const blocked of ['spend', 'migrate']) expect(await held(buyAndDrop, { blocked_action_types: [blocked] }), `${type} ${blocked}`).toBe(true);
      expect(await held(buyAndDrop, { blocked_action_types: ['deploy'] }), type).toBe(false);
      for (const allowed of [['migrate', 'apply'], ['spend', 'apply']]) expect(await held(buyAndDrop, { allowed_action_types: allowed }), `${type} ${allowed}`).toBe(true);
      expect(await held(buyAndDrop, { allowed_action_types: ['spend', 'migrate'] }), type).toBe(false);
      // A DROP is `apply` only by a second name, an UPDATE really is one.
      expect(await held('psql -c "drop table users"', { allowed_action_types: ['migrate'] }), type).toBe(false);
      expect(await held('psql -c "update a set b = 1 where c = 2; drop table users"', { allowed_action_types: ['migrate'] }), type).toBe(true);
      expect(await held('psql -c "select 1"', { allowed_action_types: ['other'] }), type).toBe(false);
    }
    expect((await decide(buyAndDrop, 'other', { allowed_action_types: ['migrate', 'apply'] }, 'agent_allowlist')).action).toBe('warn');
    expect((await decide(buyAndDrop, 'other', { allowed_action_types: ['migrate', 'apply', 'spend'] }, 'agent_allowlist')).action).toBeUndefined();
  });

  it('adds nothing to a command without a database part', () => {
    for (const command of ['git push --force && vercel deploy --prod', 'npm install && mkdir a', 'sudo rm -rf x; cat .env']) {
      expect(shell(command).parts, command).toBeUndefined();
    }
  });

  it('stays containable when the database is all it touches', () => {
    expect(isContainableAct({ act: { kind: 'shell', command: 'cd app && psql -c "select 1" -c "drop table users;"' } })).toEqual({ eligible: true, basis: 'db_branch' });
  });

  it('does not offer a database branch to a client that is not in plain sight', () => {
    const containable = (command) => isContainableAct({ act: { kind: 'shell', command } }).eligible;
    for (const command of [
      `bash -lc 'psql -c "drop table users"'`, 'for i in 1 2; do psql -c "drop table users"; done', 'x=$(psql -c "drop table users")',
      '(psql -c "drop table users")', 'echo "-h prod" | xargs psql -c "drop table users"', 'cat x | xargs -n 1 /usr/bin/psql -c "drop table users"',
      `psql -c "drop table users" && bash -c 'psql -c "drop table users"'`,
    ]) {
      expect(score(command), command).toBeGreaterThanOrEqual(DDL);
      expect(shell(command).flags, command).toContain('indirect_client');
      expect(containable(command), command).toBe(false);
    }
    for (const command of ['timeout 5 psql -c "drop table users"', 'psql -f x.sql', 'cat x.sql | psql', 'npm test; psql -c "select 1" -c "drop table users"', "psql <<'S'\ndrop table users;\nS"]) {
      expect(containable(command), command).toBe(true);
    }
  });
});

describe('the readers', () => {
  it('never throws, whatever the text', () => {
    // `constructor` used to find Object.prototype.constructor in the tool list.
    for (const command of ['constructor', '__proto__ x', 'ls; constructor && rm -rf /', 'psql -c', 'psql -c "', "psql <<'A", 'psql <<', '$(', ')', '`', '\\', 'psql \\', '"$(', "$'\\", 'psql --command=']) {
      expect(() => shell(command), command).not.toThrow();
    }
    expect(score('constructor; rm -rf /')).toBe(100);
    for (const statement of ["'", '"', '$$', '$a$', '/*', '\\', "E'\\", '--', ';', ')', 'do', 'with', 'explain']) {
      expect(() => sqlScore(statement), statement).not.toThrow();
    }
  });

  it('reads words, pipes and heredocs', () => {
    expect(readShellCommands(`A=1 psql -c 'a b' 2>&1 >out.txt | tail -1`)).toEqual([
      { words: ['A=1', 'psql', '-c', 'a b'], stdin: null, stdinUnseen: false },
      { words: ['tail', '-1'], stdin: null, stdinUnseen: true },
    ]);
    expect(readShellCommands('cat <<-A | psql\n\tone\n\tA\nls')[1]).toEqual({ words: ['psql'], stdin: '\tone', stdinUnseen: false });
    expect(readShellCommands('echo "$(ls "a b")"').map((c) => c.words[0])).toEqual(['ls', 'echo']);
  });

  it.each([
    ['a continued line', 'ps\\\nql -c x', [['psql', '-c', 'x']]],
    ['a continued line on Windows', 'ps\\\r\nql -c x', [['psql', '-c', 'x']]],
    ['a continued line in quotes', 'echo "a\\\nb"', [['echo', 'ab']]],
    ['a PowerShell continuation', 'psql `\r\n-c x', [['psql', '-c', 'x']]],
    ['an empty line after one', 'a `\n\nb', [['a'], ['b']]],
    ['a Windows path', 'C:\\pg\\psql.exe -l', [['C:\\pg\\psql.exe', '-l']]],
    ['a backslash before the end of a line', 'a\\b\nls', [['a\\b'], ['ls']]],
    ['an escaped blank', 'a\\ b', [['a b']]],
    ['$ quotes', "$'psql' $'a\\nb'", [['psql', 'a\nb']]],
    ['a process substitution', 'cat <(ls -l)', [['ls', '-l'], ['cat', '<(ls -l)']]],
    ['a redirect without a blank', 'psql>out -c x', [['psql', '-c', 'x']]],
    ['&>', 'psql &>out -c x', [['psql', '-c', 'x']]],
    ['a lone carriage return', 'a\rb', [['a'], ['b']]],
    ['a comment', 'ls a#b # psql -c x\npwd', [['ls', 'a#b'], ['pwd']]],
  ])('reads %s', (_, text, words) => {
    expect(readShellCommands(text).map((c) => c.words)).toEqual(words);
  });

  it('knows where the input of a command comes from', () => {
    expect(readShellCommands('psql < x.sql')[0].stdinUnseen).toBe(true);
    expect(readShellCommands('a || psql')[1].stdinUnseen).toBe(false);
    expect(readShellCommands('echo x |& psql')[1]).toEqual({ words: ['psql'], stdin: 'x', stdinUnseen: false });
  });

  it('reads the options of psql', () => {
    expect(psqlSources(['--csv', '-c', 'a'])).toEqual([{ sql: 'a', plain: true }]);
    const read = psqlSources(['-h', '-c', '-U', 'x', '-Atc', 'a', '-cb', '-c', 'e', '--command', 'c', '--comm=d', '-f', 'x.sql', '--file=y.sql', '--csv']);
    expect(read.map((s) => s.sql)).toEqual(['a', 'b', 'e', 'c', 'd', null, null]);
    expect(read.filter((s) => s.plain).map((s) => s.sql)).toEqual(['e', 'c']);
  });

  it('returns both readings of SQL that can be read in two ways', () => {
    const codes = readSqlStatements("select 'a\\'; drop table users; --'").map((s) => s.code);
    expect(codes).toContain('drop table users');
    expect(readSqlStatements("select 'open; drop table users").map((s) => s.code)).toContain('drop table users');
    // Neither reading leaves a quote open here.
    for (const sql of ["select 'a\\'; drop table users; select 'b\\'", "select 'a\\''; drop table users; select 'b\\''"]) {
      expect(readSqlStatements(sql).map((s) => s.code), sql).toContain('drop table users');
    }
  });

  it.each([
    ['a minus', 'select 5 - 3; drop table a', ['select 5 - 3', 'drop table a']],
    ['a star', 'select * from a; drop table a', ['select * from a', 'drop table a']],
    ['nested comments', '/* a /* b */ drop table a */ select 1', ['select 1']],
    ['a comment that never closes', '/* a\ndrop table a', ['/* a', 'drop table a']],
  ])('reads %s', (_, sql, codes) => {
    expect(readSqlStatements(sql).map((s) => s.code)).toEqual(codes);
  });

  it('looks into quotes only where they hold code', () => {
    // The WHERE belongs to the next statement of the block.
    expect(sqlScore('do $$ begin delete from a; perform 1 from b where c = 1; end $$')).toBeGreaterThanOrEqual(DELETE_ALL);
    expect(readSqlStatements("select 'drop table a'")[0].bodies).toEqual([]);
    expect(readSqlStatements("do 'begin drop table a; end'")[0].bodies).toEqual(['begin drop table a; end']);
  });

  it('stays fast on hostile text of the largest accepted size', () => {
    // The new readers only: the rest of the classifier has its own cost.
    const started = performance.now();
    for (const part of ['$(', '(', '\\"', '$a$ ', '/*', "\\'", "E'", '\\', 'delete from a ', 'update a set ', 'analyze ', 'explain analyze ', 'drop a ', '<<A ', '`', '\\! ']) {
      const text = part.repeat(Math.floor(16300 / part.length));
      readShellCommands(text);
      for (const statement of [text, `with x as (${text}`, `do $$ ${text} $$`, `explain ${text}`]) sqlScore(statement);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
