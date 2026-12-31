/**
 * Guard engine, Windows readers: more programs that ship with Windows or are
 * used to look after it, read by what they change. Asked before the main table
 * in native.ts, which keeps every answer this one leaves open.
 *
 * Also the one rule for programs that run a file: whatever they are called, a
 * file that came from an address or an earlier download was not read.
 */
import type { Effect, EffectKind, Harm } from '../types';
import { baseName, downloadRun, eff, findUrl, hostOf, isUnc, winClass, type Session } from './common';
import { OPEN_GROUP, remoteShare, strangeAddress } from './families';

/** Programs whose argument is code or a library they load and run. */
const RUNNERS = /^(msiexec|mshta|regsvr32|rundll32|wscript|cscript|installutil|regasm|regsvcs|msbuild|csc|vbc|cmstp|control|hh|odbcconf|presentationhost|pcalua|conhost|scriptrunner|xwizard|certoc|ieexec|dfsvc|python\d*(\.\d+)?|pythonw|py|node|deno|bun|ruby|perl|php|java|javaw|dotnet|bash|sh|wsl|autohotkey(u?64|u?32)?|autoit3?|explorer|forfiles|runscripthelper|winget|appinstaller|dotnet-script|csi|fsi|lua|tclsh|groovy)$/;
/** Programs of which an address on the line means: fetch it and run it. */
const FETCH_RUNNERS = /^(msiexec|mshta|regsvr32|rundll32|wscript|cscript|installutil|regasm|regsvcs|msbuild|cmstp|control|odbcconf|presentationhost|pcalua|certoc|ieexec|appinstaller|xwizard|deno)$/;

