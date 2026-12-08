# Contributing to TryDesk (RS Mutiara Sukma Edition)

Thank you for contributing to TryDesk! This repository maintains an internal enterprise remote-desktop & fleet-management edition tailored for **IT / SIRS RS Mutiara Sukma**, based on the original **TryDesk** project by **DrWeabo** ([https://trydesk.ai.id/](https://trydesk.ai.id/), © 2026 DrWeabo, open source `AGPL-3.0`, upstream `v1.4.5`).

## Development Setup

1. **Prerequisites**:
   - Node.js 20+ and npm
   - Windows 10/11 (for Electron desktop client & native C++ helpers)
   - Java 21 + Android SDK (only if building the Android APK via `mobile/`)
2. **Install dependencies**:
   ```bash
   npm install
   ```
3. **Run locally**:
   ```bash
   npm run local
   ```

## Coding & Security Guidelines

- **Never commit secrets**: Do not commit `.env`, `*.pem`, `*.key`, `*.jks`, `*.keystore`, `DAFTAR_PASSWORD_RSMS.md`, or production `server-settings.json` / `fleet-data.json`.
- **Input & Path Validation**:
  - All IPC handlers in `src/main.js` must validate `fromMain(e)` and sanitize file paths.
  - All WebSocket messages in `server/signaling-server.js` and `server/fleet-manager.js` must enforce role checks (`superadmin` vs `teknisi`) and length/type bounds.
- **UI/UX Standards**:
  - Keep the interface free of internal backend/file-path leaks and avoid placing raw technical identifiers in user-facing error messages.
- **Syntax & Build Verification**:
  Before committing, verify modified JavaScript files:
  ```bash
  node --check src/main.js
  node --check src/renderer/app.js
  node --check server/signaling-server.js
  node --check server/fleet-manager.js
  ```

## Pull Request Process

1. Branch from `rsms-edition` (or `main`) using a descriptive name (e.g., `fix/security-ipc-check` or `feat/smart-reach`).
2. Keep commits focused and atomic.
3. Describe the **why**, **what**, and **how to verify** in your pull request description.
