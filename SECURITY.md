# Security Policy

> **Upstream & Original Author Attribution**:  
> TryDesk is originally created and owned by **DrWeabo** ([https://trydesk.ai.id/](https://trydesk.ai.id/)), © 2026 DrWeabo, open source (`AGPL-3.0`), upstream `v1.4.5`.  
> This repository (`RS Mutiara Sukma Edition`) is an internal IT/SIRS fork compliant with `AGPL-3.0`.

## Supported Versions

Only the active internal release line (`1.3.8-SIRS-*`) and the latest commit on `rsms-edition` / `main` receive security updates.

| Version | Supported |
| :--- | :--- |
| `1.3.8-SIRS-*` | Yes |
| `< 1.3.8` | No |

## Security Architecture Highlights

TryDesk (RS Mutiara Sukma Edition) enforces defense-in-depth across desktop, mobile, and signaling/fleet infrastructure:

1. **Zero-Knowledge / Server-Blind Access Password**:
   - Host access passwords are stored locally as salted PBKDF2-SHA256 (`150,000` iterations) hashes.
   - Authentication uses an HMAC-SHA256 challenge-response; plaintext passwords never traverse the signaling server.
2. **Fleet Admin & RBAC Isolation**:
   - SuperAdmin and Teknisi (PIC) authentication uses HMAC-SHA256 over server-issued nonces.
   - Teknisi (PIC) accounts are scoped to assigned hospital units (`units`) and cannot delete offline devices or modify global relay/tunnel settings.
3. **Signed Update Manifests**:
   - `deploy/version.json` is signed with Ed25519 offline keys (`~/.trydesk-rsms/version-signing.pem`).
   - Clients verify the Ed25519 signature against the pinned `versionPublicKey` before offering updates.
4. **Windows Service & Secure Desktop (`Winlogon`) Hardening**:
   - File transfers in `SYSTEM` service mode are strictly isolated to the signed-in user's impersonated `svc-outbox` / `Downloads\TryDesk` directories (`asUser()`).
   - Remote input on Secure Desktop (UAC / Lockscreen) is only permitted for password-authenticated or authorized IT Fleet Admin sessions.
5. **Network & Transport**:
   - Smart Reach prioritizes internal hospital LAN/inter-VLAN routes before falling back to Cloudflare TURN (`tls`/`udp`/`tcp`) with short-lived HMAC credentials.
   - Strict `Origin` validation and per-IP/per-socket flood rate limiting on the signaling server.

## Reporting a Vulnerability

If you discover a security vulnerability, **do not** open a public GitHub issue with exploit details.

Please report it privately to the **IT / SIRS Security Team (RS Mutiara Sukma)**:
- **GitHub**: Open a private Security Advisory on [`diona-katzlein/TryDesk`](https://github.com/diona-katzlein/TryDesk/security/advisories)
- **Internal Contact**: Unit IT / SIRS — RS Mutiara Sukma (Mataram, NTB)

Include:
- Affected component (`src/main.js`, `server/signaling-server.js`, `server/fleet-manager.js`, `mobile/`, or native helper)
- Steps to reproduce or proof-of-concept
- Potential impact

We will acknowledge receipt within 48 hours and coordinate a fix before public disclosure.