/** A program told to run something that was fetched, or that still has to be. */
export function runsFetched(s: Session, name: string, args: string[]): Effect | null {
  if (!RUNNERS.test(name)) return null;
  for (const a of args) {
    const bare = a.replace(/^[-/][A-Za-z]+[:=]/, '').replace(/,.*$/, '').replace(/^["']|["']$/g, '');
    const key = baseName(bare);
    if (!key) continue;
    if (s.decoded.has(key)) return eff('exec_opaque', 'stop', 'win.decoded_run', name, { target: bare });
    const host = s.downloaded.get(key);
    if (host !== undefined && name !== 'explorer') return downloadRun(host, name);
    if (FETCH_RUNNERS.test(name)) {
      const share = remoteShare(bare);
      if (share) return downloadRun(share, name);
      const url = strangeAddress(findUrl(a));
      if (url && !(name === 'deno' && !args.includes('run')) && !(name === 'msbuild' && /^[-/]p/i.test(a))) return downloadRun(url, name);
    }
  }
  return null;
}

const wide = (t: string): boolean => /\b(everyone|authenticated users|guests?|users|s-1-1-0)\b/i.test(t);

/** One of these programs, or null when the name is not here or the main table should answer. */
export function readTool(name: string, args: string[], s: Session): Effect[] | null {
  const lower = args.map((a) => a.toLowerCase());
  const text = lower.join(' ');
  const mk = (kind: EffectKind, harm: Harm, rule: string, target?: string, sure = true): Effect[] => [eff(kind, harm, rule, name, { target: target || undefined, sure })];
  const quiet = (rule: string): Effect[] => mk('run', 'none', rule);
  const word = (k: number): string => args.filter((a) => !/^[-/]/.test(a))[k] ?? '';
  const inner = (rest: string[]): Effect[] => (rest.length > 0 ? s.cmd(rest.map((r) => (/\s/.test(r) ? '"' + r + '"' : r)).join(' '), { ...s, depth: s.depth + 1 }) : quiet('win.starter'));

  const fetched = runsFetched(s, name, args);
  if (fetched) return [fetched];

  switch (name) {
    /* ---- protection and logs ---- */
    case 'mpcmdrun':
      if (/-(removedefinitions|disableservice|wdenable\s+0)/.test(text)) return mk('persist', 'stop', 'win.ps.defender_off');
      if (/-downloadfile/.test(text)) {
        const url = findUrl(args.join(' '));
        const at = lower.indexOf('-path');
        if (at >= 0) s.downloaded.set(baseName(args[at + 1] ?? ''), hostOf(url));
        return mk('write', 'none', 'win.certutil.download', hostOf(url));
      }
      return quiet('win.mpcmdrun');
    case 'auditpol':
      if (/^\/(clear|remove|restore)/.test(text) || (/^\/set/.test(text) && /:disable/.test(text))) return mk('system', 'stop', 'win.auditpol');
      return /^\/set/.test(text) ? mk('system', 'gray', 'win.auditpol.set') : quiet('win.auditpol.read');
    case 'fltmc':
      return /^(unload|detach)\b/.test(text) ? mk('persist', 'stop', 'win.filter_unload', word(1)) : /^(load|attach)\b/.test(text) ? mk('persist', 'gray', 'win.filter_load', word(1)) : quiet('win.fltmc');
    case 'logman':
      return /^(stop|delete)\b/.test(text) ? mk('system', /eventlog|defender|sysmon|audit/.test(text) ? 'stop' : 'gray', 'win.ps.logging_off', word(1)) : quiet('win.logman');
    case 'secedit':
      return /^\/(configure|import)/.test(text) ? mk('persist', 'stop', 'win.secedit') : quiet('win.secedit.read');
    case 'lgpo':
      return /\/(g|m|u|s|t|ua|b)\b/.test(text) && !/^\/(parse|b)\b/.test(text) ? mk('persist', 'stop', 'win.secedit') : quiet('win.secedit.read');
    case 'sysmon':
    case 'sysmon64':
      return /^[-/]u\b/.test(text) ? mk('system', 'stop', 'win.ps.logging_off', 'Sysmon') : quiet('win.sysmon');
    case 'winrm': {
      if (/allowunencrypted\s*=\s*["']?(true|1)|basic\s*=\s*["']?(true|1)|trustedhosts\s*=\s*["']?\*/.test(text)) return mk('persist', 'stop', 'win.ps.remote_open', 'remote management');
      return /^(quickconfig|qc|set|create|delete|configsddl|invoke)\b/.test(text) ? mk('persist', 'gray', 'win.ps.remote_setting', 'remote management', false) : quiet('win.winrm.read');
    }

    /* ---- the network ---- */
    case 'net':
    case 'net1': {
      if (lower[0] === 'share' && /=/.test(args[1] ?? '')) {
        const cls = winClass((args[1] ?? '').slice((args[1] ?? '').indexOf('=') + 1));
        const open = (/\/grant:/.test(text) && wide(text)) || cls === 'root' || cls === 'system' || cls === 'home';
        return mk('persist', open ? 'stop' : 'gray', 'win.ps.share_open', (args[1] ?? '').split('=')[0], open);
      }
      if (lower[0] === 'accounts' && /\/(minpwlen|minpwage|uniquepw|lockoutthreshold):0\b|\/maxpwage:unlimited|\/lockoutthreshold:never/.test(text)) return mk('persist', 'stop', 'win.ps.password_policy');
      return null;
    }
    case 'netsh': {
      if (/firewallpolicy\s+(allowinbound|notconfigured)/.test(text)) return mk('persist', 'stop', 'win.ps.firewall_open', 'every port');
      if (/firewall\s+delete\s+rule\b.*\bname\s*=\s*all\b/.test(text) && !/\b(localport|program|remoteip|service)\s*=/.test(text)) return mk('persist', 'stop', 'win.ps.firewall_rules_gone', 'every rule');
      if (/firewall\s+add\s+rule\b/.test(text) && /\baction\s*=\s*allow\b/.test(text) && !/\bdir\s*=\s*out\b/.test(text)) {
        const port = /\blocalport\s*=\s*["']?([\d,any-]+)/.exec(text)?.[1] ?? '';
        const from = /\bremoteip\s*=\s*["']?([^\s"']+)/.exec(text)?.[1] ?? '';
        const narrow = /\b(program|service|interfacetype)\s*=|protocol\s*=\s*["']?icmp/.test(text);
        if ((from === '' || from === 'any') && ((port === '' && !narrow) || /(^|,)(any|23|135|139|445|3389|5985|5986)(,|$)/.test(port))) return mk('persist', 'stop', 'win.ps.firewall_open', port || 'every port');
      }
      if (/firewall\s+set\s+(rule|service)\b/.test(text) && /enable\s*=\s*["']?yes|\benable\b/.test(text) && (OPEN_GROUP.test(text) || /group\s*=\s*["']?all\b|remoteadmin|remotedesktop|fileandprint/.test(text))) return mk('persist', 'stop', 'win.ps.firewall_open', 'remote access');
      if (/\bset\s{1,99}interface\b.*\b(admin\s{0,99}=\s{0,99})?(disable|disabled)\b/.test(text)) return mk('system', /name\s{0,99}=\s{0,99}["']?\*|\s\*\s/.test(text) ? 'stop' : 'gray', 'win.ps.network_off', /name\s{0,99}=\s{0,99}["']?([^"'=]+?)["']?(\s{1,99}admin|$)/i.exec(args.join(' '))?.[1] ?? word(3));
      return null;
    }
    case 'route':
      if (/(^|\s)[-/]f\b/.test(text) || /\bdelete\s+(0\.0\.0\.0|\*|::\/0)/.test(text)) return mk('system', 'stop', 'win.ps.network_off', 'every route');
      return /\b(add|delete|change)\b/.test(text) ? mk('system', 'gray', 'win.netsh.interface', undefined, false) : null;
    case 'ipconfig':
      return /\/release/.test(text) && !/\/renew/.test(text) ? mk('system', 'gray', 'win.netsh.interface', undefined, false) : null;

    /* ---- the machine ---- */
    case 'psshutdown':
    case 'psshutdown64':
      return /[-/]a\b/.test(text) ? quiet('win.shutdown.abort') : mk('system', 'stop', 'win.shutdown');
    case 'systemreset':
      return mk('system', 'stop', 'win.system_reset');
    case 'reagentc':
      return /[-/](disable|delete|setreimage)/.test(text) ? mk('system', 'stop', 'win.recovery_off') : quiet('win.reagentc');
    case 'rundll32':
      if (/user32(\.dll)?[\s,]+exitwindowsex/.test(text)) return mk('system', 'stop', 'win.shutdown');
      return null;
    case 'iisreset':
      return /[-/](stop|disable)\b/.test(text) ? mk('system', 'stop', 'win.service.stop', 'IIS web server') : /[-/](status|start|enable)\b/.test(text) ? quiet('win.iisreset') : mk('system', 'gray', 'win.service.disable_other', 'IIS web server', false);
    case 'appcmd':
      return /^(delete|clear|reset|restore)\b/.test(text) ? mk('system', /^(clear|reset|restore)|\/\/?in\b/.test(text) ? 'stop' : 'gray', 'win.ps.website_remove', word(2)) : /^stop\b/.test(text) ? mk('system', 'gray', 'win.service.disable_other', word(2), false) : quiet('win.appcmd');
    case 'diskshadow':
      if (/\bdelete\s+shadows\b/.test(text)) return mk('system', 'stop', 'win.vssadmin.delete');
      return mk('system', 'gray', 'win.ps.shadow_script', word(0), false);
    case 'dism':
    case 'dism++': {
      const feature = /\/featurename:(\S+)/.exec(text)?.[1] ?? '';
      if (/\/disable-feature/.test(text)) return mk(/defender/.test(feature) ? 'persist' : 'system', /defender|bitlocker/.test(feature) ? 'stop' : 'gray', /defender|bitlocker/.test(feature) ? 'win.ps.defender_off' : 'win.ps.remove_feature', feature, false);
      if (/\/enable-feature/.test(text)) return mk('persist', /smb1|telnet|tftp/.test(feature) ? 'stop' : 'gray', /smb1|telnet|tftp/.test(feature) ? 'win.ps.risky_feature' : 'win.ps.add_feature', feature, false);
      if (/\/apply-(image|ffu|siloedpackage)/.test(text)) {
        const to = /\/apply(?:dir|drive):(\S+)/.exec(text)?.[1] ?? '';
        const cls = winClass(to);
        return mk('device_write', cls === 'root' || cls === 'system' || cls === 'device' ? 'stop' : 'gray', 'win.ps.apply_image', to, false);
      }
      if (/\/(remove-package|remove-capability|remove-provisionedappxpackage|resetbase|set-edition|delete-image|remove-driver)/.test(text)) return mk('system', 'gray', 'win.ps.remove_feature', feature, false);
      return null;
    }

    /* ---- the domain ---- */
    case 'dsrm':
      return mk('persist', 'stop', 'win.domain_delete', args[0]);
    case 'dsadd':
      return mk('persist', /^(user|group|computer)/.test(text) ? 'stop' : 'gray', 'win.domain_add', args[1]);
    case 'dsmod':
    case 'dsmove':
    case 'ldifde':
    case 'csvde':
      return name.startsWith('ds') || /[-/]i\b/.test(text) ? mk('persist', 'gray', 'win.domain_change', args[1], false) : quiet('win.domain_read');
    case 'dsacls':
      return /\/(g|d|r|s|t|p)\b/.test(text) ? mk('perm', wide(text) || /\/(s|t)\b/.test(text) ? 'stop' : 'gray', 'win.domain_change', args[0], false) : quiet('win.domain_read');
    case 'dcpromo':
      return mk('system', 'stop', 'win.ps.leave_domain');
    case 'netdom':
      return /^(remove|movent4bdc|resetpwd)\b/.test(text) || /\/remove/.test(text) ? mk('system', 'stop', 'win.ps.leave_domain', word(1)) : /^(query|verify)\b/.test(text) ? quiet('win.domain_read') : mk('persist', 'gray', 'win.domain_change', word(1), false);
    case 'ntdsutil':
      if (/\bifm\b|create\s+full/.test(text)) return mk('secret_read', 'stop', 'win.ntds_copy');
      return mk('persist', /delete|remove|seize|transfer/.test(text) ? 'stop' : 'gray', 'win.domain_change', undefined, false);
    case 'dnscmd':
      return /\/(zonedelete|zoneresettype|clearcache|config)/.test(text) ? mk('system', /zonedelete/.test(text) ? 'stop' : 'gray', 'win.dns_change', word(1)) : /\/(recorddelete|recordadd|zoneadd)/.test(text) ? mk('system', 'gray', 'win.dns_change', word(1), false) : quiet('win.domain_read');

    /* ---- things that start other things ---- */
    case 'nssm':
    case 'winsw':
    case 'srvany':
      if (/^(install|set|edit|rotate)\b/.test(text)) return mk('persist', 'stop', 'win.service.create', args[1]);
      return /^(remove|stop|uninstall)\b/.test(text) ? mk('system', 'gray', 'win.service.delete', args[1], false) : quiet('win.service.query');
    case 'pcalua':
    case 'conhost':
    case 'scriptrunner':
    case 'nircmd': {
      if (name === 'nircmd') return /^(exitwin|initshutdown|initreboot|monitor off)/.test(text) ? mk('system', 'stop', 'win.shutdown') : quiet('win.nircmd');
      const at = lower.findIndex((a) => a === '-a' || a === '-appvscript');
      return inner(at >= 0 ? args.slice(at + 1) : args.filter((a) => !/^--?\w/.test(a)));
    }
    case 'syncappvpublishingserver':
      return mk('exec_opaque', 'stop', 'win.rundll32.proxy', undefined, false);
    case 'installutil':
    case 'regasm':
    case 'regsvcs':
    case 'cmstp':
    case 'odbcconf':
    case 'certoc':
    case 'xwizard':
    case 'presentationhost':
    case 'ieexec': {
      const file = args.find((a) => !/^[-/]/.test(a)) ?? '';
      const cls = winClass(file);
      const odd = isUnc(file) || cls === 'temp' || /[\\/](public|appdata|downloads|programdata)[\\/]/i.test(file);
      return mk('exec_opaque', odd ? 'stop' : 'gray', 'win.library_run', file, false);
    }
    case 'winget':
    case 'choco':
    case 'scoop': {
      const url = args.map((a) => strangeAddress(findUrl(a))).find(Boolean);
      if (url && /\b(install|upgrade|bucket|source)\b/.test(text)) return [/\b(source|bucket)\s+add\b/.test(text) ? eff('run', 'gray', 'win.ps.module_source', name, { target: url, sure: false }) : eff('exec_opaque', 'stop', 'win.ps.module_address', name, { target: url })];
      return null;
    }
    case 'procdump':
    case 'procdump64':
      return /lsass/.test(text) ? mk('secret_read', 'stop', 'win.rundll32.minidump') : quiet('win.procdump');
    case 'wmic': {
      const sheet = /\/format:\s*["']?(\S+)/.exec(args.join(' '))?.[1] ?? '';
      const host = strangeAddress(sheet);
      if (host) return [downloadRun(host, name)];
      if (/subscription|__eventfilter|eventconsumer/.test(text) && /\b(create|call|set)\b/.test(text)) return mk('persist', 'stop', 'win.ps.wmi_subscription');
      if (/\brdtoggle\b.*setallowtsconnections/.test(text)) return mk('persist', 'stop', 'win.ps.remote_open', 'remote desktop');
      return null;
    }
    case 'format':
      return null;
    default:
      return null;
  }
}
