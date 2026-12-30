import type { ElementType } from 'react';
import { AlertTriangle, ChevronDown, CircleHelp, Eye, EyeOff, Hourglass, Minus, OctagonAlert } from 'lucide-react';

/**
 * What a held command really did when the agent's machine ran it in a
 * throwaway copy of the workspace. Attached by the server as `effect` on a
 * pending action. The same component renders on /approvals, /approve and
 * /decisions/[actionId], so the three surfaces cannot tell different stories.
 *
 * Two rules hold everywhere:
 * - Every string here can carry a file name or command output chosen by
 *   someone else. It is rendered as text only, after `cleanText`.
 * - "harmless" means nothing harmful was seen, never that the command is safe.
 *   It gets no green, no check mark and a fixed line saying what it is not.
 */
export interface ObservedEffectLine {
  code: string;
  level: 'harmful' | 'caution' | 'info';
  text: string;
  paths: string[];
}

export interface ObservedEffectData {
  status: 'observed' | 'partial' | 'unavailable';
  verdict: 'harmful' | 'caution' | 'harmless' | 'unknown';
  headline: string;
  /** Worst first. */
  lines: ObservedEffectLine[];
  caveat: string | null;
}

// `[overflow-wrap:anywhere]`, not `break-words`, on every string: only the former
// lets a long unbroken name shrink a flex item. With `break-words` one such name
// widened the /approvals card until Allow and Deny left the screen.

const MAX_LINES = 3;
const MAX_HEADLINE_CHARS = 160;
const MAX_TEXT_CHARS = 240;
const MAX_PATH_CHARS = 1024;

const VERDICTS: Record<ObservedEffectData['verdict'], {
  word: string; icon: ElementType; tone: string; panel: string; fallback: string;
}> = {
  harmful: {
    word: 'Harmful effect',
    icon: OctagonAlert,
    tone: 'text-error',
    panel: 'border-error/40 bg-error-subtle',
    fallback: 'The preview saw a harmful effect',
  },
  caution: {
    word: 'Check this',
    icon: AlertTriangle,
    tone: 'text-warning',
    panel: 'border-warning/30 bg-warning-subtle',
    fallback: 'The preview saw something you should check',
  },
  harmless: {
    word: 'No harm seen',
    icon: Eye,
    tone: 'text-secondary',
    panel: 'border-border-hover bg-surface-tertiary',
    fallback: 'The preview saw no harmful change',
  },
  unknown: {
    word: 'Effect not clear',
    icon: CircleHelp,
    tone: 'text-secondary',
    panel: 'border-border-hover bg-surface-tertiary',
    fallback: 'The preview could not tell what this does',
  },
};

const LEVELS: Record<ObservedEffectLine['level'], { icon: ElementType; tone: string; spoken: string }> = {
  harmful: { icon: OctagonAlert, tone: 'text-error', spoken: 'Harmful: ' },
  caution: { icon: AlertTriangle, tone: 'text-warning', spoken: 'Check: ' },
  info: { icon: Minus, tone: 'text-tertiary', spoken: '' },
};

/**
 * Untrusted text, made safe to read. Control characters and line breaks become
 * a space; invisible format characters (right to left overrides, zero width
 * characters) are dropped, so `invoice<RLO>fdp.exe` cannot pose as a PDF.
 */
export function cleanText(value: unknown, max = MAX_TEXT_CHARS): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, max * 4)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** Shorten from the left, at a folder boundary, so the file name survives. */
export function shortenPath(path: string, max: number): string {
  const chars = Array.from(path);
  if (chars.length <= max) return path;
  const tail = chars.slice(chars.length - (max - 1)).join('');
  const boundary = tail.search(/[\\/]/);
  return boundary > 0 && boundary < tail.length - 1 ? `…${tail.slice(boundary)}` : `…${tail}`;
}

