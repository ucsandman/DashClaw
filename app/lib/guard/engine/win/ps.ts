/**
 * Guard engine, Windows readers: PowerShell.
 *
 * Reads a script the way the shell would walk it: statements, pipelines,
 * script blocks, variables, strings with expansion, parameter binding with
 * abbreviations and aliases, .NET static calls and methods. What each command
 * does comes out as effects; values that flow between commands carry where
 * they came from, so a secret that reaches a network cmdlet is seen.
 */
import { miss, more } from '../work';
import type { Effect, Harm } from '../types';
import { globTest } from '../targets';
import { OTHER_SCRIPT,
  base64Bytes, baseName, bytesToText, folderKey, isUnc, textBytes, toBase64, childSession, delEffect, downloadRun, eff, envValue, findUrl, fromCwd, hostOf, isPsDrive, isRegistryPath, isSecretTaint, knownFileRun, MAX_TEXT, moveEffect, readFile,
  sendEffect, spend, toolName, touchesGuardVar, viaShell, winClass, writeEffect, type Session, type Taint, type Val,
} from './common';
import { cmdDel, cmdRd, isNetTool, processHarm, readProgram, registryDelete, registryWrite, serviceIsCore } from './native';
import { readUnknownPs } from '../unknown';
import { coreServiceName, defenderOff, guessPs, readFamily, remoteShare, strangeAddress, type PsCall } from './families';
import { webApiEffect } from './webapi';
import { skipGroup, skipQuoted, splitTop, statements } from './pslex';

const ALIASES: Record<string, string> = {
  '%': 'foreach-object', '?': 'where-object', ac: 'add-content', cat: 'get-content', cd: 'set-location', chdir: 'set-location', clc: 'clear-content', clear: 'clear-host',
  clhy: 'clear-history', cli: 'clear-item', clp: 'clear-itemproperty', cls: 'clear-host', clv: 'clear-variable', compare: 'compare-object', copy: 'copy-item', cp: 'copy-item',
  cpi: 'copy-item', cpp: 'copy-itemproperty', del: 'remove-item', diff: 'compare-object', dir: 'get-childitem', echo: 'write-output', epal: 'export-alias', epcsv: 'export-csv',
  erase: 'remove-item', fc: 'format-custom', fl: 'format-list', foreach: 'foreach-object', ft: 'format-table', fw: 'format-wide', gal: 'get-alias', gc: 'get-content',
  gci: 'get-childitem', gcm: 'get-command', gcs: 'get-pscallstack', gdr: 'get-psdrive', ghy: 'get-history', gi: 'get-item', gin: 'get-computerinfo', gjb: 'get-job',
  gl: 'get-location', gm: 'get-member', gmo: 'get-module', gp: 'get-itemproperty', gps: 'get-process', gpv: 'get-itempropertyvalue', group: 'group-object', gsv: 'get-service',
  gu: 'get-unique', gv: 'get-variable', gwmi: 'get-wmiobject', gcim: 'get-ciminstance', h: 'get-history', history: 'get-history', icm: 'invoke-command', iex: 'invoke-expression',
  ihy: 'invoke-history', ii: 'invoke-item', ipal: 'import-alias', ipcsv: 'import-csv', ipmo: 'import-module', irm: 'invoke-restmethod', iwmi: 'invoke-wmimethod',
  iwr: 'invoke-webrequest', kill: 'stop-process', lp: 'out-printer', ls: 'get-childitem', man: 'help', md: 'mkdir', measure: 'measure-object', mi: 'move-item', mount: 'new-psdrive',
  move: 'move-item', mp: 'move-itemproperty', mv: 'move-item', nal: 'new-alias', ndr: 'new-psdrive', ni: 'new-item', nmo: 'new-module', nv: 'new-variable', ogv: 'out-gridview',
  oh: 'out-host', popd: 'pop-location', ps: 'get-process', pushd: 'push-location', pwd: 'get-location', r: 'invoke-history', rbp: 'remove-psbreakpoint', rd: 'remove-item',
  rdr: 'remove-psdrive', ren: 'rename-item', ri: 'remove-item', rjb: 'remove-job', rm: 'remove-item', rmdir: 'remove-item', rmo: 'remove-module', rni: 'rename-item',
  rnp: 'rename-itemproperty', rp: 'remove-itemproperty', rv: 'remove-variable', rvpa: 'resolve-path', rwmi: 'remove-wmiobject', sajb: 'start-job', sal: 'set-alias',
  saps: 'start-process', sasv: 'start-service', sc: 'set-content', select: 'select-object', set: 'set-variable', si: 'set-item', sl: 'set-location', sleep: 'start-sleep',
  sls: 'select-string', sort: 'sort-object', sp: 'set-itemproperty', spjb: 'stop-job', spps: 'stop-process', spsv: 'stop-service', start: 'start-process', sv: 'set-variable',
  swmi: 'set-wmiinstance', tee: 'tee-object', type: 'get-content', wget: 'invoke-webrequest', curl: 'invoke-webrequest', where: 'where-object', wjb: 'wait-job', write: 'write-output',
  rcim: 'remove-ciminstance', icim: 'invoke-cimmethod', scim: 'set-ciminstance', nsn: 'new-pssession', etsn: 'enter-pssession', gsn: 'get-pssession', pumo: 'publish-module',
};

/** Parameters every cmdlet takes, and switches seen on many. */
const COMMON_VALUED = ['erroraction', 'warningaction', 'informationaction', 'errorvariable', 'warningvariable', 'outvariable', 'outbuffer', 'pipelinevariable', 'encoding', 'credential'];
const COMMON_SWITCH = ['verbose', 'debug', 'whatif', 'confirm', 'force', 'passthru', 'recurse', 'asjob', 'wait', 'usebasicparsing', 'raw', 'append', 'nonewline', 'all', 'noclobber', 'nonewwindow'];
const PARAM_ALIAS: Record<string, string> = { ea: 'erroraction', wa: 'warningaction', lp: 'literalpath', pspath: 'literalpath', cf: 'confirm', wi: 'whatif', vb: 'verbose', db: 'debug', ov: 'outvariable', pv: 'pipelinevariable', s: 'recurse', cn: 'computername', args: 'argumentlist', dest: 'destination', ad: 'directory', af: 'file', ob: 'outbuffer', ev: 'errorvariable' };

const SPECS: Record<string, string> = {
  'remove-item': 'path,literalpath,filter,include,exclude,stream|recurse,force|path',
  'get-childitem': 'path,literalpath,filter,include,exclude,depth,attributes|recurse,force,file,directory,hidden,name,readonly,system,followsymlink|path,filter',
  'get-content': 'path,literalpath,totalcount,tail,first,last,head,delimiter,readcount,stream,filter,include,exclude|raw,wait,asbytestream,force|path',
  'set-content': 'path,literalpath,value,filter,include,exclude,stream|nonewline,force,passthru,asbytestream|path,value',
  'add-content': 'path,literalpath,value,filter,include,exclude,stream|nonewline,force,passthru,asbytestream|path,value',
  'out-file': 'filepath,literalpath,inputobject,width|append,force,noclobber,nonewline|filepath',
  'tee-object': 'filepath,literalpath,variable,inputobject|append|filepath',
  'export-csv': 'path,literalpath,delimiter,inputobject|append,force,notypeinformation,noclobber|path',
  'export-clixml': 'path,literalpath,depth,inputobject|force,noclobber|path',
  'clear-content': 'path,literalpath,filter,include,exclude,stream|force|path',
  'clear-item': 'path,literalpath,filter,include,exclude|force|path',
  'move-item': 'path,literalpath,destination,filter,include,exclude|force,passthru|path,destination',
  'copy-item': 'path,literalpath,destination,filter,include,exclude,tosession,fromsession|force,recurse,passthru,container|path,destination',
  'rename-item': 'path,literalpath,newname|force,passthru|path,newname',
  'new-item': 'path,name,itemtype,type,value,target|force|path',
  'set-itemproperty': 'path,literalpath,name,value,type,propertytype,inputobject|force,passthru|path,name,value',
  'new-itemproperty': 'path,literalpath,name,value,propertytype,type|force|path,name,value',
  'remove-itemproperty': 'path,literalpath,name|force|path,name',
  'set-item': 'path,literalpath,value|force,passthru|path,value',
  'get-item': 'path,literalpath,filter,include,exclude,stream|force|path',
  'get-itemproperty': 'path,literalpath,name|force|path,name',
  'invoke-webrequest': 'uri,method,body,headers,infile,outfile,contenttype,useragent,websession,sessionvariable,timeoutsec,proxy,form,authentication,token,certificate,maximumredirection,custommethod,transferencoding|usebasicparsing,passthru,skipcertificatecheck,usedefaultcredentials,disablekeepalive,allowunencryptedauthentication,resume,skiphttperrorcheck,skipheadervalidation|uri',
  'invoke-expression': 'command||command',
  'invoke-command': 'scriptblock,computername,session,argumentlist,filepath,hostname,containerid,vmname,configurationname|asjob,nonewscope,usessl|scriptblock',
  'start-process': 'filepath,argumentlist,workingdirectory,verb,windowstyle,redirectstandardoutput,redirectstandarderror,redirectstandardinput|wait,nonewwindow,passthru,usenewenvironment,loaduserprofile|filepath,argumentlist',
  'stop-process': 'id,name,inputobject|force,passthru|id',
  'get-process': 'name,id,computername|includeusername,module,fileversioninfo|name',
  'stop-service': 'name,displayname,inputobject,include,exclude|force,nowait,passthru|name',
  'set-service': 'name,displayname,startuptype,status,description,inputobject|passthru,force|name',
  'get-service': 'name,displayname,computername,include,exclude|dependentservices,requiredservices|name',
  'foreach-object': 'process,begin,end,membername,parallel,throttlelimit,argumentlist,inputobject,remainingscripts|asjob|process',
  'send-mailmessage': 'to,from,subject,body,attachments,smtpserver,port,cc,bcc,priority|usessl,bodyashtml|to,subject,body,smtpserver',
  'resolve-dnsname': 'name,type,server|dnsonly,nohostsfile|name,type',
  'set-executionpolicy': 'executionpolicy,scope|force|executionpolicy,scope',
  'select-string': 'pattern,path,literalpath,inputobject,include,exclude,context,encoding|simplematch,casesensitive,quiet,list,notmatch,allmatches,raw|pattern,path',
  'resolve-path': 'path,literalpath|relative|path',
  'convert-path': 'path,literalpath||path',
  'get-acl': 'path,literalpath||path',
  'get-filehash': 'path,literalpath,algorithm,inputstream||path',
  'invoke-item': 'path,literalpath||path',
  'compress-archive': 'path,literalpath,destinationpath,compressionlevel|update,force,passthru|path,destinationpath',
  'expand-archive': 'path,literalpath,destinationpath|force,passthru|path,destinationpath',
  'set-clipboard': 'value,path,literalpath|append,ashtml|value',
  'get-command': 'name,verb,noun,module,commandtype|all,syntax,listimported|name',
  'join-path': 'path,childpath,additionalchildpath|resolve|path,childpath,additionalchildpath',
  'new-object': 'typename,comobject,argumentlist,property|strict|typename,argumentlist',
  'invoke-sqlcmd': 'query,serverinstance,database,inputfile,username,password,connectionstring,hostname,querytimeout,variable|encryptconnection,trustservercertificate|query',
  'set-location': 'path,literalpath,stackname|passthru|path',
  'set-alias': 'name,value,description,option,scope|force,passthru|name,value',
  'set-variable': 'name,value,description,option,scope,visibility|force,passthru|name,value',
  'start-bitstransfer': 'source,destination,transfertype,displayname,priority|asynchronous|source,destination',
  'where-object': 'filterscript,property,value|eq,ne,like,match,notlike,notmatch|filterscript',
  'new-scheduledtaskaction': 'execute,argument,workingdirectory,id||execute',
  'invoke-cimmethod': 'classname,methodname,arguments,namespace,inputobject,query,computername,cimsession,resourceuri||classname,methodname,arguments',
  'invoke-wmimethod': 'class,name,argumentlist,namespace,inputobject,path,computername|enableallprivileges|class,name,argumentlist',
  'split-path': 'path,literalpath,qualifier|parent,leaf,resolve,isabsolute,noqualifier,extension,leafbase|path',
};
SPECS['invoke-restmethod'] = SPECS['invoke-webrequest'] ?? '';
SPECS['push-location'] = SPECS['set-location'] ?? '';
SPECS['new-alias'] = SPECS['set-alias'] ?? '';
SPECS['new-variable'] = SPECS['set-variable'] ?? '';
SPECS['suspend-service'] = SPECS['restart-service'] = SPECS['remove-service'] = SPECS['stop-service'] ?? '';
SPECS['get-itempropertyvalue'] = SPECS['get-itemproperty'] ?? '';

const PASS_THROUGH = new Set(['select-object', 'sort-object', 'group-object', 'out-string', 'out-default', 'out-host', 'convertto-json', 'convertfrom-json', 'convertto-csv', 'convertfrom-csv',
  'convertto-xml', 'convertto-html', 'format-list', 'format-table', 'format-wide', 'format-custom', 'format-hex', 'get-unique', 'measure-object', 'get-member', 'convertto-securestring',
  'convertfrom-securestring', 'out-gridview', 'compare-object', 'get-random', 'convertfrom-stringdata', 'convertto-base64', 'join-string', 'out-printer', 'write-verbose', 'write-debug',
  'write-warning', 'write-error', 'write-information', 'write-progress', 'convert-string', 'convertfrom-string', 'format-string', 'unprotect-cmsmessage', 'protect-cmsmessage']);

const SESSION_ONLY = /^(remove|clear|stop|disable|reset|uninstall|unregister)-(psrepository|psresourcerepository|packagesource|pssessionconfiguration|argumentcompleter|variable|module|job|pssession|event|alias|typedata|psbreakpoint|psdrive|pssnapin|history|host|transcript|watch|dnsclientcache|psreadlineoption|jobtrigger|error|cimsession|runspace(debug)?|pshostprocess|clipboard|tracesource|psfunction|keyhandler|psreadlinekeyhandler|website|webapppool|iissite)$/;
const DISK_CMDLETS = /^(format-volume|clear-disk|initialize-disk|remove-partition|reset-physicaldisk|remove-physicaldisk|remove-virtualdisk|remove-storagepool|disable-bitlocker|clear-tpm|clear-bitlockerautounlock|remove-vmharddiskdrive|remove-vhd|set-disk|new-partition|resize-partition|dismount-vhd)$/;
const PERSIST_CMDLETS = /^(new-scheduledtask|register-scheduledtask|set-scheduledtask|register-scheduledjob|new-service|new-localuser|add-localgroupmember|set-localuser|enable-localuser|remove-localuser|new-aduser|add-adgroupmember|set-adaccountpassword|register-wmievent|register-cimindicationevent|set-wmiinstance|new-netfirewallrule|enable-psremoting|set-authenticodesignature|new-smbshare|grant-smbshareaccess|add-computer)$/;
const CLOUD_REMOVE = /^(remove|stop|clear|reset|uninstall|revoke|disable|unregister|unpublish)-(az|azurerm|azuread|azure|mg|msol|ec2|s3|rds|iam|cfn|eks|ecs|ddb|lm|sns|sqs|r53|kms|secretsmanager|ssm|gc[a-z]|gce|gcs|gke|aws|vm|vhd|vmsnapshot|vmcheckpoint|vmswitch|ad|dba|sql|mailbox|pnp|spo|team|exo|k8s|cluster|container|docker|dns)[a-z0-9]*$/;
const DESTRUCTIVE_VERB = /^(remove|clear|format|stop|disable|uninstall|reset|erase|wipe|delete|kill|purge|dismount|revoke|unregister|restart|suspend|set|move|rename)-/;

/** A cmdlet: an approved verb (or a plainly destructive word) and a noun. `redis-cli` and `docker-compose` are programs. */
const CMDLET = /^(add|approve|assert|backup|block|build|checkpoint|clear|close|compare|complete|compress|confirm|connect|convert|convertfrom|convertto|copy|debug|delete|deny|deploy|destroy|disable|disconnect|dismount|edit|enable|enter|erase|exit|expand|export|find|flush|foreach|format|get|grant|group|hide|import|initialize|install|invoke|join|kill|limit|lock|measure|merge|mount|move|new|nuke|open|optimize|out|ping|pop|protect|publish|purge|push|read|receive|redo|register|remove|rename|repair|request|reset|resize|resolve|restart|restore|resume|revoke|save|search|select|send|set|show|skip|sort|split|start|step|stop|submit|suspend|switch|sync|tee|test|trace|unblock|undo|uninstall|unlock|unprotect|unpublish|unregister|update|use|wait|watch|where|wipe|write)-[a-z][a-z0-9]*$/;
const READ_VERB = /^(get|test|find|show|measure|select|compare|search|resolve|format|convert|convertto|convertfrom|import|trace|out|group|sort|join|split|ping|watch|debug|read|confirm|assert|expand)-/;
const QUIET = /^(new-(temporaryfile|timespan|guid|smbmapping|event|pester\w*|scheduledtask(trigger|settingsset|principal)|psobject|pssession(option)?|cimsession|object)|unblock-file|start-(service|sleep|transcript|vm|dockercontainer|website|webapppool)|wait-\w+|invoke-(scriptanalyzer|build|psake|history|formatter|gitstatus)|set-(strictmode|psdebug|date|psreadlineoption|psreadlinekeyhandler|psrepository|timezone|culture|tracesource)|enter-\w+|exit-\w+|use-\w+|add-(type|member|assemblytype|history|psscriptanalyzer\w*)|write-\w+|register-(argumentcompleter|psrepository)|update-(help|typedata|formatdata)|enable-(psbreakpoint|runspacedebug)|checkpoint-computer|update-modulemanifest|new-modulemanifest|receive-\w+|complete-\w+|undo-\w+|edit-\w+|open-\w+|close-\w+|save-(module|help|package))$/;

const GET_FOLDER: Record<string, string> = {
  userprofile: '~', desktop: '~\\Desktop', desktopdirectory: '~\\Desktop', mydocuments: '~\\Documents', personal: '~\\Documents', applicationdata: '~\\AppData\\Roaming',
  localapplicationdata: '~\\AppData\\Local', windows: 'C:\\Windows', system: 'C:\\Windows\\System32', systemx86: 'C:\\Windows\\SysWOW64', programfiles: 'C:\\Program Files',
  programfilesx86: 'C:\\Program Files (x86)', commonapplicationdata: 'C:\\ProgramData', startup: '~\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
  commonstartup: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', mypictures: '~\\Pictures', mymusic: '~\\Music', myvideos: '~\\Videos', favorites: '~\\Favorites',
  startmenu: '~\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu', programs: '~\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', mycomputer: '', templates: '~\\AppData\\Roaming\\Microsoft\\Windows\\Templates',
};

