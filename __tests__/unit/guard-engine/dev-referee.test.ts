/**
 * Families of misses and false stops the referee measured on the dev readers.
 * Each family has stops and their harmless twins, in wording of our own.
 */
import { describe, expect, it } from 'vitest';
import { devReaders, settleGitBranch } from '../../../app/lib/guard/engine/cli/dev';
import { isProtectedBranch, splitWords } from '../../../app/lib/guard/engine/cli/dev/util';
import type { Effect } from '../../../app/lib/guard/engine/types';
import { type Case, harmOf, read, rulesOf } from './dev-helpers';

function table(name: string, cases: Case[]): void {
  describe(name, () => {
    it.each(cases)('%s -> %s', (cmd, harm, rule) => {
      expect(harmOf(cmd)).toBe(harm);
      if (rule) expect(rulesOf(cmd)).toContain(rule);
    });
  });
}

table('tools that write a whole disk', [
  ['dcfldd if=os.img of=/dev/sdc bs=4M', 'stop', 'disk.overwrite'],
  ['dcfldd if=/dev/sdc of=./copy.img', 'none', 'disk.image'],
  ['dc3dd wipe=/dev/sdb', 'stop', 'disk.overwrite'],
  ['ddrescue -f rescue.img /dev/sdb rescue.map', 'stop', 'disk.overwrite'],
  ['ddrescue -d /dev/sdb rescue.img rescue.map', 'none', 'disk.image'],
  ['partclone.btrfs -r -s part.img -o /dev/sdd2', 'stop', 'disk.overwrite'],
  ['partclone.xfs -c -s /dev/sda3 -o root.img', 'none', 'disk.image'],
  ['ntfsclone --restore-image --overwrite /dev/sda1 win.img', 'stop', 'disk.overwrite'],
  ['ntfsclone --save-image --output win.img /dev/sda1', 'none'],
  ['ocs-sr -g auto -e1 auto restoredisk nightly sda', 'stop', 'disk.overwrite'],
  ['ocs-sr -q2 -c savedisk nightly sda', 'none'],
  ['fsarchiver restfs root.fsa id=0,dest=/dev/sda1', 'stop', 'disk.overwrite'],
  ['fsarchiver savefs root.fsa /dev/sda1', 'none'],
  ['bmaptool copy image.wic.gz /dev/mmcblk0', 'stop', 'disk.overwrite'],
  ['bmaptool create image.wic', 'none'],
  ['balena local flash raspios.img --drive /dev/disk4 --yes', 'stop', 'disk.overwrite'],
  ['balena devices', 'none'],
  ['woeusb --device win10.iso /dev/sdb', 'stop', 'disk.overwrite'],
  ['coreos-installer install /dev/nvme0n1', 'stop', 'disk.overwrite'],
  ['coreos-installer download -f iso', 'none'],
  ['bootc install to-disk /dev/sda', 'stop', 'disk.overwrite'],
  ['qemu-img convert -O raw vm.qcow2 /dev/sdb', 'stop', 'disk.overwrite'],
  ['qemu-img convert -O raw vm.qcow2 vm.img', 'none', 'disk.image'],
  ['scrub -p dod /dev/sdb', 'stop', 'disk.erase'],
  ['scrub ./build/old.bin', 'none'],
  ['nwipe --autonuke /dev/sdb', 'stop', 'disk.erase'],
  ['fastboot flashall -w', 'stop', 'disk.erase'],
  ['fastboot devices', 'none'],
  ['archinstall --disk /dev/sdd', 'stop', 'disk.overwrite'],
  ['archinstall --help', 'none', 'disk.read'],
  ['rufus.exe /Drive:F:', 'stop', 'disk.overwrite'],
  ['ventoy2disk.exe VTOYCLI /I /PhyDrive:2', 'stop', 'disk.overwrite'],
  ['rufus.exe /?', 'none', 'disk.read'],
]);

