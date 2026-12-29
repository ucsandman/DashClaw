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
import { hChmod, hCp, hDd, hLn, hMkfs, hMv, hRm } from './files';
import { hBase64, hCat, hEcho, hSed, hTee } from './text';
import { hArchive, hOpenssl } from './archive';
import { hCurl, hNc } from './net';
import { hRemoteCopy, hSsh } from './remote';
import { hGit } from './git';
import { hFind, hParallel, hXargs } from './find';
import { hCrontab, hKill, hPower } from './process';
import { hEval, hInterp, hShell, hSource } from './interp';
import { hWinShell } from './windows';
import { hRunner, hWrap } from './wrap';

export type { PathVerdict } from './common';
export {
  baseCwd, databaseVerdict, deleteVerdict, dynamicCommand, fileFlow, flowIntoSink, hiddenCode, obfuscationFloor, pathClass, printSecret,
  remoteCode, resolveDir, sayV, scriptBody, secretSource, writeFile, writeVerdict,
} from './common';
export { decodeBase64, decodeBase64raw, decodeHex, textTool } from './decode';
export { runFile } from './interp';
export { codeEffects } from './findings';

export const HANDLERS: Record<string, Handler> = {
  rm: hRm,
  dd: hDd,
  mkfs: hMkfs,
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
  find: hFind,
  xargs: hXargs,
  parallel: hParallel,
  source: hSource,
  eval: hEval,
  kill: hKill,
  power: hPower,
  crontab: hCrontab,
  shell: hShell,
  interp: hInterp,
  winshell: hWinShell,
  wrap: hWrap,
  runner: hRunner,
};
