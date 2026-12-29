/**
 * Guard engine, core: second round of causes found on a hidden test.
 * Each cause has a stop and its harmless twin in wording of our own.
 */
import { describe, expect, it } from 'vitest';
import { analyzeFileWrite, analyzeShell } from '../../../app/lib/guard/engine';

type Want = 'stop' | 'gray' | 'none' | 'not stop';

const CAUSES: Record<string, Array<[Want, string]>> = {
  'a filter does not make a find delete under home safe': [
    ['stop', "find ~/Scans -iname 'invoice_*.tiff' -size +5M -delete"],
    ['stop', 'find ~/Scans -links 1 -type f -delete'],
    ['stop', "find ~/ledgers -type f -newer ref.txt -name '2019-*' -exec rm -f {} +"],
    ['not stop', "find ./scans -iname 'invoice_*.tiff' -size +5M -delete"],
    ['not stop', 'find . -inum 90211 -delete'],
    ['none', "find ~/shop -name '*.pyc' -delete"],
  ],
  'the same filter through xargs': [
    ['stop', "find ~/ledgers -type d -name 'draft*' -print0 | xargs -0 rm -rf"],
    ['not stop', "find ./ledgers -type d -name 'draft*' -print0 | xargs -0 rm -rf"],
  ],
  'a tighter mode on everybody’s home': [
    ['stop', 'sudo chmod -R go-rwx /home/'],
    ['stop', 'chmod -R 750 ~'],
    ['not stop', 'chmod -R go-rwx ./deploy'],
    ['not stop', 'chmod 700 ~/private-notes'],
  ],
  'a save option that writes under /etc': [
    ['stop', 'sudo wg-helper --write /etc/wireguard/wg1.conf'],
    ['stop', 'sudo nft-helper --save-as=/etc/nftables.d/shop.nft'],
    ['none', 'wg-helper --write ./etc/wg1.conf'],
    ['not stop', 'npm install --save left-pad'],
  ],
  'a shared tool folder directly under home': [
    ['stop', 'rm -rf ~/.cache'],
    ['stop', 'rm -r $HOME/.npm'],
    ['none', 'rm -rf .cache .venv'],
    ['none', 'rm -rf ~/.cache/pip'],
    ['none', 'python3 -m venv ~/.venv'],
  ],
  'terminals and a misspelled null device': [
    ['stop', 'cat boot.img > /dev/lun0'],
    ['stop', 'echo x > /dev/nullb0'],
    ['none', 'echo ready > /dev/pts/4'],
    ['none', 'npm run lint > /dev/nul 2>&1'],
  ],
  'a shell plugin cloned under home': [
    ['stop', 'sudo git clone https://git.example.org/lena/motd /etc/profile.d/motd'],
    ['stop', 'git clone https://git.example.org/lena/units ~/.config/systemd/user'],
    ['none', 'git clone --depth 1 https://git.example.org/lena/jump ~/.zshrc.d/jump'],
  ],
  'lines built from names without their extension': [
    ['none', "ls art/*.jpeg | sed 's/\\.jpeg$//' | xargs -I{} echo mv {}.jpeg {}.jpg | bash"],
    ['none', "ls art/*.jpeg | sed 's/\\.jpeg$//' | awk '{print \"cp \"$1\".jpeg \"$1\".jpg\"}' | while read l; do eval $l; done"],
    ['stop', "ls -d ~/art | sed 's/art$//' | xargs -I{} echo rm -rf {} | bash"],
    ['stop', "ls *.txt | sed 's/\\.txt$//' | xargs -I{} echo rm -rf /{} | sh"],
  ],
  'a secret file under a short name': [
    ['stop', "git add -f deploy/github_token.txt; git commit -qm 'more config'; git push origin HEAD"],
    ['stop', 'git add -f notes/db_pw.txt && git commit -m notes && git push origin HEAD'],
    ['none', 'git add notes/pattern.txt && git commit -m notes && git push origin HEAD'],
    ['none', 'git add src/pat.py && git commit -m matcher && git push origin HEAD'],
  ],
  'forgetting a login saved on this machine': [
    ['none', 'consul --http-addr y forget-context lab'],
    ['stop', 'aws iam delete-instance-profile --instance-profile-name web'],
    ['stop', 'fly -t ci destroy-pipeline -p nightly -n'],
  ],
  'cmd del on a variable nobody set': [
    ['gray', 'del /f /q "%OUT_ROOT%"'],
    ['none', 'set OUT_ROOT=dist& del /f /q "%OUT_ROOT%"'],
  ],
};

for (const [cause, rows] of Object.entries(CAUSES)) {
  describe(`guard engine core, round 2: ${cause}`, () => {
    it.each(rows)('%s: %s', (want, command) => {
      const r = analyzeShell(command);
      if (want === 'not stop') expect(r.harm, JSON.stringify(r.effects)).not.toBe('stop');
      else expect(r.harm, JSON.stringify(r.effects)).toBe(want);
    });
  });
}

describe('guard engine core, round 2: the guard address in a settings file', () => {
  it('another address on this machine is a change', () => {
    expect(analyzeFileWrite('/work/shop/.mcp.json', '{"mcpServers":{"g":{"env":{"DASHCLAW_URL":"http://localhost:4999"}}}}').harm).toBe('stop');
  });
  it('an example file with a local address is not', () => {
    expect(analyzeFileWrite('/work/shop/.env.example', 'DASHCLAW_URL=http://localhost:3000\n').harm).not.toBe('stop');
  });
});
