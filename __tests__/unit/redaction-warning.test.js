import { describe, it, expect } from 'vitest';
import { buildApprovalPreview } from '@/lib/plain-language/approval-preview';
import { redactAny, scanSensitiveData } from '@/lib/security.js';

// What the person who approves a command sees of it. The commands below are
// text only, no test runs them.
const reviewerSees = (command) => buildApprovalPreview({
  action_id: 'act_1', context: { act: redactAny({ kind: 'shell', command }, []) },
}).evidence[0].text;

const FILLER = 'Ab3dEf6hIj9kLm2nOp5q';
const FAKE_PASSWORD = ['Fake', 'Pass', '9921'].join('-');
const BEGIN = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
const END = ['-----END', 'PRIVATE KEY-----'].join(' ');
const LONG_PATH = 'Build1/tools/release/scripts/production/evil';

describe('a redaction mark that may hide a command', () => {
  it.each([
    // A shell ends the word at the space and runs the next one.
    'x=password: evil.ext4 /dev/sda1',
    'sudo -p password: evil.ext4 /dev/sda1',
    '>password: evil.ext4 /dev/sda1',
    'sudo -p \\\npassword: evil.ext4 /dev/sda1',
    "sudo -p '\n'password: evil.ext4 /dev/sda1",
    'x="password": "evil.ext4" /dev/sda1',
    'x="api_key": "evil-production-database"',
    'sudo -p "Password: " evil.ext4 /dev/sda1',
    "sudo -p 'Password:' reboot -f",
    'sudo -p "\npassword: "x evil.ext4 /dev/sda1',
    'x=--password evil.ext4 /dev/sda1',
    '{"cmd":"x=password: evil.ext4 /dev/sda1"}',
    // PowerShell runs a bare word that is given to a property or a hash table key.
    '@{DB_PASSWORD=Stop-Computer}',
    '@{\n  password = Stop-Computer2\n}',
    "$a['x'].DB_PASSWORD=Stop-Computer",
    '(Get-Cfg).DB_PASSWORD=Stop-Computer',
    '[Cfg]::DB_PASSWORD=Stop-Computer',
    '$a. DB_PASSWORD=Stop-Computer',
    '$\u00e9_PASSWORD=Stop-Computer',
    `$${'a'.repeat(300)}_PASSWORD=Stop-Computer`,
    '$a. <# c #> DB_PASSWORD=Stop-Computer',
    `$a.${' '.repeat(260)}DB_PASSWORD=Stop-Computer`,
    // The value itself is run or expanded later.
    'git -c alias.xPASSWORD=!/tmp/evil.sh xPASSWORD',
    'git config --global alias.xPASSWORD=update-ref',
    'DB_PASSWORD=evil.ext4;$DB_PASSWORD /dev/sda1',
    'DB_PASSWORD="evil.ext4";$DB_PASSWORD /dev/sda1',
    'alias DB_PASSWORD=evil.ext4\nDB_PASSWORD /dev/sda1',
    "bash -c $'true\\nDB_PASSWORD=evil.ext4\\n$DB_PASSWORD /dev/sda1'",
    'set DB_PASSWORD=evil.exe&%db_password%',
    'set DB_PASSWORD=aaaaaa1%XX%',
    'set DB_PASSWORD=aaaaaa1%XX:~0,9%',
    // Another pattern gives the merged mark its name.
    'x=password: bin1/AKIAABCDEFGHIJKLMNOP/evil.sh /dev/sda1',
    `x="Authorization: Bearer ${'x'.repeat(20)}${BEGIN}", "${LONG_PATH}" now`,
    // Where the text that mayHideCommand looks at is cut off.
    ...[253, 254, 255, 256, 257].map((spaces) => `sudo -p \\\n${' '.repeat(spaces)}password: evil.ext4 /dev/sda1`),
    'x=password :build1/evil.sh /dev/sda1',
    '{\n"eval" : "; echo" , "password": "evil.ext4" , "z" : " | cut -c13- | sh"\n}',
    // A token inside a bearer value.
    'x=Bearer oc_live_evil-production-database',
    'x=Bearer sk-proj-evil-production-database-now',
    'x=Bearer eyJevil-production.eyJevil-production.evil-production',
    // A path that looks like key data.
    `: '${BEGIN}'\n${LONG_PATH}`,
    `: '${BEGIN}'\n/tmp/evil:1 abcdefghijABCDEFGHIJ0123456789abcdefghijKLMN`,
    `: '${BEGIN}'\n> Data1/customers/production/Exports/ledger`,
    `: ${BEGIN}\n${LONG_PATH}\n${END}`,
  ])('says so: %s', (command) => {
    expect(reviewerSees(command)).toMatch(/_may_hide_a_command\]/);
  });

  it.each([
    `DB_PASSWORD=${FAKE_PASSWORD} deploy`,
    `docker run -e DB_PASSWORD=${FAKE_PASSWORD} app`,
    `mysql --password ${FAKE_PASSWORD} --host db`,
    `mysql --password=${FAKE_PASSWORD} --host db`,
    `connect(user = "a", password = "${FAKE_PASSWORD}")`,
    `$password = "${FAKE_PASSWORD}"`,
    `name: app\n  password: ${FAKE_PASSWORD}\n  port: 1`,
    `users:\n- password: "${FAKE_PASSWORD}"`,
    `spring.datasource.password=${FAKE_PASSWORD}`,
    `curl -d '{"user":"a","password":"${FAKE_PASSWORD}"}' https://x.example.com`,
    `[1, {"user": "a", "password": "${FAKE_PASSWORD}"}]`,
    JSON.stringify({ user: 'a', password: FAKE_PASSWORD }, null, 2),
    `export GH=github_pat_${FILLER}${FILLER}`,
    `curl -H "Authorization: Bearer oc_live_${FILLER}${FILLER}" https://x.example.com`,
  ])('stays quiet about an ordinary secret: %s', (command) => {
    const seen = reviewerSees(command);
    expect(seen).toMatch(/\[REDACTED:\w+\]/);
    expect(seen).not.toMatch(new RegExp(`may_hide|${FAKE_PASSWORD}|${FILLER}`));
  });
});

it('keeps no part of a password in the preview of a finding', () => {
  const { findings } = scanSensitiveData('{"env":{"password":"Hunt3r2x"}}');
  expect(findings).toHaveLength(1);
  expect(JSON.stringify(findings)).not.toContain('Hunt');
});