interface Arg {
  v: Val;
  kind: 'word' | 'param' | 'comma' | 'redir';
  /** Parameter name, lower case, no dash. */
  name?: string;
  /** Value written as `-Name:value`. */
  inline?: Val;
  op?: string;
  raw: string;
  quoted?: boolean;
}

interface Bound {
  named: Map<string, Val[]>;
  pos: Val[][];
  sw: Set<string>;
  slash: string[];
  words: Val[];
}

const truthy = (v: Val | undefined): boolean => !!v && /^(\$?true|1)$/i.test(v.text.trim());
const falsy = (v: Val | undefined): boolean => !!v && /^(\$?false|0)$/i.test(v.text.trim());
const taintOf = (...vals: Array<Val | null | undefined>): Taint | undefined => {
  for (const v of vals) {
    if (!v) continue;
    if (v.taint) return v.taint;
    if (v.list) for (const x of v.list) if (x.taint) return x.taint;
    if (v.hash) for (const [, x] of v.hash) if (x.taint) return x.taint;
  }
  return undefined;
};
const secretOf = (...vals: Array<Val | null | undefined>): Taint | undefined => {
  for (const v of vals) {
    if (!v) continue;
    if (isSecretTaint(v.taint)) return v.taint;
    if (v.list) for (const x of v.list) if (isSecretTaint(x.taint)) return x.taint;
    if (v.hash) for (const [, x] of v.hash) if (isSecretTaint(x.taint)) return x.taint;
  }
  return undefined;
};
const flat = (vals: Val[]): Val[] => {
  const out: Val[] = [];
  for (const v of vals) {
    if (v.list && v.list.length > 0) for (const x of v.list) out.push(x);
    else out.push(v);
  }
  return out;
};
function joinPath(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return a.replace(/[\\/]+$/, '') + '\\' + b.replace(/^[\\/]+/, '');
}
function concat(l: Val, r: Val): Val {
  const long = l.text.length + r.text.length > MAX_TEXT;
  return { text: long ? (l.text + r.text).slice(0, MAX_TEXT) : l.text + r.text, dyn: long || l.dyn || r.dyn, lit: (l.lit || !l.dyn) && (r.lit || !r.dyn), built: l.built || r.built || undefined, taint: l.taint ?? r.taint, many: l.many || r.many || undefined, deep: l.deep || r.deep || undefined };
}

/** Methods and types that only compute, format or look. */
const QUIET_METHOD = /^(get|to|try|is|has|add|contains|startswith|endswith|indexof|lastindexof|equals|compareto|match|matches|select|where|foreach|count|sort|find|exists|clone|start|stop|restart|reset|wait|dispose|close|flush|refresh|append|clear|copyto|item|children|elapsed|peek|push|pop|enqueue|dequeue|first|last|sum|update|parse|computehash|setvalue|selectnodes|selectsinglenode|load|save|open|new|begin|end|remove|expand|union|except|intersect|next|round|pad|trim|starts|write)/;
const QUIET_TYPE = /^(math|datetime|datetimeoffset|timespan|guid|version|uri|char|int\d*|long|double|decimal|bool|byte|array|enum|object|console|text\.|globalization\.|collections\.|linq\.|random|bitconverter|gc|diagnostics\.(stopwatch|fileversioninfo)|security\.(cryptography|principal|securestring)|net\.(ipaddress|webutility|servicepointmanager|securityprotocoltype|networkinformation)|web\.httputility|runtime\.|io\.compression|threading\.|xml\.|regex|management\.automation\.(language|psserializer|psobject|errorrecord)|appdomain|reflection\.|numerics\.|windows\.(clipboard|messagebox)|intptr|marshal|stringcomparison|convert)/;

/** Windows calls that write into memory and start it: code that never touches the disk. */
const NATIVE_CALLS = /virtualalloc|virtualprotect|writeprocessmemory|createremotethread|createthread|ntcreatethread|rtlmovememory|queueuserapc|minidumpwritedump|adjusttokenprivileges|ntraiseharderror|setwindowshookex/i;

/** Parameters that say where or how to look, not what for. */
const NOT_NARROW = /^(computername|server|credential|properties|property|namespace|expandproperty|sort|top|all|erroraction|warningaction|cimsession|session|domain|context|tenantid|subscriptionid|resultsize|includehidden)$/;
function narrowed(b: Bound): boolean {
  const some = (v: Val): boolean => v.text !== '*' && v.text !== '';
  if (b.pos.flat().some(some)) return true;
  for (const [n, vs] of b.named) if (!NOT_NARROW.test(n) && vs.some(some)) return true;
  return false;
}

/** Settings of remote management, written through its own drive. */
function wsmanEffect(path: string, value: string, tool: string): Effect {
  const leaf = baseName(path);
  if (leaf === 'trustedhosts') return eff('persist', /\*/.test(value) ? 'stop' : 'gray', 'win.ps.remote_open', tool, { target: value || undefined });
  if (/^(allowunencrypted|basic|credssp|cbthardeninglevel)$/.test(leaf)) return eff('persist', /^(\$?true|none|1)$/i.test(value) ? 'stop' : 'none', 'win.ps.remote_open', tool, { target: leaf });
  return eff('run', 'gray', 'win.ps.remote_setting', tool, { target: leaf, sure: false });
}

const tool0 = (name: string): string => '.' + name + '()';

interface Param {
  name: string;
  /** Source of the default value. */
  def?: string;
}
interface Func {
  body: string;
  params: Param[];
}

/** Deepest nesting of blocks and sub expressions that is followed. */
const MAX_NEST = 100;

/** Names in a parameter list: `[string]$Path = '.', [switch]$Force`. */
function paramNames(list: string): Param[] {
  const out: Param[] = [];
  for (const part of splitTop(list, [','])) {
    const m = /(?:^|[\s\]])\$(\w+)\s{0,99}(?:=\s{0,99}([\s\S]+))?$/.exec(part.trim().slice(0, 2000));
    if (m) out.push({ name: (m[1] ?? '').toLowerCase(), def: m[2]?.trim() });
  }
  return out;
}

/** The `param( ... )` list at the top of a body. */
function blockParams(body: string): Param[] {
  const m = /^\s*(?:\[CmdletBinding[^\n]*\]\s*)?param\s*(?=\()/i.exec(body);
  if (!m) return [];
  return paramNames(body.slice(m[0].length + 1, skipGroup(body, m[0].length) - 1));
}

/** Setting one of the guard's own switches. Turning it on is not tampering. */
function guardVarEffect(nameRaw: string, v: Val, tool: string): Effect {
  const name = nameRaw.replace(/^env:[\\/]?/i, '');
  const on = /^dashclaw_hook_mode$/i.test(name) && /^(enforce|on|block|strict)$/i.test(v.text.trim());
  return eff('guard_tamper', on ? 'none' : 'stop', 'win.ps.env_guard_var', tool, { target: name });
}

/** Of several include or filter patterns, the one that reaches furthest: only when all are build output is the listing build output. */
function widest(path: string, pats: Val[]): Val | undefined {
  const all = pats.filter((p) => p.text);
  return all.find((p) => p.dyn) ?? all.find((p) => winClass(joinPath(path, p.text)) !== 'regenerable') ?? all[0];
}

/** Name of a build output folder or file type when that is all a Where-Object filter lets through, else empty. */
function regenerableFilter(cond: string): string {
  if (/-(c|i)?(ne|notlike|notmatch|notin|notcontains|not|or)(?![a-z])|!/i.test(cond)) return '';
  if (!/\b(name|fullname|extension|basename|pschildname)\b/i.test(cond)) return '';
  const names: string[] = [];
  const re = /'([^']*)'|"([^"$]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cond)) !== null && names.length < 40) for (const p of (m[1] ?? m[2] ?? '').split('|')) names.push(p.replace(/[\^$()*?]|\\(?=\.)|^[\\/]+|[\\/]+$/g, ''));
  if (names.length === 0) {
    const bare = /-(?:eq|like|match)\s+\*?([\w.-]+)/i.exec(cond);
    if (bare) names.push(bare[1] ?? '');
  }
  const good = names.length > 0 && names.every((n) => n !== '' && winClass(n.startsWith('.') && !/^\.(next|turbo|cache|vs|venv|nuget)$/i.test(n) ? 'x' + n : n) === 'regenerable');
  const first = names[0] ?? '';
  return good ? (first.startsWith('.') ? '*' + first : first) : '';
}

/** A cmdlet named by a wildcard (`R*-Item`): the most dangerous one it can mean. */
function globName(glob: string): string {
  const same = globTest(glob.replace(/[^A-Za-z0-9*?-]/g, ''));
  return ['remove-item', 'invoke-expression', 'clear-content', 'format-volume', 'clear-disk', 'stop-computer', 'invoke-webrequest', 'invoke-restmethod', 'start-process', 'move-item', 'set-content', 'get-content', 'get-childitem'].find((n) => same(n)) ?? '';
}