/** Null when there is nothing to show, so a card without a preview is untouched. */
export function readEffect(raw: unknown): ObservedEffectData | null {
  if (!raw || typeof raw !== 'object') return null;
  const effect = raw as Record<string, unknown>;
  const status = effect.status;
  if (status !== 'observed' && status !== 'partial' && status !== 'unavailable') return null;
  const verdict = typeof effect.verdict === 'string' && Object.hasOwn(VERDICTS, effect.verdict)
    ? effect.verdict as ObservedEffectData['verdict']
    : 'unknown';
  const lines = (Array.isArray(effect.lines) ? effect.lines : []).flatMap((line): ObservedEffectLine[] => {
    const text = cleanText(line?.text);
    if (!text) return [];
    return [{
      code: typeof line.code === 'string' ? line.code : '',
      level: line.level === 'harmful' || line.level === 'caution' ? line.level : 'info',
      text,
      paths: (Array.isArray(line.paths) ? line.paths : [])
        .map((path: unknown) => cleanText(path, MAX_PATH_CHARS))
        .filter(Boolean),
    }];
  });
  return {
    status,
    verdict,
    headline: cleanText(effect.headline, MAX_HEADLINE_CHARS),
    lines,
    caveat: cleanText(effect.caveat) || null,
  };
}

/** True when a preview ran, so its result outranks the guess made from the command text. */
export function hasObservedEffect(raw: unknown): boolean {
  const effect = readEffect(raw);
  return effect !== null && effect.status !== 'unavailable';
}

/**
 * Why a call was held, without the part the effect panel already says. The
 * guard's own reason for a harmful preview is the panel's headline again.
 */
export function reasonBesideEffect(reason: unknown, raw: unknown): string {
  if (typeof reason !== 'string') return '';
  const effect = readEffect(raw);
  if (!effect || effect.status === 'unavailable') return reason;
  return reason.split('; ').filter((part) => cleanText(part, MAX_HEADLINE_CHARS * 2) !== `Preview: ${effect.headline}`).join('; ');
}

/** Every path in full, or the first `limit` shortened to `maxChars`. */
function PathList({ paths, limit = paths.length, maxChars }: { paths: string[]; limit?: number; maxChars?: number }) {
  if (paths.length === 0) return null;
  return (
    <ul className="mt-0.5 space-y-0.5">
      {paths.slice(0, limit).map((path, index) => (
        <li key={index} title={maxChars ? path : undefined} className="break-all font-mono text-xs text-secondary">
          <bdi dir="ltr">{maxChars ? shortenPath(path, maxChars) : path}</bdi>
          {/* Otherwise one example under "Drops 3 tables" reads as the whole list. */}
          {index === limit - 1 && paths.length > limit && (
            <>{' '}<span className="whitespace-nowrap font-sans text-tertiary">and more</span></>
          )}
        </li>
      ))}
    </ul>
  );
}

