import React from "react";
import ReactDOM from "react-dom/client";
import AuthGate from "./components/AuthGate";
import "./styles.css";
import "./components/app-chrome.css";
import "./theme.css";
import "./components/mobile-ui.css";
import { initializeLanguage } from "./lib/i18n";
import { UIProvider } from "./components/UIProvider";

initializeLanguage();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <UIProvider><AuthGate /></UIProvider>
  </React.StrictMode>,
);
