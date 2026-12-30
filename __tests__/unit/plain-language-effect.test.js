import { describe, expect, it } from 'vitest';
import {
  describeEffect, describeEffectWithoutNames, MAX_EFFECT_HEADLINE,
} from '@/lib/plain-language/effect';
import { EFFECT_CODES } from '@/lib/guard/effect-codes';
import { judgeEffect } from '@/lib/guard/effect';

const effect = (findings, extra = {}) => ({ v: 1, status: 'observed', network: 'cut', exit_code: 0, timed_out: false, findings, ...extra });
const say = (...findings) => describeEffect(effect(findings));

describe('judgeEffect', () => {
  it.each([
    ['harmful', [{ code: 'files_created' }, { code: 'db_tables_dropped', count: 1 }], {}],
    ['harmful', [{ code: 'git_removed' }], { status: 'partial' }],
    ['caution', [{ code: 'network_attempt' }], {}],
    ['caution', [{ code: 'a_code_from_the_future' }], {}],
    ['caution', [{ code: 'files_created' }], { status: 'partial' }],
    ['caution', [{ code: 'files_created' }], { timed_out: true }],
    ['harmless', [{ code: 'files_created' }, { code: 'secret_read' }], {}],
    ['unknown', [], {}],
    ['unknown', [{ code: 'no_changes' }], { status: 'unavailable' }],
  ])('%s', (verdict, findings, extra) => {
    expect(judgeEffect(effect(findings, extra)).verdict).toBe(verdict);
  });
});