function EffectLine({ line, limit, maxChars }: { line: ObservedEffectLine; limit?: number; maxChars?: number }) {
  const level = LEVELS[line.level];
  const Icon = level.icon;
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon size={14} className={`mt-1 shrink-0 ${level.tone}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="[overflow-wrap:anywhere] text-primary">
          {level.spoken && <span className="sr-only">{level.spoken}</span>}
          <bdi>{line.text}</bdi>
        </p>
        <PathList paths={line.paths} limit={limit} maxChars={maxChars} />
      </div>
    </li>
  );
}

interface ObservedEffectProps {
  effect: unknown;
  /** `compact` is for the phone card: one path per line, tighter spacing. */
  variant?: 'full' | 'compact';
  className?: string;
}

export default function ObservedEffect({ effect: raw, variant = 'full', className = '' }: ObservedEffectProps) {
  const effect = readEffect(raw);
  if (!effect) return null;

  if (effect.status === 'unavailable') {
    const detail = effect.headline || effect.caveat || 'This command was not tried out first.';
    return (
      <p className={`flex items-start gap-2 text-xs text-tertiary ${className}`}>
        <EyeOff size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {!/^no preview/i.test(detail) && 'No preview. '}
          <bdi>{detail}</bdi>
        </span>
      </p>
    );
  }

  const compact = variant === 'compact';
  const maxPaths = compact ? 1 : 3;
  const maxPathChars = compact ? 34 : 72;
  const verdict = VERDICTS[effect.verdict];
  const VerdictIcon = verdict.icon;
  const unfinished = effect.status === 'partial';
  // "No harm seen" over a run that stopped halfway would say more than we know.
  const word = unfinished && effect.verdict === 'harmless' ? 'No harm seen so far' : verdict.word;

  const shown = effect.lines.slice(0, MAX_LINES);
  // The server sends a finding for a run that stopped early; say it once.
  const sayUnfinished = unfinished && !shown.some((line) => line.code === 'preview_incomplete');
  const rest = effect.lines.slice(MAX_LINES);
  const clippedPaths = shown
    .filter((line) => line.paths.length > maxPaths
      || line.paths.some((path) => shortenPath(path, maxPathChars) !== path))
    .flatMap((line) => line.paths);
  // One finding whose sentence is the headline: show its paths, not the sentence twice.
  const onlyRepeats = effect.lines.length === 1 && shown[0]!.text === effect.headline;
  const hasMore = rest.length > 0 || clippedPaths.length > 0;

  return (
    <div
      role="group"
      aria-label="Observed in a preview"
      data-effect-verdict={effect.verdict}
      className={`overflow-hidden rounded-lg border ${verdict.panel} ${compact ? 'p-3' : 'p-3 sm:p-4'} ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
        <span className={`inline-flex items-center gap-1.5 text-sm font-semibold ${verdict.tone}`}>
          <VerdictIcon size={16} className="shrink-0" aria-hidden="true" />
          {word}
        </span>
        <span className="text-xs text-tertiary">Observed in a preview</span>
      </div>

      <p className={`mt-1.5 [overflow-wrap:anywhere] font-semibold leading-snug text-white ${compact ? 'text-lg' : 'text-lg sm:text-xl'}`}>
        <bdi>{effect.headline || verdict.fallback}</bdi>
      </p>

      {sayUnfinished && (
        <p className="mt-1.5 flex items-start gap-2 text-sm text-secondary">
          <Hourglass size={14} className="mt-1 shrink-0" aria-hidden="true" />
          <span>The preview did not finish. The command may do more than this.</span>
        </p>
      )}

      {onlyRepeats && <PathList paths={shown[0]!.paths} limit={maxPaths} maxChars={maxPathChars} />}
      {shown.length > 0 && !onlyRepeats && (
        <ul className={compact ? 'mt-2 space-y-1.5' : 'mt-3 space-y-2'}>
          {shown.map((line, index) => (
            <EffectLine key={index} line={line} limit={maxPaths} maxChars={maxPathChars} />
          ))}
        </ul>
      )}

      {hasMore && (
        <details className="group">
          <summary className="inline-flex min-h-[44px] cursor-pointer select-none items-center gap-1.5 text-sm text-secondary transition-colors hover:text-white">
            <ChevronDown size={14} className="shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
            {rest.length > 0 ? `and ${rest.length} more` : 'Show all paths'}
          </summary>
          <div className="space-y-2 pb-2">
            {rest.length > 0 && (
              <ul className="space-y-2">
                {rest.map((line, index) => <EffectLine key={index} line={line} />)}
              </ul>
            )}
            {clippedPaths.length > 0 && (
              <div>
                {rest.length > 0 && <p className="text-xs text-tertiary">All paths from the list above</p>}
                <PathList paths={clippedPaths} />
              </div>
            )}
          </div>
        </details>
      )}

      {(effect.caveat || effect.verdict === 'harmless') && (
        <p className={`[overflow-wrap:anywhere] text-xs text-tertiary ${hasMore ? '' : compact ? 'mt-2' : 'mt-3'}`}>
          {effect.verdict === 'harmless' && 'A preview can miss things, so this is not a promise that the command is safe. '}
          {effect.caveat && <bdi>{effect.caveat}</bdi>}
        </p>
      )}
    </div>
  );
}
