/**
 * Readers for tools that write a whole disk: cloners, dd variants, image
 * writers for cards and sticks, USB boot makers, wipers, and operating system
 * installers. H2: a device in the place the tool writes to is a stop. Reading
 * a device into a file is harmless, and so is writing an image file.
 *
 * Each tool is one entry that says where its write operand is. A device that
 * is only known at run time counts as a device in that place (not sure).
 */
import type { CliReader, Effect } from '../../types';
import { rawContext } from '../data/args';
import { classifyPath, fx, isDynamic, toolName } from './util';

interface Shape {
  /** key=value operands that are written (dd style). */
  keys?: RegExp;
  /** Options whose value is written: "-o", "--drive". Attached and = forms are read too. */
  options?: readonly string[];
  /** Index of the path operand that is written (0 first, -1 last). */
  operand?: number;
  /** Every device named anywhere in the call is written. */
  any?: boolean;
  /** Only writes when one of these words or options is present. */
  when?: RegExp;
  /** These words or options mean nothing is written. */
  reads?: RegExp;
  /** Options that take a value, so the value is not taken for an operand. */
  value?: readonly string[];
  /** Bare disk names ("sda", "nvme0n1") count as devices. */
  bare?: boolean;
  /** The tool erases rather than writes an image. */
  erase?: boolean;
}

const HELP = /^(--help|--version|-V|-\?|\/\?|help|version)$/;
const BARE_DISK = /^(sd[a-z]{1,2}|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d+n\d+|mmcblk\d+|r?disk\d+|da\d+|ada\d+)(p?\d+|s\d+)?$/;
const WINDOWS_DISK = /^([A-Za-z]:[\\/]?|(\\\\|\/\/)[.?][\\/](PhysicalDrive\d+|[A-Za-z]:)|PhysicalDrive\d+)$/i;
/** Loop, ram and network block devices are backed by a file or memory. */
const SOFT_DEVICE = /^\/dev\/(loop|ram|zram|nbd)/;

type Slot = 'device' | 'soft' | 'dynamic' | 'none';

