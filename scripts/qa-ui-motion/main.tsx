/** Local interaction fixture; served only by qa-ui-motion.ts, never a production entry. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import App from '../../src/App';
import { UIProvider } from '../../src/components/UIProvider';
import { setLanguagePreference } from '../../src/lib/i18n';
import '../../src/styles.css';
import '../../src/components/app-chrome.css';
import '../../src/theme.css';
import '../../src/components/mobile-ui.css';
setLanguagePreference('zh-CN');
createRoot(document.getElementById('root')!).render(<React.StrictMode><UIProvider><App actorId="motion-owner" /></UIProvider></React.StrictMode>);
