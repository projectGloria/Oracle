# Oracle

A lightweight Windows CLI tool for querying Google AI Mode (`https://www.google.com/search?udm=50`) via a persistent, isolated local Google Chrome daemon and printing clean answers with resolved source URLs to the terminal.

## Setup

Requires **Node.js >= 18.17.0** on Windows.

1. **Install dependencies:**
   ```powershell
   npm install
   ```

2. **Install the dedicated Google Chrome binary into `./browser/`:**
   ```powershell
   npm run install-browser
   # or after adding this folder to PATH:
   oracle setup
   ```
   Use `oracle setup --force` to update or reinstall.

3. **Add this folder to your Windows `PATH`:**
   Add the repository directory (containing `oracle.cmd`) to your User `PATH` environment variable so you can run `oracle` from any terminal.

4. **First-run login / consent:**
   ```powershell
   oracle login
   ```
   A visible window of the dedicated Chrome instance will open to Google AI Mode. Sign in to your Google account and clear any consent or CAPTCHA prompts, then close the window to save the session into `./profile/`.

## Browser Isolation

Oracle uses **only** its dedicated, isolated `./browser/chrome.exe` (or an explicit `ORACLE_CHROME_PATH` override) together with its dedicated `./profile/` directory. It **never** scans, detects, or touches system-installed browsers (`Program Files`, `%LOCALAPPDATA%`, `scoop`, or `PATH`), leaving your daily browser, profiles, and passwords completely untouched.

## Usage

```powershell
# One-shot query
oracle "what is the difference between TCP and UDP"

# Literal query (even if it starts with a subcommand name)
oracle -- status of HTTP/3 adoption

# Piped stdin (stdout stays pipe-clean; spinners/status go to stderr)
echo "summarize WebAssembly GC" | oracle

# Interactive REPL (supports follow-up turns, `clear`, `exit`/`quit`/Ctrl+C)
oracle

# Daemon lifecycle
oracle start              # Start headless daemon in background
oracle start --offscreen  # Start offscreen headed daemon fallback
oracle status             # Show daemon status
oracle stop               # Gracefully stop daemon
oracle login              # Visible headed session for login/CAPTCHA/consent
oracle setup [--force]    # Download/update dedicated Chrome into ./browser/
```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `ORACLE_CHROME_PATH` | `./browser/chrome.exe` | Explicit override path to a dedicated `chrome.exe` (fails fast if missing; no system fallback). |
| `ORACLE_PROFILE_DIR` | `./profile` | Dedicated Chrome user data directory. |
| `ORACLE_PORT` | `3847` | Localhost (`127.0.0.1`) HTTP daemon port. |
| `ORACLE_IDLE_MINUTES` | `30` | Auto-shutdown after idle minutes (`0` disables idle shutdown). |
| `ORACLE_HL` | `en` | Google UI/response language (`hl` query parameter). |
| `ORACLE_GL` | *(unset)* | Optional Google region (`gl` query parameter). |

## Security Warning

- `./profile/` stores Google session cookies and browser state for this dedicated Chrome instance — treat it like sensitive credentials and never commit or share it.
- `./oracle.token` holds the per-session secret token that authenticates local control endpoints (`POST /ask`, `POST /shutdown`) on `127.0.0.1` — keep this file private to your user account.

## Disclaimer

Automated querying or scraping of Google AI Mode is unsupported, may be region- or account-gated, and may break at any time or violate Google's Terms of Service.
