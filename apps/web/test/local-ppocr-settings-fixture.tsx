import { createRoot } from 'react-dom/client';
import { OcrSettingsPanel } from '../src/components/OcrSettingsPanel.tsx';

const rootEl = document.querySelector('main');
if (!rootEl) {
  throw new Error('Missing <main> mount node');
}
createRoot(rootEl).render(<OcrSettingsPanel />);
