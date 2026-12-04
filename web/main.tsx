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

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
