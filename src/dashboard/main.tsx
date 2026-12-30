import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Router } from "wouter";
import { App } from "./App";
import { Boundary } from "./components/Boundary";
import { BASE } from "./lib/base";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Routes and links are relative to the path OpenRev is served under. */}
    <Router base={BASE}>
      <Boundary>
        <App />
      </Boundary>
    </Router>
  </StrictMode>,
);
