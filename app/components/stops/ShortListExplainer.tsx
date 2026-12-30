/**
 * One line on what the Short List is and why the default pack is narrow. The
 * cap is stated only when the page passes the product's own constant in.
 */
export default function ShortListExplainer({ cap }: { cap?: number }) {
  return (
    <>
      The Short List is the set of rules allowed to interrupt your agent
      {typeof cap === 'number' ? <>, capped at {cap}</> : null}. The default is narrow on purpose: an approval
      every ten seconds trains people to turn the guard off.
    </>
  );
}