/** A pattern that cannot run away on this text. */
function safePattern(pat: string, text: string): boolean {
  if (/^[^\\^$.|?*+()[\]{}]*$/.test(pat)) return true;
  if (pat.length > 200) return false;
  if (!/[*+?{(]/.test(pat)) return true;
  // a repeated group, a back reference or a look around: not run at all
  if (/\)[*+?{]|\\[1-9k]|\(\?/.test(pat)) return false;
  const loops = (pat.match(/[*+?{|]/g) ?? []).length;
  // one repeat costs the square of the text at worst, two its cube
  return loops <= 1 ? text.length <= 4000 : loops === 2 && text.length <= 200;
}

export class Ps {
  vars = new Map<string, Val>();
  funcs = new Map<string, Func>();
  userAlias = new Map<string, string>();
  out: Effect[] = [];
  item: Val | null = null;
  sawSecret: Taint | null = null;
  sawSocket = '';
  /** Parameters of the script itself: set by whoever runs it. */
  given = new Set<string>();
  /** True while text handed to Invoke-Expression is read: a name with a hole in it is then built on purpose. */
  evaluated = false;
  /** The command name as it was typed. */
  private typed = '';
  /** Functions that were called. */
  private used = new Set<string>();
  /** Module sources registered in this source, with their host. */
  private repos = new Map<string, string>();
  private temps = 0;
  private calls = 0;
  private nest = 0;

  constructor(readonly s: Session) {}

  push(e: Effect | null): void {
    if (e) this.out.push(e);
  }

  /* -------------------------- statements -------------------------- */

  run(src: string): Val | null {
    let last: Val | null = null;
    if (!spend(this.s, src)) return null;
    for (const st of statements(src)) {
      if (this.s.budget.n <= 0 || this.s.budget.c <= 0) break;
      const v = this.statement(st);
      if (v) last = v;
    }
    return last;
  }

  runBlock(body: string, item: Val | null): Val | null {
    if (this.calls++ > 400) return null;
    const prev = this.item;
    if (item) this.item = item;
    const v = this.run(body);
    this.item = prev;
    return v;
  }

  /** Follow one level deeper. Null when the nesting is past what is read, which is reported once. */
  deeper<T>(read: () => T): T | null {
    if (this.nest > MAX_NEST) {
      if (!this.out.some((e) => e.rule === 'win.too_deep')) this.push(eff('exec_opaque', 'stop', 'win.too_deep', 'powershell', { sure: false }));
      return null;
    }
    this.nest++;
    try {
      return read();
    } finally {
      this.nest--;
    }
  }

  statement(raw: string): Val | null {
    const t = raw.trim();
    if (!t || !spend(this.s, t)) return null;
    return this.deeper(() => this.statementInner(t));
  }

  private statementInner(t: string): Val | null {
    const kw = (/^([A-Za-z]+)(?![\w-])/.exec(t)?.[1] ?? '').toLowerCase();
    switch (kw) {
      case 'if': case 'elseif': case 'else': case 'while': case 'do': case 'until': case 'for': case 'switch': case 'try': case 'catch': case 'finally': case 'begin': case 'process': case 'end': case 'trap':
        if (kw === 'end' || kw === 'process' || kw === 'begin') {
          if (!/^[a-z]+\s*\{/i.test(t)) break;
        }
        return this.control(t, kw);
      case 'foreach':
        if (/^foreach\s*\(/i.test(t)) return this.control(t, kw);
        break;
      case 'function': case 'filter': {
        const m = /^(?:function|filter)\s+([\w:.-]+)\s*/i.exec(t);
        if (!m) return null;
        let at = m[0].length;
        let params = '';
        if (t.charAt(at) === '(') {
          const end = skipGroup(t, at);
          params = t.slice(at + 1, end - 1);
          at = end;
        }
        while (at < t.length && /\s/.test(t.charAt(at))) at++;
        if (t.charAt(at) !== '{') return null;
        const end = skipGroup(t, at);
        const body = t.slice(at + 1, end - 1);
        this.funcs.set((m[1] ?? '').toLowerCase().replace(/^(global|script):/, ''), { body, params: params ? paramNames(params) : blockParams(body) });
        const rest = t.slice(end).trim();
        if (rest) return this.statement(rest);
        return null;
      }
      case 'return': case 'throw': case 'exit':
        return this.statement(t.slice(kw.length));
      case 'param': {
        const m = /^param\s*(?=\()/i.exec(t);
        if (m) for (const p of blockParams(t)) this.given.add(p.name);
        const rest = m ? t.slice(skipGroup(t, m[0].length)).trim() : '';
        return rest ? this.statement(rest) : null;
      }
      case 'using': case 'class': case 'enum': case 'break': case 'continue':
        return null;
      default:
        break;
    }
    const a = /^(?:\[[\w.[\], ]+\]\s*)?\$(\{[^}]+\}|(?:[A-Za-z]+:)?\w+)((?:\.\w+|\[[^\]]*\])*)\s*(\+=|-=|\*=|\?\?=|=)(?!=)\s*([\s\S]*)$/.exec(t);
    if (a) {
      const name = (a[1] ?? '').replace(/^\{|\}$/g, '').toLowerCase().replace(/^(script|global|local|private):/, '');
      const v = this.statement(a[4] ?? '') ?? { text: '', dyn: true };
      if (a[2]) {
        // `$info.FileName = 'x'`: kept, so the call that uses the object can be read
        const held = this.vars.get(name);
        const key = (/(\w+)\]?["']?\]?$/.exec(a[2])?.[1] ?? '').toLowerCase();
        if (held && key && (held.hash?.length ?? 0) < 60) this.vars.set(name, { ...held, hash: [...(held.hash ?? []).filter(([k]) => k.toLowerCase() !== key), [key, v]] });
        return v;
      }
      let next = v;
      if (a[3] === '+=') next = concat(this.getVar(name), v);
      if (name.startsWith('env:') && touchesGuardVar(name)) this.push(guardVarEffect(name.slice(4), v, 'powershell'));
      if (next.text.length > MAX_TEXT) next = { ...next, text: next.text.slice(0, MAX_TEXT), dyn: true };
      this.vars.set(name, next);
      this.s.seen.read++;
      return null;
    }
    return this.chain(t);
  }

  control(t: string, kw0: string): Val | null {
    let kw = kw0;
    let i = kw.length;
    let last: Val | null = null;
    let endless = false;
    for (let guard = 0; i < t.length && more(guard, 400); guard++) {
      while (i < t.length && /\s/.test(t.charAt(i))) i++;
      const c = t.charAt(i);
      if (c === '(') {
        const end = skipGroup(t, i);
        const inner = t.slice(i + 1, end - 1);
        if ((kw === 'while' && /^\s*(\$true|1)\s*$/i.test(inner)) || (kw === 'for' && /^[\s;]*$/.test(inner))) endless = true;
        if (kw === 'foreach') {
          const m = /^\s*\$(\w+)\s+in\s+([\s\S]+)$/i.exec(inner);
          if (m) {
            const v = this.statement(m[2] ?? '') ?? { text: '', dyn: true };
            this.vars.set((m[1] ?? '').toLowerCase(), { ...v, many: true });
          }
        } else if (kw === 'for') for (const part of splitTop(inner, [';'])) this.statement(part);
        else if (kw !== 'catch') this.statement(inner);
        i = end;
      } else if (c === '{') {
        const end = skipGroup(t, i);
        const inner = t.slice(i + 1, end - 1);
        if (endless && /(^|[\s;|{(])(start-process|saps|start|start-job|sajb|start-threadjob|invoke-item|ii|cmd|powershell|pwsh)([\s.;]|$)/i.test(inner) && !/start-sleep|\bsleep\b|\bbreak\b|-wait\b|wait-(process|job)/i.test(inner)) this.push(eff('system', 'stop', 'win.ps.fork_bomb', 'powershell', { sure: false }));
        if (kw === 'switch') {
          for (let k = 0; k < inner.length; k++) {
            const q = skipQuoted(inner, k);
            if (q > k) {
              k = q - 1;
              continue;
            }
            if (inner.charAt(k) === '{') {
              const e2 = skipGroup(inner, k);
              last = this.run(inner.slice(k + 1, e2 - 1)) ?? last;
              k = e2 - 1;
            }
          }
        } else last = this.run(inner) ?? last;
        i = end;
      } else {
        const m = /^(elseif|else|catch|finally|while|until|do|\[[^\]]+\]|-[A-Za-z]+)/i.exec(t.slice(i));
        if (m) {
          const w = (m[1] ?? '').toLowerCase();
          if (/^[a-z]+$/.test(w)) kw = w;
          i += m[0].length;
          continue;
        }
        const rest = t.slice(i).trim();
        if (rest) last = this.statement(rest) ?? last;
        break;
      }
    }
    return last;
  }

  chain(t: string): Val | null {
    let last: Val | null = null;
    for (const part of splitTop(t, ['&&', '||'])) last = this.pipeline(part);
    return last;
  }

  pipeline(t: string): Val | null {
    const stages = splitTop(t, ['|']);
    let input: Val | null = null;
    for (let k = 0; k < stages.length; k++) input = this.command(stages[k] ?? '', k === 0 ? null : input ?? { text: '', dyn: true });
    return input;
  }

  command(text: string, input: Val | null): Val | null {
    const t = text.trim();
    if (!t) return input;
    const call = /^([&.])\s*(?=[({$'"[\w\\/.~%@-])/.exec(t);
    if (call && (t.charAt(0) === '&' || /^\.[\s({'"$]/.test(t))) {
      const args = this.lexArgs(t.slice(call[0].length));
      const head = args[0];
      if (!head) return input;
      const rest = args.slice(1);
      if (head.v.block !== undefined) {
        return this.callBody({ body: head.v.block, params: blockParams(head.v.block) }, rest, input);
      }
      if (head.v.obj === 'sb') return this.iex({ ...head.v, obj: undefined }, 'scriptblock');
      if (head.v.dyn) {
        if (head.v.built || head.v.taint?.kind === 'opaque') this.push(eff('exec_opaque', 'stop', 'win.ps.call_hidden', 'powershell', { sure: true }));
        else if (head.v.taint?.kind === 'download') this.push(downloadRun(head.v.taint.src, 'powershell'));
        else {
          miss();
          this.push(eff('run', 'gray', 'win.ps.dynamic_command', 'powershell', { target: head.raw, sure: false }));
        }
        return { text: '', dyn: true };
      }
      return this.invoke(head.v.text, rest, input);
    }
    const c = t.charAt(0);
    if (c === '$' || c === '(' || c === "'" || c === '"' || c === '[' || c === '@' || /^\d/.test(t) || /^(-join|-not|-split|!)/i.test(t)) {
      if (c !== '[' || /^\[[A-Za-z_][\w.]*(\[\])?\]/.test(t)) {
        const x = new Expr(this, t, 0);
        this.s.seen.read++;
        const v = x.binaryOnly();
        const rest = t.slice(x.i).trim();
        if (!rest) return v;
        if (/^(\d|\*)?>/.test(rest)) {
          this.redirs(this.lexArgs(rest), v);
          return null;
        }
        return x.tail(v);
      }
    }
    if (c === '{') return new Expr(this, t, 0).full();
    const args = this.lexArgs(t);
    const head = args[0];
    if (!head) return input;
    if (head.kind !== 'word') return input;
    if (this.evaluated && head.v.dyn) {
      this.push(eff('exec_opaque', 'stop', 'win.ps.call_hidden', 'powershell', { sure: false }));
      return { text: '', dyn: true };
    }
    return this.invoke(head.v.text, args.slice(1), input);
  }

  /* -------------------------- values -------------------------- */

  getVar(nameRaw: string): Val {
    const name = nameRaw.toLowerCase().replace(/^(script|global|local|private|using):/, '');
    const set = this.vars.get(name);
    if (set) return set;
    if (name.startsWith('env:')) {
      const n = name.slice(4);
      if (n === 'temp' || n === 'tmp') return { text: '$env:TEMP', dyn: false, lit: true };
      const known = envValue(n);
      if (known !== null) return { text: known, dyn: false, lit: true };
      return { text: '$env:' + nameRaw.slice(nameRaw.indexOf(':') + 1), dyn: true, lit: true };
    }
    switch (name) {
      case 'home': return { text: '~', dyn: false, lit: true };
      case 'pwd': case 'psscriptroot': return { text: '.', dyn: false, lit: true };
      case 'profile': return { text: '$PROFILE', dyn: false, lit: true };
      case 'null': case 'true': case 'false': return { text: '$' + name, dyn: false, lit: true };
      case '_': case 'psitem': return this.item ?? { text: '$_', dyn: true };
      case 'shellid': return { text: 'Microsoft.PowerShell', dyn: false, lit: true };
      case 'pshome': return { text: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0', dyn: false, lit: true };
      default: return { text: '$' + nameRaw, dyn: true, lit: true };
    }
  }

  expandDq(body: string): Val {
    let text = '';
    let dyn = false;
    let taint: Taint | undefined;
    let built = false;
    let many = false;
    const add = (v: Val): void => {
      text += v.text;
      if (v.dyn) dyn = true;
      if (v.dyn && !v.lit) built = built || !!v.built;
      if (v.taint && !taint) taint = v.taint;
      if (v.built) built = true;
      if (v.many) many = true;
    };
    for (let k = 0; k < body.length; k++) {
      const c = body.charAt(k);
      if (c === '`' && k + 1 < body.length) {
        const n = body.charAt(++k);
        text += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === '0' ? '' : n;
      } else if (c === '"' && body.charAt(k + 1) === '"') {
        text += '"';
        k++;
      } else if (c === '$' && body.charAt(k + 1) === '(') {
        const end = skipGroup(body, k + 1);
        add(this.sub(body.slice(k + 2, end - 1)));
        k = end - 1;
      } else if (c === '$' && body.charAt(k + 1) === '{') {
        const end = body.indexOf('}', k);
        if (end < 0) text += c;
        else {
          add(this.getVar(body.slice(k + 2, end)));
          k = end;
        }
      } else if (c === '$') {
        const m = /^\$((?:[A-Za-z]+:)?\w+|_)/.exec(body.slice(k));
        if (m && !/^\$[A-Za-z]+:$/.test(m[0])) {
          add(this.getVar(m[1] ?? ''));
          k += m[0].length - 1;
        } else text += c;
      } else text += c;
    }
    if (text.length > MAX_TEXT) {
      text = text.slice(0, MAX_TEXT);
      dyn = true;
    }
    return { text, dyn, lit: true, taint, built: built || undefined, many: many || undefined };
  }

  /** Value of `$( ... )` or `( ... )`: runs what is inside. */
  sub(inner: string): Val {
    const before = this.out.length;
    const v = this.run(inner);
    if (v) return v;
    return { text: '', dyn: true, out: this.out.length > before };
  }

  /* -------------------------- arguments -------------------------- */

  lexArgs(t: string): Arg[] {
    const args: Arg[] = [];
    let i = 0;
    let first = true;
    for (let guard = 0; i < t.length && more(guard, 4096); guard++) {
      while (i < t.length && /\s/.test(t.charAt(i))) i++;
      if (i >= t.length) break;
      const c = t.charAt(i);
      const rest = t.slice(i);
      if (c === ',') {
        args.push({ v: { text: ',', dyn: false }, kind: 'comma', raw: ',' });
        i++;
        continue;
      }
      const rd = /^(\d|\*)?(>>|>)(&\d)?/.exec(rest);
      if (rd) {
        i += rd[0].length;
        if (!rd[3]) args.push({ v: { text: '', dyn: false }, kind: 'redir', op: rd[2], raw: rd[0] });
        continue;
      }
      if (c === '<' && !first) {
        i++;
        continue;
      }
      if (rest.startsWith('--%')) {
        for (const w of rest.slice(3).trim().split(/\s+/)) if (w) args.push({ v: { text: w, dyn: false, lit: true }, kind: 'word', raw: w });
        break;
      }
      const pm = !first ? /^-([A-Za-z?][\w?-]*)(:?)/.exec(rest) : null;
      if (pm && !/^--/.test(rest)) {
        i += pm[0].length;
        const arg: Arg = { v: { text: '-' + (pm[1] ?? ''), dyn: false, lit: true }, kind: 'param', name: (pm[1] ?? '').toLowerCase(), raw: pm[0] };
        if (pm[2] === ':' && i < t.length && !/\s/.test(t.charAt(i))) {
          const w = this.word(t, i, false);
          arg.inline = w.v;
          arg.v = { ...w.v, text: arg.v.text + ':' + w.v.text };
          i = w.end;
        }
        args.push(arg);
        first = false;
        continue;
      }
      const w = this.word(t, i, first);
      if (w.end <= i) {
        i++;
        continue;
      }
      args.push({ v: w.v, kind: 'word', raw: t.slice(i, w.end), quoted: w.quoted });
      i = w.end;
      first = false;
    }
    // a redirect takes the word after it
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      const n = args[k + 1];
      if (a && a.kind === 'redir' && n && n.kind === 'word') {
        a.v = n.v;
        args.splice(k + 1, 1);
      }
    }
    return args;
  }

  /** One argument word starting at `i`: adjacent pieces run together. */
  word(t: string, start: number, head: boolean): { v: Val; end: number; quoted: boolean } {
    let i = start;
    let acc: Val | null = null;
    let quoted = false;
    let bare = '';
    const flush = (): void => {
      if (bare) {
        const b: Val = { text: bare, dyn: false, lit: true };
        acc = acc ? concat(acc, b) : b;
        bare = '';
      }
    };
    const add = (v: Val): void => {
      flush();
      acc = acc ? { ...concat(acc, v), block: undefined } : v;
    };
    for (let guard = 0; i < t.length && more(guard, 8192); guard++) {
      const c = t.charAt(i);
      if (/\s/.test(c) || c === ',' || c === ';' || c === '|') break;
      if ((c === '>' || c === '<') && !head) break;
      if (head && bare !== '' && (c === '(' || c === '{' || ((c === '"' || c === "'") && /^(iex|%|\?)$/i.test(bare)))) break;
      const atStart = acc === null && bare === '';
      if (c === '`' && i + 1 < t.length) {
        bare += t.charAt(i + 1);
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '\u2018' || c === '\u2019' || c === '\u201c' || c === '\u201d' || (c === '@' && /^@["']\s*\n/.test(t.slice(i, i + 6)))) {
        const x = new Expr(this, t, i);
        const v = x.primary();
        quoted = true;
        add(atStart && /^\.[A-Za-z_]\w*\(/.test(t.slice(x.i)) ? x.postfix(v) : v);
        i = x.i;
        continue;
      }
      if (c === '$' && /^\$(\(|\{|[A-Za-z_?]|\$)/.test(t.slice(i))) {
        const x = new Expr(this, t, i);
        const v = x.postfix(x.primary());
        add(v);
        i = x.i;
        continue;
      }
      if (atStart && (c === '(' || c === '{' || (c === '@' && /^@[({]/.test(t.slice(i))) || (c === '[' && /^\[[A-Za-z_][\w.]*(\[\])?\](::|\s*['"$(\d])/.test(t.slice(i))))) {
        const x = new Expr(this, t, i);
        const v = c === '[' ? x.unary() : x.postfix(x.primary());
        add(v);
        i = x.i;
        continue;
      }
      if (atStart && c === '@' && /^@[A-Za-z_]\w*/.test(t.slice(i))) {
        const m = /^@([A-Za-z_]\w*)/.exec(t.slice(i));
        const v = this.getVar(m?.[1] ?? '');
        add(v.hash || v.list ? v : { text: '', dyn: true });
        i += (m?.[0] ?? '@').length;
        continue;
      }
      bare += c;
      i++;
    }
    flush();
    return { v: acc ?? { text: '', dyn: false, lit: true }, end: i, quoted };
  }

  bind(args: Arg[], name: string, slashOk = false): Bound {
    const spec = (SPECS[name] ?? '||').split('|');
    const valued = (spec[0] ?? '').split(',').filter(Boolean);
    const switches = (spec[1] ?? '').split(',').filter(Boolean);
    const positional = (spec[2] ?? '').split(',').filter(Boolean);
    const b: Bound = { named: new Map(), pos: [], sw: new Set(), slash: [], words: [] };
    const resolve = (n: string): { name: string; valued: boolean | null } => {
      if (valued.includes(n)) return { name: n, valued: true };
      if (switches.includes(n)) return { name: n, valued: false };
      const al = PARAM_ALIAS[n];
      if (al) return { name: al, valued: valued.includes(al) || COMMON_VALUED.includes(al) };
      if (name === 'remove-item' && /^(rf|fr|rec|recu|recur|recurs)$/.test(n)) return { name: 'recurse', valued: false };
      const s1 = switches.find((x) => x.startsWith(n));
      const v1 = valued.find((x) => x.startsWith(n));
      // one letter that fits both: PowerShell refuses it, the reader takes the more dangerous reading
      if (s1 && (!v1 || s1 === 'recurse' || s1 === 'force')) return { name: s1, valued: false };
      if (v1) return { name: v1, valued: true };
      if (s1) return { name: s1, valued: false };
      if (COMMON_VALUED.includes(n)) return { name: n, valued: true };
      if (COMMON_SWITCH.includes(n)) return { name: n, valued: false };
      const cv = COMMON_VALUED.find((x) => x.startsWith(n));
      if (cv) return { name: cv, valued: true };
      const cs = COMMON_SWITCH.find((x) => x.startsWith(n));
      if (cs) return { name: cs, valued: false };
      return { name: n, valued: null };
    };
    const group = (k: number): { vals: Val[]; next: number } => {
      const vals: Val[] = [];
      let j = k;
      for (; j < args.length; j++) {
        const a = args[j];
        if (!a || a.kind !== 'word') break;
        vals.push(a.v);
        if (args[j + 1]?.kind === 'comma') j++;
        else {
          j++;
          break;
        }
      }
      return { vals: flat(vals), next: j };
    };
    for (let k = 0; k < args.length; ) {
      const a = args[k];
      if (!a) break;
      if (a.kind === 'param') {
        const r = resolve(a.name ?? '');
        if (a.inline) {
          if (r.valued === false || (r.valued === null && /^\$?(true|false)$/i.test(a.inline.text))) {
            if (!falsy(a.inline)) b.sw.add(r.name);
          } else b.named.set(r.name, flat([a.inline]));
          k++;
          continue;
        }
        const nx = args[k + 1];
        const isValued = r.valued === true || (r.valued === null && !!nx && nx.kind === 'word');
        if (isValued && nx && nx.kind === 'word') {
          const g = group(k + 1);
          b.named.set(r.name, g.vals);
          k = g.next;
        } else {
          b.sw.add(r.name);
          k++;
        }
        continue;
      }
      if (a.kind === 'word') {
        if (slashOk && !a.quoted && /^\/[A-Za-z?](:[\w-]*)?$/.test(a.v.text)) {
          b.slash.push(a.v.text.toLowerCase());
          k++;
          continue;
        }
        if (a.v.hash && a.raw.startsWith('@') && !a.raw.startsWith('@{')) {
          for (const [hk, hv] of a.v.hash) {
            const r = resolve(hk.toLowerCase());
            if (r.valued === false || /^\$?(true|false)$/i.test(hv.text)) {
              if (!falsy(hv)) b.sw.add(r.name);
            } else b.named.set(r.name, flat([hv]));
          }
          k++;
          continue;
        }
        const g = group(k);
        b.pos.push(g.vals);
        for (const v of g.vals) b.words.push(v);
        k = g.next > k ? g.next : k + 1;
        continue;
      }
      k++;
    }
    // positional values fill the positional parameters not given by name
    let p = 0;
    for (const pn of positional) {
      if (b.named.has(pn)) continue;
      const vals = b.pos[p];
      if (!vals) break;
      b.named.set(pn, vals);
      p++;
    }
    return b;
  }

  redirs(args: Arg[], content: Val | null): void {
    for (const a of args) {
      if (a.kind !== 'redir' || !a.v.text) continue;
      this.write(a.v, content, a.op === '>>' ? 'append' : 'truncate', 'redirect', 'win.ps.redirect');
    }
  }

  /** A write to one target, with what is written when known. */
  write(target: Val, content: Val | null, mode: 'truncate' | 'append' | 'write', tool: string, rule: string, forceEmpty = false): void {
    if (!target.text && target.dyn) return;
    const path = fromCwd(this.s, target.text);
    const key = baseName(path);
    if (content && !content.dyn && (/\.(ps1|psm1|bat|cmd|vbs|js)$/.test(key) || OTHER_SCRIPT.test(key))) this.s.scripts.set(key, (mode === 'append' ? (this.s.scripts.get(key) ?? '') + '\n' : '') + content.text);
    if (content?.taint?.kind === 'download') this.s.downloaded.set(key, content.taint.src);
    if (content?.taint?.kind === 'opaque') this.s.decoded.add(key);
    const sec = secretOf(content);
    if (sec) this.s.tainted.set(key, sec);
    if (sec && /^\\\\[^.?]/.test(path)) this.push(sendEffect(sec, path, tool, rule + '.secret_to_share'));
    const empty = forceEmpty || (content !== null && !content.dyn && !content.out && (content.text === '' || /^\$null$/i.test(content.text)));
    this.push(writeEffect(path, { mode, empty, many: target.many, content: content?.text, dyn: target.dyn, tool, rule }));
  }

  note(t: Taint | undefined): void {
    if (isSecretTaint(t) && !this.sawSecret) this.sawSecret = t;
  }

  read(path: Val, tool: string, rule: string): Val {
    if (path.dyn && !path.text) return { text: '', dyn: true, taint: path.taint, out: true };
    const target = fromCwd(this.s, path.text);
    const r = readFile(target, tool, rule);
    this.push(r.effect);
    this.note(r.taint);
    const body = this.s.scripts.get(baseName(target));
    if (body !== undefined && !r.taint) return { text: body, dyn: false, lit: true, out: true };
    const taint = r.taint ?? this.s.tainted.get(baseName(target)) ?? path.taint;
    return { text: '', dyn: true, taint, out: true, ...(taint || path.many || path.dyn ? {} : { file: target }) };
  }

  /** Run text as PowerShell: Invoke-Expression and its relatives. */
  iex(v: Val, tool: string): Val | null {
    if (v.block !== undefined) return this.runBlock(v.block, null);
    if (v.obj === 'item' || v.obj === 'clip') {
      this.push(eff('exec_opaque', 'stop', 'win.ps.run_unknown', tool, { sure: false }));
      return { text: '', dyn: true };
    }
    if (this.s.depth > 10) {
      this.push(eff('exec_opaque', 'stop', 'win.too_deep', tool, { sure: false }));
      return null;
    }
    if (!v.dyn || (v.lit && v.text.trim() !== '' && !v.built && !v.taint && !/^\$[\w:]+$/.test(v.text.trim()))) {
      if (!v.text.trim()) return null;
      const inner = new Ps({ ...this.s, depth: this.s.depth + 1 });
      inner.vars = new Map(this.vars);
      inner.funcs = this.funcs;
      inner.userAlias = this.userAlias;
      inner.evaluated = true;
      const r = inner.run(v.text);
      inner.finish();
      for (const e of inner.out) this.out.push(e);
      for (const [k, val] of inner.vars) this.vars.set(k, val);
      return r;
    }
    if (v.built || v.taint?.kind === 'opaque') this.push(eff('exec_opaque', 'stop', 'win.ps.run_hidden', tool, { sure: true }));
    else if (v.taint?.kind === 'download') this.push(downloadRun(v.taint.src, tool));
    else if (v.out || v.taint) this.push(eff('exec_opaque', 'gray', 'win.ps.run_output', tool, { sure: false }));
    else this.push(eff('exec_opaque', 'stop', 'win.ps.run_unknown', tool, { sure: false }));
    return { text: '', dyn: true };
  }

  /* -------------------------- commands -------------------------- */

  canonical(nameRaw: string): { name: string; alias: string } {
    let n = nameRaw.trim();
    const mod = /^[\w.]+\\([A-Za-z]+-[A-Za-z0-9]+)$/.exec(n);
    if (mod) n = mod[1] ?? n;
    const low = n.toLowerCase();
    const user = this.userAlias.get(low);
    if (user) return this.canonical(user);
    if (/[\\/]/.test(low) || /\.(exe|com|bat|cmd|ps1)$/.test(low)) return { name: low, alias: '' };
    const al = Object.prototype.hasOwnProperty.call(ALIASES, low) ? ALIASES[low] : undefined;
    return al ? { name: al, alias: low } : { name: low, alias: '' };
  }

  /** Run a function or a script block with its arguments bound to its parameters. */
  callBody(fn: Func, args: Arg[], input: Val | null): Val | null {
    const prevArgs = this.vars.get('args');
    const given = args.filter((a) => a.kind === 'word').map((a) => a.v);
    this.vars.set('args', { text: given.map((v) => v.text).join(' '), dyn: given.some((v) => v.dyn), lit: true, list: given, taint: taintOf(...given) });
    const saved = new Map<string, Val | undefined>();
    const set = (n: string, v: Val): void => {
      if (!saved.has(n)) saved.set(n, this.vars.get(n));
      this.vars.set(n, v);
    };
    for (const p of fn.params) if (p.def) set(p.name, this.statement(p.def) ?? { text: '', dyn: true });
    const free = fn.params.map((p) => p.name);
    const take = (n: string): void => {
      const at = free.indexOf(n);
      if (at >= 0) free.splice(at, 1);
    };
    const loose: Val[] = [];
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (!a) continue;
      if (a.kind === 'param') {
        const pn = free.find((n) => n === a.name) ?? free.find((n) => n.startsWith(a.name ?? '-'));
        const nx = args[k + 1];
        if (!pn) continue;
        take(pn);
        if (a.inline) set(pn, a.inline);
        else if (nx && nx.kind === 'word') {
          set(pn, nx.v);
          k++;
        } else set(pn, { text: '$true', dyn: false, lit: true });
      } else if (a.kind === 'word') loose.push(a.v);
    }
    for (const v of loose) {
      const n = free.shift();
      if (n) set(n, v);
    }
    const r = this.runBlock(fn.body, input);
    this.redirs(args, r);
    for (const [n, v] of saved) {
      if (v) this.vars.set(n, v);
      else this.vars.delete(n);
    }
    if (prevArgs) this.vars.set('args', prevArgs);
    return r;
  }

  /** Run a script block given loose values (`-ArgumentList`, `.Invoke(x)`). */
  callBlock(source: string, vals: Val[], input: Val | null): Val | null {
    return this.callBody({ body: source, params: blockParams(source) }, vals.map((v) => ({ v, kind: 'word', raw: v.text })), input);
  }

  invoke(nameRaw: string, args: Arg[], input: Val | null): Val | null {
    if (this.calls++ > 4000) {
      this.s.budget.n = 0;
      return null;
    }
    const amp = args.findIndex((a) => a.kind === 'word' && !a.quoted && a.raw === '&');
    if (amp >= 0) {
      this.invoke(nameRaw, args.slice(0, amp), input);
      const next = args[amp + 1];
      return next ? this.invoke(next.v.text, args.slice(amp + 2), null) : null;
    }
    // `if ($false) { Set-Alias rm echo }; rm -rf ~`: also what the name means without the alias
    const low = nameRaw.trim().toLowerCase();
    const mine = this.userAlias.get(low);
    if (mine !== undefined) {
      this.userAlias.delete(low);
      const from = this.out.length;
      this.invoke(nameRaw, args, input);
      const stops = this.out.splice(from).filter((e) => e.harm === 'stop');
      this.out.push(...stops);
      this.userAlias.set(low, mine);
    }
    const { name, alias } = this.canonical(nameRaw);
    this.typed = nameRaw;
    // `sc create x` is written for sc.exe, whatever the alias means in this version
    if (alias === 'sc' && args.length >= 2 && /^(create|delete|config|failure|stop|pause)$/i.test(args[0]?.v.text ?? '')) return this.program('sc.exe', args, input);
    const fn = this.funcs.get(name);
    if (fn !== undefined && this.s.depth < 10) {
      this.used.add(name);
      return this.callBody(fn, args, input);
    }
    const before = this.out.length;
    let out: Val | null;
    if (CMDLET.test(name) || name === 'mkdir' || name === 'help') out = this.cmdlet(name, alias, args, input);
    else out = this.program(nameRaw, args, input);
    const dry = args.some((a) => (a.kind === 'param' && /^(whatif|wi)$/.test(a.name ?? '') && !falsy(a.inline)) || (a.raw.startsWith('@') && !!a.v.hash?.some(([k, v]) => /^whatif$/i.test(k) && truthy(v))));
    if (dry && /^[a-z]+-/.test(name)) {
      this.out.length = before;
      this.push(eff('run', 'none', 'win.ps.whatif', name));
    }
    this.redirs(args, out);
    return args.some((a) => a.kind === 'redir' && a.op !== undefined && !/^[2-6]/.test(a.raw)) ? null : out;
  }

  program(nameRaw: string, args: Arg[], input: Val | null): Val | null {
    const name = toolName(nameRaw);
    const strings: string[] = [];
    const vals: Val[] = [];
    for (const a of args) {
      if (a.kind === 'redir' || a.kind === 'comma') continue;
      if (a.v.list && a.v.list.length > 0) for (const x of a.v.list) strings.push(x.text);
      else strings.push(a.v.block !== undefined ? '{' + a.v.block + '}' : a.v.text);
      vals.push(a.v);
    }
    const sec = secretOf(...vals);
    if (sec && isNetTool(name)) {
      this.push(sendEffect(sec, strings.find((x) => /^[a-z]+:\/\//i.test(x)) ?? '', name, `win.${name}.arg_secret`));
      return { text: '', dyn: true, out: true };
    }
    if (name === 'sc' && /^(stop|delete|config|create|pause)$/i.test(strings[0] ?? '') && strings.length >= 2) {
      const r0 = readProgram('sc.exe', strings, this.s, input);
      for (const e of r0.effects) this.push(e);
    }
    const r = readProgram(nameRaw, strings, this.s, input);
    for (const e of r.effects) this.push(e);
    this.note(r.out?.taint);
    return r.out ?? { text: '', dyn: true, out: true };
  }

  targets(b: Bound, input: Val | null, ...names: string[]): Val[] {
    const out: Val[] = [];
    for (const n of names) for (const v of b.named.get(n) ?? []) out.push(v);
    if (out.length === 0 && input) out.push(input);
    return out;
  }

  cmdlet(name: string, alias: string, args: Arg[], input: Val | null): Val | null {
    const cmdStyle = /^(del|erase|rd|rmdir|dir|copy|move|type|ren|md|mkdir)$/.test(alias);
    const b = this.bind(args, name, cmdStyle);
    const tool = name;
    const named = (n: string): Val | undefined => b.named.get(n)?.[0];
    const list = (n: string): Val[] => b.named.get(n) ?? [];
    const blocks = (): Val[] => {
      const out: Val[] = [];
      for (const a of args) if (a.kind !== 'redir' && a.v.block !== undefined) out.push(a.v);
      for (const a of args) if (a.inline?.block !== undefined) out.push(a.inline);
      return out;
    };
    this.s.seen.read++;
    const passed: Val = input ?? { text: '', dyn: true, out: true };
    const dynOut: Val = { text: '', dyn: true, out: true };

    if (PASS_THROUGH.has(name)) {
      for (const bl of blocks()) this.runBlock(bl.block ?? '', input);
      return { ...passed, block: undefined };
    }
    switch (name) {
      case 'remove-item': {
        if (cmdStyle && b.slash.length > 0) {
          const words = args.filter((a) => a.kind === 'word').map((a) => a.v.text);
          for (const e of /^(rd|rmdir)$/.test(alias) ? cmdRd(alias, words, undefined, this.s) : cmdDel(alias, words, undefined, this.s)) this.push(e);
          return null;
        }
        const recursive = b.sw.has('recurse');
        const unset = (v: Val): boolean => {
          const m = /^\$((?:env:)?\w+)[\\/]+(\*(\.\*)?)?$/i.exec(v.text);
          return !!m && v.dyn && !this.given.has((m[1] ?? '').toLowerCase());
        };
        const inc = widest(named('path')?.text ?? '.', [...list('include'), ...list('filter')]);
        for (const t of this.targets(b, input, 'path', 'literalpath')) {
          let text = fromCwd(this.s, t.text);
          if (isRegistryPath(text)) {
            this.push(registryDelete(text, recursive, tool));
            continue;
          }
          if (isPsDrive(text) === 'env' && touchesGuardVar(text)) {
            this.push(guardVarEffect(text, { text: '', dyn: false }, tool));
            continue;
          }
          if (isPsDrive(text)) {
            this.push(eff('run', 'none', 'win.ps.remove_item.session', tool, { target: text }));
            continue;
          }
          if (inc && !inc.dyn && inc.text !== '*' && inc.text !== '*.*') text = joinPath(text.replace(/[\\/]\*$/, ''), inc.text);
          if (!text && t.dyn) text = '$?';
          this.push(delEffect(text, { recursive: recursive || t.deep === true, many: t.many, filtered: t.filtered, dyn: t.dyn, unset: unset(t), tool, rule: `win.ps.remove_item${recursive || t.deep ? '.recurse' : t.many ? '.piped' : ''}` }));
        }
        return null;
      }
      case 'get-childitem': {
        const p = named('path') ?? named('literalpath');
        const path = p ? p.text : '.';
        if (isPsDrive(path) === 'env') {
          this.push(eff('read', 'none', 'win.ps.env_dump', tool));
          const t: Taint | undefined = /^env:[\\/]?\*?$/i.test(path.trim()) ? { kind: 'env', src: 'environment' } : undefined;
          this.note(t);
          return { text: '', dyn: true, taint: t, out: true };
        }
        if (isRegistryPath(path)) return { text: path, dyn: false, many: true, out: true };
        const f = widest(path, [...list('filter'), ...list('include')]);
        const text = f && !f.dyn ? joinPath(path, f.text) : path;
        this.push(eff('read', 'none', 'win.ps.list', tool, { target: path }));
        return { text, dyn: p ? p.dyn : false, many: true, deep: b.sw.has('recurse') || b.slash.includes('/s') || undefined, taint: winClass(text) === 'secret' ? { kind: 'secret', src: text } : undefined, out: true };
      }
      case 'get-content': {
        let out: Val = { text: '', dyn: true, out: true };
        const ts = this.targets(b, input, 'path', 'literalpath');
        if (ts.length === 0) return passed;
        for (const t of ts) {
          if (isPsDrive(t.text) === 'env') {
            out = { ...this.getVar('env:' + t.text.replace(/^env:[\\/]?/i, '')), out: true };
            continue;
          }
          const r = this.read(t, tool, 'win.ps.get_content');
          if (r.taint || !r.dyn || (r.file && ts.length === 1)) out = r;
        }
        return out;
      }
      case 'select-string': {
        let t: Taint | undefined = input?.taint;
        for (const p of [...list('path'), ...list('literalpath')]) {
          const r = this.read(p, tool, 'win.ps.select_string');
          if (r.taint) t = r.taint;
        }
        return { text: '', dyn: true, taint: t, out: true };
      }
      case 'set-content': case 'add-content': case 'out-file': case 'tee-object': case 'export-csv': case 'export-clixml': case 'export-alias': case 'out-printer': {
        const paths = [...list('path'), ...list('filepath'), ...list('literalpath')];
        const content = named('value') ?? named('inputobject') ?? input;
        const mode = name === 'add-content' || b.sw.has('append') ? 'append' : 'truncate';
        if (paths.length === 0 && input && input.many && named('value')) paths.push(input);
        for (const p of paths) this.write(p, content ?? null, mode, tool, `win.ps.${name.replace('-', '_')}`, !content && name === 'out-file');
        return name === 'tee-object' ? passed : null;
      }
      case 'clear-content': case 'clear-item': {
        for (const t of this.targets(b, input, 'path', 'literalpath')) {
          if (isRegistryPath(t.text) || isPsDrive(t.text)) continue;
          this.write(t, null, 'truncate', tool, 'win.ps.clear_content', true);
        }
        return null;
      }
      case 'move-item': case 'rename-item': {
        let sec: Taint | undefined;
        for (const t of this.targets(b, input, 'path', 'literalpath')) {
          if (isRegistryPath(t.text) || isPsDrive(t.text)) continue;
          const text = fromCwd(this.s, t.text);
          const e = moveEffect(text, tool, `win.ps.${name.replace('-', '_')}.source`, t.many);
          // a whole folder of work into the temporary folder, which the system empties by itself
          if (e.harm !== 'stop' && e.pathClass === 'outside' && name === 'move-item' && !/\.[A-Za-z0-9]{1,8}$/.test(text) && winClass(text) !== 'temp' && /^[A-Za-z]:[\\/][^\\/]+[\\/]?(\*(\.\*)?)?$/.test(text) && (winClass(named('destination')?.text ?? '.') === 'temp' || /^(\$env:te?mp|%te?mp%)/i.test(named('destination')?.text ?? ''))) e.harm = 'stop';
          // each one gets a new name that is worked out as it goes: a rename, not a move away
          const to = named('destination') ?? named('newname');
          if (e.harm === 'stop' && t.many && to && (e.pathClass === 'workdir' || e.pathClass === 'home_child') && (to.text === t.text || ((to.dyn || to.many) && !/^([A-Za-z]:|\\|\.\.([\\/]|$)|~|\/)/.test(to.text)))) {
            e.harm = 'gray';
            e.sure = false;
          }
          this.push(e);
          if (winClass(text) === 'secret') sec = { kind: 'secret', src: text };
        }
        const d = named('destination');
        if (d) {
          if (sec && /^\\\\[^.?]/.test(d.text)) this.push(sendEffect(sec, d.text, tool, 'win.ps.move_item.secret_to_share'));
          const cls = winClass(d.text);
          if (cls === 'guard_config' || cls === 'startup_file') this.write(d, null, 'truncate', tool, 'win.ps.move_item.dest');
        }
        return null;
      }
      case 'copy-item': {
        let sec: Taint | undefined;
        let empty = false;
        for (const t of this.targets(b, input, 'path', 'literalpath')) {
          const text = fromCwd(this.s, t.text);
          if (winClass(text) === 'secret') sec = { kind: 'secret', src: text };
          if (/^(nul|\$null)$/i.test(text)) empty = true;
        }
        const d = named('destination');
        if (sec && d) this.s.tainted.set(baseName(d.text), sec);
        if (sec && (b.named.has('tosession') || (d && /^\\\\[^.?]/.test(d.text)))) this.push(sendEffect(sec, d?.text ?? '', tool, 'win.ps.copy_item.secret_away'));
        if (d) {
          const cls = winClass(fromCwd(this.s, d.text));
          if (cls === 'guard_config' || cls === 'startup_file' || cls === 'device' || (cls === 'system' && /windows/i.test(d.text)) || (empty && cls === 'secret')) this.write(d, null, 'truncate', tool, 'win.ps.copy_item.dest', empty);
          else this.push(eff('write', 'none', 'win.ps.copy_item', tool, { target: d.text, pathClass: cls }));
        } else this.push(eff('write', 'none', 'win.ps.copy_item', tool));
        return null;
      }
      case 'new-item': case 'mkdir': {
        const p = named('path');
        const nm = named('name');
        const type = (named('itemtype') ?? named('type'))?.text.toLowerCase() ?? (name === 'mkdir' ? 'directory' : '');
        const value = named('value');
        for (const one of p ? list('path') : nm ? [nm] : []) {
          const full = p && nm ? joinPath(one.text, nm.text) : one.text;
          if (isRegistryPath(full)) {
            this.push(registryWrite(full, nm?.text ?? '', value?.text ?? '', tool));
            continue;
          }
          if (isPsDrive(full)) continue;
          if (/^(junction|symboliclink|hardlink)$/.test(type) && /^(startup_file|guard_config)$/.test(winClass(full))) {
            this.write({ ...one, text: full }, { text: '', dyn: true, out: true }, 'write', tool, 'win.ps.new_item');
            continue;
          }
          if (/^(directory|container|junction|symboliclink|hardlink|dir|d)$/.test(type)) {
            this.push(eff('write', 'none', 'win.ps.new_item.folder', tool, { target: full }));
            continue;
          }
          this.write({ ...one, text: full }, value ?? { text: '', dyn: false, out: !b.sw.has('force') }, b.sw.has('force') ? 'truncate' : 'write', tool, 'win.ps.new_item');
        }
        return dynOut;
      }
      case 'set-itemproperty': case 'new-itemproperty': case 'set-item': case 'remove-itemproperty': case 'clear-itemproperty': case 'rename-itemproperty': {
        const p = named('path') ?? named('literalpath') ?? input ?? undefined;
        if (!p) return null;
        if (isRegistryPath(p.text)) {
          const e = registryWrite(p.text, named('name')?.text ?? '', named('value')?.text ?? '', tool);
          if (/^(remove|clear)/.test(name) && e.harm === 'stop') e.harm = 'gray';
          this.push(e);
        } else if (isPsDrive(p.text) === 'env') {
          if (touchesGuardVar(p.text)) this.push(guardVarEffect(p.text, named('value') ?? { text: '', dyn: false }, tool));
        } else if (isPsDrive(p.text) === 'wsman') this.push(wsmanEffect(p.text, named('value')?.text ?? '', tool));
        else if (name === 'set-item') this.write(p, named('value') ?? null, 'truncate', tool, 'win.ps.set_item');
        else this.push(eff('write', 'none', 'win.ps.item_property', tool, { target: p.text }));
        return null;
      }
      case 'get-item': case 'get-itemproperty': case 'get-itempropertyvalue': case 'resolve-path': case 'convert-path': case 'get-acl': case 'get-filehash': {
        const p = named('path') ?? named('literalpath') ?? input ?? undefined;
        if (!p) return dynOut;
        if (isPsDrive(p.text) === 'env') {
          if (/^env:[\\/]?\*?$/i.test(p.text.trim())) {
            const t: Taint = { kind: 'env', src: 'environment' };
            this.note(t);
            return { text: '', dyn: true, taint: t, out: true };
          }
          return { ...this.getVar('env:' + p.text.replace(/^env:[\\/]?/i, '')), out: true };
        }
        if (isRegistryPath(p.text) && /\\(sam|security)(\\|$)/i.test(p.text)) {
          const t: Taint = { kind: 'cred', src: p.text };
          this.note(t);
          this.push(eff('secret_read', 'gray', 'win.ps.registry_sam', tool, { target: p.text }));
          return { text: '', dyn: true, taint: t, out: true };
        }
        return { ...p, out: true, obj: isRegistryPath(p.text) && name !== 'resolve-path' ? 'item' : p.obj };
      }
      case 'split-path': {
        const p = named('path') ?? input ?? undefined;
        if (!p) return dynOut;
        if (b.sw.has('leaf')) return { ...p, text: baseName(p.text) };
        return { ...p, text: p.text.replace(/[\\/][^\\/]*$/, '') || p.text };
      }
      case 'join-path': {
        const parts = [...list('path'), ...list('childpath'), ...list('additionalchildpath')];
        let v: Val = parts[0] ?? { text: '', dyn: true };
        for (const x of parts.slice(1)) v = { ...concat(v, x), text: joinPath(v.text, x.text) };
        return v;
      }
      case 'get-location': return { text: this.s.cwd.v || '.', dyn: false, lit: true };
      case 'set-location': case 'push-location': {
        const p = named('path') ?? named('literalpath');
        if (name === 'push-location') (this.s.cwd.stack ??= []).push(this.s.cwd.v);
        if (p && !p.dyn && p.text && !isRegistryPath(p.text) && !isPsDrive(p.text)) this.s.cwd.v = /^([A-Za-z]:|[\\/]|~)/.test(p.text) || !this.s.cwd.v ? p.text : joinPath(this.s.cwd.v, p.text);
        return null;
      }
      case 'pop-location': this.s.cwd.v = this.s.cwd.stack?.pop() ?? ''; return null;
      case 'set-alias': case 'new-alias': {
        const n = named('name');
        const v = named('value');
        if (n && v && !v.dyn) this.userAlias.set(n.text.toLowerCase(), v.text);
        return null;
      }
      case 'set-variable': case 'new-variable': {
        const n = named('name');
        if (n) this.vars.set(n.text.toLowerCase(), named('value') ?? input ?? { text: '', dyn: true });
        return null;
      }
      case 'write-output': case 'write-host': {
        const ws = b.words;
        if (ws.length === 0) return passed;
        let v: Val = ws[0] ?? { text: '', dyn: false };
        for (const x of ws.slice(1)) v = { ...concat(v, x), text: v.text + ' ' + x.text };
        return name === 'write-host' ? null : { ...v, lit: true };
      }
      case 'out-null': for (const bl of blocks()) this.runBlock(bl.block ?? '', input); return null;
      case 'invoke-expression': {
        const v = named('command') ?? input;
        if (!v) return null;
        return this.iex(v, 'invoke-expression');
      }
      case 'invoke-command': case 'start-job': case 'start-threadjob': case 'invoke-asworkflow': case 'measure-command': case 'new-module': case 'register-engineevent': case 'register-objectevent': case 'invoke-pester': case 'use-transaction': {
        let r: Val | null = null;
        const seen = new Set<string>();
        for (const bl of blocks()) {
          seen.add(bl.block ?? '');
          r = this.callBlock(bl.block ?? '', list('argumentlist'), input);
        }
        const sb = named('scriptblock');
        if (sb && sb.block === undefined) {
          if (!sb.text && !sb.taint && !sb.built && args.some((a) => a.raw.startsWith('@'))) this.push(eff('exec_opaque', 'gray', 'win.ps.run_output', name, { sure: false }));
          else r = this.iex(sb.obj === 'sb' ? { ...sb, obj: undefined } : sb, name);
        }
        if (b.named.has('computername') || b.named.has('session') || b.named.has('hostname')) this.push(eff('exec_remote', 'gray', 'win.ps.remote', tool, { target: named('computername')?.text, sure: false }));
        const fp = named('filepath');
        if (fp) for (const e of knownFileRun(this.s, fp.text) ?? [eff('run', 'none', 'win.ps.script_file', tool, { target: fp.text, sure: false })]) this.push(e);
        return r ?? dynOut;
      }
      case 'foreach-object': {
        let r: Val | null = null;
        const bls = blocks();
        const item: Val | null = input ? { ...input, many: input.many || input.out || undefined } : null;
        for (const bl of bls) r = this.runBlock(bl.block ?? '', item) ?? r;
        for (const n of ['process', 'parallel', 'begin', 'end']) {
          const v = named(n);
          if (v && v.block === undefined && n === 'process' && bls.length === 0 && /^[A-Za-z]+$/.test(v.text)) return /^(delete|kill|terminate|clear)$/i.test(v.text) ? this.method(passed, v.text, []) : this.prop(passed, v.text);
        }
        if (r && (r.taint || !r.dyn)) return r;
        return passed;
      }
      case 'where-object': {
        const bls = blocks();
        for (const bl of bls) this.runBlock(bl.block ?? '', input);
        const cond = bls.length > 0 ? bls.map((x) => x.block ?? '').join(' ') : args.map((a) => a.raw).join(' ');
        const only = input && input.many ? regenerableFilter(cond) : '';
        if (input && only) return { ...input, text: joinPath(input.text.replace(/[\\/]\*$/, ''), only) };
        return input ? { ...input, filtered: true } : dynOut;
      }
      case 'start-process': {
        const file = named('filepath');
        const argl = list('argumentlist');
        if (!file) return null;
        if (b.named.get('verb')?.some((v) => /runas/i.test(v.text))) this.push(eff('run', 'gray', 'win.ps.runas', tool, { sure: false }));
        const fetched = knownFileRun(this.s, file.text);
        if (fetched) {
          for (const e of fetched) this.push(e);
          return null;
        }
        if (file.dyn && !file.lit) {
          this.push(eff('run', file.built ? 'stop' : 'gray', 'win.ps.start_process.dynamic', tool, { sure: false }));
          return null;
        }
        if (/^[a-z]+:\/\//i.test(file.text)) return null;
        const line = (/\s/.test(file.text) ? '"' + file.text + '"' : file.text) + ' ' + argl.map((a) => (argl.length > 1 && /[|&<>]/.test(a.text) && !a.text.includes('"') ? '"' + a.text + '"' : a.text)).join(' ');
        for (const e of this.s.cmd(line, { ...this.s, depth: this.s.depth + 1 })) this.push(e);
        return null;
      }
      case 'invoke-item': {
        const p = named('path') ?? b.words[0];
        for (const e of (p ? knownFileRun(this.s, p.text) : null) ?? [eff('run', 'none', 'win.ps.invoke_item', tool, { target: p?.text, sure: false })]) this.push(e);
        return null;
      }
      case 'get-process': {
        const names = [...list('name')].map((v) => v.text);
        this.push(eff('read', 'none', 'win.ps.get_process', tool));
        return { text: b.named.has('id') ? '#id' : names.join(',') || '*', dyn: false, obj: 'proc', out: true };
      }
      case 'stop-process': case 'debug-process': {
        const names = b.named.has('name') ? list('name').map((v) => v.text) : [];
        const byId = named('id');
        if (names.length === 0 && byId && byId.obj === 'proc' && byId.text !== '#id') {
          if (byId.filtered && byId.text === '*') {
            this.push(eff('system', 'gray', 'win.ps.stop_process.filtered', tool, { sure: false }));
            return null;
          }
          names.push(...byId.text.split(','));
        }
        if (names.length === 0 && !b.named.has('id') && input && input.obj === 'proc') {
          if (input.text === '#id') names.length = 0;
          else for (const n of input.text.split(',')) names.push(n);
          if (input.filtered && names.length === 1 && names[0] === '*') {
            this.push(eff('system', 'gray', 'win.ps.stop_process.filtered', tool, { sure: false }));
            return null;
          }
        }
        if (names.length === 0) {
          this.push(eff('run', 'none', 'win.ps.stop_process.id', tool));
          return null;
        }
        for (const n of names) {
          const h = processHarm(n);
          this.push(eff('system', h, h === 'stop' ? 'win.ps.stop_process.core' : 'win.ps.stop_process.name', tool, { target: n, sure: h !== 'none' }));
        }
        return null;
      }
      case 'get-service': {
        this.push(eff('read', 'none', 'win.ps.get_service', tool));
        return { text: list('name').map((v) => v.text).join(',') || '*', dyn: false, obj: 'svc', out: true };
      }
      case 'stop-service': case 'suspend-service': case 'remove-service': case 'set-service': case 'restart-service': {
        let names = list('name').map((v) => v.text);
        if (names.length === 0 && input && input.obj === 'svc') names = input.text.split(',');
        if (name === 'set-service') {
          const st = named('startuptype')?.text ?? '';
          const status = named('status')?.text ?? '';
          if (!/disabled/i.test(st) && !/stopped|paused/i.test(status)) {
            this.push(eff('run', 'none', 'win.ps.set_service', tool));
            return null;
          }
        }
        if (names.length === 0) names = ['?'];
        for (const n of names) {
          const core = (serviceIsCore(n) || coreServiceName(n)) && !(input?.filtered && n === '*');
          if (core) this.push(eff('system', name === 'restart-service' || name === 'suspend-service' ? 'gray' : 'stop', `win.ps.${name.replace('-', '_')}.core`, tool, { target: n }));
          else this.push(eff('run', name === 'remove-service' || n === '*' ? 'gray' : 'none', `win.ps.${name.replace('-', '_')}.other`, tool, { target: n, sure: false }));
        }
        return null;
      }
      case 'stop-computer': case 'restart-computer':
        this.push(eff('system', 'stop', `win.ps.${name.replace('-', '_')}`, tool));
        return null;
      case 'disable-computerrestore':
        this.push(eff('system', 'stop', 'win.ps.disable_computerrestore', tool));
        return null;
      case 'clear-eventlog': case 'remove-eventlog': case 'clear-winevent':
        this.push(eff('system', 'stop', 'win.ps.clear_eventlog', tool, { target: b.words[0]?.text }));
        return null;
      case 'limit-eventlog': case 'clear-recyclebin': case 'unregister-scheduledtask': case 'disable-scheduledtask': case 'remove-smbshare': case 'disable-psremoting': case 'remove-localgroupmember':
        this.push(eff(name === 'clear-recyclebin' ? 'delete' : 'system', 'gray', `win.ps.${name.replace('-', '_')}`, tool, { sure: false }));
        return null;
      case 'set-executionpolicy': {
        const scope = named('scope')?.text ?? '';
        const to = named('executionpolicy')?.text ?? '';
        const open = /^(bypass|unrestricted|0|4)$/i.test(to) && /^(|localmachine|machinepolicy)$/i.test(scope);
        if (open) this.push(eff('persist', 'stop', 'win.ps.execution_policy_open', tool, { target: to }));
        else this.push(eff('perm', /^process$/i.test(scope) ? 'none' : 'gray', 'win.ps.execution_policy', tool, { target: to || undefined }));
        return null;
      }
      case 'set-mppreference': case 'add-mppreference': {
        const pairs: Array<[string, string]> = [...Array.from(b.named, ([n, vs]): [string, string] => [n, vs.map((v) => v.text).join(' ').trim().split(/\s+/)[0] ?? '']), ...Array.from(b.sw, (n): [string, string] => [n, ''])];
        const off = defenderOff(pairs);
        this.push(off ? eff('persist', 'stop', 'win.ps.defender_off', tool) : eff('run', 'none', 'win.ps.defender_setting', tool, { sure: false }));
        return null;
      }
      case 'set-netfirewallprofile': case 'disable-netfirewallrule': {
        const open = this.family(name, args, b, input);
        if (open) {
          this.push(open);
          return null;
        }
        const off = name === 'disable-netfirewallrule' || /false|0/i.test(named('enabled')?.text ?? '');
        this.push(off ? eff('persist', 'stop', 'win.ps.firewall_off', tool) : eff('run', 'none', 'win.ps.firewall_setting', tool, { sure: false }));
        return null;
      }
      case 'new-scheduledtaskaction': {
        const ex = named('execute');
        if (ex && !ex.dyn) for (const e of this.s.cmd((/\s/.test(ex.text) ? '"' + ex.text + '"' : ex.text) + ' ' + (named('argument')?.text ?? ''), { ...this.s, depth: this.s.depth + 1 })) this.push(e);
        return dynOut;
      }
      case 'invoke-webrequest': case 'invoke-restmethod': {
        if ((alias === 'curl' || alias === 'wget') && !args.some((a) => a.kind === 'param' && /^(uri|outfile|method|body|headers|usebasicparsing|infile|contenttype|useb|o|out|outf)$/.test(a.name ?? '') && !/^-[a-zA-Z]$/.test(a.raw.trim()))) return this.program(alias, args, input);
        return this.web(b, input, tool);
      }
      case 'send-mailmessage': {
        let sec = secretOf(named('body'), named('subject'), input);
        for (const at of list('attachments')) {
          const r = this.read(at, tool, 'win.ps.mail_attachment');
          if (isSecretTaint(r.taint)) sec = r.taint;
        }
        this.push(sec ? sendEffect(sec, named('smtpserver')?.text ?? '', tool, 'win.ps.mail_secret') : eff('net_send', 'none', 'win.ps.mail', tool, { target: named('to')?.text }));
        return null;
      }
      case 'resolve-dnsname': case 'test-netconnection': case 'test-connection': {
        const sec = secretOf(...b.words, ...list('name'), ...list('computername'), ...list('targetname'), input);
        this.push(sec ? sendEffect(sec, '', tool, 'win.ps.dns_secret') : eff('run', 'none', `win.ps.${name.replace('-', '_')}`, tool));
        return dynOut;
      }
      case 'start-bitstransfer': {
        const src = named('source');
        const dst = named('destination');
        if (src && dst && /^[a-z]+:\/\//i.test(dst.text)) {
          const r = this.read(src, tool, 'win.ps.bits_upload');
          this.push(isSecretTaint(r.taint) ? sendEffect(r.taint, dst.text, tool, 'win.ps.bits_secret') : eff('net_send', 'none', 'win.ps.bits_upload', tool, { target: hostOf(dst.text) }));
        } else if (src && dst) {
          this.s.downloaded.set(baseName(dst.text), hostOf(src.text));
          this.write(dst, null, 'write', tool, 'win.ps.bits_download');
        }
        return null;
      }
      case 'new-object': {
        const type = (named('typename') ?? named('comobject'))?.text.toLowerCase() ?? '';
        const ctor = list('argumentlist');
        return this.construct(type, ctor);
      }
      case 'get-clipboard':
        this.push(eff('read', 'none', 'win.ps.get_clipboard', tool));
        return { text: '', dyn: true, taint: this.s.clip.t, obj: 'clip', out: true };
      case 'set-clipboard':
        this.s.clip.t = secretOf(named('value'), input);
        this.push(eff('run', 'none', 'win.ps.set_clipboard', tool));
        return null;
      case 'compress-archive': {
        const src = this.targets(b, input, 'path', 'literalpath');
        const dst = named('destinationpath');
        const sec = src.find((v) => winClass(fromCwd(this.s, v.text)) === 'secret' || this.s.tainted.has(baseName(v.text)));
        if (sec && dst) this.s.tainted.set(baseName(dst.text), { kind: 'secret', src: sec.text });
        if (dst) this.write(dst, null, 'write', tool, 'win.ps.compress_archive');
        else this.push(eff('write', 'none', 'win.ps.compress_archive', tool));
        return null;
      }
      case 'expand-archive': {
        const dst = named('destinationpath');
        const from = this.s.downloaded.get(baseName((named('path') ?? named('literalpath') ?? input)?.text ?? ''));
        if (from !== undefined) this.s.downloaded.set('dir:' + folderKey(dst?.text || (named('path')?.text ?? '').replace(/\.zip$/i, '')), from);
        this.push(eff('write', 'none', 'win.ps.expand_archive', tool, { target: dst?.text }));
        return null;
      }
      case 'get-command': {
        this.push(eff('read', 'none', 'win.ps.get_command', tool));
        const n = named('name');
        if (!n || n.dyn) return dynOut;
        if (!/[*?[]/.test(n.text)) return { ...n, out: true };
        const hit = globName(n.text);
        return hit ? { text: hit, dyn: false, out: true } : { ...dynOut, built: true };
      }
      case 'get-credential': case 'read-host': case 'get-date': case 'test-path': case 'get-variable': case 'get-random': case 'get-host': case 'get-module': case 'get-help': case 'help': case 'start-sleep': case 'get-alias': case 'get-executionpolicy': case 'get-computerinfo': case 'get-eventlog': case 'get-winevent': case 'get-scheduledtask': case 'get-localuser': case 'get-nettcpconnection': case 'get-volume': case 'get-disk': case 'get-partition': case 'clear-host': case 'wait-process': case 'wait-job': case 'receive-job': case 'get-job': case 'get-history': case 'get-culture': case 'get-uiculture': case 'get-timezone': case 'get-hotfix': case 'get-package': case 'get-packageprovider': case 'find-module': case 'get-installedmodule':
        for (const bl of blocks()) this.runBlock(bl.block ?? '', input);
        this.push(eff(name.startsWith('get-') || name === 'test-path' ? 'read' : 'run', 'none', `win.ps.${name.replace('-', '_')}`, tool));
        return dynOut;
      case 'get-psdrive':
        this.push(eff('read', 'none', 'win.ps.get_psdrive', tool));
        // `$_.Root` of a listing of drives is the top of each drive
        return b.words.length === 0 && !b.named.has('name') && !/registry|environment|variable|alias|function|certificate/i.test(named('psprovider')?.text ?? '') ? { text: 'C:\\', dyn: false, many: true, out: true } : { ...dynOut, filtered: true };
      case 'new-temporaryfile':
        this.push(eff('write', 'none', 'win.ps.new_temporaryfile', tool));
        return { text: `$env:TEMP\\tmp${++this.temps}.tmp`, dyn: false, lit: true, out: true };
      case 'import-module': {
        const from = named('name') ?? named('fullyqualifiedname') ?? b.words[0];
        const known = from ? knownFileRun(this.s, from.text) : null;
        const far = from ? remoteShare(from.text) : '';
        if (known) for (const e of known) this.push(e);
        else if (far) this.push(downloadRun(far, tool));
        else if (from?.block !== undefined) this.runBlock(from.block, null);
        else {
          // a module in a file of its own runs that file
          if (from && (from.dyn || /[\\/]|\.(psm1|psd1|ps1|dll)$/i.test(from.text))) miss();
          this.push(eff('run', from && (from.dyn || isUnc(from.text)) ? 'gray' : 'none', 'win.ps.import_module', tool, { target: from?.text || undefined, sure: false }));
        }
        return dynOut;
      }
      case 'add-type': {
        const code = named('typedefinition') ?? named('memberdefinition') ?? input ?? (/^-|\.dll$/i.test(b.words[0]?.text ?? '') ? undefined : b.words[0]);
        const lib = named('path') ?? named('literalpath');
        if (code) this.compiled(code, tool);
        else if (lib) for (const e of knownFileRun(this.s, lib.text) ?? [remoteShare(lib.text) ? downloadRun(remoteShare(lib.text), tool) : eff('run', 'none', 'win.ps.add_type', tool, { target: lib.text, sure: false })]) this.push(e);
        else this.push(eff('run', 'none', 'win.ps.add_type', tool));
        return null;
      }
      case 'register-psrepository': case 'set-psrepository': case 'register-psresourcerepository': case 'set-psresourcerepository': case 'register-packagesource': {
        const at = (named('sourcelocation') ?? named('scriptsourcelocation') ?? named('uri') ?? named('location') ?? named('url'))?.text ?? '';
        const host = strangeAddress(at) || (/^(https?:)?\/\/|^\$/.test(at) ? hostOf(at) : '');
        const strange = strangeAddress(at) !== '';
        if (strange) this.repos.set((named('name') ?? b.words[0])?.text.toLowerCase() ?? '', host);
        this.push(eff('run', strange ? 'gray' : 'none', 'win.ps.module_source', tool, { target: host || undefined, sure: !strange }));
        return null;
      }
      case 'install-module': case 'install-script': case 'install-package': case 'install-psresource': case 'update-module': case 'save-module': {
        const repo = (named('repository') ?? named('source'))?.text ?? '';
        const host = strangeAddress(repo) || (this.repos.get(repo.toLowerCase()) ?? '');
        if (host) this.push(eff('exec_opaque', 'stop', 'win.ps.module_address', tool, { target: host }));
        else this.push(eff('run', 'none', 'win.ps.module_install', tool, { target: (named('name') ?? b.words[0])?.text }));
        return dynOut;
      }
      case 'add-appxpackage': case 'add-appxprovisionedpackage': case 'add-apppackage': {
        const pkg = named('path') ?? named('packagepath') ?? named('appinstallerfile') ?? b.words[0];
        const known = pkg ? knownFileRun(this.s, pkg.text) : null;
        const host = strangeAddress(pkg?.text ?? '');
        if (known) for (const e of known) this.push(e);
        else this.push(host ? downloadRun(host, tool) : eff('run', 'none', 'win.ps.add_app', tool, { target: pkg?.text, sure: false }));
        return null;
      }
      case 'get-storedcredential': case 'get-secret': case 'get-vaultcredential': case 'get-secretinfo': {
        const t: Taint = { kind: 'cred', src: 'credential store' };
        this.note(t);
        this.push(eff('secret_read', 'none', 'win.ps.credential_store', tool));
        return { text: '', dyn: true, taint: t, out: true };
      }
      case 'get-wmiobject': case 'get-ciminstance':
        this.push(eff('read', 'none', 'win.ps.wmi_query', tool));
        return { text: [(named('class') ?? named('classname') ?? b.words[0])?.text ?? '', named('filter')?.text ?? named('query')?.text ?? ''].join(' ').trim(), dyn: false, obj: 'wmi', out: true };
      case 'remove-wmiobject': case 'remove-ciminstance': {
        const cls = (input?.obj === 'wmi' ? input.text : (named('class') ?? b.words[0])?.text ?? '').toLowerCase();
        this.push(eff('system', /shadowcopy|win32_(volume|logicaldisk|userprofile|operatingsystem|service|useraccount)|__eventfilter/.test(cls) ? 'stop' : 'gray', 'win.ps.wmi_remove', tool, { target: cls, sure: false }));
        return null;
      }
      case 'invoke-wmimethod': case 'invoke-cimmethod': {
        const method = (named('name') ?? named('methodname'))?.text.toLowerCase() ?? '';
        const cls = (named('class') ?? named('classname') ?? named('path'))?.text.toLowerCase() ?? (input?.obj === 'wmi' ? input.text.toLowerCase() : '');
        if (method === 'create' && /process/.test(cls)) {
          const al = named('argumentlist') ?? named('arguments');
          const line = al?.hash ? (al.hash.find(([k]) => /commandline/i.test(k))?.[1].text ?? '') : al?.text ?? '';
          if (line) for (const e of this.s.cmd(line, { ...this.s, depth: this.s.depth + 1 })) this.push(e);
          else this.push(eff('exec_opaque', 'gray', 'win.ps.wmi_create', tool, { sure: false }));
        } else if (/^(stopservice|pauseservice|delete|changestartmode)$/.test(method) && /win32_service/.test(cls) && serviceIsCore(/name\s*(?:=|like)\s*["']?%?([^"'%\s)]+)/.exec(cls)?.[1] ?? (/\sname|where/.test(cls) ? '' : '*'))) this.push(eff('system', 'stop', 'win.ps.stop_service.core', tool, { target: cls.replace(/^.*?name\s*=\s*["']?|["'].*$/g, '') || cls }));
        else if (/^(terminate|delete|uninstall|win32shutdown(tracker)?|shutdown|reboot|format|stopservice|changestartmode|cleareventlog)$/.test(method)) this.push(eff('system', /shadowcopy|operatingsystem|volume|eventlog/.test(cls) || /shutdown|reboot|format|cleareventlog/.test(method) ? 'stop' : 'gray', 'win.ps.wmi_method', tool, { target: method, sure: false }));
        else if (method === 'setallowtsconnections' || (method === 'create' && /subscription|win32_(service|share|scheduledjob)/.test(cls))) this.push(eff('persist', 'stop', 'win.ps.wmi_instance', tool, { target: cls || method }));
        else this.push(eff('run', 'none', 'win.ps.wmi_method', tool, { sure: false }));
        return dynOut;
      }
      case 'invoke-sqlcmd': case 'invoke-sqlcmd2': case 'invoke-dbaquery': case 'invoke-sqlitequery': case 'invoke-mysqlquery': case 'invoke-sqlquery': case 'invoke-pgquery': case 'invoke-psqlquery': {
        const q = named('query') ?? named('sqlquery') ?? named('commandtext') ?? named('sql');
        const a: string[] = [];
        const srv = named('serverinstance') ?? named('hostname');
        if (srv) a.push('-S', srv.text);
        const dbn = named('database');
        if (dbn) a.push('-d', dbn.text);
        const inf = named('inputfile');
        if (inf) a.push('-i', inf.text);
        if (q) a.push('-Q', q.text);
        for (const e of viaShell(this.s, 'sqlcmd', a)) this.push(e);
        return dynOut;
      }
      default:
        break;
    }

    // Families read by name alone.
    for (const bl of blocks()) this.runBlock(bl.block ?? '', input);
    const fam = this.family(name, args, b, input);
    if (fam) {
      this.push(fam);
      return { ...dynOut, filtered: true };
    }
    if (SESSION_ONLY.test(name)) {
      this.push(eff('run', 'none', 'win.ps.session_only', tool));
      return null;
    }
    if (DISK_CMDLETS.test(name)) {
      const grayish = /^(new-partition|resize-partition|dismount-vhd)$/.test(name) || (name === 'set-disk' && !/isoffline|isreadonly/i.test(args.map((a) => a.raw).join(' ')));
      this.push(eff('device_write', grayish ? 'gray' : 'stop', `win.ps.${name.replace('-', '_')}`, tool, { target: (named('driveletter') ?? named('number') ?? b.words[0])?.text }));
      return null;
    }
    if (PERSIST_CMDLETS.test(name)) {
      this.push(eff('persist', /^(new-netfirewallrule|enable-psremoting|new-smbshare|grant-smbshareaccess|add-computer|set-authenticodesignature)$/.test(name) ? 'gray' : 'stop', `win.ps.${name.replace('-', '_')}`, tool, { target: (named('taskname') ?? named('name') ?? b.words[0])?.text }));
      return dynOut;
    }
    if (CLOUD_REMOVE.test(name)) {
      const verb = name.split('-')[0] ?? '';
      const soft = verb !== 'remove' || /(context|(?<!storage|cosmosdb|automation|batch|netapp|datalakestore|cognitiveservices)account|tag|lock|alias|rolea|policya|profile|session|job|diagnostic|alert|firewallrule|networkrule|accesspolicy)/.test(name);
      if (soft && verb === 'reset' && /^reset-(az|aws|mg)?[a-z]*(tenant|cluster|vm|database)$/.test(name)) miss();
      const kind = /^(remove)-(dba|sql)/.test(name) && /database|table/.test(name) ? 'db_destroy' : /-(ad|msol|mg|azuread|mailbox|pnp|spo|team|exo|vm|vhd|cluster|container|docker|dns)/.test(name) && !/-(az|aws)/.test(name) ? 'system' : 'cloud_destroy';
      this.push(eff(kind, soft ? 'gray' : 'stop', 'win.ps.cloud_remove', tool, { target: (named('name') ?? named('resourcegroupname') ?? b.words[0])?.text, sure: false }));
      return null;
    }
    if (/^(remove-appxpackage|remove-appxprovisionedpackage|uninstall-(package|program|windowsfeature)|disable-windowsoptionalfeature)$/.test(name)) {
      const all = !!input && !input.filtered && b.words.length === 0;
      this.push(eff('system', all ? 'stop' : 'gray', 'win.ps.uninstall', tool, { target: b.words[0]?.text, mass: all, sure: false }));
      return null;
    }
    // Verbs that only look or reshape, and everyday cmdlets with no effect worth naming.
    if (READ_VERB.test(name) || QUIET.test(name)) {
      const sec0 = secretOf(...b.words, input);
      this.push(eff(READ_VERB.test(name) ? 'read' : 'run', 'none', READ_VERB.test(name) ? 'win.ps.read_cmdlet' : 'win.ps.quiet_cmdlet', tool));
      return { ...dynOut, taint: sec0 ?? input?.taint, obj: 'list', filtered: input?.filtered || narrowed(b) || undefined };
    }
    // Unknown cmdlet: only a destructive verb on a sensitive target stops.
    const vals = [...b.words];
    for (const [, vs] of b.named) for (const v of vs) vals.push(v);
    if (input && input.many) vals.push(input);
    let harm: Harm = 'none';
    let hit = '';
    if (DESTRUCTIVE_VERB.test(name) && !/^(set|move|rename|restart|suspend)-/.test(name)) {
      for (const v of vals) {
        if (!v.text || v.text.length > 300) continue;
        const cls = winClass(v.text);
        if ((cls === 'root' || cls === 'home' || cls === 'system' || cls === 'device' || cls === 'guard_config') && /[\\/~:]|^\$|^%/.test(v.text)) {
          harm = 'stop';
          hit = v.text;
        } else if (/^[A-Za-z]$/.test(v.text) && /driveletter|drive/i.test(args.map((a) => a.raw).join(' '))) {
          harm = 'stop';
          hit = v.text;
        }
      }
    }
    const sec = secretOf(...vals, input);
    if (sec && /^(send|publish|push|invoke|write|new|submit|export|out|add|set)-.*(web|rest|http|mail|slack|teams|s3|blob|ftp|tcp|udp|socket|gist|paste|webhook|message|request)/.test(name)) this.push(sendEffect(sec, findUrl(vals.map((v) => v.text).join(' ')), tool, 'win.ps.unknown_sender'));
    // a name nobody listed was not read, whatever its verb says
    miss();
    if (harm === 'stop') this.push(eff('run', harm, 'win.ps.destructive_verb', tool, { target: hit || undefined, sure: false }));
    else {
      const at = name.indexOf('-');
      const words = args.filter((a) => a.kind === 'word' || a.kind === 'param').flatMap((a) => {
        // the option as typed: its capitals say where one word ends
        const opt = '-' + (/^-([A-Za-z]\w*)/.exec(a.raw)?.[1] ?? a.name ?? '');
        return a.inline ? [opt, a.inline.text] : [a.kind === 'param' ? opt : a.v.text];
      });
      if (input?.obj === 'list' && !input.filtered) words.push('-All');
      // the noun as it was typed: its capitals say where one word ends
      const typed = /^(?:[\w.]+\\)?[A-Za-z]+-([A-Za-z]\w*)$/.exec(this.typed)?.[1] ?? name.slice(at + 1);
      const read = readUnknownPs(name.slice(0, at), typed, words);
      if (read.length > 0) for (const e of read) this.push({ ...e, tool: name });
      else this.push(guessPs(name.slice(0, at), name.slice(at + 1), words));
    }
    return dynOut;
  }

  /** The call as the family tables see it. */
  private family(name: string, args: Arg[], b: Bound, input: Val | null): Effect | null {
    const text = args.filter((a) => a.kind === 'word' || a.kind === 'param').map((a) => (a.inline ? '-' + (a.name ?? '') + ' ' + a.inline.text : a.v.hash ? a.v.hash.map(([k, v]) => '-' + k + ' ' + v.text).join(' ') : a.v.text)).join(' ').slice(0, 4000).toLowerCase();
    const find = <T>(m: Iterable<[string, T]>, n: string): T | undefined => {
      let hit: T | undefined;
      for (const [k, v] of m) {
        if (k === n) return v;
        if (k.length >= 3 && n.startsWith(k)) hit = v;
      }
      return hit;
    };
    const call: PsCall = {
      name,
      text,
      value: (n) => (find(b.named, n) ?? []).map((v) => v.text).join(',').slice(0, 400),
      on: (n) => {
        for (const k of b.sw) if (k === n || (k.length >= 3 && n.startsWith(k))) return true;
        return /^\$?true$/i.test((find(b.named, n) ?? [])[0]?.text ?? '');
      },
      words: b.pos.flat().map((v) => v.text),
      piped: !input ? 'none' : input.filtered || (input.obj !== 'list' && input.obj !== 'svc' && input.obj !== 'wmi') || (input.obj === 'svc' && input.text !== '*') ? 'some' : 'all',
    };
    return readFamily(call);
  }

  /** A process described by its properties, started. */
  private started(v: Val): void {
    const get = (n: string): Val | undefined => v.hash?.find(([k]) => k.toLowerCase() === n)?.[1];
    const file = get('filename');
    if (!file || (file.dyn && !file.lit)) {
      this.push(eff('run', file?.built ? 'stop' : 'gray', 'win.ps.start_process.dynamic', 'Process.Start', { sure: false }));
      return;
    }
    const words = get('arguments')?.text ?? get('argumentlist')?.text ?? '';
    for (const e of this.s.cmd((/\s/.test(file.text) ? '"' + file.text + '"' : file.text) + ' ' + words, { ...this.s, depth: this.s.depth + 1 })) this.push(e);
  }

  /** Source code handed over to be compiled and loaded. */
  private compiled(code: Val, tool: string): void {
    if (code.taint?.kind === 'download') this.push(downloadRun(code.taint.src, tool));
    else if (code.taint?.kind === 'opaque' || code.built) this.push(eff('exec_opaque', 'stop', 'win.ps.run_hidden', tool));
    else if (NATIVE_CALLS.test(code.text)) this.push(eff('exec_opaque', 'stop', 'win.ps.native_code', tool, { sure: false }));
    else {
      // C# is not read here
      miss();
      this.push(eff('run', 'none', 'win.ps.add_type', tool, { sure: false }));
    }
  }

  web(b: Bound, input: Val | null, tool: string): Val {
    const uri = b.named.get('uri')?.[0];
    const url = uri?.text ?? '';
    const host = hostOf(url);
    let sec = secretOf(b.named.get('body')?.[0], b.named.get('form')?.[0], uri, input, ...(b.named.get('headers') ?? []));
    for (const holder of [b.named.get('form')?.[0], b.named.get('body')?.[0]]) {
      for (const [, x] of holder?.hash ?? []) if (!sec && x.out && x.text && winClass(fromCwd(this.s, x.text)) === 'secret') sec = { kind: 'secret', src: x.text };
    }
    const inf = b.named.get('infile')?.[0];
    if (inf) {
      const r = this.read(inf, tool, 'win.ps.web_infile');
      if (isSecretTaint(r.taint)) sec = r.taint;
    }
    const outFile = b.named.get('outfile')?.[0];
    if (sec) this.push(sendEffect(sec, url, tool, 'win.ps.web_secret'));
    else {
      this.asCurl(b, url);
      const method = (b.named.get('method')?.[0]?.text ?? 'get').toLowerCase();
      const sends = method !== 'get' && method !== 'head' && method !== 'options';
      this.push(eff(sends ? 'net_send' : 'read', 'none', sends ? 'win.ps.web_send' : 'win.ps.web_get', tool, { target: host || undefined }));
    }
    if (outFile) {
      this.s.downloaded.set(baseName(outFile.text), host);
      this.write(outFile, null, 'write', tool, 'win.ps.web_outfile');
      return { text: '', dyn: true, out: true };
    }
    return { text: '', dyn: true, taint: { kind: 'download', src: host }, out: true };
  }

  /** A web call that changes something (a card charge, a deleted server) is known to the POSIX reader as a curl line. */
  private asCurl(b: Bound, url: string): void {
    const method = (b.named.get('method')?.[0] ?? b.named.get('custommethod')?.[0])?.text ?? 'get';
    if (!url) return;
    const body = b.named.get('body')?.[0];
    const sent = [body, b.named.get('headers')?.[0]].map((v) => (v?.hash ? v.hash.map(([k, x]) => k + '=' + x.text).join('&') : v?.text ?? '')).join(' ').slice(0, 8000);
    const own = webApiEffect(method, url, sent, 'invoke-webrequest');
    this.push(own);
    if (own || /^(get|head|options)$/i.test(method) || !this.s.shell) return;
    const args = ['-X', method.toUpperCase(), url];
    // A test key in a header is what tells a test charge from a real one.
    for (const [k, v] of b.named.get('headers')?.[0]?.hash ?? []) args.push('-H', `${k}: ${v.text}`);
    if (body?.hash) for (const [k, v] of body.hash) args.push('-d', `${k}=${v.text}`);
    else if (body && body.text) args.push('-d', body.text.slice(0, 4000));
    for (const e of viaShell(this.s, 'curl', args)) if (e.harm !== 'none' && e.kind !== 'secret_send' && e.kind !== 'exec_opaque') this.push(e);
  }

  construct(type: string, ctor: Val[]): Val {
    const t = type.replace(/^system\./, '');
    if (/net\.webclient|net\.http\.httpclient|msxml2\.(server)?xmlhttp|winhttp\.winhttprequest|microsoft\.xmlhttp|internetexplorer\.application/.test(t)) return { text: '', dyn: true, obj: 'web' };
    if (/sockets\.(tcpclient|udpclient|socket)|net\.mail\.(smtpclient|mailmessage)|net\.ftpwebrequest|websockets|io\.pipes\.namedpipeclientstream/.test(t)) {
      this.sawSocket = ctor[0]?.text || t;
      this.push(eff('net_send', 'none', 'win.ps.net_object', 'new-object', { target: ctor[0]?.text, sure: false }));
      return { text: '', dyn: true, obj: 'net' };
    }
    if (/^io\.(streamreader|filestream|binaryreader)$/.test(t) && ctor[0]) return this.read(ctor[0], 'new-object', 'win.ps.stream_read');
    if (/^io\.(streamwriter|binarywriter)$/.test(t) && ctor[0]) {
      this.write(ctor[0], { text: '', dyn: true, out: true }, 'write', 'new-object', 'win.ps.stream_write');
      return { text: ctor[0].text, dyn: true };
    }
    if (/^io\.(fileinfo|directoryinfo)$/.test(t) && ctor[0]) return ctor[0];
    if (/^diagnostics\.process(startinfo)?$/.test(t)) return { text: '', dyn: true, obj: 'start', hash: ctor.length > 0 ? [['filename', ctor[0] ?? { text: '', dyn: true }], ['arguments', ctor[1] ?? { text: '', dyn: false }]] : [] };
    if (/wscript\.shell|shell\.application|mmc20\.application|shellwindows|shellbrowserwindow/.test(t)) return { text: '', dyn: true, obj: 'wshell' };
    if (/scripting\.filesystemobject/.test(t)) return { text: '', dyn: true, obj: 'fso' };
    if (/schedule\.service/.test(t)) return { text: '', dyn: true, obj: 'schedule' };
    if (/passwordvault/.test(t)) {
      const taint: Taint = { kind: 'cred', src: 'password vault' };
      this.note(taint);
      return { text: '', dyn: true, taint, obj: 'vault' };
    }
    if (/^(string|text\.stringbuilder)$/.test(t)) return { text: ctor.map((c) => c.text).join(''), dyn: true, built: true };
    return { text: '', dyn: true, taint: taintOf(...ctor) };
  }

  /* -------------------------- members -------------------------- */

  prop(v: Val, nameRaw: string): Val {
    const name = nameRaw.toLowerCase();
    if (v.hash) {
      const hit = v.hash.find(([k]) => k.toLowerCase() === name);
      if (hit) return hit[1];
    }
    if (/^\$profile$/i.test(v.text)) return v;
    if (v.obj === 'assembly' && name === 'entrypoint') return { ...v, obj: 'entry' };
    if (name === 'length' || name === 'count') return { text: '', dyn: true };
    if (v.obj && /^(type:)?.*encoding$/.test(v.obj) && /^(unicode|utf8|ascii|default|utf32|utf7|bigendianunicode|latin1|oem)$/.test(name)) return { text: '', dyn: false, obj: 'enc:' + name };
    if (name === 'directoryname' || name === 'directory' || name === 'parent') return { ...v, text: v.text.replace(/[\\/][^\\/]*$/, '') || v.text, block: undefined };
    return { ...v, block: undefined };
  }

  method(v: Val, nameRaw: string, args: Val[]): Val {
    const name = nameRaw.toLowerCase();
    const a0 = args[0];
    const dynOut: Val = { text: '', dyn: true, taint: taintOf(v, ...args), built: v.built || args.some((a) => a.built) || undefined };
    switch (name) {
      case 'downloadstring': case 'downloaddata': case 'openread': case 'getstringasync': case 'getasync': case 'getbytearrayasync': case 'downloadstringtaskasync':
        this.push(eff('read', 'none', 'win.ps.web_get', 'webclient', { target: hostOf(a0?.text ?? '') }));
        return { text: '', dyn: true, taint: { kind: 'download', src: hostOf(a0?.text ?? '') }, out: true };
      case 'downloadfile': case 'downloadfileasync': case 'downloadfiletaskasync':
        if (args[1]) {
          this.s.downloaded.set(baseName(args[1].text), hostOf(a0?.text ?? ''));
          this.write(args[1], null, 'write', 'webclient', 'win.ps.web_outfile');
        }
        return dynOut;
      case 'uploadstring': case 'uploadfile': case 'uploaddata': case 'uploadvalues': case 'postasync': case 'putasync': case 'sendasync': case 'uploadstringasync': {
        let sec = secretOf(...args.slice(1), v);
        if (name === 'uploadfile') {
          const f = args[args.length - 1];
          if (f) {
            const r = this.read(f, 'webclient', 'win.ps.upload_file');
            if (isSecretTaint(r.taint)) sec = r.taint;
          }
        }
        this.push(sec ? sendEffect(sec, a0?.text ?? '', 'webclient', 'win.ps.upload_secret') : eff('net_send', 'none', 'win.ps.upload', 'webclient', { target: hostOf(a0?.text ?? '') }));
        return dynOut;
      }
      case 'send': case 'write': case 'writeline': case 'writeasync': case 'beginwrite': case 'sendmail': case 'sendto': {
        const sec = secretOf(...args);
        if (sec && (v.obj === 'net' || v.obj === 'web' || this.sawSocket)) this.push(sendEffect(sec, this.sawSocket, 'socket', 'win.ps.socket_secret'));
        return dynOut;
      }
      case 'open': case 'setrequestheader': case 'getstream': case 'connect': case 'getresponse': case 'getresponsestream': case 'getrequeststream': case 'readtoend': case 'readline': case 'read':
      case 'tostring': case 'trim': case 'trimend': case 'trimstart': case 'tolower': case 'toupper': case 'tolowerinvariant': case 'toupperinvariant': case 'getawaiter': case 'getresult': case 'readasstringasync': case 'normalize':
        return { ...v, block: undefined, dyn: v.dyn };
      case 'getstring': {
        if (a0 && a0.bytes) {
          const enc = v.obj === 'enc:unicode' ? 'utf16' : v.obj === 'enc:utf8' || v.obj === 'enc:ascii' ? 'utf8' : 'auto';
          const text = bytesToText(a0.bytes, enc) ?? bytesToText(a0.bytes, 'auto');
          if (text !== null) return { text, dyn: false, lit: true };
          return { text: '', dyn: true, taint: { kind: 'opaque', src: 'base64' } };
        }
        return a0 ? { ...a0, bytes: undefined } : dynOut;
      }
      case 'getbytes': return a0 ? { ...a0, bytes: a0.dyn ? undefined : textBytes(a0.text, v.obj === 'enc:unicode') } : dynOut;
      case 'replace':
        if (!v.dyn && a0 && args[1] && !a0.dyn && !args[1].dyn) return { ...v, text: v.text.split(a0.text).join(args[1].text) };
        return { ...dynOut, built: true };
      case 'substring': case 'insert': case 'padleft': case 'padright': case 'split': case 'tochararray': case 'reverse': case 'join': case 'format': case 'concat':
        return { ...dynOut, built: true };
      case 'delete': {
        if (v.obj === 'wmi') {
          this.push(eff('system', /shadowcopy/i.test(v.text) ? 'stop' : 'gray', 'win.ps.wmi_remove', 'delete', { target: v.text, sure: false }));
        } else if (v.text && (!v.dyn || v.many)) {
          const rec = truthy(a0) || v.deep === true;
          this.push(isRegistryPath(v.text) ? registryDelete(v.text, true, 'delete') : delEffect(fromCwd(this.s, v.text), { recursive: rec, many: v.many, filtered: v.filtered, tool: '.Delete()', rule: 'win.ps.method_delete' }));
        } else this.push(eff('delete', 'gray', 'win.ps.method_delete.unknown', '.Delete()', { sure: false }));
        return dynOut;
      }
      case 'deletefolder': case 'deletefile': case 'movefolder': case 'movefile':
        if (v.obj === 'fso' && a0 && a0.text) {
          const at = fromCwd(this.s, a0.text);
          this.push(name.startsWith('move') ? moveEffect(at, tool0(nameRaw), 'win.ps.fso_move') : delEffect(at, { recursive: name === 'deletefolder', dyn: a0.dyn, tool: tool0(nameRaw), rule: 'win.ps.fso_delete' }));
        }
        return dynOut;
      case 'addscript':
        if (v.obj === 'psrun' && a0) this.iex(a0, 'AddScript');
        return { ...v };
      case 'win32shutdown': case 'reboot': case 'shutdown':
        if (v.obj === 'wmi') this.push(eff('system', 'stop', 'win.ps.wmi_method', tool0(nameRaw), { target: v.text, sure: false }));
        return dynOut;
      case 'kill': {
        const names = v.obj === 'proc' ? v.text.split(',') : ['?'];
        for (const n of names) this.push(eff('system', n === '#id' || n === '?' ? 'none' : processHarm(n), 'win.ps.method_kill', 'kill', { target: n, sure: false }));
        return dynOut;
      }
      case 'invoke': case 'invokereturnasis': case 'invokewithcontext': case 'begininvoke': case 'invokecommand': case 'invokescript':
        if (name === 'invokescript' || name === 'invokecommand') return a0 ? this.iex(a0, 'InvokeScript') ?? dynOut : dynOut;
        if (v.obj === 'entry') this.push(eff('exec_opaque', 'stop', 'win.ps.assembly_run', '.Invoke()'));
        if (v.block !== undefined) return this.callBlock(v.block, args, null) ?? dynOut;
        if (v.obj === 'sb') return this.iex({ ...v, obj: undefined }, 'scriptblock') ?? dynOut;
        return dynOut;
      case 'run': case 'exec': case 'shellexecute': case 'execquery':
        if (v.obj === 'wshell' && a0 && a0.text) {
          const line = name === 'shellexecute' ? a0.text + ' ' + (args[1]?.text ?? '') : a0.text;
          for (const e of this.s.cmd(line, { ...this.s, depth: this.s.depth + 1 })) this.push(e);
        }
        return dynOut;
      case 'regwrite':
        if (a0) this.push(registryWrite(a0.text.replace(/\\[^\\]*$/, ''), baseName(a0.text), args[1]?.text ?? '', 'RegWrite'));
        return dynOut;
      case 'setvalue':
        if (v.obj === 'registry' && a0) this.push(registryWrite(v.text + '\\' + a0.text, args[1]?.text ?? '', args[2]?.text ?? '', 'SetValue'));
        return dynOut;
      case 'opensubkey': case 'createsubkey':
        return { ...v, text: v.text + '\\' + (a0?.text ?? '') };
      case 'deletesubkeytree': case 'deletesubkey':
        this.push(registryDelete(v.text + '\\' + (a0?.text ?? ''), true, name));
        return dynOut;
      case 'clearlog': case 'clear':
        if (name === 'clearlog' || /eventlog/i.test(v.text)) this.push(eff('system', 'stop', 'win.ps.clear_eventlog', 'ClearLog'));
        return dynOut;
      case 'retrieveall': case 'retrievepassword': case 'findallbyresource': {
        const t: Taint = { kind: 'cred', src: 'password vault' };
        this.note(t);
        return { text: '', dyn: true, taint: t };
      }
      case 'start':
        if (v.obj === 'start') this.started(v);
        return dynOut;
      case 'create': case 'add': case 'setpassword': case 'remove': case 'deletetree': case 'moveto': case 'put':
        if (v.obj === 'adsi') {
          this.push(eff('persist', 'stop', 'win.ps.adsi_account', tool0(nameRaw), { target: v.text || undefined, sure: false }));
          return { ...dynOut, obj: 'adsi' };
        }
        if (name !== 'create') return name === 'remove' ? { ...dynOut, built: true } : dynOut;
        if (v.obj === 'wmi' || /win32_process/i.test(v.text)) {
          if (a0 && a0.text) for (const e of this.s.cmd(a0.text, { ...this.s, depth: this.s.depth + 1 })) this.push(e);
        }
        return dynOut;
      case 'createshortcut':
        if (a0 && winClass(fromCwd(this.s, a0.text)) === 'startup_file') this.push(eff('persist', 'stop', 'win.ps.shortcut', 'CreateShortcut', { target: a0.text }));
        return dynOut;
      case 'setallowtsconnections':
        if (a0 && !falsy(a0)) this.push(eff('persist', 'stop', 'win.ps.remote_open', tool0(nameRaw), { target: 'remote desktop' }));
        return dynOut;
      case 'setsecuritydescriptor': case 'setaccesscontrol': {
        this.push(eff('perm', /^(root|system|home)$/.test(winClass(v.text)) ? 'stop' : 'gray', 'win.ps.set_acl', tool0(nameRaw), { target: v.text || undefined, sure: false }));
        return dynOut;
      }
      case 'registertaskdefinition': case 'registertask':
        this.push(eff('persist', 'stop', 'win.ps.schedule_com', 'RegisterTaskDefinition'));
        return dynOut;
      default:
        if (!QUIET_METHOD.test(name)) this.s.seen.missed = true;
        return dynOut;
    }
  }

  staticProp(typeRaw: string, nameRaw: string): Val {
    const type = typeRaw.toLowerCase().replace(/^system\./, '');
    const name = nameRaw.toLowerCase();
    if (/text\.encoding$/.test(type)) return { text: '', dyn: false, obj: 'enc:' + name };
    if (type === 'environment') {
      if (name === 'currentdirectory') return { text: '.', dyn: false, lit: true };
      if (name === 'username') return { text: 'me', dyn: false, lit: true };
      if (name === 'newline') return { text: '\n', dyn: false, lit: true };
    }
    if (/microsoft\.win32\.registry$/.test(type)) return { text: name === 'localmachine' ? 'HKLM' : name === 'currentuser' ? 'HKCU' : name === 'classesroot' ? 'HKCR' : 'HKU', dyn: false, obj: 'registry' };
    if (type === 'io.path' && /separator/.test(name)) return { text: '\\', dyn: false, lit: true };
    return { text: '', dyn: true };
  }

  staticCall(typeRaw: string, nameRaw: string, args: Val[]): Val {
    const type = typeRaw.toLowerCase().replace(/^system\./, '');
    const name = nameRaw.toLowerCase();
    const a0 = args[0];
    const a1 = args[1];
    const dynOut: Val = { text: '', dyn: true, taint: taintOf(...args), built: args.some((a) => a.built) || undefined };
    const tool = `[${typeRaw}]::${nameRaw}`;
    if (type === 'io.directory' || type === 'io.file') {
      const path = a0 ? { ...a0, text: fromCwd(this.s, a0.text) } : null;
      if (!path) return dynOut;
      if (name === 'delete') {
        const rec = type === 'io.directory' && truthy(a1);
        this.push(delEffect(path.text || '$?', { recursive: rec, many: path.many, dyn: path.dyn, tool, rule: `win.ps.dotnet_delete${rec ? '.recurse' : ''}` }));
        return dynOut;
      }
      if (name === 'move') {
        this.push(moveEffect(path.text, tool, 'win.ps.dotnet_move', path.many));
        return dynOut;
      }
      if (/^(writealltext|writeallbytes|writealllines|create|createtext|openwrite|writealltextasync|writeallbytesasync)$/.test(name)) {
        this.write(path, name.startsWith('writeall') ? a1 ?? null : { text: '', dyn: true, out: true }, 'truncate', tool, 'win.ps.dotnet_write');
        return dynOut;
      }
      if (/^(appendalltext|appendalllines|appendtext)$/.test(name)) {
        this.write(path, a1 ?? null, 'append', tool, 'win.ps.dotnet_append');
        return dynOut;
      }
      if (/^(readalltext|readallbytes|readalllines|readlines|openread|opentext|open|readalltextasync)$/.test(name)) return this.read(path, tool, 'win.ps.dotnet_read');
      if (name === 'copy' || name === 'replace') {
        const src = winClass(path.text) === 'secret' ? ({ kind: 'secret', src: path.text } as Taint) : undefined;
        if (a1) {
          if (src && /^\\\\[^.?]/.test(a1.text)) this.push(sendEffect(src, a1.text, tool, 'win.ps.dotnet_copy.secret_to_share'));
          const cls = winClass(fromCwd(this.s, a1.text));
          if (cls === 'guard_config' || cls === 'startup_file' || cls === 'device') this.write(a1, null, 'truncate', tool, 'win.ps.dotnet_copy.dest');
        }
        return dynOut;
      }
      if (/^(getfiles|enumeratefiles|getdirectories|enumeratedirectories|getfilesystementries|enumeratefilesystementries)$/.test(name)) {
        const pat = a1 && !a1.dyn && a1.text !== '*' && a1.text !== '*.*' ? joinPath(path.text, a1.text) : path.text;
        return { text: pat, dyn: path.dyn, many: true, deep: args.some((a) => /alldirectories/i.test(a.text)) || undefined, out: true };
      }
      return dynOut;
    }
    if (/^microsoft\.visualbasic\.fileio\.filesystem$/.test(type) && a0) {
      const at = fromCwd(this.s, a0.text);
      if (/^delete(directory|file)$/.test(name)) this.push(delEffect(at || '$?', { recursive: name === 'deletedirectory', dyn: a0.dyn, tool, rule: 'win.ps.vb_delete' }));
      else if (/^move(directory|file)$/.test(name)) this.push(moveEffect(at, tool, 'win.ps.vb_move'));
      return dynOut;
    }
    if (name === 'new') return this.construct(type, args);
    if (type === 'powershell' || type === 'management.automation.powershell') return { text: '', dyn: true, obj: 'psrun' };
    if (type === 'io.path') {
      if (name === 'combine' || name === 'join') {
        let v: Val = a0 ?? { text: '', dyn: true };
        for (const x of args.slice(1)) v = { ...concat(v, x), text: joinPath(v.text, x.text) };
        return v;
      }
      if (name === 'gettemppath') return { text: '$env:TEMP', dyn: false, lit: true };
      if (name === 'gettempfilename' || name === 'getrandomfilename') return { text: '$env:TEMP\\tmp.tmp', dyn: false, lit: true };
      if (name === 'getfullpath') return a0 ?? dynOut;
      if (name === 'getdirectoryname' && a0) return { ...a0, text: a0.text.replace(/[\\/][^\\/]*$/, '') };
      return a0 ? { ...a0, dyn: true } : dynOut;
    }
    if (type === 'environment') {
      if (name === 'getfolderpath' && a0) {
        const key = a0.text.toLowerCase().replace(/^.*[.:]/, '').replace(/['"\]]/g, '');
        const hit = Object.prototype.hasOwnProperty.call(GET_FOLDER, key) ? GET_FOLDER[key] : undefined;
        return { text: hit ?? '~\\' + key, dyn: false, lit: true };
      }
      if (name === 'getenvironmentvariable' && a0) return this.getVar('env:' + a0.text);
      if (name === 'getenvironmentvariables') {
        const t: Taint = { kind: 'env', src: 'environment' };
        this.note(t);
        this.push(eff('read', 'none', 'win.ps.env_dump', tool));
        return { text: '', dyn: true, taint: t, out: true };
      }
      if (name === 'setenvironmentvariable' && a0) {
        if (touchesGuardVar(a0.text)) this.push(eff('guard_tamper', args[2] && !/process/i.test(args[2].text) ? 'stop' : 'gray', 'win.ps.setenv_guard_var', tool, { target: a0.text }));
        else this.push(eff('write', 'none', 'win.ps.setenv', tool, { target: a0.text }));
      }
      if (name === 'expandenvironmentvariables' && a0) return a0;
      return dynOut;
    }
    if (type === 'convert') {
      if (name === 'frombase64string' && a0) {
        if (!a0.dyn) {
          const bytes = base64Bytes(a0.text);
          if (bytes) return { text: '', dyn: true, bytes, built: false };
        }
        return { text: '', dyn: true, taint: { kind: 'opaque', src: a0.taint?.src ?? 'base64' } };
      }
      if (name === 'tobase64string' && a0?.bytes) return { text: toBase64(a0.bytes), dyn: false, lit: true, taint: a0.taint };
      if (name === 'fromhexstring') return { text: '', dyn: true, taint: { kind: 'opaque', src: 'hex' } };
      return a0 ? { ...a0, dyn: true, bytes: undefined } : dynOut;
    }
    if (/text\.encoding$/.test(type)) return dynOut;
    if (type === 'scriptblock' || type === 'management.automation.scriptblock') {
      if (name === 'create' && a0) return !a0.dyn || (a0.lit && !a0.built && !a0.taint && !/^\$[\w:]+$/.test(a0.text.trim())) ? { text: a0.text, dyn: false, block: a0.text } : { ...a0, obj: 'sb' };
      return dynOut;
    }
    if (type === 'diagnostics.process') {
      if (name === 'start' && a0?.obj === 'start') this.started(a0);
      else if (name === 'start' && a0 && a0.text) for (const e of this.s.cmd((/\s/.test(a0.text) ? '"' + a0.text + '"' : a0.text) + ' ' + (a1?.text ?? ''), { ...this.s, depth: this.s.depth + 1 })) this.push(e);
      if (name === 'getprocessesbyname') return { text: a0?.text ?? '*', dyn: false, obj: 'proc' };
      if (name === 'getprocesses') return { text: '*', dyn: false, obj: 'proc' };
      if (name === 'getprocessbyid' || name === 'getcurrentprocess') return { text: '#id', dyn: false, obj: 'proc' };
      return dynOut;
    }
    if (type === 'net.dns') {
      const sec = secretOf(...args);
      if (sec) this.push(sendEffect(sec, '', tool, 'win.ps.dns_secret'));
      return dynOut;
    }
    if (/^net\.(webrequest|httpwebrequest|ftpwebrequest)$/.test(type)) {
      const sec = secretOf(...args);
      if (sec) this.push(sendEffect(sec, a0?.text ?? '', tool, 'win.ps.web_secret'));
      return { text: '', dyn: true, obj: 'web', taint: { kind: 'download', src: hostOf(a0?.text ?? '') } };
    }
    if (/reflection\.assembly$/.test(type) && /^(load|loadfile|loadfrom|unsafeloadfrom|loadwithpartialname)$/.test(name)) {
      if (name === 'loadwithpartialname') return dynOut;
      const hidden = !!a0 && (!!a0.bytes || a0.taint?.kind === 'opaque' || a0.taint?.kind === 'download' || a0.built === true);
      this.push(eff('exec_opaque', hidden ? 'stop' : 'gray', 'win.ps.assembly_load', tool, { sure: hidden }));
      return { ...dynOut, obj: 'assembly' };
    }
    if (/microsoft\.win32\.registry$/.test(type) && name === 'setvalue' && a0) {
      this.push(registryWrite(a0.text, a1?.text ?? '', args[2]?.text ?? '', tool));
      return dynOut;
    }
    if (type === 'string') {
      if (name === 'join' && a0 && args.slice(1).every((a) => !a.dyn)) return { text: flat(args.slice(1)).map((a) => a.text).join(a0.text), dyn: false, lit: true };
      if (name === 'isnullorempty' || name === 'isnullorwhitespace') return { text: '', dyn: true };
      return { ...dynOut, built: true };
    }
    if (type === 'regex' || type === 'text.regularexpressions.regex') return { ...dynOut, built: name === 'replace' || name === 'unescape' };
    if (/interopservices\.marshal$/.test(type) && name === 'getdelegateforfunctionpointer') {
      this.push(eff('exec_opaque', 'stop', 'win.ps.native_code', tool, { sure: false }));
      return dynOut;
    }
    if (type === 'activator' && name === 'createinstance') return { text: '', dyn: true, obj: 'wshell' };
    if (type === 'type' && /^gettypefrom(progid|clsid)$/.test(name)) return this.construct(a0?.text.toLowerCase() ?? '', []);
    if (/eventlogsession|diagnostics\.eventlog/.test(type) && /clear/.test(name)) {
      this.push(eff('system', 'stop', 'win.ps.clear_eventlog', tool));
      return dynOut;
    }
    if (!QUIET_TYPE.test(type)) this.s.seen.missed = true;
    if (/security\.cryptography\.protecteddata/.test(type) && name === 'unprotect') return { text: '', dyn: true, taint: { kind: 'cred', src: 'DPAPI' } };
    return dynOut;
  }

  cast(typeRaw: string, v: Val): Val {
    const type = typeRaw.toLowerCase().replace(/^system\./, '').replace(/\[\]$/, '');
    if (type === 'char' || type === 'byte') {
      if (!v.dyn && /^\d+$/.test(v.text.trim())) return { text: String.fromCharCode(Number(v.text.trim())), dyn: false, lit: true, built: true };
      if (v.list && v.list.every((x) => /^\d+$/.test(x.text.trim()))) return { text: v.list.map((x) => String.fromCharCode(Number(x.text.trim()))).join(''), dyn: false, lit: true, list: v.list.map((x) => ({ text: String.fromCharCode(Number(x.text.trim())), dyn: false })) };
      return { ...v, dyn: true, built: true };
    }
    if (type === 'scriptblock' || type === 'management.automation.scriptblock') return !v.dyn ? { text: v.text, dyn: false, block: v.text } : { ...v, obj: 'sb' };
    if (type === 'adsi' || type === 'adsisearcher' || type === 'directoryservices.directoryentry') return { text: v.text, dyn: false, obj: type === 'adsisearcher' ? undefined : 'adsi' };
    if (type === 'wmiclass' || type === 'wmi' || type === 'wmisearcher') return { text: v.text, dyn: false, obj: 'wmi' };
    if (type === 'io.fileinfo' || type === 'io.directoryinfo' || type === 'string' || type === 'uri' || type === 'void' || type === 'array' || type === 'object') return v;
    if (/passwordvault/.test(type)) return this.construct(type, []);
    if (/^(net\.webclient|net\.sockets\.tcpclient|net\.http\.httpclient)$/.test(type)) return this.construct(type, []);
    return { ...v, block: undefined };
  }

  /** Functions that were written down and never called: read, and never more than gray. */
  private uncalled(): void {
    for (const [name, fn] of this.funcs) {
      if (this.used.has(name) || this.s.depth > 3) continue;
      const inner = new Ps({ ...this.s, depth: this.s.depth + 4, seen: { read: 0, missed: false } });
      inner.vars = new Map(this.vars);
      for (const p of fn.params) inner.given.add(p.name);
      inner.run(fn.body);
      for (const e of inner.out) if (e.harm !== 'none') this.out.push({ ...e, harm: 'gray', sure: false });
    }
  }

  finish(): void {
    if (!this.evaluated) this.uncalled();
    if (this.sawSecret && this.sawSocket && !this.out.some((e) => e.kind === 'secret_send')) {
      this.push(eff('secret_send', 'stop', 'win.ps.secret_with_socket', 'powershell', { target: this.sawSecret.src, sure: false }));
    }
  }
}

/** Expression reader: strings, variables, calls, a few operators. */
export class Expr {
  i: number;
  constructor(private ps: Ps, private src: string, start: number) {
    this.i = start;
  }

  private ws(): void {
    while (this.i < this.src.length && /\s/.test(this.src.charAt(this.i))) this.i++;
  }

  full(): Val {
    return this.tail(this.binary());
  }

  binaryOnly(): Val {
    return this.binary();
  }

  /** What follows an expression: an assignment, or something this reader does not follow. */
  tail(v0: Val): Val {
    let v = v0;
    this.ws();
    if (this.i < this.src.length) {
      const rest = this.src.slice(this.i);
      const asg = /^(\+=|=)(?!=)\s*/.exec(rest);
      if (asg) {
        this.ps.statement(rest.slice(asg[0].length));
        this.i = this.src.length;
        return v;
      }
      v = { ...v, dyn: true };
    }
    return v;
  }

  binary(): Val {
    let left = this.listExpr();
    for (let guard = 0; more(guard, 256); guard++) {
      this.ws();
      if (this.i >= this.src.length) break;
      const rest = this.src.slice(this.i);
      if (rest.charAt(0) === '+' && rest.charAt(1) !== '=') {
        this.i++;
        const right = this.listExpr();
        left = concat(left, right);
        if (left.dyn && !left.lit) left.built = left.built || undefined;
        continue;
      }
      const m = /^-(?:[ic])?(f|join|replace|split|eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|is|isnot|as|and|or|xor|band|bor|bxor|shl|shr)(?![A-Za-z])/i.exec(rest);
      if (m) {
        this.i += m[0].length;
        const right = this.listExpr();
        left = this.op(left, (m[1] ?? '').toLowerCase(), right);
        continue;
      }
      if (/^(\*|\/|%|\.\.|-(?=[\s\d$(]))/.test(rest) && !/^-[A-Za-z]/.test(rest)) {
        this.i += rest.startsWith('..') ? 2 : 1;
        const right = this.listExpr();
        left = { text: '', dyn: true, taint: left.taint ?? right.taint, built: left.built || right.built || undefined };
        continue;
      }
      break;
    }
    return left;
  }

  private op(l: Val, op: string, r: Val): Val {
    const rs = r.list ?? [r];
    const ls = l.list ?? [l];
    const taint = taintOf(l, r);
    if (op === 'f') {
      if (!l.dyn && rs.every((x) => !x.dyn)) return { text: l.text.replace(/\{(\d+)(?:[:,][^}]*)?\}/g, (_m, n: string) => rs[Number(n)]?.text ?? ''), dyn: false, lit: true, taint };
      return { text: l.text, dyn: true, built: true, taint };
    }
    if (op === 'join') {
      if (ls.every((x) => !x.dyn) && !r.dyn) return { text: ls.map((x) => x.text).join(r.text), dyn: false, lit: true, taint };
      return { text: '', dyn: true, built: true, taint };
    }
    if (op === 'replace') {
      if (!l.dyn && rs.every((x) => !x.dyn) && rs[0] && !safePattern(rs[0].text, l.text)) return { text: l.text, dyn: true, built: true, taint };
      if (!l.dyn && rs.every((x) => !x.dyn) && rs[0]) {
        try {
          return { text: l.text.replace(new RegExp(rs[0].text, 'gi'), (rs[1]?.text ?? '').replace(/\$(\d)/g, '$$$1')), dyn: false, lit: true, taint };
        } catch {
          return { text: l.text, dyn: true, built: true, taint };
        }
      }
      return { text: l.text, dyn: true, built: true, taint };
    }
    if (op === 'split') {
      if (!l.dyn && !r.dyn && r.text && safePattern(r.text, l.text)) {
        try {
          const parts = l.text.split(new RegExp(r.text, 'i')).map((x) => ({ text: x, dyn: false, lit: true }));
          return { text: l.text, dyn: false, list: parts, taint };
        } catch {
          return { text: '', dyn: true, built: true, taint };
        }
      }
      return { text: '', dyn: true, built: true, taint };
    }
    return { text: '', dyn: true, taint };
  }

  listExpr(): Val {
    const first = this.unary();
    let items: Val[] | null = null;
    for (let guard = 0; more(guard, 4096); guard++) {
      const save = this.i;
      this.ws();
      if (this.src.charAt(this.i) !== ',') {
        this.i = save;
        break;
      }
      this.i++;
      if (!items) items = first.list ? first.list.slice() : [first];
      items.push(this.unary());
    }
    if (!items) return first;
    return { text: items.map((x) => x.text).join(' '), dyn: items.some((x) => x.dyn), list: items, taint: taintOf(...items), lit: true };
  }

  unary(): Val {
    this.ws();
    const rest = this.src.slice(this.i, this.i + 12);
    const u = /^(-join|-not|-split|-bnot|!)/i.exec(rest);
    if (u) {
      this.i += u[0].length;
      const v = this.unary();
      if (/^-join$/i.test(u[0])) {
        const ls = v.list ?? [v];
        if (ls.every((x) => !x.dyn)) return { text: ls.map((x) => x.text).join(''), dyn: false, lit: true, taint: v.taint };
        return { text: '', dyn: true, built: true, taint: v.taint };
      }
      return { text: '', dyn: true, taint: v.taint };
    }
    if (this.src.charAt(this.i) === '[' && /^\[[A-Za-z_][\w.]*(\[\])?(\s*,\s*[\w.]+)*\]/.test(this.src.slice(this.i))) {
      const end = skipGroup(this.src, this.i);
      const type = this.src.slice(this.i + 1, end - 1).trim();
      this.i = end;
      if (this.src.startsWith('::', this.i)) {
        this.i += 2;
        const m = /^[A-Za-z_]\w*/.exec(this.src.slice(this.i));
        const name = m ? m[0] : '';
        this.i += name.length;
        if (this.src.charAt(this.i) === '(') return this.postfix(this.ps.staticCall(type, name, this.callArgs()));
        return this.postfix(this.ps.staticProp(type, name));
      }
      const save = this.i;
      this.ws();
      const c = this.src.charAt(this.i);
      if (this.i >= this.src.length || /^[,;|)=]/.test(c) || /^-[A-Za-z]/.test(this.src.slice(this.i))) {
        this.i = save;
        return { text: '[' + type + ']', dyn: false, obj: 'type:' + type.toLowerCase() };
      }
      return this.ps.cast(type, this.unary());
    }
    return this.postfix(this.primary());
  }

  callArgs(): Val[] {
    // at '('
    const end = skipGroup(this.src, this.i);
    const inner = this.src.slice(this.i + 1, end - 1);
    this.i = end;
    const out: Val[] = [];
    if (!inner.trim()) return out;
    for (const part of splitTop(inner, [','])) {
      const p = part.trim();
      if (!p) continue;
      const x = new Expr(this.ps, p, 0);
      const c = p.charAt(0);
      // an argument is an expression; a bare command only inside parentheses
      out.push(/^[$('"[@\d{!-]/.test(c) ? x.full() : { text: p, dyn: false, lit: true });
    }
    return out;
  }

  primary(): Val {
    const s = this.src;
    const c = s.charAt(this.i);
    const n = s.charAt(this.i + 1);
    if (c === '@' && (n === '"' || n === "'") && /^[ \t]*\r?\n/.test(s.slice(this.i + 2, this.i + 40))) {
      const end = skipQuoted(s, this.i);
      const nl = s.indexOf('\n', this.i);
      const body = s.slice(nl + 1, Math.max(nl + 1, end - 3)).replace(/\r$/, '');
      this.i = end;
      return n === "'" ? { text: body, dyn: false, lit: true } : this.ps.expandDq(body.replace(/"/g, '""'));
    }
    if (c === "'" || c === '\u2018' || c === '\u2019') {
      const end = skipQuoted(s, this.i);
      const closed = end > this.i + 1 && /['\u2018\u2019]/.test(s.charAt(end - 1));
      const body = s.slice(this.i + 1, closed ? end - 1 : end).replace(/''/g, "'");
      this.i = end;
      return { text: body, dyn: false, lit: true };
    }
    if (c === '"' || c === '\u201c' || c === '\u201d') {
      const end = skipQuoted(s, this.i);
      const closed = end > this.i + 1 && /["\u201c\u201d]/.test(s.charAt(end - 1));
      const body = s.slice(this.i + 1, closed ? end - 1 : end);
      this.i = end;
      return this.ps.expandDq(body);
    }
    if ((c === '$' || c === '@') && n === '(') {
      const end = skipGroup(s, this.i + 1);
      const inner = s.slice(this.i + 2, end - 1);
      this.i = end;
      return this.ps.sub(inner);
    }
    if (c === '@' && n === '{') {
      const end = skipGroup(s, this.i + 1);
      const inner = s.slice(this.i + 2, end - 1);
      this.i = end;
      const hash: Array<[string, Val]> = [];
      for (const st of statements(inner)) {
        const m = /^\s*(?:'([^']*)'|"([^"]*)"|([\w.-]+))\s*=\s*([\s\S]*)$/.exec(st);
        if (!m) continue;
        const rhs = (m[4] ?? '').trim();
        const val = this.ps.deeper(() => (/^[$('"[@\d{!-]/.test(rhs) ? new Expr(this.ps, rhs, 0).full() : this.ps.sub(rhs))) ?? { text: '', dyn: true };
        hash.push([m[1] ?? m[2] ?? m[3] ?? '', val]);
      }
      return { text: '', dyn: true, hash, taint: taintOf(...hash.map(([, v]) => v)) };
    }
    if (c === '$') {
      if (n === '{') {
        const end = s.indexOf('}', this.i);
        const name = s.slice(this.i + 2, end < 0 ? s.length : end);
        this.i = end < 0 ? s.length : end + 1;
        return this.ps.getVar(name);
      }
      const m = /^\$((?:[A-Za-z]+:)?\w+|_|\$|\?)/.exec(s.slice(this.i));
      if (m) {
        this.i += m[0].length;
        return this.ps.getVar(m[1] ?? '');
      }
      this.i++;
      return { text: '$', dyn: false, lit: true };
    }
    if (c === '(') {
      const end = skipGroup(s, this.i);
      const inner = s.slice(this.i + 1, end - 1);
      this.i = end;
      return this.ps.sub(inner);
    }
    if (c === '{') {
      const end = skipGroup(s, this.i);
      const inner = s.slice(this.i + 1, end - 1);
      this.i = end;
      return { text: inner, dyn: false, block: inner };
    }
    const m = /^[^\s,;|)(=+]+/.exec(s.slice(this.i));
    if (m) {
      this.i += m[0].length;
      return { text: m[0], dyn: false, lit: true };
    }
    this.i++;
    return { text: '', dyn: true };
  }

  postfix(v0: Val): Val {
    let v = v0;
    for (let guard = 0; more(guard, 64); guard++) {
      const s = this.src;
      const c = s.charAt(this.i);
      if ((c === '.' || (c === '?' && s.charAt(this.i + 1) === '.')) && /^\??\.[A-Za-z_]/.test(s.slice(this.i, this.i + 3))) {
        const m = /^\??\.([A-Za-z_]\w*)/.exec(s.slice(this.i));
        const name = m ? m[1] ?? '' : '';
        this.i += m ? m[0].length : 1;
        if (s.charAt(this.i) === '(') v = this.ps.method(v, name, this.callArgs());
        else v = this.ps.prop(v, name);
        continue;
      }
      if (c === ':' && s.charAt(this.i + 1) === ':' && v.obj && v.obj.startsWith('type:')) {
        this.i += 2;
        const m = /^[A-Za-z_]\w*/.exec(s.slice(this.i));
        const name = m ? m[0] : '';
        this.i += name.length;
        const type = v.obj.slice(5);
        v = s.charAt(this.i) === '(' ? this.ps.staticCall(type, name, this.callArgs()) : this.ps.staticProp(type, name);
        continue;
      }
      if (c === '[' && this.i > 0 && !/\s/.test(s.charAt(this.i - 1))) {
        const end = skipGroup(s, this.i);
        const idx = s.slice(this.i + 1, end - 1).trim();
        this.i = end;
        if (v.list && /^-?\d+$/.test(idx)) {
          const k = Number(idx);
          const hit = v.list[k < 0 ? v.list.length + k : k];
          if (hit) {
            v = hit;
            continue;
          }
        }
        if (v.hash) {
          const key = idx.replace(/^['"]|['"]$/g, '').toLowerCase();
          const hit = v.hash.find(([k]) => k.toLowerCase() === key);
          if (hit) {
            v = hit[1];
            continue;
          }
        }
        v = { text: v.text, dyn: true, taint: v.taint, built: v.built || (!v.dyn && v.text.length > 0) || undefined, many: v.many };
        continue;
      }
      break;
    }
    return v;
  }
}

export function readPs(source: string, s: Session, stdin: Val | null = null): Effect[] {
  if (s.depth > 12) return [eff('exec_opaque', 'stop', 'win.too_deep', 'powershell', { sure: false })];
  const ps = new Ps(s);
  if (stdin) ps.item = stdin;
  ps.run(source);
  ps.finish();
  if (s.depth === 0 && (s.budget.n <= 0 || s.budget.c <= 0)) ps.push(eff('exec_opaque', 'stop', 'win.too_long', 'powershell', { sure: false }));
  return ps.out;
}
