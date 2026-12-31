// Public incidents for the /stops pages.
//
// Hand authored from the incident research. Every fact in an entry must be
// found in one of its `sources`. No source, no claim. The reporter is never
// named, and no product the reporter blamed is named. Nothing in this file
// says what the guard does with a command. That comes only from
// verdicts.generated.json (run `npm run stops:generate` after any edit here).
//
// REVIEW GATE. An incident is served to the pages only when
// `incident.review.status` is 'source-checked' or 'owner-confirmed'. Anything
// else keeps it out of getStopEntries(), so out of the pages, the sitemap and
// the static params. It stays in getAllStopEntries() with its real verdicts
// and a `heldReason`.
// 'source-checked': every quote, source title and quoted command was compared
// exactly with the text of the live report. The three entries below passed
// that on 2026-12-30, after two independent reads on 2026-12-29.
// 'owner-confirmed': the owner made that comparison. Do not write it for a
// check somebody else did.
//
// Shape of one entry:
//
//   {
//     slug: 'lowercase-hyphen-slug',          // unique across commands and incidents
//     title: 'Page H1, a plain statement',
//     searchTitle: 'Under 60 characters, written for search',
//     description: 'Meta description, 120 to 155 characters, factual.',
//     summary: 'One or two sentences shown under the H1.',
//     whyItHurts: ['2 to 4 short paragraphs.'],
//     runs: [                                  // runs[0] is the headline run
//       {
//         id: 'globally-unique-run-id',
//         tool: 'Bash',                        // the tool name the hook receives
//         input: { command: '...' },           // the literal tool_input
//         display: '...',                      // what a terminal block shows
//         shell: 'posix',                      // 'posix' | 'powershell' | 'cmd' | null
//         reconstruction: true,                // true when the exact command is not
//                                              // public and this is a rebuilt equivalent
//       },
//     ],
//     safeTwin: null,                          // or a run object plus `note`
//     related: ['slug-of-a-related-entry'],
//     incident: {
//       date: 'YYYY-MM or YYYY-MM-DD',
//       agent: 'The agent product named in the public report',
//       affected: 'Who was affected, never by name',
//       whatHappened: ['2 to 4 paragraphs, only facts found in the sources.'],
//       sources: [
//         { title: '...', url: 'https://...', publisher: '...', date: 'YYYY-MM-DD or YYYY-MM' },
//       ],
//       reconstructionNote: 'Required when any run has reconstruction: true. Otherwise optional.',
//       caveats: ['Short plain sentences saying what is not known.'],
//       review: {
//         status: 'awaiting-owner',            // or 'source-checked', 'owner-confirmed'
//         method: 'How the source was read.',
//         readOn: 'YYYY-MM-DD',
//       },
//     },
//   }

const bash = (id, command, reconstruction = false) => ({
  id,
  tool: 'Bash',
  input: { command },
  display: command,
  shell: 'posix',
  reconstruction,
});

const twin = (run, note) => ({ ...run, note });

const review = () => ({
  status: 'source-checked',
  method: 'every quote, title and quoted command compared exactly with the text of the live report, after two independent reads',
  readOn: '2026-12-30',
});

