import { createRoot } from 'react-dom/client';
import { AccessPrivacySettingsPanel } from '../src/components/AccessPrivacySettingsPanel.tsx';
import { DevicePairingModal } from '../src/components/settings/DevicePairingModal.tsx';
import '../src/styles/index.css';

const rootEl = document.querySelector('main');
if (!rootEl) {
  throw new Error('Root <main> element not found.');
}

const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') ?? 'panel';

const noop = () => undefined;

createRoot(rootEl).render(
  <div className="min-h-screen bg-[var(--qiandu-paper)] p-6 text-[var(--qiandu-ink)]">
    {mode === 'modal' ? (
      <DevicePairingModal open onClose={noop} />
    ) : (
      <AccessPrivacySettingsPanel
        authStatus={{
          authMode: 'none',
          initialized: true,
          authenticated: true,
        }}
        onAuthChanged={noop}
      />
    )}
  </div>,
);
