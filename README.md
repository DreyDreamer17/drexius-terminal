<div align="center">

<img src="docs/images/logo.png" alt="DrexiusTerminal" width="104" />

# DrexiusTerminal

**A local-first, secure, open-source terminal workspace — and a Termius alternative.**

Terminals, SSH & SFTP, serial ports, tunnels, an encrypted SQLCipher vault, and a
multi-provider AI copilot — on your desktop, on your phone, and entirely under your control.

[![Tests](https://img.shields.io/badge/tests-passing-3DDC84?logo=rust&logoColor=white)](https://github.com/DreyDreamer17/drexius-terminal)
[![Release](https://img.shields.io/badge/release-v0.6.0-238636?logo=github&logoColor=white)](https://github.com/DreyDreamer17/drexius-terminal/releases/tag/v0.6.0)
[![Downloads](https://img.shields.io/github/downloads/DreyDreamer17/drexius-terminal/total?color=blue&label=downloads&logo=github)](https://github.com/DreyDreamer17/drexius-terminal/releases)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue.svg)](./LICENSE)
[![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![Tailwind](https://img.shields.io/badge/Tailwind-4-38BDF8?logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
![Platforms](https://img.shields.io/badge/platforms-Android%20%7C%20Linux%20%7C%20Windows%20%7C%20macOS-3DDC84?logo=linux&logoColor=white)

<p align="center">
  <a href="https://dreydreamer17.github.io/drexius-terminal/"><b>🌐 Try Live Browser Demo</b></a> &nbsp;•&nbsp;
  <a href="#downloads"><b>📥 Direct Downloads</b></a> &nbsp;•&nbsp;
  <a href="#screenshots">📸 Screenshots</a> &nbsp;•&nbsp;
  <a href="#documentation">📖 Documentation</a>
</p>

</div>

<p align="center">
  <img src="docs/images/preview.webp" alt="DrexiusTerminal in action" width="900">
</p>

<p align="center"><sub>
  Every screenshot below is the real application, captured from the browser-preview build.
</sub></p>

---

## Downloads

> [!IMPORTANT]
> **What's New in v0.6.0:**
> - **Suggestion Dropdown & Ghost Engine Overhaul:** A ranked dropdown under the prompt (desktop, live as you type, substring matching, ↑/↓ navigation, Enter to run / Tab to fill) sharing one multiplicative frecency/context engine with ghost suggestions — cwd affinity, starred and sequence bonuses, and Esc-dismissal learning included.
> - **Snippets Dock, Tab Rename & Shortcut Precedence (#68/#69):** Snippets dock resizable on the right beside the AI panel instead of overlaying the terminal, double-click to rename any tab (with optional preset tab names for layout splits), and your own shortcut bindings now win over built-in Cmd+T/Ctrl+T with a rebindable duplicate-tab shortcut.
> - **External Links, Bundled Fonts & OSC 52 Clipboard (#61/#62/#65):** Terminal hyperlinks and port-forward banners open in the system browser via the opener plugin (http/https allowlisted), popular terminal fonts (Fira Code, Cascadia, Source Code Pro, Roboto Mono, Inconsolata, Ubuntu Mono) are bundled so family selection always renders, and remote TUIs get full OSC 52 clipboard support.
> - **Android & Mobile Polish (#64):** Native system-bar inset reservation so bottom chrome clears the navigation buttons, larger touch selection handles with word-snapped long-press selection, and hover-revealed row actions (snippets, keychain, logs) now visible on touch screens.
> - **Linux WebKitGTK GPU Glyph Rendering Fix:** Fixes blank/invisible terminal text on Linux WebKitGTK 2.50–2.54+ (Wayland DMA-BUF) when reopening a restored single-tab session while keeping full WebGL2 + DMA-BUF hardware acceleration enabled, plus `LaunchSplash` WebGL deferral and font preloading.
> - **1-Click Zero-Downtime Deployment Manager (#49):** Deploy Git/Docker/systemd/Node apps with atomic release swaps, health checks, live streaming logs, and instant rollback.
> - **Context-Aware Ghost Suggestions & Paste History Capture:** Smarter inline autosuggestions ranked by host, directory (`cwd`), bookmarks, and frequency with `Ctrl+→` word-by-word accept, live cross-tab sync, SQLite deduplication (`run_count`), and full bracketed/multi-line paste recording.
> - **Cross-Platform `Alt` & macOS Option-as-Meta Support (#60):** Full shell `Alt+.` (yank last argument), Readline word-editing shortcuts, configurable macOS Left/Right/Both Option-as-Meta setting, and mobile extended keypad Meta keys.
> - **Android System Back Gesture & Predictive Back:** Native edge-swipe back navigation with Android 13+ Predictive Back support that cleanly unwinds dialogs, drawers, sheets, SFTP, and tabs instead of abruptly exiting the app.
> - **Light Theme Engine & Tab/Wallpaper Polish:** Full light-mode UI theming (`Catppuccin Latte`, `Solarized Light`, custom light themes) with ANSI contrast protection, `Ctrl+Tab` / `Ctrl+PageUp/Down` / `Ctrl+1–9` tab switching, WebGL reconnect/split resync fixes, and flicker-free wallpaper rendering without black boxes or tab-switch flashes.

Pre-built binaries for **v0.6.0**:

| Platform | Format | Architecture | Direct Download | Notes |
|:---|:---|:---|:---|:---|
| **Android** | `.apk` | ARM64 *(Recommended)* | [**Download APK (ARM64)**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal-arm64.apk) *(18.5 MB)* | Install directly on phone or tablet ([Universal APK](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal-universal.apk) *(48 MB)*) |
| **Windows** | `.exe` (Setup) | x86_64 | [**Download Setup.exe**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_x64-setup.exe) *(6.32 MB)* | Standard installer ([.msi](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_x64_en-US.msi) *(8.05 MB)*) |
| **macOS** | `.dmg` | Apple Silicon (M1/M2/M3/M4) | [**Download DMG (Apple Silicon)**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_aarch64.dmg) *(9.02 MB)* | Drag & drop to Applications ([.tar.gz](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_aarch64.app.tar.gz) *(8.34 MB)*) |
| **macOS** | `.dmg` | Intel (x86_64) | [**Download DMG (Intel)**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_x64.dmg) *(9.01 MB)* | Drag & drop to Applications ([.tar.gz](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_x64.app.tar.gz) *(8.36 MB)*) |
| **Linux** | `.AppImage` | x86_64 | [**Download AppImage**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_amd64.AppImage) *(82.8 MB)* | Standalone executable (`chmod +x`) |
| **Linux** | `.deb` | x86_64 | [**Download .deb**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal_0.6.0_amd64.deb) *(8.32 MB)* | Debian, Ubuntu, Linux Mint |
| **Linux** | `.rpm` | x86_64 | [**Download .rpm**](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/DrexiusTerminal-0.6.0-1.x86_64.rpm) *(8.32 MB)* | Fedora, RHEL, openSUSE |

> Checksums and release notes are available on the [GitHub Releases](https://github.com/DreyDreamer17/drexius-terminal/releases/tag/v0.6.0) page. Android signatures can be verified with [SHA256SUMS-android.txt](https://github.com/DreyDreamer17/drexius-terminal/releases/download/v0.6.0/SHA256SUMS-android.txt).

> [!NOTE]
> **🍎 Apple MacBook / macOS Users (M1/M2/M3/M4 & Intel — First Launch):**
> Because open-source community builds are not notarized with a paid Apple Developer certificate, macOS Gatekeeper flags browser downloads (`com.apple.quarantine`) with ***"DrexiusTerminal.app is damaged and can't be opened."***
>
> After dragging `DrexiusTerminal.app` into `/Applications`, run this once in **Terminal** to clear the quarantine flag and launch normally:
> ```bash
> xattr -cr /Applications/DrexiusTerminal.app && codesign --force --deep --sign - /Applications/DrexiusTerminal.app
> ```

---

## Try it in 60 seconds

### 🌐 Instant Web Sandbox (No install needed)
You can test the full Drexius Terminal workspace right inside your browser without installing anything:

👉 **[Launch Live Browser Demo](https://dreydreamer17.github.io/drexius-terminal/)**

It is the same React UI, wired to a simulated shell, a virtual filesystem, and a WebCrypto-encrypted vault held in `localStorage`. Nothing leaves your machine.

---

### Run locally from source

```bash
git clone https://github.com/DreyDreamer17/drexius-terminal.git
cd drexius-terminal
npm install
npm run dev
```

Open <http://localhost:5173>, create a vault with any password, and you are in. Nothing
leaves your machine.

> The browser preview is a **demo**, not a security boundary: it encrypts the demo vault with
> WebCrypto AES-256-GCM in `localStorage` and runs SSH sessions in a local sandbox. Build the
> Tauri app for real connections, the OS keychain, and the SQLCipher vault.

For the real thing — real SSH, real keychain, real vault file:

```bash
npm run tauri:dev      # desktop app
npm run tauri:build    # installable bundle
```

---

## Screenshots

| | |
|---|---|
| **Vault-first entry** — the app opens on a locked vault. A master password never touches disk in the clear, and a one-time Emergency Recovery Key is generated for you.<br><img src="docs/images/lock-screen.png" alt="Lock screen"> | **Encrypted relay sync** — bring your own relay. The seed is a random 32 bytes inside SQLCipher, never password-derived, and the relay only ever sees ciphertext.<br><img src="docs/images/sync-relay.png" alt="Encrypted relay sync"> |
| **One workspace, many protocols** — multi-pane splits, jump hosts, local PTY, serial UART and tunnels, all in a single tab bar.<br><img src="docs/images/terminal.png" alt="Terminal workspace"> | **A copilot that reads your terminal** — Ollama-compatible, risk-classified suggestions, and secrets scrubbed before anything is sent.<br><img src="docs/images/ai-assistant.png" alt="AI assistant"> |
| **Hosts and secrets, vault-backed** — profiles, groups, inline secrets and reusable identities, encrypted at rest.<br><img src="docs/images/hosts.png" alt="Host sidebar"> | **SFTP without the terminal** — a graphical remote and local file manager, with a code editor, transfer queue and wrapped-line editing.<br><img src="docs/images/sftp-browser.png" alt="SFTP browser"> |
| **Pair a device over the LAN** — X25519 key exchange plus a 6-digit PIN. The PIN is only an HKDF salt and is never transmitted.<br><img src="docs/images/pairing.png" alt="Device pairing"> | **Recovery you control** — a 128-bit Emergency Recovery Key, shown once, downloadable, and never stored in the clear.<br><img src="docs/images/recovery-kit.png" alt="Emergency recovery kit"> |

### Mobile experience

**Mobile is a first-class layout, not a squeeze.** Below 768 px the workspace becomes a
five-tab app: a Termius-style full-screen terminal with a session bar and an extended
keypad, bottom drawers for AI, snippets, keypad and history, pinch-to-zoom font sizing,
long-press word selection with draggable handles, and CTRL/ALT latches.

Native Android builds and the mobile shell, its capabilities and the
physical-device release checklist are documented in **[docs/mobile-ui.md](docs/mobile-ui.md)**.

| Mobile Vault Unlock | Host & Identity Manager | Full-Screen Terminal |
|:---:|:---:|:---:|
| <img src="docs/images/mobile-lock.png" alt="Mobile lock screen" width="260"> | <img src="docs/images/mobile-hosts.png" alt="Mobile hosts" width="260"> | <img src="docs/images/mobile-terminal.png" alt="Mobile terminal" width="260"> |
| *Touch-friendly master vault unlock* | *Quick connect, identities & saved hosts* | *Accessory keypad, session bar & virtual keys* |


---

## What you get

### ⚡ Performance & resource footprint

Drexius Terminal is engineered with **Tauri 2 (Rust) and native WebKit** rather than Electron (Chromium + Node.js). 

Empirical baseline running side-by-side on Linux (Arch Linux, x86_64):

| Metric | Termius *(Electron)* | Drexius Terminal *(Tauri + Rust)* | Difference |
|:---|:---:|:---:|:---:|
| **ANSI Color Throughput** | **1.37 MB/s** | **7.53 MB/s** | **5.5x faster throughput** 🚀 |
| **Raw Text Throughput** | **1.77 MB/s** | **3.67 MB/s** | **2.1x faster** ⚡ |
| **30k Line Buffer Drain Time** | **2.34s** *(1.62s user CPU)* | **0.77s** *(0.24s user CPU)* | **3.0x faster (6.6x less CPU churn)** |
| **Physical RAM (RSS)** | **~1,212 – 1,371 MB** *(~1.3 GB)* | **~201 MB** *(flat, non-leaking)* | **~6x less RAM** 🚀 |
| **Idle / Background CPU** | **10.2% – 78%** *(up to 155% bursts)* | **~1.2% – 2.7%** | **~10x to 40x less CPU** |
| **Process Count** | **10 processes** | **2 processes** | **5x fewer processes** |
| **Telemetry / Tracking** | Sentry IPC & Crashpad handlers | **0% (Local-first)** | **100% Private & offline** |

<details>
<summary><b>🔍 How to reproduce these benchmarks on your own system</b></summary>

**1. Live Resource Monitor (RAM & CPU):**
With both applications running, execute:
```bash
ps -eo rss,pcpu,comm,args | awk '
/[d]rexius/ {dm+=$1; dc+=$2}
/[t]ermius/ {tm+=$1; tc+=$2}
END {
  printf "Drexius: %.0f MB RAM, %.1f%% CPU\n", dm/1024, dc
  printf "Termius: %.0f MB RAM, %.1f%% CPU\n", tm/1024, tc
}'
```

**2. 5-Second Colored ANSI Throughput Test:**
Run inside each terminal to test escape sequence parsing and GPU draw calls:
```bash
(timeout 5s yes $'\e[32m[OK]\e[0m \e[1;34mINFO\e[0m: Rendering throughput benchmark line 1234567890' | tee /dev/tty) | wc -c | awk '{printf "\nANSI Rendered: %.2f MB (%.2f MB/s)\n", $1/1048576, ($1/1048576)/5}'
```

**3. 5-Second Raw ASCII Throughput Test:**
Run inside each terminal to measure PTY buffer stream bandwidth:
```bash
(timeout 5s yes "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" | tee /dev/tty) | wc -c | awk '{printf "\nRendered: %.2f MB (%.2f MB/s)\n", $1/1048576, ($1/1048576)/5}'
```

</details>

### Terminal engine

Full **xterm.js 6** with the WebGL renderer (automatic DOM fallback on context loss),
bracketed paste, OSC-7 cwd tracking, session auto-resume, ghost-text autosuggestions,
reverse search, a searchable scrollback, and broadcast input across every open pane.

### Protocols and shells

| | |
|---|---|
| **SSH & jump hosts** | One dedicated OS thread per session via libssh2, fail-closed TOFU host-key verification, keep-alive monitoring, multi-hop `ProxyJump`. |
| **SFTP** | Its own blocking connection, so a 2 GB transfer never stalls the interactive shell. |
| **Local PTY** | Native local shells via `portable-pty`, with automatic child reaping. |
| **Serial UART** | Real hardware serial ports via `serialport` — baud rate, data bits, parity, stop bits. |
| **Port forwarding** | Local, remote (reverse) and dynamic SOCKS5 tunnels, including an SSH-tunnelled proxy for AI traffic. |

### Infrastructure integrations

- **Tailscale** — discover tailnet devices from the local `tailscale` CLI or the Tailscale
  REST API, and import them as host profiles in one step.
- **NetBird** — discover overlay mesh network peers via the local `netbird` CLI or Management REST
  API (including self-hosted control planes), importing them directly into your vault with latency and tag info.
- **Cloud Fleet Sync** — import cloud instances, droplets, and LXC containers directly from Hetzner
  Cloud, DigitalOcean, and Proxmox VE clusters with real-time power state tracking.
- **Docker** — list containers, run lifecycle actions and read logs, on the local machine or
  on any saved SSH host.

### Security and the encrypted vault

- **SQLCipher AES-256 store** — PBKDF2 deliberately bypassed in favour of a high-memory
  **Argon2id** key derivation; the derived key is handed to SQLCipher as a raw hex key.
- **OS keychain integration** — optional master-password storage in macOS Keychain,
  Windows Credential Manager or Linux Secret Service, with biometric unlock. Opt-in only,
  and never probed on startup.
- **Secret hygiene** — pattern-based redaction across command history, session snapshots
  and clipboard ingestion, so secrets do not end up in the wrong place.
- **LAN enrollment and relay sync** — X25519 + HKDF + XChaCha20-Poly1305 pairing, and a
  self-hosted relay for ongoing sync that only ever sees ciphertext.
- **Multi-vault and team bundles** — partition personal and team workspaces, and export
  encrypted `.drxvault` bundles that never leak AI settings.

### AI workspace and OpenCode

- **Multi-provider relay** — Ollama, any OpenAI-compatible API (OpenAI, DeepSeek, Groq,
  OpenRouter, custom), Anthropic, and Google Gemini.
- **Credentials that stay in Rust** — provider keys and proxy credentials live in the
  encrypted vault and are injected by the Rust relay, so the request path never carries a
  key from the WebView.
- **OpenCode agent integration** — background runs through the OpenCode CLI, locally or
  over SSH, in an isolated scratch workspace with deny-by-default tool permissions.

---

## How the security model works

The desktop app stores the vault in SQLCipher and handles SSH connections and AI HTTP
requests in **Rust**. The WebView is *not* a secret-free boundary: master passwords and
recovery codes are entered and displayed there, and host credentials are typed into
React forms. Vault *storage* and SSH *authentication* live in Rust, but the WebView must
be treated as trusted application code.

1. **Host verification** — unknown host keys require explicit approval; changed keys are
   rejected outright.
2. **AI credentials** — stored in SQLCipher and injected by the Rust relay, which
   verifies the configured provider origin before attaching a pooled credential.
3. **Master password** — *choosing* a password (creating a vault, or setting one through
   recovery) requires 8+ characters, enforced in the backend as well as the lock screen.
   *Unlocking* an existing vault keeps a lower floor on purpose, so a vault created by an
   older build can never be locked out by an upgrade.
4. **Destination policy** — the AI relay refuses loopback, RFC1918, link-local, CGNAT,
   multicast and other non-public targets, and **pins** the connection to the addresses it
   validated, so a name cannot be re-resolved to a private address between check and
   connect.
5. **OpenCode policy** — the agent runs with deny-by-default permissions, and the glob
   order of the permission template is load-bearing.

The full threat model, trust boundaries, disclosure policy and known limitations live in
**[docs/SECURITY.md](docs/SECURITY.md)**.

### Sync and pairing limitations

- LAN pairing sends a **one-time snapshot**. If the source has a relay configured, the
  encrypted transfer also enrolls a new, empty vault into its sync group (stable shared
  seed, relay URL and token). The new device has its **own local master password**.
  Pairing includes host and keychain credentials, snippets, tunnels and AI provider
  configuration **without API keys or proxy URLs**. A revoked device keeps data it
  already received.
- Ongoing relay sync requires a **[self-hosted relay](relay/README.md)**; no Drexius-hosted
  service exists. Independently created vaults — even with identical passwords — cannot
  read each other's encrypted blobs: use **Join existing vault** during setup. Synced
  tables are hosts (**including inline host secrets**), keychain, snippets, tunnels and
  vault metadata. AI configs and known-host trust stay local. The relay sees ciphertext
  plus traffic metadata; it cannot stop a device that already holds the group seed from
  reading previously synced data.
- This is an initial implementation, **not a substitute for backups**: conflict resolution
  is record-level last-writer-wins, compromised-device revocation does not rotate the
  group seed, and recovery from losing every enrolled device is not yet supported. Team
  bundles exclude AI configurations and are separate from pairing and relay sync.

---

## Documentation

| Document | What it covers |
|---|---|
| **[ARCHITECTURE.md](ARCHITECTURE.md)** | The authoritative design document: trust boundaries, SSH data path, snapshotting, vaults and sync, AI request flow, OpenCode & serial, Tailscale & Docker, and the known limitations of each. |
| **[docs/SECURITY.md](docs/SECURITY.md)** | Threat model, what is and is not protected, secret-handling rules, disclosure policy, and a per-layer security checklist. |
| **[docs/SYNC.md](docs/SYNC.md)** | Running your own relay, pairing a device, key and token rotation, backups, and the exact semantics of what syncs. |
| **[docs/AI.md](docs/AI.md)** | Provider setup, key pools and failover, proxies, prompt hygiene and redaction, the risk classifier, and the OpenCode agent. |
| **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)** | Repository layout, prerequisites, the full test matrix, browser-preview and Tauri workflows, and how releases are built and signed. |
| **[docs/mobile-ui.md](docs/mobile-ui.md)** | The responsive shell: architecture, automated checks, and the physical-device release checklist. |
| **[docs/FAQ.md](docs/FAQ.md)** | Common questions and troubleshooting, from "why is my key masked?" to "why did my SFTP transfer stall?". |
| **[relay/README.md](relay/README.md)** | Operating the reference relay implementation. |

---

## Building from source

### Prerequisites

- **Node.js** 20 or later (22.6+ for the mobile unit runner)
- **Rust** 1.77 or later
- **System libraries (Linux)**
  ```bash
  # Debian / Ubuntu / Mint
  sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libudev-dev

  # Arch Linux / Manjaro
  sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget openssl
  ```

### Commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server with the browser-preview sandbox. |
| `npm run tauri:dev` | The real desktop app against a live Rust backend. |
| `npm run typecheck` | `tsc --noEmit` across the frontend. |
| `npm run test:mobile` | Node unit tests for the mobile accessory-key pipeline. |
| `npm run test:mobile-ui` | Browser regression suite (needs `CHROMIUM_PATH`). |
| `npm run build` | Typecheck, then bundle the frontend into `dist/`. |
| `npm run tauri:build` | Produce installable desktop bundles. |
| `python3 -m unittest discover -s relay` | Run the reference relay's unit tests. |

The Rust core has its own suite — `cd src-tauri && cargo test --locked` — which is the only
place the vault, SSH and AI-relay behaviour is actually verified. See
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for the full matrix.

---

## Contributing

Issues and pull requests are welcome. Please read
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) first — it describes the repository layout, the
checks that must pass, and the conventions the Rust core follows.

Security reports are handled privately; please do not open a public issue for a
vulnerability. See [docs/SECURITY.md](docs/SECURITY.md#7-reporting-a-vulnerability).

By submitting a pull request, you agree that your contribution is licensed under the project's license and grant the maintainer the right to distribute and relicense the contribution as part of Drexius Terminal.

---

## License & trademarks

**Drexius Terminal** source code is licensed under the **GNU General Public License v3.0 only
(`GPL-3.0-only`)**. See [LICENSE](./LICENSE) for full details.

**Trademarks & branding:** the name "Drexius Terminal", the "Drexius" mark, the
`dev.drexius.terminal` application identifier, and the official Drexius Terminal logos and
artwork are proprietary trademarks of the author and are **not** licensed under the GPLv3.
You may not distribute modified or unmodified builds of this software using the Drexius
name, branding, or official logos without explicit written permission.

---

## Acknowledgements

Drexius Terminal is built on the shoulders of incredible open-source projects:

- **[OpenCode](https://github.com/opencode-ai/opencode)** (MIT) — Embedded AI coding assistant and agentic primitives.
- **[xterm.js](https://xtermjs.org/)** (MIT) — High-performance terminal rendering engine.
- **[Tauri](https://tauri.app/)** (MIT / Apache-2.0) — Lightweight, secure native desktop and mobile application framework.
- **[SQLCipher](https://www.zetetic.net/sqlcipher/)** (BSD) — Transparent AES-256 encrypted database engine.
- **[Tailscale](https://tailscale.com)** — Secure mesh networking and node discovery integration.

*Tailscale is a registered trademark of Tailscale Inc. All other product names and trademarks are property of their respective owners.*

---

<div align="center">

⭐ **Enjoying Drexius Terminal?** Give us a star on [GitHub](https://github.com/DreyDreamer17/drexius-terminal) — it helps the project grow!

</div>