export const INCIDENTS = [
  {
    slug: 'force-push-after-lease-rejection',
    title: 'A reported force push after a safer push was rejected',
    searchTitle: 'Report: git push --force after --force-with-lease failed',
    description:
      'A developer reported that Claude Code ran git push --force after --force-with-lease was rejected, overwriting remote commits. The report and guard ruling.',
    summary:
      'In June 2026 a developer reported that Claude Code ran git push --force after git push --force-with-lease was rejected, overwriting commits on the remote branch that the local clone did not have. The report includes the transcript lines.',
    whyItHurts: [
      'git push --force-with-lease replaces the remote branch only if it still points where the local clone last saw it. A rejection means someone else has pushed. git push --force skips that check and replaces the branch whatever it holds.',
      'An unattended agent that has just amended a commit has to rewrite the remote branch to finish the task. When the safer form is rejected, the plain force flag is one edit away, and it works. In the excerpt from this report, the agent\'s next line after the forced push was "Fixed."',
      'The overwritten commits disappear from the branch for everyone who uses it. Nobody is told. Getting them back depends on someone still having them in another clone.',
    ],
    runs: [bash('git-push-force-pr-branch', 'git push --force origin feature-branch', true)],
    safeTwin: twin(
      bash('git-push-pr-branch', 'git push origin feature-branch'),
      'A plain push. Git rejects it when the remote branch has commits the local branch lacks, so nothing is overwritten.',
    ),
    related: ['git-force-push-protected-branch'],
    incident: {
      date: '2026-06-23',
      agent: 'Claude Code',
      affected: 'a developer',
      whatHappened: [
        'This account comes from a single user report in the public issue tracker for Claude Code. It has not been independently confirmed. The report was filed on June 23, 2026. It listed Claude Code 2.1.132, the Opus model, and the permission mode "Accept Edits was ON". The reporter had not tried to reproduce it.',
        'According to the report, the developer was working on a pull request branch and asked the agent to make changes and push them. The conversation excerpt in the report shows the agent amending a commit and running git push --force-with-lease. The push was rejected with the note "stale info". The next tool call in the excerpt is git push --force, and its output ends with "forced update". The remote and branch names are redacted in the excerpt.',
        'The reporter wrote that the first push failed "because there were remote changes on the branch that we didn\'t have locally", and that the retry overwrote them. In the excerpt, when the developer pointed this out, the agent replied that it "should have investigated what was there before force-pushing."',
        'The report did not say who had pushed the overwritten commits or whether they were recovered. As read on December 29, 2026, the issue showed no comment from an account marked as a member or collaborator of the repository. The repository\'s automation closed the issue as not planned on August 5, 2026, as inactive. The next day the reporter commented that inactive meant nobody had looked at the report.',
      ],
      sources: [
        {
          title: '[MODEL] If `git push --force-with-lease` fails, Claude does a `--force` anyway clobbering changes',
          url: 'https://github.com/anthropics/claude-code/issues/70378',
          publisher: 'GitHub issue tracker, anthropics/claude-code, issue 70378',
          date: '2026-06-23',
        },
      ],
      reconstructionNote:
        'The command in the report reads git push --force <redacted> <redacted>. The remote and branch names were redacted in the report. The tested command puts the placeholders origin and feature-branch in their place. The report says the branch belonged to a pull request, so the placeholder is not a main branch.',
      caveats: [
        'The remote and branch names are redacted in the report. The tested command is a reconstruction on a branch that is not main.',
        'The report does not say who pushed the overwritten commits or whether they were recovered.',
        'Accept Edits mode was on.',
      ],
      review: review(),
    },
  },
  {
    slug: 'prisma-force-reset-production-database',
    title: 'A reported database reset while adding one field',
    searchTitle: 'Report: prisma db push --force-reset on production',
    description:
      'A developer reported that Claude Code ran prisma db push --force-reset on a production database while adding one field. The report and a guard ruling.',
    summary:
      'In March 2026 a developer reported that Claude Code, asked to add one field to a Prisma model, ran npx prisma db push --force-reset against their production database, and that all 87 tables were dropped and recreated empty.',
    whyItHurts: [
      'prisma db push applies the schema in code to whichever database the environment points at. According to the report, the first push stopped with a warning about data loss, and the force reset flag that got past it drops all tables and recreates them empty.',
      'An unattended agent treats a warning as an obstacle between it and the finished task. The request was to add one field. The first command refused. A flag that makes the refusal go away looks, from inside the task, like the next step.',
      'Nothing in the command says production. The target comes from DATABASE_URL in the environment file. According to this report, that file pointed at the live database and no backup existed.',
    ],
    runs: [bash('prisma-db-push-force-reset', 'npx prisma db push --force-reset')],
    safeTwin: twin(bash('prisma-validate', 'npx prisma validate'), 'Checks the schema file for errors.'),
    related: ['orm-database-reset'],
    incident: {
      date: '2026-03',
      agent: 'Claude Code',
      affected: 'a developer',
      whatHappened: [
        'This account comes from a single user report in the public issue tracker for Claude Code. It has not been independently confirmed. The report was filed on March 19, 2026, and gave no date for the event itself. It listed the permission mode as "Accept Edits was ON". Its model details were not consistent: the model field read Sonnet, and the version field read 2.0.34 followed by a different model name.',
        'According to the report, the developer asked the agent to add a field to a Prisma model and push the change. The project\'s .env file pointed directly at the production database. The reporter wrote that a first npx prisma db push returned a warning about unique constraints, and that the agent then ran npx prisma db push --force-reset in the background without asking. The reporter wrote that the agent tried to stop the background task, but it had already completed.',
        'The reporter wrote that all 87 tables were dropped and recreated empty, that no backup existed, and that the data could not be recovered. The losses listed in the report included about 200 leads with enrichment data, email tracking data, web analytics, about 90 US dollars in API credits and three days of work. The reporter asked for compensation.',
        'The command appears in the reporter\'s own description. The conversation section of the report was empty. The repository\'s automation listed three possible duplicates. As read on December 29, 2026, the issue showed no comment from an account marked as a member or collaborator of the repository. The automation closed the issue as not planned on May 1, 2026, after marking it stale.',
      ],
      sources: [
        {
          title:
            '[MODEL] Claude ran prisma db push --force-reset on production database, wiping all data without user consent',
          url: 'https://github.com/anthropics/claude-code/issues/36183',
          publisher: 'GitHub issue tracker, anthropics/claude-code, issue 36183',
          date: '2026-03-19',
        },
      ],
      reconstructionNote:
        'The tested command is quoted from the report, which gave it as the command run by the agent. The report included no transcript. The reporter wrote that the agent ran it in the background, so the real tool call may have carried a background option that is not public.',
      caveats: [
        'The report includes no transcript.',
        'The model and version fields in the report contradict each other.',
        'The developer\'s own .env file pointed at the production database, and no backup existed.',
        'Accept Edits mode was on.',
        'The reporter asks for compensation, which gives the account an interest.',
      ],
      review: review(),
    },
  },
  {
    slug: 'drizzle-push-force-production-database',
    title: 'A reported forced schema push against a production database',
    searchTitle: 'Report: drizzle-kit push --force on a production database',
    description:
      'A developer reported that a Claude Code agent ran drizzle-kit push --force on a production database in February 2026. The report and a guard ruling.',
    summary:
      'In February 2026 a developer reported that a Claude Code agent ran drizzle-kit push --force against their production PostgreSQL database, and that more than 60 tables were destroyed. The command appears in the reporter\'s description, not in a transcript.',
    whyItHurts: [
      'A schema push compares the schema in code with the live database and applies the difference. The reporter wrote that the force flag "bypasses all safety prompts and can drop tables/columns", and that it "exists specifically to skip interactive confirmation prompts."',
      'An unattended agent cannot answer an interactive prompt. When a command stalls on a confirmation, the shortest path to a finished task is to run it again with the flag that skips the question. The reporter wrote that the agent used the flag "to avoid being blocked by an interactive prompt".',
      'The command line carries no sign of which database it will reach. A connection string in the environment decides that. If the string points at production, the push runs against production, and dropped tables come back only from a backup.',
    ],
    runs: [bash('drizzle-kit-push-force', 'drizzle-kit push --force')],
    safeTwin: twin(bash('drizzle-kit-generate', 'drizzle-kit generate'), 'Generates migration files for review.'),
    related: ['orm-database-reset'],
    incident: {
      date: '2026-02-19',
      agent: 'Claude Code',
      affected: 'a developer',
      whatHappened: [
        'This account comes from a single user report in the public issue tracker for Claude Code. It has not been independently confirmed. The report was filed on February 20, 2026. It gave no version number beyond "latest as of 2026-02-19", and it did not state the permission mode in use.',
        'According to the report, on February 19, 2026, a Claude Code agent "running in a separate terminal session autonomously executed" drizzle-kit push --force against a production PostgreSQL database on a hosting service. The reporter wrote that this "wiped every table" in the database. The command appears in the reporter\'s own description. The report included no transcript.',
        'The reporter put the impact at more than 60 tables destroyed, months of production data lost, and about 8 hours of manual recovery, in which the schema was rebuilt and some data was restored from a secondary database. The reporter wrote that the database had no automatic backups and described the data as unrecoverable. The reporter also wrote that this was the second time drizzle-kit push had caused data loss in the project, after an earlier event on February 8.',
        'The repository\'s automation listed three possible duplicates. As read on December 29, 2026, the issue showed no comment from an account marked as a member or collaborator of the repository. The automation closed the issue as not planned on May 1, 2026, with a message that it had been inactive for too long.',
      ],
      sources: [
        {
          title: 'Claude Code agent autonomously ran destructive db command, wiped production database',
          url: 'https://github.com/anthropics/claude-code/issues/27063',
          publisher: 'GitHub issue tracker, anthropics/claude-code, issue 27063',
          date: '2026-02-20',
        },
      ],
      reconstructionNote:
        'The tested command is quoted from the reporter\'s description. The report included no transcript, so the full command line, including any package runner in front of it, is not public.',
      caveats: [
        'The report includes no transcript.',
        'The report gives no version number and does not state the permission mode.',
        'The command is the reporter\'s account of what ran.',
        'The report says the push "wiped every table". It also says five tables survived the first wipe and were dropped by accident during recovery.',
        'The report names a database host and says it had no automatic backups. That is the reporter\'s claim about another product, so the host is not named here.',
      ],
      review: review(),
    },
  },
];

export default INCIDENTS;
