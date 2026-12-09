import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/pages.css";
import "./styles/terminal.css";
import "./styles/files.css";
import "./styles/alerts.css";
import "./styles/scripts.css";
import "./styles/containers.css";
import "./styles/networking.css";
import "./styles/security.css";
import "./styles/assistant.css";
import "./styles/settings.css";
import { App } from "./App";
import { applyWindowChrome } from "./lib/window-chrome";

applyWindowChrome();

const container = document.getElementById("root");
if (!container) {
  throw new Error("Meridian: #root element not found");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
