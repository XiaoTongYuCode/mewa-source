import React from 'react';
import ReactDOM from 'react-dom/client';
import App from '../../src/App';
import { UIProvider } from '../../src/components/UIProvider';
import { setLanguagePreference } from '../../src/lib/i18n';
import { actorId, initialConversationId, snapshotLocale } from './fixture';
import '../../src/styles.css';
import '../../src/components/app-chrome.css';
import '../../src/theme.css';

// This server has its own loopback origin. The production router and the entire
// product tree render unchanged, using fixture transport resolved by serve.ts.
history.replaceState(null, '', `/chat/${initialConversationId}?lang=${snapshotLocale}`);
setLanguagePreference(snapshotLocale);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <UIProvider><App actorId={actorId} /></UIProvider>
  </React.StrictMode>,
);
