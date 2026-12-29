import { createRoot } from 'react-dom/client';
import { AppTopBar } from '../src/components/editorial/AppTopBar.tsx';
import { DialogueDrawerProvider } from '../src/components/dialogue/DialogueDrawerProvider.tsx';
import '../src/styles/index.css';

const rootEl = document.querySelector('main');
if (!rootEl) {
  throw new Error('Root <main> element not found.');
}

const noop = () => undefined;

createRoot(rootEl).render(
  <DialogueDrawerProvider offline={false}>
    <div className="min-h-screen bg-[var(--qiandu-paper)] text-[var(--qiandu-ink)]">
      <AppTopBar
        route="/"
        isOffline={false}
        searchQuery=""
        onSearchQueryChange={noop}
        showSearch={false}
        showReview={false}
      />
      <section className="mx-auto max-w-[1140px] p-6 font-sans text-sm text-[var(--qiandu-muted)]">
        书架测试页
      </section>
    </div>
  </DialogueDrawerProvider>,
);
