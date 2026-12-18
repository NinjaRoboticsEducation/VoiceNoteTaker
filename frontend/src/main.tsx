import React from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '@/i18n';
import App from '@/App';
import '@/styles/index.css';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <React.StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </React.StrictMode>,
);
