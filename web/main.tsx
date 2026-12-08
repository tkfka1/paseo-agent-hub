import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

// Apply the saved theme before the first paint.
try {
  const t = JSON.parse(localStorage.getItem("agent-hub:theme") ?? "null")?.mode;
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {
  /* default: follow the OS */
}
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./vendor/hkaiservice.css";
import "./styles.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/layout.css";
import "./styles/widgets.css";
import "./styles/favorites.css";
import "./styles/records.css";
import "./styles/usage.css";
import "./styles/terminal.css";
import "./styles/automation.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