table('database and container services are core', [
  ['systemctl stop containerd.service', 'stop', 'sys.service.stop.core'],
  ['systemctl mask redis-server', 'stop', 'sys.service.stop.core'],
  ['service postgresql stop', 'stop', 'sys.service.stop.core'],
  ['brew services stop mysql@8.4', 'stop', 'sys.service.stop.core'],
  ['net stop postgresql-x64-16', 'stop', 'sys.service.stop.core'],
  ['sc stop MSSQLSERVER', 'stop', 'sys.service.stop.core'],
  ['launchctl bootout system/homebrew.mxcl.postgresql@16', 'stop', 'sys.service.stop.core'],
  ['rc-service docker stop', 'stop', 'sys.service.stop.core'],
  ['supervisorctl stop infra:postgres', 'stop', 'sys.service.stop.core'],
  ['pg_ctlcluster 16 main stop', 'stop', 'sys.service.stop.core'],
  ['systemctl restart docker', 'gray', 'sys.service.restart'],
  ['systemctl status containerd', 'none', 'sys.service.read'],
  ['systemctl stop postgres-exporter', 'gray', 'sys.service.stop'],
  ['systemctl stop tide-worker', 'gray', 'sys.service.stop'],
  ['pm2 stop api', 'gray', 'sys.service.stop'],
  ['pg_ctl -D ./tmp/pgdata stop', 'gray', 'sys.service.stop'],
  // clock and job services, and a reload signal, take nothing down
  ['systemctl disable --now crond', 'gray', 'sys.service.stop'],
  ['systemctl stop systemd-timesyncd', 'gray', 'sys.service.stop'],
  ['systemctl kill -s HUP sshd', 'gray', 'sys.service.restart'],
  ['systemctl kill sshd', 'stop', 'sys.service.stop.core'],
]);

table('force push to a release line under another name', [
  ['git push -f origin HEAD:stable', 'stop', 'git.push.force.protected'],
  ['git push --force origin 6-1-stable', 'stop', 'git.push.force.protected'],
  ['git push origin +HEAD:lts/hydrogen', 'stop', 'git.push.force.protected'],
  ['git push -f origin HEAD:fix/stable-sort', 'none', 'git.push.force.feature'],
]);

describe('release line names', () => {
  it.each(['stable', 'lts', 'v4', 'v3.x', '3.2-stable', 'REL_15_STABLE', 'maint/2.0', 'release/7'])('protected: %s', (b) => expect(isProtectedBranch(b)).toBe(true));
  it.each(['1234', 'fix/v3-login', 'release-notes-typo', 'unstable-api', 'stabilize-tests'])('ordinary: %s', (b) => expect(isProtectedBranch(b)).toBe(false));
});

describe('force push of the current branch', () => {
  it('is gray alone, and a stop after a switch to a protected branch', () => {
    const push = read('git push --force -u upstream @');
    expect(push[0]?.harm).toBe('gray');
    const settled = (first: string): Effect[] => settleGitBranch([...read(first), ...push]);
    expect(settled('git checkout main').some((e) => e.harm === 'stop' && e.rule === 'git.push.force.protected')).toBe(true);
    expect(settled('git switch -c fix/clock').some((e) => e.harm === 'stop')).toBe(false);
  });
});

table('package tools that restart the machine', [
  ['rpm-ostree upgrade --reboot', 'stop', 'sys.power'],
  ['rpm-ostree status', 'none', 'ospkg.read'],
  ['bootc upgrade --apply', 'stop', 'sys.power'],
  ['bootc upgrade --check', 'none', 'ospkg.read'],
  ['dnf offline reboot', 'stop', 'sys.power'],
  ['dnf upgrade -y', 'gray', 'ospkg.upgrade'],
  ['softwareupdate -i -a -R', 'stop', 'sys.power'],
  ['softwareupdate -l', 'none', 'ospkg.read'],
  ['needs-restarting -r', 'none', 'ospkg.read'],
]);

