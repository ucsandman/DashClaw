import DecisionBadge from './DecisionBadge';
import type { PackRow } from './verdicts';

function samePolicies(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * Pack, both answers, risk score and matched policy for one run. "As
 * installed" is the pack the way the product installs it. "On the Short List"
 * is the same pack with its lines on the Short List: "Same" when the decision
 * does not change, "Not applicable" where the data has no such answer.
 *
 * One semantic table: at phone width each row reflows into a stacked block
 * and the column headers move inline, so nothing scrolls sideways.
 */
export default function VerdictTable({ rows, caption }: { rows: PackRow[]; caption: string }) {
  if (rows.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface-secondary">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="hidden sm:table-header-group">
          <tr className="border-b border-border bg-surface-tertiary">
            <HeaderCell>Pack</HeaderCell>
            <HeaderCell>As installed</HeaderCell>
            <HeaderCell>On the Short List</HeaderCell>
            <HeaderCell align="right">Risk score</HeaderCell>
            <HeaderCell>Matched policy</HeaderCell>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ pack, installed, shortListed }) => {
            const sameDecision = shortListed !== null && shortListed.decision === installed.decision;
            const shortListState = shortListed === null ? 'na' : sameDecision ? 'same' : shortListed.decision;
            const riskDiffers = shortListed !== null && shortListed.riskScore !== installed.riskScore;
            const policiesDiffer =
              shortListed !== null && !samePolicies(shortListed.matchedPolicies, installed.matchedPolicies);
            return (
              <tr
                key={pack.id}
                data-pack={pack.id}
                className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 border-b border-border px-4 py-3.5 last:border-b-0 sm:table-row sm:px-0 sm:py-0"
              >
                <th scope="row" className="col-span-2 font-semibold text-text-primary sm:px-4 sm:py-3 sm:align-top">
                  <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="sm:whitespace-nowrap">{pack.name}</span>
                    {pack.isDefault ? <PackTag>Default</PackTag> : null}
                    {pack.kind === 'mode' ? <PackTag>Mode</PackTag> : null}
                  </span>
                </th>
                <td data-col="installed" className="contents sm:table-cell sm:px-4 sm:py-3 sm:align-top">
                  <MobileLabel>As installed</MobileLabel>
                  <span>
                    <DecisionBadge decision={installed.decision} />
                  </span>
                </td>
                <td
                  data-col="short-list"
                  data-short-list={shortListState}
                  className="contents sm:table-cell sm:px-4 sm:py-3 sm:align-top"
                >
                  <MobileLabel>On the Short List</MobileLabel>
                  <span>
                    {shortListed === null ? (
                      <span className="text-xs text-text-tertiary">Not applicable</span>
                    ) : sameDecision ? (
                      <span className="text-xs text-text-tertiary">Same</span>
                    ) : (
                      <DecisionBadge decision={shortListed.decision} />
                    )}
                  </span>
                </td>
                <td
                  data-col="risk"
                  className="contents text-text-secondary sm:table-cell sm:px-4 sm:py-3 sm:text-right sm:align-top"
                >
                  <MobileLabel>Risk score</MobileLabel>
                  <span>
                    <span className="font-mono text-xs tabular-nums sm:text-sm">{installed.riskScore}</span>
                    {riskDiffers && shortListed ? (
                      <span className="ml-2 whitespace-nowrap text-xs text-text-tertiary sm:ml-0 sm:block">
                        <span className="font-mono tabular-nums text-text-secondary">{shortListed.riskScore}</span> on
                        the Short List
                      </span>
                    ) : null}
                  </span>
                </td>
                <td
                  data-col="policy"
                  className="contents text-text-secondary sm:table-cell sm:px-4 sm:py-3 sm:align-top"
                >
                  <MobileLabel>Matched policy</MobileLabel>
                  <span className="[overflow-wrap:anywhere]">
                    {policiesDiffer && shortListed ? (
                      <>
                        <PolicyLine label="As installed" policies={installed.matchedPolicies} />
                        <PolicyLine label="On the Short List" policies={shortListed.matchedPolicies} />
                      </>
                    ) : (
                      <PolicyNames policies={installed.matchedPolicies} />
                    )}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PolicyNames({ policies }: { policies: string[] }) {
  return policies.length > 0 ? <>{policies.join(', ')}</> : <span className="text-text-tertiary">None</span>;
}

function PolicyLine({ label, policies }: { label: string; policies: string[] }) {
  return (
    <span className="block">
      <span className="text-xs text-text-tertiary">{label}: </span>
      <PolicyNames policies={policies} />
    </span>
  );
}

/** The column heading, shown inline at phone width where the header row is hidden. */
function MobileLabel({ children }: { children: React.ReactNode }) {
  return <span className="text-xs text-text-tertiary sm:hidden">{children}</span>;
}

function PackTag({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded border border-border-hover px-1.5 py-px font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-text-tertiary">
      {children}
    </span>
  );
}

function HeaderCell({ children, align = 'left' }: { children: React.ReactNode; align?: 'left' | 'right' }) {
  return (
    <th
      scope="col"
      className={`whitespace-nowrap px-4 py-2.5 font-mono text-[10px] font-semibold uppercase tracking-[0.18em] text-text-tertiary ${
        align === 'right' ? 'text-right' : ''
      }`}
    >
      {children}
    </th>
  );
}
