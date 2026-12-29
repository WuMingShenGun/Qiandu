import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { usePairHashBootstrap } from '../src/lib/use-pair-hash-bootstrap.ts';

function PairHashHarness() {
  const [pairedCount, setPairedCount] = useState(0);
  const { pairNotice, isPairError } = usePairHashBootstrap(() => {
    setPairedCount((count) => count + 1);
  });

  return (
    <section
      data-paired-count={String(pairedCount)}
      data-pair-error={String(isPairError)}
    >
      <p data-testid="pair-notice">{pairNotice ?? 'idle'}</p>
    </section>
  );
}

const rootEl = document.querySelector('main');
if (!rootEl) {
  throw new Error('Root <main> element not found.');
}

createRoot(rootEl).render(<PairHashHarness />);