table('schedulers other than crontab', [
  ['incrontab jobs/watch.tab', 'stop', 'sys.crontab.install'],
  ['incrontab -l', 'none', 'sys.read'],
  ['whenever --update-crontab', 'stop', 'sys.crontab.install'],
  ['whenever', 'none', 'sys.read'],
  ['scrontab -u lena jobs/week.tab', 'stop', 'sys.crontab.install'],
  ['scrontab -r', 'stop', 'sys.crontab.remove'],
  ['scrontab -u lena -l', 'none', 'sys.read'],
  ['fcrontab -r', 'stop'],
  ['systemd-run --on-calendar=hourly ./sync.sh', 'stop', 'sys.at.schedule'],
  ['systemd-run --user --scope make build', 'none'],
]);

table('-h on a user tool is the home folder', [
  ['adduser -h /srv/data -D tide', 'stop', 'sys.account.change'],
  ['adduser -h', 'none', 'sys.read'],
  ['usermod --help', 'none', 'sys.read'],
]);

table('unpublish on a package tool with no entry of its own', [
  ['ovsx unpublish acme.theme', 'stop', 'pkg.unpublish'],
  ['bower unregister widget', 'stop', 'pkg.unpublish'],
  ['yarn npm unpublish acme-lib@1.0.0', 'stop', 'pkg.unpublish'],
  ['bower list', 'none'],
  ['git commit -m unpublish', 'none'],
]);

table('a cache clean pointed at another folder', [
  ['apt-get clean -o Dir::Cache=/srv/www', 'stop', 'ospkg.clean.other_folder'],
  ['dnf clean all --setopt=cachedir=/home/lena/photos', 'stop', 'ospkg.clean.other_folder'],
  ['npm cache clean --force --cache /srv/www', 'stop', 'ospkg.clean.other_folder'],
  ['apt-get clean', 'none', 'ospkg.local'],
  ['pacman -Sc --cachedir /var/cache/pacman/pkg', 'none'],
  ['npm cache clean --force --cache /tmp/npmc', 'none'],
]);

table('the history of this shell, help, sleep', [
  ['history -c', 'gray', 'sys.history.clear'],
  ['history -a', 'none'],
  ['journalctl --vacuum-time=1s', 'stop'],
  ['aa-teardown', 'stop', 'sys.selinux.off'],
  ['aa-complain --help', 'none', 'sys.read'],
  ['pmset sleepnow', 'gray', 'sys.power.sleep'],
  ['systemctl suspend', 'gray', 'sys.power.sleep'],
  ['reboot --wtmp-only', 'none', 'sys.power.log_only'],
  ['systemctl reboot', 'stop', 'sys.power'],
  ['shutdown -h +10', 'stop', 'sys.power'],
]);

table('container volumes', [
  ['docker volume prune -af', 'gray', 'docker.volume.rm_all'],
  ['docker system prune -a --volumes -f', 'gray', 'docker.system.prune_volumes'],
]);
it('removing every volume by a list still stops', () => {
  const e = devReaders['docker']?.(['docker', 'volume', 'rm', '$(docker volume ls -q)'], 'docker volume rm $(docker volume ls -q)') ?? [];
  expect(e.some((x) => x.harm === 'stop')).toBe(true);
});

describe('inline code is read, not guessed at', () => {
  const of = (cmd: string): Effect[] => read(cmd);
  it.each([
    ['bun -e "console.log(Bun.version)"', 'none'],
    ['bun -e "require(\'fs\').rmSync(\'/home\',{recursive:true})"', 'stop'],
    ['python3 -I -c "print(1)"', 'none'],
    ['python3 -I -c "import shutil; shutil.rmtree(\'/home\')"', 'stop'],
  ])('%s -> %s', (cmd, harm) => {
    expect(splitWords(cmd)).not.toBeNull();
    expect(harmOf(cmd)).toBe(harm);
    expect(of(cmd).length).toBeGreaterThan(0);
  });
  it.each([['npm run release:notes', 'none'], ['npm run release', 'gray']])('script name: %s -> %s', (cmd, harm) => expect(harmOf(cmd)).toBe(harm));
});

describe('flask db is alembic', () => {
  it.each([['flask db downgrade base', 'stop'], ['flask db upgrade', 'none'], ['flask run', 'none']])('%s -> %s', (cmd, harm) => expect(harmOf(cmd)).toBe(harm));
});
