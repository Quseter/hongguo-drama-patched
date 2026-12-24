// Hongguo full: web shell entry. Desktop shell (later) keeps using Electron preload instead of web-bridge.
// Keep ./web-bridge first: it installs window.electronAPI before any other module touches it at import time.
import './web-bridge';
import { ensureToken } from './web-bridge';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import './index.css';
import { initializePosterSize } from './theme';

import { initializeLanguage } from './i18n';

initializePosterSize();

Promise.all([initializeLanguage(), ensureToken()]).then(() => ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
));