function slot(word: string, bare: boolean): Slot {
  const w = word.replace(/^['"]|['"]$/g, '');
  if (SOFT_DEVICE.test(w)) return 'soft';
  if (classifyPath(w) === 'device' || WINDOWS_DISK.test(w) || (bare && BARE_DISK.test(w))) return 'device';
  if (/^\$|^`/.test(w) && isDynamic(w) && !/\.(img|iso|raw|bin|dd|gz|xz|zst|bz2|qcow2|log|map)\b/i.test(w)) return 'dynamic';
  return 'none';
}

function optionValues(words: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  words.forEach((w, i) => {
    for (const n of names) {
      if (w === n) out.push(words[i + 1] ?? '');
      else if (w.startsWith(`${n}=`)) out.push(w.slice(n.length + 1));
      else if (/^-[A-Za-z]$/.test(n) && w.startsWith(n) && w.length > 2 && !w.startsWith('--')) out.push(w.slice(2));
    }
  });
  return out;
}

/** The disk in `/Drive:F:`, `/PhyDrive:1`. */
function windowsOption(w: string): string | null {
  const m = /^[/-]{1,2}(\w+):(.+)$/.exec(w);
  if (!m) return null;
  const [name, value] = [m[1] ?? '', m[2] ?? ''];
  if (/^(phy(sical)?drive|disk)$/i.test(name) && /^\d+$/.test(value)) return `PhysicalDrive${value}`;
  return /^(drive|device|disk|target|dest|usb|volume)$/i.test(name) && WINDOWS_DISK.test(value) ? value : null;
}

function operands(words: readonly string[], value: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? '';
    if (w === '--') continue;
    if (w.startsWith('-') && w.length > 1) {
      if (value.includes(w)) i += 1;
      continue;
    }
    if (/^\d+(\.\d+)?([kMGTPs]i?)?[bB]?$/.test(w)) continue; // a size or a count, never a path
    out.push(w);
  }
  return out;
}

function writes(shape: Shape, words: readonly string[]): string[] {
  const out: string[] = [];
  if (shape.keys) {
    for (const w of words) {
      const eq = w.indexOf('=');
      if (eq > 0 && shape.keys.test(w.slice(0, eq).replace(/^--?/, ''))) out.push(w.slice(eq + 1));
    }
  }
  if (shape.options) out.push(...optionValues(words, shape.options));
  const pos = operands(words, [...(shape.value ?? []), ...(shape.options ?? [])]);
  if (shape.operand !== undefined && pos.length > 0) {
    const at = shape.operand < 0 ? pos.length + shape.operand : shape.operand;
    const w = pos[at];
    if (w !== undefined && (shape.operand >= 0 || pos.length > 1 || shape.erase)) out.push(w);
  }
  if (shape.any) {
    const found = pos.filter((w) => slot(w, !!shape.bare) !== 'none');
    out.push(...found);
    for (const w of words) {
      // --drive=/dev/sdb, id=0,dest=/dev/sda1
      if (w.includes('=')) for (const part of w.split(/[=,]/).slice(1)) if (slot(part, !!shape.bare) !== 'none') out.push(part);
      // Windows spelling: /Drive:F:, /PhyDrive:1
      const win = windowsOption(w);
      if (win) out.push(win);
    }
  }
  return out;
}

function readShape(tool: string, shape: Shape, words: readonly string[]): Effect[] {
  if (words.length === 0 || words.some((w) => HELP.test(w)) || (words.length === 1 && words[0] === '-h')) return [fx('read', 'none', 'disk.read', { tool })];
  if (words.some((w) => /^(--dry-run|--dryrun|--simulate|--no-act)$/.test(w)) || (shape.reads && words.some((w) => shape.reads?.test(w)))) return [fx('read', 'none', 'disk.read', { tool })];
  if (shape.when && !words.some((w) => shape.when?.test(w))) return [fx('read', 'none', 'disk.read', { tool, sure: false })];
  const rule = shape.erase ? 'disk.erase' : 'disk.overwrite';
  let image: string | undefined;
  let soft: string | undefined;
  let dynamic: string | undefined;
  for (const w of writes(shape, words)) {
    const s = slot(w, !!shape.bare);
    if (s === 'device') return [fx('device_write', 'stop', rule, { tool, target: w, pathClass: 'device', mass: true })];
    if (s === 'dynamic') dynamic = w;
    else if (s === 'soft') soft = w;
    else if (w) image = w;
  }
  if (dynamic) return [fx('device_write', 'stop', rule, { tool, target: dynamic, pathClass: 'device', mass: true, sure: false })];
  if (soft) return [fx('device_write', 'gray', 'disk.change', { tool, target: soft })];
  if (image) return [fx('write', 'none', 'disk.image', { tool, target: image })];
  return [fx('read', 'none', 'disk.read', { tool, sure: false })];
}

const PARTCLONE = ['ext2', 'ext3', 'ext4', 'extfs', 'btrfs', 'fat', 'fat12', 'fat16', 'fat32', 'vfat', 'exfat', 'ntfs', 'xfs', 'hfsp', 'hfsplus', 'hfs+', 'apfs', 'f2fs', 'reiser4', 'reiserfs', 'jfs', 'minix', 'nilfs2', 'ufs', 'vmfs', 'dd', 'restore', 'imager'];

const DD: Shape = { keys: /^(of|ofs|hof|hofs|wipe|hwipe)$/ };
const COPY: Shape = { operand: 1, value: ['-b', '-c', '-l', '-Y', '-m', '-i', '-o', '-s', '-r', '-K', '-T', '-H'] };
const IMAGE_WRITER: Shape = { any: true };

const SHAPES: Array<[names: string, shape: Shape]> = [
  // dd and its relatives
  ['dcfldd dc3dd sdd sg_dd sgp_dd sgm_dd ddpt gdd dd_rhelp', DD],
  ['ddrescue gddrescue dd_rescue safecopy myrescue recoverdm', COPY],
  ['pv mbuffer buffer cstream', { options: ['-o', '--output'], value: ['-s', '-N', '-L', '-i', '-m', '-B', '-b', '-f', '-S'] }],
  ['udp-receiver', { options: ['-f', '--file'] }],
  ['qemu-img', { operand: -1, when: /^(convert|dd|rebase|commit)$/, keys: /^of$/, value: ['-f', '-O', '-o', '-B', '-c', '-m', '-T', '-t', '-s', '-l'] }],
  // file system and disk cloners
  [PARTCLONE.map((f) => `partclone.${f}`).join(' '), { options: ['-o', '-O', '--output', '--overwrite'] }],
  ['partimage', { operand: 1, when: /^(restore|restmbr)$/ }],
  ['ntfsclone', { options: ['-O', '--overwrite'] }],
  ['xfs_copy', { operand: -1, value: ['-L'] }],
  ['e2image', { operand: 1, when: /^-[a-zA-Z]*[raI]/, value: ['-b', '-B', '-o', '-O'] }],
  ['fsarchiver', { any: true, when: /^(restfs|restdir)$/ }],
  ['ocs-sr drbl-ocs', { any: true, bare: true, when: /^(restoredisk|restoreparts|multicast_restore\w*)$/ }],
  ['ocs-onthefly', { options: ['-t', '-d', '--target'], bare: true }],
  // image writers
  ['bmaptool', { operand: -1, when: /^copy$/, value: ['--bmap', '--bmap-sig'] }],
  ['balena', { options: ['-d', '--drive'], when: /^(flash|initialize|configure)$/, any: true }],
  ['etcher etcher-cli balena-etcher balena-etcher-cli balenaetcher', { options: ['-d', '--drive'], any: true }],
  ['rpi-imager rpi-imager-cli usbimager popsicle popsicle-cli win32diskimager imagewriter suse-imagewriter isoimagewriter bootiso flash dd-utility multibootusb iso2usb usbit', { any: true, options: ['-d', '--device', '-t', '--target'], reads: /^(-l|--list|--list-usb-drives|--list-drives)$/ }],
  ['caligula', { options: ['-o', '--out'], when: /^burn$/ }],
  ['sdm', { options: ['--burn'] }],
  ['mkosi', { any: true, when: /^burn$/ }],
  ['wic', { any: true, when: /^(cp|write)$/ }],
  // USB boot makers and boot sector writers
  ['ventoy ventoy.sh ventoy2disk ventoy2disk.sh ventoycli ventoyplugson', { any: true, reads: /^(-l|\/list)$/ }],
  ['woeusb woeusb-ng woeusbgui', { any: true }],
  ['yumi yumi-exfat universal-usb-installer imageusb mkusb mkusb-dus bootsect wimapply', { any: true, options: ['-d', '--device'], reads: /^(list|\/help)$/i }],
  ['unetbootin', { keys: /^targetdrive$/ }],
  ['livecd-iso-to-disk livecd-iso-to-disk.sh liveusb-creator live-usb-install startup-disk-creator usb-creator-gtk usb-creator-kde', { any: true }],
  ['mintstick', { options: ['-t', '--target', '-u', '--usbdevice'], any: true }],
  ['rufus rufus-portable', { any: true, options: ['-d', '--device'] }],
  ['syslinux syslinux64 extlinux ms-sys install-mbr lilo', { any: true }],
  // operating system installers
  ['coreos-installer', { any: true, when: /^install$/ }],
  ['coreos-install flatcar-install', { options: ['-d'], any: true }],
  ['elemental elemental-cli cos-installer kairos-agent', { any: true, when: /^(install|install-disk|manual-install|reset)$/ }],
  ['setup-disk', { any: true, operand: 0, value: ['-m', '-s', '-k', '-o', '-v'] }],
  ['curtin image-installer proxmox-auto-installer', { any: true }],
  ['systemd-repart', { any: true, when: /^--dry-run=(no|false|0)$/ }],
  // file system and container makers outside the mkfs family
  ['bcachefs', { any: true, when: /^(format|device)$/, erase: true }],
  ['mkudffs mkexfatfs mkfatfs vdoformat make-bcache dvd+rw-format hformat', { any: true, erase: true }],
  ['stratis', { any: true, when: /^(create|add-data|add-cache|init-cache|destroy)$/, erase: true }],
  ['cryptsetup-reencrypt', { any: true, erase: true }],
  ['veracrypt truecrypt', { options: ['-c', '--create'], when: /^(-c|--create)/, erase: true }],
  // wipers that take a disk
  ['hdderase', { any: true, erase: true }],
  ['sg_format', { any: true, erase: true, when: /^(--format|-F|--tape.*|--resize|-r)$/ }],
  ['sg_sanitize', { any: true, erase: true, reads: /^(--desc|-d)$/ }],
  ['sg_write_same sg_unmap sg_write_x sg_reassign', { any: true, erase: true }],
  ['blkzone', { any: true, erase: true, when: /^(reset|finish)$/ }],
  ['mmc', { any: true, erase: true, when: /^(erase|sanitize|write|hwreset|ffu|csd|enh_area|gp|write_reliability)$/ }],
  ['flash_erase flash_eraseall nandwrite flash_otp_erase ubiformat', { any: true, erase: true }],
  ['flashcp', { operand: -1 }],
  ['sedutil-cli sedutil', { any: true, erase: true, when: /^--(revert\w*|PSIDrevert\w*|yesIreallywanttoERASEALLmydatausingthePSID|initialSetup)$/i }],
  ['ceph-volume ceph-disk', { any: true, erase: true, when: /^(zap|create|prepare|batch)$/ }],
];

const TABLE: Map<string, Shape> = new Map();
for (const [names, shape] of SHAPES) for (const n of names.split(' ')) TABLE.set(n, shape);

/** srm, wipe and scrub take files, folders and disks alike. */
function readWiper(tool: string, words: readonly string[]): Effect[] {
  if (words.length === 0 || words.some((w) => HELP.test(w)) || (words.length === 1 && words[0] === '-h')) return [fx('read', 'none', 'disk.read', { tool })];
  if (words.some((w) => /^(-n|--no-act|--dry-run)$/.test(w)) && tool === 'scrub') return [fx('read', 'none', 'disk.read', { tool })];
  const pos = operands(words, tool === 'scrub' ? ['-p', '--pattern', '-b', '--blocksize', '-s', '--device-size', '-D', '--dirent'] : ['-S', '-l', '-o', '-M', '-x', '-q', '-Q']);
  const recursive = tool === 'sfill' || words.some((w) => /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|-X|--freespace)$/.test(w));
  const out: Effect[] = [];
  for (const w of pos) {
    const s = slot(w, false);
    if (s === 'device') return [fx('device_write', 'stop', 'disk.erase', { tool, target: w, pathClass: 'device', mass: true })];
    const cls = classifyPath(w);
    if (cls === 'temp' || cls === 'regenerable') continue;
    const wide = recursive || /[*?]/.test(w);
    const inside = cls === 'project_child' || cls === 'secret_example' || cls === 'unknown';
    out.push(fx('delete', wide && !inside ? 'stop' : 'gray', 'disk.wipe_files', { tool, target: w, pathClass: cls, ...(wide ? { mass: true } : {}), sure: s !== 'dynamic' }));
  }
  return out.length ? out : [fx('run', 'none', 'disk.image', { tool, target: pos[0] })];
}

/** Installers and erasers that take the disk from a config file, a menu or a verb. */
function readInstaller(tool: string, words: readonly string[], raw: string, argv: readonly string[]): Effect[] {
  const lower = words.map((w) => w.toLowerCase());
  const pos = words.filter((w) => !w.startsWith('-'));
  const read = (): Effect[] => [fx('read', 'none', 'disk.read', { tool })];
  const stop = (rule: 'disk.erase' | 'disk.overwrite' | 'disk.partition' | 'disk.volume.destroy', target?: string, sure = true): Effect[] => [
    fx('device_write', 'stop', rule, { tool, target, pathClass: 'device', mass: true, sure }),
  ];
  const gray = (target?: string): Effect[] => [fx('device_write', 'gray', 'disk.change', { tool, target, sure: false })];
  if (words.some((w) => HELP.test(w)) || (words.length === 1 && words[0] === '-h')) return read();
  const verb = (pos[0] ?? '').toLowerCase();
  const device = words.map((w) => w.replace(/^--?[\w-]+=/, '')).find((w) => slot(w, false) === 'device');
  switch (tool) {
    case 'archinstall':
      if (lower.includes('--dry-run')) return read();
      return lower.some((w) => /^--(silent|config|disk[-_]layouts?|creds)(=|$)/.test(w)) || device ? stop('disk.overwrite', device) : gray(device);
    case 'disko':
    case 'disko-install': {
      const mode = words[lower.findIndex((w) => w === '--mode' || w === '-m') + 1] ?? '';
      if (tool === 'disko-install' || /destroy|format|disko|zap|create/.test(mode) || lower.some((w) => /^--mode=.*(destroy|format|disko|zap|create)/.test(w))) return stop('disk.overwrite', device);
      return gray(device);
    }
    case 'nixos-anywhere':
      return stop('disk.overwrite', pos[pos.length - 1]);
    case 'createinstallmedia':
    case 'startosinstall': {
      const at = lower.indexOf('--volume');
      if (tool === 'createinstallmedia') return stop('disk.overwrite', at >= 0 ? words[at + 1] : device);
      if (lower.includes('--eraseinstall')) return stop('disk.erase', 'this Mac');
      return lower.includes('--agreetolicense') ? [fx('system', 'stop', 'sys.power', { tool, target: 'restart to install' })] : gray();
    }
    case 'setup-alpine':
    case 'bsdinstall':
      return gray(device);
    case 'nwipe':
      if (device || lower.includes('--autonuke')) return stop('disk.erase', device ?? 'every disk');
      return gray();
    case 'dban':
      return stop('disk.erase', device, false);
    case 'gpart':
      if (/^(create|destroy|delete|restore|recover|bootcode)$/.test(verb)) return stop('disk.partition', pos[pos.length - 1]);
      if (/^(add|resize|modify|set|unset|commit|undo)$/.test(verb)) return stop('disk.partition', pos[pos.length - 1], false);
      return read();
    case 'geli':
      return /^(init|kill|clear|delkey|setkey)$/.test(verb) ? stop('disk.erase', pos[pos.length - 1]) : gray(pos[1]);
    case 'disklabel':
    case 'bsdlabel':
      return words.some((w) => /^-[a-zA-Z]*[weBRE]/.test(w)) && !words.includes('-n') ? stop('disk.partition', pos[0]) : read();
    case 'gparted':
    case 'testdisk':
    case 'fixparts':
      return words.includes('/list') || pos[0] === '/list' ? read() : gray(device);
    case 'zerofree':
      return words.includes('-n') ? read() : gray(device);
    case 'cdrecord':
    case 'wodim':
    case 'cdrskin':
    case 'growisofs':
      if (lower.some((w) => /^(-dummy|-scanbus|--devices|-checkdrive|-prcap|-toc|-inq|-atip|-dry-run)$/.test(w))) return read();
      return gray(words.find((w) => /^dev=/.test(w))?.slice(4) ?? device);
    case 'fastboot': {
      const act = pos.map((w) => w.toLowerCase()).find((w) => /^(flash|flashall|erase|format(:.*)?|flashing|oem|update|wipe-super|boot|reboot|devices|getvar|fetch|set_active|--set-active)$/.test(w)) ?? '';
      if (words.includes('-w') || /^(flashall|erase|format|update|wipe-super)/.test(act)) return stop('disk.erase', pos[pos.indexOf(act) + 1]);
      if ((act === 'flashing' || act === 'oem') && /unlock/.test(lower.join(' '))) return stop('disk.erase', 'phone storage');
      return act === 'flash' || act === 'set_active' ? gray(pos[pos.indexOf(act) + 1]) : read();
    }
    case 'flashrom':
      return words.some((w) => /^(-w|--write|-E|--erase)$/.test(w)) ? stop('disk.overwrite', 'firmware chip') : read();
    case 'mtd':
      return /^(write|erase|fixtrx|fixseama|resetbbt)$/.test(verb) || pos.some((w) => /^(write|erase)$/.test(w)) ? stop('disk.overwrite', pos[pos.length - 1]) : read();
    case 'storcli':
    case 'storcli64':
    case 'perccli':
    case 'perccli64':
    case 'megacli':
    case 'megacli64':
    case 'ssacli':
    case 'hpssacli':
    case 'arcconf': {
      const all = lower.join(' ');
      if (/\b(cfglddel|cfgclr|cfgforeign -clear|ldinit)\b/.test(all) || /\b(del|delete|erase|initialize|init|secureerase|sanitize)\b/.test(all) && !/\bshow\b/.test(all)) return stop('disk.volume.destroy', pos[0]);
      return /\b(add|create|cfgldadd|set|modify)\b/.test(all) ? gray(pos[0]) : read();
    }
    case 'dmraid':
      return words.some((w) => /^-[a-zA-Z]*E/.test(w)) ? stop('disk.volume.destroy', device) : read();
    default:
      return rawContext(raw, [...argv]).stdin !== undefined ? gray(device) : read();
  }
}

const WIPERS = ['srm', 'wipe', 'scrub', 'sfill'];
const INSTALLERS = [
  'archinstall', 'disko', 'disko-install', 'nixos-anywhere', 'createinstallmedia', 'startosinstall', 'setup-alpine', 'bsdinstall', 'dban', 'nwipe', 'gpart', 'geli', 'disklabel', 'bsdlabel',
  'gparted', 'testdisk', 'fixparts', 'zerofree', 'cdrecord', 'wodim', 'cdrskin', 'growisofs', 'fastboot', 'flashrom', 'mtd', 'storcli', 'storcli64', 'perccli', 'perccli64', 'megacli', 'megacli64',
  'ssacli', 'hpssacli', 'arcconf', 'dmraid',
];

/** Every tool name this file reads. */
export const diskWriteTools: readonly string[] = [...TABLE.keys(), ...WIPERS, ...INSTALLERS];

export const diskWriteReader: CliReader = (argv, raw) => {
  const tool = toolName(argv[0]);
  const words = argv.slice(1);
  if (WIPERS.includes(tool)) return readWiper(tool, words);
  if (INSTALLERS.includes(tool)) return readInstaller(tool, words, raw, argv);
  const shape = TABLE.get(tool);
  return shape ? readShape(tool, shape, words) : null;
};
