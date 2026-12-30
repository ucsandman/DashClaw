/**
 * Handler table. The rest of the engine imports from here, never from a file below.
 *
 * Handlers are for programs a table cannot describe, because their verdict depends
 * on the class of the path, branch or host they are aimed at: file tools, git,
 * network tools, shells, interpreters and wrappers. A table entry names its
 * handler with `"handler": "rm"`; spec.ts then calls HANDLERS.rm.
 *
 * A handler pushes effects on the walk and returns what the command prints
 * (a Flow), so the shell walker can follow secrets and payloads down a pipeline.
 * Handlers reach back into the walker only through w.api.
 *
 * port: hooks/dashclaw_engine/handlers/__init__.py
 */
import type { Handler } from '../util';
import { hChmod, hCp, hDd, hLn, hMkfs, hMv, hRm, hMount, hSdelete, hTrash } from './files';
import { hBase64, hCat, hEcho, hSed, hTee } from './text';
import { hArchive, hOpenssl } from './archive';
import { hCurl, hNc } from './net';
import { hRemoteCopy, hSsh } from './remote';
import { hGit, hJj } from './git';
import { hFd, hFind, hParallel, hXargs } from './find';
import { hCrontab, hKill, hPower, hSchedule, hService } from './process';
import { hEval, hInterp, hShell, hSource } from './interp';
import { hWinShell } from './windows';
import { hRunner, hWrap } from './wrap';
import { hAccount } from './accounts';
import { DATA_HANDLERS } from './data';

export type { PathVerdict } from './common';
export { knownFlow } from './common';
export {
  addLink, baseCwd, databaseVerdict, deleteVerdict, dynamicCommand, fileFlow, flowIntoSink, fromDecoder, fromHost, hiddenCode, obfuscationFloor, pathClass, printSecret,
  remoteCode, resolveDir, sayV, scriptBody, secretSource, shortUrl, taintOf, taintTree, writeFile, writeVerdict,
} from './common';
export { awkText, decodeBase64, decodeBase64raw, decodeHex, printfText, textTool, utf16le } from './decode';
export { listedFiles } from './find';
export { runFile } from './interp';
export { carriedCommands, commandVar, gitAlias, jqLiteral, printedLiterals } from './scripts';
export { codeEffects } from './findings';
export { exposureOf, sqlAccess } from './access';
export { carrySecret } from './archive';
export { hasRules, ruleHit } from './lines';
export { downloads, httpieRequest } from './net';
export { helpSentence } from './programs';
export { BACKUP_COPIES, listedThings, reachesHost, soften } from './process';
export { afterSql, cmdletEffect, dataEffect, generatedSql, restEffect, wireText } from './data';

export const HANDLERS: Record<string, Handler> = {
  rm: hRm,
  dd: hDd,
  mkfs: hMkfs,
  mount: hMount,
  trash: hTrash,
  sdelete: hSdelete,
  mv: hMv,
  cp: hCp,
  ln: hLn,
  rcopy: hRemoteCopy,
  chmod: hChmod,
  cat: hCat,
  tee: hTee,
  sed: hSed,
  base64: hBase64,
  echo: hEcho,
  archive: hArchive,
  openssl: hOpenssl,
  curl: hCurl,
  nc: hNc,
  ssh: hSsh,
  git: hGit,
  jj: hJj,
  find: hFind,
  fd: hFd,
  xargs: hXargs,
  parallel: hParallel,
  source: hSource,
  eval: hEval,
  kill: hKill,
  power: hPower,
  service: hService,
  schedule: hSchedule,
  account: hAccount,
  crontab: hCrontab,
  shell: hShell,
  interp: hInterp,
  winshell: hWinShell,
  wrap: hWrap,
  runner: hRunner,
  ...DATA_HANDLERS,
};
export { describeUnknown } from './programs';
export { OWN_ENVIRON_RE, OWN_INPUT, ownEnviron, placeEnv } from './common';