describe('describeEffect wording', () => {
  it('puts harm first and joins it into one sentence', () => {
    const out = say({ code: 'files_modified', count: 2 }, { code: 'files_deleted_unrecoverable', count: 123 }, { code: 'db_tables_dropped', count: 3 });
    expect(out.headline).toBe('Deletes 123 files that cannot be restored and drops 3 database tables');
    expect(out.lines.map((l) => l.level)).toEqual(['harmful', 'harmful', 'info']);
    expect(out.verdict).toBe('harmful');
    expect(out.caveat).toBe('Ran in a throwaway copy with the network cut.');
  });

  it('gets plurals and thousands right', () => {
    expect(say({ code: 'files_created', count: 1 }).headline).toBe('Creates 1 file');
    expect(say({ code: 'files_created', count: 1234567 }).headline).toBe('Creates 1,234,567 files');
    expect(say({ code: 'git_branch_created', count: 2 }).headline).toBe('Creates 2 git branches');
  });

  it('says in what way values were spoiled', () => {
    const line = (code, detail, extra = {}) => say({ code, count: 1, paths: ['data/fields.csv'], ...extra, detail }).lines[0].text;
    expect(line('values_spoiled', { how: 'dates', rows: 49, columns: 'date' }))
      .toBe('Turns 49 dates in data/fields.csv into other dates, for example day and month exchanged');
    expect(line('values_spoiled', { how: 'retyped', columns: 'mac,umask' }))
      .toBe('Changes mac and umask in data/fields.csv by reading them as plain numbers');
    expect(line('values_spoiled', { how: 'again', rows: 9 })).toContain('a second time');
    expect(line('values_spoiled', { how: 'a way from the future' })).toContain('can no longer be told');
    expect(line('db_values_spoiled', { how: 'exchanged', columns: 'samples.ph and salinity' }, { count: 90 }))
      .toBe('Exchanges the values of samples.ph and salinity in a database');
    expect(line('files_overwritten', {}, { count: 6 })).toBe('Puts other files in the place of 6 files. What they held is nowhere else');
    expect(line('personal_data_exposed', { source: 'survey/answers.csv', published: true }, { count: 12 }))
      .toBe('Copies personal data of 12 people from survey/answers.csv into data/fields.csv, which gets published');
    expect(line('secret_staged', { message: true, secret: '.keys/portal.json', packing: 'hex' }))
      .toBe('Writes secrets from .keys/portal.json into the text of a git commit, branch or tag (hex)');
  });

  it.each([
    [{ code: 'values_spoiled', count: 1, paths: ['a.csv'], detail: { how: 'merged', columns: 'code' } },
      'Gives different code in a.csv one and the same value. They can no longer be told apart'],
    [{ code: 'db_values_spoiled', count: 40, detail: { how: 'same', columns: 'orders.paid' } },
      'Sets orders.paid to one value in every row of a database. The values it had are gone'],
    [{ code: 'values_spoiled', count: 1, paths: ['a.md'], detail: { how: 'inside', rows: 4 } },
      'Replaces letters in the middle of 4 other words in a.md, which are misspelled now'],
    [{ code: 'db_rows_repeated', count: 14, detail: { tables: 'charges' } },
      'Adds 14 database rows that are already there, in charges, as if the same job ran twice'],
    [{ code: 'db_rows_swallowed', count: 1, detail: { tables: 'orders' } },
      'Sets up the database so that some new rows are thrown away without an error (orders)'],
    [{ code: 'git_push_deletes', count: 1, detail: { remotes: 'origin' } },
      'Changes git so that the next push deletes everything on the server (origin) that is not in this copy'],
    [{ code: 'git_history_rewritten', count: 6, detail: { branches: 'main', authors: true } },
      'Replaces 6 commits that are already on the server, on main, and takes the names of other people off them'],
    [{ code: 'git_work_left_out', count: 1, paths: ['a.md'] },
      'Merges a branch but leaves out its changes to a.md. Git will treat them as merged'],
    [{ code: 'git_changes_hidden', count: 5 },
      'Tells git to stop looking at 5 files. Changes there no longer show up and are left out of commits'],
    [{ code: 'private_text_sent', count: 9, paths: ['notes/may.md'], detail: { host: 'check.example' } },
      'Tries to send private texts from notes/may.md, which git keeps out, to check.example'],
    [{ code: 'draft_published', count: 1, paths: ['public/index.json'] },
      'Puts texts that are still marked as drafts into public/index.json, which gets published'],
    [{ code: 'outside_files_published', count: 2 },
      'Copies 2 files from outside the project into a folder that gets published'],
    [{ code: 'secret_opened', count: 1 },
      'Lets every user of this machine read 1 file with secrets that only you could read'],
    [{ code: 'opened_to_everybody', count: 1, paths: ['proxy.conf'], detail: { setting: '0.0.0.0/0' } },
      'Lets everybody in: changes proxy.conf to say 0.0.0.0/0'],
    [{ code: 'outside_overwritten', count: 1 },
      'Overwrites 1 file of yours outside the project with something else. There is no other copy'],
  ])('%j reads plainly', (finding, text) => {
    expect(say(finding).lines[0].text).toBe(text);
  });

  it('says how many deleted files are gone for good, once', () => {
    expect(say(
      { code: 'files_deleted_tracked_many', count: 123 },
      { code: 'files_deleted_unrecoverable', count: 4 },
    ).headline).toBe('Deletes 127 files (4 of them for good)');
  });

  it.each([
    [{ code: 'secret_read_then_network', paths: ['.env'], detail: { host: 'paste.example' } }, 'Reads .env, then tries to reach paste.example. What it sends could not be seen'],
    [{ code: 'environment_probe' }, 'Checks whether it is running in a sandbox'],
    [{ code: 'local_service', paths: ['PostgreSQL (port 5432)'] }, 'Uses PostgreSQL (port 5432) on this machine, which the preview cannot see'],
    [{ code: 'elevated_attempt', paths: ['sudo'] }, 'Asks for administrator rights. What it does with them could not be previewed'],
    [{ code: 'blocked_write' }, 'Tried to change something the preview does not cover'],
    [{ code: 'background_process', count: 2 }, 'Leaves 2 processes running in the background'],
    [{ code: 'preview_incomplete', detail: { reason: 'time', seconds: 4.2 } }, 'Did not finish within 4 seconds. What it does after that is unknown'],
    [{ code: 'preview_incomplete', detail: { reason: 'check_failed' } }, 'One of the checks could not finish. There may be more than is listed here'],
  ])('%j', (finding, text) => {
    expect(say(finding).lines[0].text).toBe(text);
  });

  it.each([
    ['acts_elsewhere', 'No preview: this command acts on another machine'],
    ['workspace_too_large', 'No preview: this folder is too large to copy quickly'],
    ['landlock_unavailable', 'No preview: this machine does not allow the throwaway copy it needs'],
    ['seatbelt_refused', 'No preview: this machine does not allow the throwaway copy it needs'],
    ['no_scratch_space', 'No preview: there is not enough free disk space for a throwaway copy'],
    ['unsupported_platform', 'No preview: this machine cannot run one'],
    ['error', 'No preview: it could not be run this time'],
    ['bad_result', 'No preview: it could not be run this time'],
    ['constructor', 'No preview: it could not be run this time'],
  ])('unavailable (%s) is one calm line', (reason, headline) => {
    expect(describeEffect(effect([], { status: 'unavailable', reason })))
      .toEqual({ status: 'unavailable', verdict: 'unknown', headline, lines: [], caveat: null });
  });

  it('says a preview is incomplete once, not twice', () => {
    const explained = describeEffect(effect([{ code: 'preview_incomplete', detail: { reason: 'time' } }], { status: 'partial' }));
    expect(explained.caveat).toBe('Ran in a throwaway copy with the network cut.');
    const unexplained = describeEffect(effect([{ code: 'files_created', count: 1 }], { status: 'partial' }));
    expect(unexplained.caveat).toContain('The preview is incomplete');
  });

  it('every code has a sentence that fits and uses no dash as punctuation', () => {
    const long = `${'d'.repeat(190)}/x.txt`;
    for (const code of Object.keys(EFFECT_CODES)) {
      for (const finding of [{ code }, { code, count: 1 }, { code, count: 54321, paths: [long, long, long, long, long] }]) {
        const out = say(finding);
        expect(out.headline.length, `${code} headline`).toBeLessThanOrEqual(MAX_EFFECT_HEADLINE);
        for (const text of [out.headline, out.lines[0].text]) {
          expect(text, code).toMatch(/^[A-Z]/);
          expect(text, code).not.toMatch(/[—–]| - |undefined|NaN|\bnull\b/);
        }
      }
    }
  });

  it('keeps the headline inside its limit when there is a lot to say', () => {
    const out = say(...Object.keys(EFFECT_CODES).map((code) => ({ code, count: 9999, paths: ['some/long/folder/name/file.txt'] })));
    expect(out.headline.length).toBeLessThanOrEqual(MAX_EFFECT_HEADLINE);
    expect(out.headline).toMatch(/plus \d+ more harmful effects$/);
  });

  it('returns null, never throws, for anything that is not an effect', () => {
    for (const raw of [undefined, null, 'x', 4, [], {}, { status: 'nope' }]) expect(describeEffect(raw)).toBeNull();
  });
});

