/** A delete that takes part of a folder says which part, and never says less than it takes. */
import { describe, expect, it } from 'vitest';
import { analyzeShell } from '@/lib/guard/engine/index';

const say = (command: string, shell?: 'powershell'): string => analyzeShell(command, shell ? { shell } : {}).sentence;

describe('explain: a sweep by pattern', () => {
  it.each([
    ['find ~ -name "*.log" -delete', 'Deletes every file matching "*.log" anywhere under your home folder.'],
    ['find / -name "*.tmp" -delete', 'Deletes every file matching "*.tmp" anywhere on this computer.'],
    ['find ~ -name "*.log" -exec rm {} +', 'Deletes every file matching "*.log" anywhere under your home folder.'],
    ['find ~ -mtime +30 -delete', 'Deletes every file that fits a filter, such as age or size, anywhere under your home folder.'],
    ['rm -rf ~/*.log', 'Deletes every file matching "*.log" in your home folder.'],
    ['find ~ -name "*.log" -mtime +7 -delete', 'Deletes files matching "*.log" anywhere under your home folder.'],
  ])('%s', (command, start) => {
    expect(say(command).startsWith(start), say(command)).toBe(true);
    expect(say(command)).toContain('cannot be undone');
    expect(say(command)).not.toMatch(/whole home folder|will stop working/);
  });

  it.each([
    ['Get-ChildItem ~ -Recurse -Filter *.log | Remove-Item', 'every file matching "*.log" anywhere under your home folder'],
    ['Get-ChildItem ~ -Filter *.log | Remove-Item', 'every file matching "*.log" in your home folder'],
    ['Get-ChildItem ~ -Recurse -Include *.log,*.tmp | Remove-Item', 'every file matching "*.log" (and other patterns) anywhere under your home folder'],
    ['Get-ChildItem C:\\ -Recurse -Filter *.tmp | Remove-Item -Force', 'every file matching "*.tmp" on drive C'],
    ['del /s /q C:\\*.tmp', 'every file matching "*.tmp" anywhere on drive C'],
  ])('%s', (command, part) => {
    expect(say(command, 'powershell')).toContain(part);
  });

  it.each([
    ['find ~ -delete'],
    ['find ~ -name "*" -delete'],
    ['find ~ -delete -mtime +3'],
    ['find ~ -mtime +3 -delete; find ~ -delete'],
    ['find ~ -mtime +3 -delete; rm -rf ~'],
    ['find ~ -name "*.log" -delete; rm -rf ~'],
    ['rm -rf ~/*'],
  ])('%s still names the whole home folder', (command) => {
    expect(say(command)).toContain('your whole home folder');
  });

  it.each([['Get-ChildItem ~ -Recurse | Remove-Item -Recurse -Force'], ['Get-ChildItem ~ -Recurse | ? { $_.Length -gt 5 } | ri; Remove-Item ~ -Recurse -Force']])('%s still names the whole home folder', (command) => {
    expect(say(command, 'powershell')).toContain('your whole home folder');
  });
});
