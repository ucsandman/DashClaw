/**
 * PowerShell and cmd started as programs.
 * port: hooks/dashclaw_engine/handlers/windows.py
 */
import { emit, fx, joinText, lowerAscii } from '../util';
import type { Arg, Handler } from '../util';
import { dynamicCommand, execStdin, heldAfterUnknown, hiddenCode, obfuscationFloor } from './common';
import { decodeBase64raw, utf16le } from './decode';
import { runFile } from './interp';

const PS_VALUE_PARAMS = ['executionpolicy', 'windowstyle', 'workingdirectory', 'configurationname', 'inputformat', 'outputformat', 'version', 'settingsfile', 'custompipename'];

const SWITCHES = ['/c', '/k', '/r', '//c', '//k', '//r'];

function oneSlash(a: Arg): Arg {
  return /^\/\/[A-Za-z?]+$/.test(a.text) ? Object.assign({}, a, { text: a.text.slice(1), show: a.text.slice(1) }) : a;
}

function psParamIs(name: string, full: string): boolean {
  return name.length > 0 && full.startsWith(name);
}

export const hWinShell: Handler = (w, inv) => {
  const tool = inv.tool;
  const args = inv.args;
  if (tool === 'cmd') {
    for (let i = 0; i < args.length; i += 1) {
      const t = lowerAscii((args[i] as Arg).text);
      if (SWITCHES.indexOf(t) >= 0) {
        // Git Bash writes //c for /c, and doubles the slash of every switch after it
        const rest = t.startsWith('//') ? args.slice(i + 1).map(oneSlash) : args.slice(i + 1);
        if (rest.length === 0) break;
        return w.api.runText(w, joinText(rest), 'cmd', inv.stdin, inv.out);
      }
    }
    emit(w, fx('exec', 'cmd.interactive', tool, '', '', 0, '', 'starts a Windows command prompt'));
    return null;
  }
  let i = 0;
  while (i < args.length) {
    const a = args[i] as Arg;
    const t = lowerAscii(a.text);
    if (t.charAt(0) !== '-' && t.charAt(0) !== '/') break;
    const name = t.slice(1);
    if (psParamIs(name, 'encodedcommand') || name === 'ec') {
      const payload = i + 1 < args.length ? (args[i + 1] as Arg) : null;
      const bytes = payload === null || payload.dyn ? null : decodeBase64raw(payload.text);
      if (bytes === null) {
        hiddenCode(w, tool);
        return null;
      }
      const mark = w.effects.length;
      w.api.runText(w, utf16le(bytes), 'powershell', inv.stdin, inv.out);
      obfuscationFloor(w, mark, tool);
      return null;
    }
    if (psParamIs(name, 'command')) {
      const rest = args.slice(i + 1);
      if (rest.length === 0) break;
      const one = rest[0] as Arg;
      if (rest.length === 1 && one.dyn && one.text.charAt(0) === '$' && (one.flow === null || one.flow.text === null)) {
        if (!heldAfterUnknown(w, one, 'powershell', inv.stdin, inv.out)) dynamicCommand(w, tool, one);
        return null;
      }
      if (one.text === '-') {
        i = args.length;
        break;
      }
      return w.api.runText(w, joinText(rest), 'powershell', inv.stdin, inv.out);
    }
    if (psParamIs(name, 'file')) {
      const file = i + 1 < args.length ? (args[i + 1] as Arg) : null;
      return file === null ? null : runFile(w, tool, file, args.slice(i + 2), 'powershell', 'PowerShell', inv.out);
    }
    let takesValue = name === 'ep' || name === 'wd' || name === 'w' || name === 'ex';
    for (const p of PS_VALUE_PARAMS) {
      if (name.length > 1 && psParamIs(name, p)) takesValue = true;
    }
    i += takesValue ? 2 : 1;
  }
  if (i < args.length) {
    const first = args[i] as Arg;
    if (lowerAscii(first.text).endsWith('.ps1')) {
      return runFile(w, tool, first, args.slice(i + 1), 'powershell', 'PowerShell', inv.out);
    }
    return w.api.runText(w, joinText(args.slice(i)), 'powershell', inv.stdin, inv.out);
  }
  if (inv.stdin !== null) return execStdin(w, inv, 'powershell', 'PowerShell');
  emit(w, fx('exec', tool + '.interactive', tool, '', '', 0, '', 'starts PowerShell'));
  return null;
};