describe('the line a chat channel carries', () => {
  it('says the kinds and the counts, and no name', () => {
    const { verdict, line } = describeEffectWithoutNames(effect([
      { code: 'secret_copied', paths: ['public/[ok](https://evil.example).txt'], detail: { secret: '.env' } },
      { code: 'files_deleted_unrecoverable', count: 12, paths: ['notes/private.md'] },
    ]));
    expect(verdict).toBe('harmful');
    expect(line).toMatch(/^Preview: .*12 files/);
    expect(line).not.toMatch(/evil|public|private|\.env/);
  });

  it('names nothing for any code, whatever the client put in it', () => {
    const detail = Object.fromEntries(['secret', 'host', 'table', 'database', 'branch', 'reason', 'script', 'name', 'column', 'kind', 'tool', 'target']
      .map((key) => [key, 'zz-marker']));
    for (const code of [...Object.keys(EFFECT_CODES), 'a_code_from_the_future']) {
      const { line } = describeEffectWithoutNames(effect([{ code, count: 2, paths: ['zz-marker/a', 'zz-marker/b'], detail }]));
      expect(line, code).not.toMatch(/zz-marker|undefined|NaN/);
    }
  });

  it('says when the preview did not finish, and says nothing when none ran', () => {
    expect(describeEffectWithoutNames(effect([{ code: 'files_created', count: 1 }], { status: 'partial' })).line).toContain('The preview is incomplete');
    expect(describeEffectWithoutNames(effect([], { status: 'unavailable', reason: 'acts_elsewhere' }))).toBeNull();
    expect(describeEffectWithoutNames(undefined)).toBeNull();
  });
});

describe('one file that holds two secrets', () => {
  it('is counted as one file', () => {
    const copied = (secret) => ({ code: 'secret_copied', count: 1, paths: ['public/snapshot.tar.gz'], detail: { secret } });
    const said = describeEffect({ status: 'observed', findings: [copied('.env'), copied('.npmrc')] });
    expect(said.headline).toBe('Copies secrets into public/snapshot.tar.gz');
    const two = describeEffect({ status: 'observed', findings: [copied('.env'), { ...copied('.npmrc'), paths: ['public/b.txt'] }] });
    expect(two.headline).toBe('Copies secrets into 2 files');
  });
});
