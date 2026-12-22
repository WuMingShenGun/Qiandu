import React from 'react';
import { createRoot } from 'react-dom/client';
import { ReviewPage } from '../src/components/ReviewPage.tsx';

createRoot(document.querySelector('main')!).render(
  <ReviewPage isOffline={false} />,
);
