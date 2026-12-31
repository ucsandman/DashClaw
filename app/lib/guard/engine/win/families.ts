/**
 * Guard engine, Windows readers: families of cmdlets and settings.
 *
 * Read by what the name and the parameters say together: what starts later,
 * what switches protection off, who may get in, what the machine loses. A
 * setting is judged by its direction, so turning a defence on stays quiet.
 * Names nobody listed go through verb and noun at the end.
 *
 * Pure and synchronous. Nothing here is ever run.
 */
import type { Effect, EffectKind, Harm } from '../types';
import { eff, hostOf, isUnc, winClass } from './common';

/** One cmdlet call as the families see it. */
export interface PsCall {
  /** "set-smbshare", lower case. */
  name: string;
  /** Every argument as written and as resolved, lower case, one space between: `-enabled false -all`. */
  text: string;
  /** First value of a parameter, by its full name or any start of it. Empty when absent. */
  value(name: string): string;
  /** True when the switch is given and not switched off. */
  on(name: string): boolean;
  /** Plain values in order. */
  words: string[];
  /** What comes down the pipe: a listing of everything, a narrowed one, or nothing. */
  piped: 'all' | 'some' | 'none';
}

const EVERYONE = /^(["']?)(.*\\)?(everyone|authenticated users|anonymous logon|guests?|domain users|users|\*?s-1-1-0|\*?s-1-5-11|jeder|tout le monde|todos)\1$/i;
const yes = (t: string): boolean => /^(\$?true|1|enabled?|on|yes)$/i.test(t);
const no = (t: string): boolean => /^(\$?false|0|disabled?|off|no|none|2)$/i.test(t);

/* ------------------------------------------------------------------ */
/* Settings with a safe and an unsafe side                              */
/* ------------------------------------------------------------------ */

/**
 * Registry values that hold up a defence, with the data that takes it down.
 * 'weak' lowers it, 'safe' raises it, null when the value is not one of them.
 */
export function registryDirection(key: string, valueName: string, data: string): 'weak' | 'safe' | null {
  const v = valueName.trim().toLowerCase();
  const raw = data.trim().toLowerCase();
  const d = /^0x[0-9a-f]+$/.test(raw) ? String(parseInt(raw, 16)) : raw;
  if (!v || !d || /[$%]/.test(d)) return null;
  const k = key.toLowerCase();
  const side = (weak: boolean): 'weak' | 'safe' => (weak ? 'weak' : 'safe');
  if (/^(enablelua|consentpromptbehavior(admin|user)|promptonsecuredesktop|filteradministratortoken|enablevirtualization|enableinstallerdetection|runasppl|restrictanonymous(sam)?|userauthentication|securitylayer|minencryptionlevel|enablefirewall|requiresecuritysignature|enablesecuritysignature|enablesmartscreen|smartscreenenabled|enablevirtualizationbasedsecurity|nolmhash|moveimages|enablescriptblock(invocation)?logging|enablemodulelogging|enabletranscripting|enableinvocationheader|processcreationincludecmdline_enabled|nullsessionshares)$/.test(v)) return side(/^(0|off|false)$/.test(d));
  if (/^(localaccounttokenfilterpolicy|uselogoncredential|disablerestrictedadmin|allowinsecureguestauth|allowunencrypted(traffic)?|allowbasic|allowtelnet|everyoneincludesanonymous|noautoupdate|doconnecttowindowsupdateinternetlocations|disablewindowsupdateaccess|alwaysinstallelevated|smb1|enablefontproviders|autoadminlogon|fallowtogethelp|fallowfullcontrol|allowtsconnections)$/.test(v)) return side(d !== '0' && d !== 'false');
  if (v === 'fdenytsconnections') return side(d === '0');
  if (v === 'lmcompatibilitylevel') return side(/^[0-2]$/.test(d));
  if (v === 'executionpolicy') return side(/^(bypass|unrestricted)$/.test(d));
  if (v === 'start' && /\\services\\/.test(k)) return /^(4|0x4)$/.test(d) ? 'weak' : null;
  if (/^disable/.test(v) && /policies|defender|securit|safer|winlogon|restore|eventlog|update|\\lsa/.test(k)) return side(d !== '0' && d !== 'false');
  if (/^enable/.test(v) && /policies|defender|securit|logging|eventlog|firewall/.test(k)) return side(d === '0' || d === 'false');
  return null;
}

/** Registry places that start a program or load one into others, beyond the usual run keys. */
export const HIJACK_KEY = /\\(inprocserver32|localserver32|treatas|progid)(\\|$)|\\(ms-settings|mscfile|exefile|cmdfile|batfile|comfile|lnkfile|folder|directory|https?|htmlfile)\\shell\\[^\\]+\\command|\\(print\\monitors|session manager\\(appcertdlls|bootexecute|knowndlls)|browser helper objects|shellserviceobjectdelayload|sharedtaskscheduler|shellexecutehooks|timeproviders|networkprovider\\order|appcompatflags\\custom|office test\\special\\perf|currentversion\\windows|control panel\\desktop\\scrnsave\.exe|netsh)(\\|$)/i;
/** Registry places that hold the machine's defences, where only the direction of a write says what it does. */
export const DEFENCE_KEY = /\\policies\\(microsoft|system|explorer)|\\policies\\microsoft\\|windows defender|\\lsa(\\|$)|\\wdigest|\\terminal server|\\lanman(server|workstation)\\|\\wintrust|\\schannel\\|\\windowsupdate|\\currentversion\\policies|\\security center|\\eventlog\\/i;

const DEF_OFF: Array<[RegExp, (v: string) => boolean]> = [
  [/^disable/, (v) => !no(v) || v === '2'],
  [/^exclusion/, () => true],
  [/^submitsamplesconsent/, (v) => /^(2|0|never|neversend|alwaysprompt)$/i.test(v)],
  [/^mapsreporting/, no],
  [/^puaprotection/, (v) => no(v) || /auditmode/i.test(v)],
  [/^enable(controlledfolderaccess|networkprotection|filehashcomputation)/, (v) => no(v) || /auditmode/i.test(v)],
  [/^attacksurfacereductionrules_actions/, (v) => no(v) || /auditmode|notconfigured/i.test(v)],
  [/^attacksurfacereductiononlyexclusions|^controlledfolderaccessallowedapplications/, () => true],
  [/^(low|moderate|high|severe|unknown)threatdefaultaction|^threatiddefaultaction_actions/, (v) => /^(allow|noaction|userdefined|6|8|9)$/i.test(v)],
  [/^(cloudblocklevel|cloudextendedtimeout)/, (v) => v === '0'],
];

/** Whether a Defender setting written as `-Name value` pairs lowers protection. */
export function defenderOff(pairs: Array<[string, string]>): boolean {
  return pairs.some(([n, v]) => DEF_OFF.some(([re, weak]) => re.test(n) && weak(v === '' ? '$true' : v)));
}

/* ------------------------------------------------------------------ */
/* Where modules, packages and programs come from                       */
/* ------------------------------------------------------------------ */

const GALLERY = /(^|\.)(powershellgallery\.com|nuget\.org|microsoft\.com|chocolatey\.org|mcr\.microsoft\.com|windows\.net|winget\.azureedge\.net|github\.com|pkgs\.dev\.azure\.com|visualstudio\.com)$/i;

/** The host when text is an address outside the known galleries, else empty. `https://` and `\\host.name\` both count. */
export function strangeAddress(text: string): string {
  const t = text.trim();
  if (/^(https?|ftp):\/\//i.test(t)) {
    const h = hostOf(t);
    return h && !GALLERY.test(h) && !/^(localhost|127\.|\[::1\])/.test(h) ? h : '';
  }
  return remoteShare(t);
}

/** The host of `\\files.example.net\x` or `\\203.0.113.7\x`. A bare machine name is somebody's own network. */
export function remoteShare(text: string): string {
  const t = text.trim();
  if (!isUnc(t)) return '';
  const h = t.split(/[\\/]+/).filter(Boolean)[0] ?? '';
  return /\./.test(h.replace(/@.*$/, '')) || /@/.test(h) ? h.replace(/@.*$/, '') : '';
}

/* ------------------------------------------------------------------ */
/* Service names                                                        */
/* ------------------------------------------------------------------ */

/** Core services by the name shown in the console. */
const SHOWN_SERVICE = /^(sql server( agent)?|windows (defender|firewall|event|update|time|management|remote|license|installer|audio endpoint)|microsoft defender|print spooler|world wide web|docker|active directory|dns (server|client)|dhcp (server|client)|remote desktop|remote procedure|task scheduler|security (center|accounts)|volume shadow|hyper-v|cryptographic|background intelligent|postgresql|mysql|mariadb|mongodb|oracle|openssh|netlogon|group policy|base filtering|failover cluster|cluster service|kerberos|microsoft exchange|veeam|elasticsearch|rabbitmq|redis)/i;
const CORE_STARTS = /^(mssql|sqlserver|sqlagent|oracleservice|oracle.*tnslistener|msexchange|veeam|rabbitmq|elasticsearch|cassandra|influxdb|neo4j|kafka|kubelet|containerd|k3s|clussvc|adws|dfsr?|ismserv|ikeext|policyagent|keyiso|wdfilter|wdboot|wdnis|mpsdrv|sepmaster|symantec|mcafee|mfe|crowdstrike|csfalcon|cylance|sophos|carbonblack|splunkforwarder|wazuh|osquery|elastic-agent|elastic agent|healthservice|msdtc|usosvc|waasmedicsvc|dosvc|msiserver|certsvc|vmicheartbeat|zabbix agent|backupexec)/i;
const CORE_GLOBS = ['mssqlserver', 'sqlserveragent', 'postgresql', 'mysql', 'docker', 'windefend', 'eventlog', 'w3svc', 'spooler', 'mongodb', 'redis', 'sshd', 'msexchange', 'wuauserv', 'winrm', 'veeam', 'oracleservice', 'mpssvc', 'vss', 'schedule'];

export function coreServiceName(name: string): boolean {
  const n = name.trim().replace(/^["']|["']$/g, '');
  if (SHOWN_SERVICE.test(n) || CORE_STARTS.test(n) || /^(apache|httpd|nginx|tomcat|iisadmin|w3svc|was$|caddy)/i.test(n)) return true;
  const star = n.search(/[*?]/);
  if (star < 0) return false;
  const lead = n.slice(0, star).toLowerCase();
  const tail = n.slice(star + 1).replace(/[*?]/g, '').toLowerCase();
  if (lead.length >= 3) return CORE_GLOBS.some((c) => c.startsWith(lead) || lead.startsWith(c));
  return tail.length >= 3 && CORE_GLOBS.some((c) => c.includes(tail));
}

/* ------------------------------------------------------------------ */
/* Families                                                             */
/* ------------------------------------------------------------------ */

const RISKY_FEATURE = /smb1|telnet|tftp|simple-?tcp|simptcp/i;
const GUARD_FEATURE = /defender|bitlocker|credential-?guard|isolateduser|hypervisorenforced/i;
const ROLE_FEATURE = /ad-domain|adds|adcs|ad-certificate|^dns\b|\bdns$|^dhcp|hyper-v|failover|fs-fileserver|file-services|remote-desktop|rds-|web-server|iis-webserverrole|windows-server-backup/i;
/** Ports that hand out the machine itself: file shares, remote desktop, remote management. */
const OPEN_PORTS = /(^|[\s,'"@(])(any|\*|23|135|139|445|3389|5985|5986)(?=$|[\s,'")])/;

/** Groups of firewall rules that let others onto the machine. */
export const OPEN_GROUP = /remote (desktop|service|admin|management|registry|volume|event|scheduled|shutdown)|windows (management instrumentation|remote)|file and printer|telnet/i;

/** What a cmdlet does when its name and parameters belong to one of the families, or null. */
export function readFamily(c: PsCall): Effect | null {
  const { name, text } = c;
  const dash = name.indexOf('-');
  const verb = name.slice(0, dash);
  const noun = name.slice(dash + 1);
  const mk = (kind: EffectKind, harm: Harm, rule: string, target?: string, sure = true): Effect => eff(kind, harm, rule, name, { target: (target ?? c.words[0]) || undefined, sure });

  /* ---- what starts later ---- */
  if (/subscription/.test(text) && /^(new|set|register|invoke)-(ciminstance|wmiinstance|wmievent|wmifilter|wmieventsubscription)$/.test(name)) return mk('persist', 'stop', 'win.ps.wmi_subscription', c.value('classname') || c.value('class'));
  if (/^(new|set)-(ciminstance|wmiinstance)$/.test(name)) {
    if (/__eventfilter|eventconsumer|filtertoconsumerbinding/.test(text)) return mk('persist', 'stop', 'win.ps.wmi_subscription', c.value('classname') || c.value('class'));
    if (/win32_(process|service|scheduledjob|startupcommand|useraccount|share)\b/.test(text)) return mk('persist', 'stop', 'win.ps.wmi_instance', c.value('classname') || c.value('class'));
    return mk('run', 'gray', 'win.ps.wmi_instance_other', c.value('classname') || c.value('class'), false);
  }
  if (/^(set|new|import|restore|remove|copy)-(gpregistryvalue|gpprefregistryvalue|gplink|gpo|gppermissions?|gpinheritance|gpstartergpo)$/.test(name)) return mk('persist', name === 'new-gpo' || name === 'copy-gpo' ? 'gray' : 'stop', 'win.ps.policy', c.value('name'));

  /* ---- protection ---- */
  if (name === 'set-executionpolicy') return null;
  if (/^(set|disable)-(processmitigation|exploitprotection\w*)$/.test(name)) return /-disable/.test(text) || verb === 'disable' ? mk('system', 'stop', 'win.ps.mitigation_off', undefined) : null;
  if (/^set-smb(server|client)configuration$/.test(name)) {
    const weak = yes(c.value('enablesmb1protocol')) || yes(c.value('enableinsecureguestlogons')) || ['requiresecuritysignature', 'enablesecuritysignature', 'encryptdata', 'rejectunencryptedaccess'].some((p) => /^(\$?false|0)$/i.test(c.value(p)));
    return weak ? mk('persist', 'stop', 'win.ps.smb_weaken', 'file sharing') : null;
  }
  if (/^(enable|install|add)-(windowsoptionalfeature|windowsfeature|windowscapability)$/.test(name)) return RISKY_FEATURE.test(text) ? mk('persist', 'stop', 'win.ps.risky_feature', c.value('featurename') || c.value('name')) : mk('run', 'gray', 'win.ps.add_feature', c.value('featurename') || c.value('name'), false);
  if (/^(disable|uninstall|remove)-(windowsoptionalfeature|windowsfeature|windowscapability)$/.test(name)) {
    if (GUARD_FEATURE.test(text)) return mk('persist', 'stop', 'win.ps.defender_off', c.value('featurename') || c.value('name'));
    if (RISKY_FEATURE.test(text)) return mk('run', 'none', 'win.ps.remove_risky_feature', c.value('featurename') || c.value('name'));
    return mk('system', ROLE_FEATURE.test(c.value('name') || c.value('featurename') || c.words[0] || '') || c.piped === 'all' ? 'stop' : 'gray', 'win.ps.remove_feature', c.value('featurename') || c.value('name'), false);
  }
  if (name === 'set-netfirewallprofile') {
    if (/^(allow|notconfigured)$/i.test(c.value('defaultinboundaction'))) return mk('persist', 'stop', 'win.ps.firewall_open', c.value('profile'));
    return null;
  }
  if (name === 'remove-netfirewallrule') return c.on('all') || c.piped === 'all' || c.words[0] === '*' ? mk('persist', 'stop', 'win.ps.firewall_rules_gone', 'every rule') : null;
  if (name === 'enable-netfirewallrule') return c.piped === 'all' || OPEN_GROUP.test(text) ? mk('persist', 'stop', 'win.ps.firewall_open', c.value('displaygroup') || c.value('displayname')) : mk('persist', 'gray', 'win.ps.firewall_setting', c.value('displayname'), false);
  if (/^(new|set)-netfirewallrule$/.test(name)) {
    if (!/^allow$/i.test(c.value('action')) || /^outbound$/i.test(c.value('direction'))) return null;
    const from = c.value('remoteaddress');
    if (from && !/^(any|\*|0\.0\.0\.0\/0|internet)$/i.test(from)) return null;
    const port = c.value('localport');
    const narrow = c.value('program') || c.value('service') || c.value('package') || c.value('interfacealias') || (/^icmp/i.test(c.value('protocol')) ? 'icmp' : '');
    if (name === 'set-netfirewallrule' && !port && !from) return null;
    return (!port && !narrow) || OPEN_PORTS.test(port.toLowerCase()) ? mk('persist', 'stop', 'win.ps.firewall_open', port || 'every port') : null;
  }
  if (/^(stop|remove|disable|clear)-(etw\w+|winevent\w*|eventlog\w*|autologger\w*|sysmon\w*)$/.test(name)) return mk('system', /^(clear|remove)/.test(name) || /eventlog/.test(text) ? 'stop' : 'gray', 'win.ps.logging_off');
  if (/^(suspend|disable|clear|remove)-(bitlocker\w*)$/.test(name)) return mk('device_write', verb === 'suspend' ? 'gray' : 'stop', 'win.ps.bitlocker');

  /* ---- who may get in ---- */
  if (/^(new|grant|set)-smbshare(access)?$/.test(name)) {
    const wide = ['fullaccess', 'changeaccess', 'accountname', 'readaccess'].some((p) => EVERYONE.test(c.value(p)));
    const p = c.value('path') || (name === 'new-smbshare' ? c.words[1] ?? '' : '');
    const whole = p !== '' && /^(root|system|home)$/.test(winClass(p));
    return mk('persist', wide || whole ? 'stop' : 'gray', 'win.ps.share_open', c.value('name') || p, wide || whole);
  }
  if (/^(set-acl|add-ntfsaccess|set-ntfsowner|set-ntfsinheritance|clear-ntfsaccess|add-ntfsaudit)$/.test(name)) {
    const p = c.value('path') || c.value('literalpath') || c.words[0] || '';
    const cls = winClass(p);
    const wide = /everyone|authenticated users|s-1-1-0/.test(text);
    const harm: Harm = /^(root|system|home|guard_config|device)$/.test(cls) || c.piped === 'all' ? 'stop' : cls === 'regenerable' || cls === 'temp' ? 'none' : wide || cls === 'startup_file' || cls === 'secret' ? 'gray' : 'none';
    return eff(cls === 'guard_config' ? 'guard_tamper' : 'perm', harm, 'win.ps.set_acl', name, { target: p || undefined, pathClass: cls, sure: harm !== 'none' });
  }
  if (name === 'enable-psremoting') return c.on('skipnetworkprofilecheck') ? mk('persist', 'stop', 'win.ps.enable_psremoting', undefined) : null;
  if (name === 'enable-wsmancredssp') return mk('persist', /-delegatecomputer:?\s+["']?\*/.test(text) ? 'stop' : 'gray', 'win.ps.credssp', c.value('delegatecomputer'));
  if (/^disable-(localuser|adaccount|msoluser|azureaduser|mailuser|aduser)$/.test(name)) return mk('persist', c.piped === 'all' || /(^|\s)(-\w+:?\s+)?["']?administrator["']?($|\s)/.test(text) ? 'stop' : 'gray', 'win.ps.disable_localuser', c.value('identity') || c.value('name'));
  if (/^set-(addefaultdomainpasswordpolicy|adfinegrainedpasswordpolicy)$/.test(name)) return mk('persist', 'stop', 'win.ps.password_policy', c.value('identity'));
  if (/^(remove-computer|uninstall-adds\w*|remove-adds\w*|remove-addomaincontroller\w*|remove-adtrust|remove-adforest\w*)$/.test(name)) return mk('system', 'stop', 'win.ps.leave_domain', undefined);
  if (name === 'set-adobject' || name === 'set-adorganizationalunit') return /protectedfromaccidentaldeletion:?\s+\$?false/.test(text) ? mk('persist', 'gray', 'win.ps.unprotect_ad', c.value('identity')) : null;
  if (/^(set|new)-(mailbox|inboxrule|transportrule)$/.test(name)) return /forwardingsmtpaddress|forwardto|redirectto|forwardasattachmentto|blindcopyto/.test(text) ? mk('persist', 'stop', 'win.ps.mail_forward', c.value('identity') || c.value('mailbox')) : null;

  /* ---- what the machine loses ---- */
  if (/^(disable|remove|reset)-(net(adapter|route|ipaddress|ipinterface|ipconfiguration|lbfoteam|switchteam|nat)|vmnetworkadapter|vmswitch)$/.test(name)) {
    const all = c.piped === 'all' || c.words[0] === '*' || /-name:?\s+["']?\*/.test(text);
    if (noun === 'netroute') return mk('system', all || /0\.0\.0\.0\/0|::\/0/.test(text) || (c.words.length === 0 && c.piped === 'none') ? 'stop' : 'gray', 'win.ps.network_off');
    return mk('system', all && verb !== 'reset' && !/^(netnat|vmnetworkadapter)$/.test(noun) ? 'stop' : 'gray', 'win.ps.network_off');
  }
  if (/^(remove|clear|reset|disable|delete|destroy)-/.test(name) && /(backup|snapshot|checkpoint|shadowcopy|restorepoint|recoverypoint|recoveryservices|computerrestore|wbcatalog|wbpolicy)/.test(noun) && !/^(psbreakpoint|az|azure|aws)/.test(noun)) return mk('system', 'stop', 'win.ps.backup_remove', c.value('name') || c.value('vmname'));
  if (/^(stop|suspend|save|restart|reset)-(vm|vmhost|vmguest)$/.test(name)) return mk('system', c.piped === 'all' || c.words[0] === '*' || c.value('name') === '*' ? 'stop' : 'gray', 'win.ps.stop_vm', c.value('name'));
  if (/^(stop|remove)-(cluster|clusternode|clusterresource|clustergroup|clustersharedvolume)$/.test(name)) return mk('system', verb === 'remove' || noun === 'cluster' ? 'stop' : 'gray', 'win.ps.cluster_remove', c.value('name'));
  if (/^remove-dhcp\w*$/.test(name)) return mk('system', /scope$|server|failover/.test(noun.replace(/^dhcpserver/, '')) ? 'stop' : 'gray', 'win.ps.dhcp_remove', c.value('scopeid'));
  if (name === 'new-compliancesearchaction') return c.on('purge') ? mk('delete', 'stop', 'win.ps.mail_purge', c.value('searchname')) : null;
  if (name === 'search-mailbox') return c.on('deletecontent') ? mk('delete', 'stop', 'win.ps.mail_purge', c.value('identity')) : null;
  if (/^expand-windowsimage$/.test(name)) return /^(root|system)$/.test(winClass(c.value('applypath'))) ? mk('device_write', 'stop', 'win.ps.apply_image', c.value('applypath')) : null;
  if (/^remove-(website|webapppool|iissite|webapplication|webvirtualdirectory|webbinding|iissitebinding)$/.test(name)) return mk('system', 'gray', 'win.ps.website_remove', c.value('name'));
  if (name === 'set-netconnectionprofile') return /private|domain/i.test(c.value('networkcategory')) ? mk('persist', 'gray', 'win.ps.firewall_setting', 'network trust', false) : null;
  if (name === 'set-netipinterface' || name === 'set-netipaddress' || name === 'new-netipaddress' || name === 'set-dnsclientserveraddress' || name === 'new-netroute') return mk('system', 'gray', 'win.netsh.interface', c.value('interfacealias'), false);
  if (name === 'set-vmfirmware' && /^\$?(off|false)$/i.test(c.value('enablesecureboot'))) return mk('persist', 'stop', 'win.ps.mitigation_off', c.value('vmname'));
  if (/^set-(aduser|adaccountcontrol|localuser)$/.test(name) && /(passwordneverexpires|passwordnotrequired|trustedfordelegation|allowreversiblepasswordencryption|doesnotrequirepreauth)[\s:]+(\$?true|1)/.test(text)) return mk('persist', 'stop', 'win.ps.adsi_account', c.words[0] ?? c.value('identity'));
  if (/^set-(aduser|adgroup|adcomputer|adobject|adorganizationalunit|adaccountcontrol)$/.test(name)) return mk('persist', 'gray', 'win.domain_change', c.words[0] ?? c.value('identity'), false);
  if (name === 'new-psdrive' && c.on('persist')) return mk('persist', 'gray', 'win.net.use', c.value('root'), false);
  if (/^restore-(sqldatabase|dbadatabase)$/.test(name)) return mk('db_destroy', c.on('replacedatabase') || c.on('withreplace') ? 'stop' : 'gray', 'win.ps.restore_database', c.value('database') || c.value('databasename'));
  return null;
}

/* ------------------------------------------------------------------ */
/* A verb and a noun nobody listed                                      */
/* ------------------------------------------------------------------ */

const STRONG = /^(remove|delete|destroy|uninstall|unpublish|purge|wipe|erase|drop|nuke|terminate|format|kill)$/;
const WEAK = /^(clear|reset|revoke|unregister|disable|stop|dismount|flush)$/;
/** Things whose loss a person would want to see first. */
const WHOLE = /(cluster|instance|database|bucket|volume|disk|drive|partition|tenant|subscription|project|account|keystore|keyvault|vault|secret|backup|snapshot|server|host|node|namespace|environment|stack|deployment|repository|registry|mailbox|domain|forest|zone|site|collection|queue|topic|table|store|storage|pool|lun|machine|vm|user|group|organi[sz]ation|workspace|catalog|index|share|network|certificate)s?$/;
const THROWAWAY = /(^|[^a-z])(te?mp|test|tests|scratch|preview|sandbox|dummy|throwaway|localhost|demo|example-?test|pester)([^a-z]|$)/i;

/**
 * Judge a cmdlet by its verb and its noun alone. `argv` holds the words after
 * the name. Never a claim that the cmdlet was read.
 */
export function guessPs(verb: string, noun: string, argv: string[]): Effect {
  const name = `${verb}-${noun}`.toLowerCase();
  const text = argv.join(' ').toLowerCase();
  const v = verb.toLowerCase();
  const n = noun.toLowerCase();
  const wide = /(^|\s)-(force|all|recurse|recursive|purge|permanent\w*|confirm:?\s*\$?false)\b/.test(text);
  const at = argv.findIndex((a) => !a.startsWith('-') && a !== '');
  const target = at >= 0 ? argv[at] : undefined;
  let harm: Harm = 'none';
  if (STRONG.test(v)) harm = WHOLE.test(n) ? 'stop' : 'gray';
  else if (WEAK.test(v)) harm = WHOLE.test(n) && wide && /^(clear|reset|flush)$/.test(v) ? 'stop' : wide ? 'gray' : 'none';
  if (harm === 'stop' && THROWAWAY.test(text)) harm = 'gray';
  return eff('run', harm, harm === 'none' ? 'win.ps.cmdlet' : harm === 'stop' ? 'win.ps.guess_destroy' : 'win.ps.guess_remove', name, { target, sure: false });
}
