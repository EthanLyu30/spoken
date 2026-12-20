import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import "./index.css";
import "./ui.css";
import "./learning.css";
import "./practice-surfaces.css";
import "./product-feedback.css";
import { bootstrapLocalSpeechModels } from "./lib/localSpeech/bootstrap";
import { initializeAuthSync } from "./lib/authSync";
import { initializeAsrTelemetryRecovery } from "./lib/telemetry";
import { initializeScoreRecovery } from "./lib/pronunciationSaves";
import { observePageQuality } from "./lib/pageQuality";

const cleanupAuthSync = initializeAuthSync();
const stopScoreRecovery = initializeScoreRecovery();
const stopAsrTelemetryRecovery = initializeAsrTelemetryRecovery();
observePageQuality();
if (import.meta.hot) import.meta.hot.dispose(() => {
  cleanupAuthSync();
  stopScoreRecovery();
  stopAsrTelemetryRecovery();
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);

// Download and warm local speech models only after the first paint/idle slot.
// This is deliberately fire-and-forget: cloud speech remains the live fallback.
bootstrapLocalSpeechModels();
