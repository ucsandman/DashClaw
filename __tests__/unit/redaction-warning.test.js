import { describe, it, expect } from 'vitest';
import { buildApprovalPreview } from '@/lib/plain-language/approval-preview';
import { MASKED_COMMAND_WARNING, maskSecrets } from '@/lib/plain-language/mask-secrets';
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

describe('a hidden value that runs by its name', () => {
  const review = (command) => buildApprovalPreview({
    action_id: 'act_1', context: { act: { kind: 'shell', command, fingerprint: `hmac-sha256:${'a'.repeat(64)}` } },
  });

  it.each([
    'token="rm -rf /srv/data"; $token',
    "secret='./evil.sh' && bash $secret",
    'alias token=reboot',
    'alias token=reboot; token',
    'set token=reboot&& %token%',
    '$token = "reboot"; iex $token',
    '$env:TOKEN="reboot"; iex $env:TOKEN',
    // The client masked the value before it was sent, so only the name is left.
    'token="[REDACTED]"; $token',
    'token=[REDACTED]; $token',
    'MY_TOKEN=[REDACTED]; $MY_TOKEN',
    'alias deploy_token=[REDACTED]',
    "bash -c $'true\\nTOKEN=[REDACTED]\\n$TOKEN'",
    'X=AKIAABCDEFGHIJKLMNOP; $X',
    'alias -g token=reboot',
    'alias a=b token=reboot',
    // The mark hides the name too.
    '$api_key = "Restart-Computer"; & $api_key',
    '$[REDACTED:api_key_generic]; & $api_key',
    '$api_key = "Restart-Computer"; iex $api_key',
    // A use that this check does not know counts as running.
    'token=[REDACTED]; nice -n 5 $token',
    'token=[REDACTED]; sudo -u root "$token"',
    'token=[REDACTED]; ssh host $token',
    'token=[REDACTED]; docker exec app $token',
    'token=[REDACTED]; git -c core.pager=$token log',
    'token=[REDACTED]; git config alias.x "!$token"',
    'token=[REDACTED]; PAGER=$token man ls',
    'token=[REDACTED]; ./$token',
    'token=[REDACTED]; X=1 ${token}',
    'token=[REDACTED]; x=Bearer $token',
    'token=[REDACTED]; sudo -p password: $token',
    'token=[REDACTED]; echo $token | sh',
    'token=[REDACTED]; echo "$token" > run.sh; bash run.sh',
    'token=[REDACTED]; bash -c "$token"',
    'token=[REDACTED]; bash -c "cd /tmp && $token"',
    'token=[REDACTED]; $token = x',
    'token=[REDACTED]; x=$token; y=$x; $y',
    'token = "[REDACTED]"\nos.system(token)',
    `token=[REDACTED]; curl ${'a '.repeat(300)}$token`,
    // A bare argument, or a value that a program runs.
    'token="delete ns prod"; kubectl $token',
    'token=[REDACTED]; terraform $token',
    'token=[REDACTED]; git $token',
    'token=[REDACTED]; psql -c "$token"',
    'token=[REDACTED]; docker run --entrypoint=$token app',
    'token=[REDACTED]; git -c alias.st="$token" st',
    'token=[REDACTED]; git -c credential.helper="$token" fetch',
    'token=[REDACTED]; alias ll="$token"; ll',
    'token=[REDACTED]; GIT_ASKPASS=$token git fetch',
    'alias api_key=unattended-upgrade; api_key',
    // Text that is passed on.
    'token=[REDACTED]; echo "$token" | sudo -E bash -',
    'token=[REDACTED]; echo "$token" | ssh host bash',
    'token=[REDACTED]; echo "$token" | docker exec -i app sh',
    'token=[REDACTED]; echo "$token" | env bash',
    'token=[REDACTED]; echo "$token" | crontab -',
    'token=[REDACTED]; echo "$token" | tee run.sh; sh run.sh',
    'token=[REDACTED]; echo "$token" | tee /tmp/run; chmod +x /tmp/run; /tmp/run',
    'token=[REDACTED]; { echo "$token"; } > run; chmod +x run; ./run',
    'token=[REDACTED]; $(echo $token)',
    'token=[REDACTED]; `echo $token`',
    'token=[REDACTED]; sh -c "$(echo $token)"',
    'token=[REDACTED]; source <(echo "$token")',
    'export token=[REDACTED]; source <(printenv token)',
    `export token=[REDACTED]; node -e "require('child_process').execFileSync(process.env.token)"`,
    'token = "[REDACTED]"\nsubprocess.getoutput(token)',
    'const token = `[REDACTED]`;\nexecSync(token)',
    'const token = "[REDACTED]";\nexecSync(`kubectl ${token}`)',
    'const token = "[REDACTED]";\nexecSync(`curl -H "X: ${token}"`)',
    'const token = "[REDACTED]";\nwrite("ci.yml", `run: ${token}`)',
    'const token = "[REDACTED]";\nnew Function(token)()',
    'token = "[REDACTED]"\nexec(compile(token, "x", "exec"))',
    'token="[REDACTED]"; sh -c "`https://$token`"',
    'token="[REDACTED]"; `sh -c $token`',
    'const token = "[REDACTED]";\nvm.runInNewContext(token)',
    'token = "[REDACTED]"\nc = compile(token, "x", "exec")\nrunpy.run_code(c)',
    'token = "[REDACTED]"\ntypes.FunctionType(compile(token, "x", "exec"), {})()',
    `export token=[REDACTED]; ruby -e 'system ENV["token"]'`,
    `token=[REDACTED]; printf '%s' "$token" > /dev/shm/run.sh; sh /dev/shm/run.sh`,
    'token=[REDACTED]; echo "$token" >& run.sh',
    'token=[REDACTED]; perl -e x=$token',
    'token=[REDACTED]; sh -c "$(cd $(dirname x); echo $token)"',
    'token=[REDACTED]; n=token; ${!n}',
    'token=[REDACTED]; declare -n r=token; $r',
  ])('is marked, and the review warns: %s', (command) => {
    const { evidence, consequences } = review(command);
    expect(evidence[0].text).toMatch(/_may_hide_a_command\]/);
    expect(evidence[0].text).not.toMatch(/rm -rf|evil|reboot/);
    expect(consequences).toContain(MASKED_COMMAND_WARNING);
    // The page masks text that the server masked before.
    expect(maskSecrets(evidence[0].text)).toBe(evidence[0].text);
  });

  it.each([
    'deploy --token abc123def',
    'deploy --token=[REDACTED]',
    'deploy --token=[REDACTED] --token-type jwt',
    'export API_KEY=abc123 && npm publish',
    'TOKEN=[REDACTED] npm publish',
    'curl -H "Authorization: Bearer [REDACTED]" https://x.example.com',
    'export TOKEN=abc123def; curl -H "Authorization: Bearer $TOKEN" https://x.example.com',
    'TOKEN=[REDACTED]\ncurl -sS -H "Authorization: token ${TOKEN}" https://x.example.com | jq .name',
    `bash -lc 'TOKEN=[REDACTED]; curl -H "Authorization: Bearer $TOKEN" https://x.example.com'`,
    '$env:TOKEN="abc123def"; curl.exe -H "Authorization: Bearer $env:TOKEN" https://x.example.com',
    '$token = "abc123def"; $r = Invoke-RestMethod https://x.example.com -Headers @{ Authorization = "Bearer $token" }',
    'curl -d token=abc123def https://x.example.com/oauth/token',
    'PGPASSWORD=[REDACTED] psql -h a; PGPASSWORD=[REDACTED] psql -h b',
    'export DB_PASSWORD=abc123def; psql "postgres://app:$DB_PASSWORD@db/app"',
    'token = "abc123def"\nlogin(token)',
    'TOKEN=[REDACTED]; if [ -z "$TOKEN" ]; then exit 1; fi; echo "$TOKEN" | docker login -u me --password-stdin',
    'TOKEN=[REDACTED]; docker run -e TOKEN=$TOKEN app',
    'TOKEN=[REDACTED]; npm run deploy -- --token $TOKEN',
    'TOKEN=[REDACTED]; git clone https://x:$TOKEN@github.com/a/b',
    'TOKEN=[REDACTED]; export GH_TOKEN=$TOKEN; gh release list',
    'set TOKEN=[REDACTED]&& curl -H "X-Token: %TOKEN%" https://x.example.com',
    'api_key=abcdefghijklmnop1234; curl "https://x.example.com/?api_key=$api_key"',
    'TOKEN=[REDACTED]; curl "https://api.example.com/bot$TOKEN/sendMessage" -d text=hi',
    'TOKEN=[REDACTED]; curl -u "me:$TOKEN" https://x.example.com',
    'TOKEN=[REDACTED]; curl -H "X-Custom: $TOKEN" https://x.example.com',
    `TOKEN=[REDACTED]; curl https://x.example.com -d "{\\"user\\":\\"a\\",\\"token\\":\\"$TOKEN\\"}"`,
    'DB_PASSWORD=[REDACTED]; PGPASSWORD=$DB_PASSWORD psql -h db -c "select 1"',
    'DB_PASSWORD=[REDACTED]; mysql -u root -p"$DB_PASSWORD" -e "select 1"',
    'TOKEN=[REDACTED]; docker login -u me -p $TOKEN',
    'TOKEN=[REDACTED]; kubectl create secret generic app --from-literal=token=$TOKEN',
    'TOKEN=[REDACTED]; echo "has a token: $TOKEN"',
    'TOKEN=[REDACTED]; echo "has a token: $TOKEN" >&2',
    'const token = `[REDACTED]`;\nfetch(url, { headers: { Authorization: `Bearer ${token}` } })',
    'const token = `[REDACTED]`;\nconst client = new Client({ token });',
    'const token = process.env.TOKEN;\nfetch(url, { headers: { Authorization: `Bearer ${token}` } })',
    'const token = process.env.TOKEN;\nconst url = `https://x.example.com/?token=${token}`;',
    'const token = process.env.TOKEN;\nconst header = `x-api-token: ${token}`;',
    'const token = process.env.TOKEN;\napp.get("/", function (req, res) { client.send(token); });',
    'token = os.environ["TOKEN"]\npattern = re.compile("x")\nclient = Client(token=token)',
    'token = os.environ["TOKEN"]\nclient = Client(token=token)\nasyncio.run(main())',
    'TOKEN=[REDACTED]; sudo docker run -e TOKEN=$TOKEN app',
    'if (-not $env:TOKEN) { $env:TOKEN = "abc123def" }',
  ])('is not claimed for an ordinary secret: %s', (command) => {
    const { evidence, consequences } = review(command);
    expect(evidence[0].text).toMatch(/\[REDACTED/);
    expect(evidence[0].text).not.toMatch(/may_hide/);
    expect(consequences).not.toContain(MASKED_COMMAND_WARNING);
  });

  it('is warned about when only the description has it', () => {
    const { intent, consequences } = buildApprovalPreview({ action_id: 'act_1', declared_goal: 'Run token="reboot -f"; $token' });
    expect(intent).toBe('Run [REDACTED:credential_may_hide_a_command]; $token');
    expect(consequences).toContain(MASKED_COMMAND_WARNING);
  });

  it('stays hidden when it is very long', () => {
    const long = `deploy admin:${'x1'.repeat(3000)}@db.example.com`;
    expect(maskSecrets(long)).toBe('deploy [REDACTED:bare_userinfo]db.example.com');
  });

  it('is found quickly in long hostile text', () => {
    // An earlier version of this check took seconds, growing with the square of the length.
    const texts = [
      `$${'a'.repeat(16000)}.token="x"`, '$a '.repeat(5000), 'token=[REDACTED]; $token '.repeat(640), 'a=$b '.repeat(3200),
      '$a = '.repeat(3200), ';a:'.repeat(5300), `${'mailto:;a'.repeat(1700)}@h.example.com`, 'a:b1@h.co '.repeat(1600), `curl ${'x'.repeat(390)}$token `.repeat(40), `| ${' '.repeat(7000)}python${' '.repeat(7000)}x`, 'a=b '.repeat(4000),
    ];
    for (const text of texts) {
      const start = performance.now();
      maskSecrets(text);
      expect(performance.now() - start, text.slice(0, 30)).toBeLessThan(1000);
    }
  });

  it('is warned about once when the client did not say what it hid', () => {
    const { consequences } = buildApprovalPreview({ action_id: 'act_1', context: { act: { kind: 'shell', command: 'token=[REDACTED]; $token' } } });
    expect(consequences).toHaveLength(1);
    expect(consequences[0]).toMatch(/Update the client/);
  });
});

it('keeps no part of a password in the preview of a finding', () => {
  const { findings } = scanSensitiveData('{"env":{"password":"Hunt3r2x"}}');
  expect(findings).toHaveLength(1);
  expect(JSON.stringify(findings)).not.toContain('Hunt');
});
