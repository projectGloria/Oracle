'use strict';

function checkNodeVersion(versionString = process.versions.node) {
  const parts = String(versionString).split('.').map((n) => parseInt(n, 10) || 0);
  const [major = 0, minor = 0] = parts;
  if (major < 18 || (major === 18 && minor < 17)) {
    process.stderr.write(
      `Error: Oracle requires Node.js >= 18.17.0 (detected v${versionString}).\n`
    );
    process.exit(1);
  }
}

if (require.main === module) {
  checkNodeVersion();
}

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');

const ROOT_DIR = __dirname;
const DEFAULT_PORT = 3847;
const DEFAULT_IDLE_MINUTES = 30;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const QUERY_TIMEOUT_MS = 60000;
const GOTO_CONCURRENCY = 10;
const GOTO_TIMEOUT_MS = 1500;
const MAX_SOURCES = 20;

function log(msg) {
  process.stderr.write(`[daemon ${new Date().toISOString()}] ${msg}\n`);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function removeFileSafe(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      // ignore
    }
  }
}

/**
 * Strictly isolated browser resolution.
 * Never scans system directories (Program Files, AppData, scoop) or PATH.
 */
function resolveExecutablePath(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const envOverride =
    options.chromePathOverride !== undefined
      ? options.chromePathOverride
      : process.env.ORACLE_CHROME_PATH;

  if (envOverride && String(envOverride).trim() !== '') {
    const resolved = path.resolve(String(envOverride).trim());
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
    throw new Error(
      `ORACLE_CHROME_PATH points to a non-existent file: ${resolved}. ` +
        `Fix or unset ORACLE_CHROME_PATH (no fallback to system browsers is performed).`
    );
  }

  const browserDir = path.join(rootDir, 'browser');
  const directExe = path.join(browserDir, 'chrome.exe');
  if (fs.existsSync(directExe) && fs.statSync(directExe).isFile()) {
    return directExe;
  }

  // Check up to 2 directory levels deep inside ./browser/
  if (fs.existsSync(browserDir) && fs.statSync(browserDir).isDirectory()) {
    const found = findChromeExeRecursive(browserDir, 0, 2);
    if (found) {
      return found;
    }
  }

  throw new Error(
    `Dedicated Google Chrome not found in ${browserDir}.\n` +
      `Run "Oracle setup" (or "npm run install-browser") to automatically install it into ./browser/,\n` +
      `or set ORACLE_CHROME_PATH to a dedicated chrome.exe binary.`
  );
}

function findChromeExeRecursive(dir, depth, maxDepth) {
  if (depth >= maxDepth) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    const subDir = path.join(dir, entry.name);
    const candidate = path.join(subDir, 'chrome.exe');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    if (depth + 1 < maxDepth) {
      const nested = findChromeExeRecursive(subDir, depth + 1, maxDepth);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Builds the PowerShell script that matches ONLY processes whose:
 *  - ExecutablePath matches the dedicated executablePath (case-insensitive)
 *  - CommandLine contains --user-data-dir and the dedicated profileDir (case-insensitive)
 */
function buildReapOrphansScript(executablePath, profileDir) {
  const normExe = path.resolve(executablePath).replace(/'/g, "''");
  const normProfile = path.resolve(profileDir).replace(/'/g, "''");
  return [
    `$targetExe = '${normExe}'`,
    `$targetProfile = '${normProfile}'`,
    `$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.CommandLine -and ($_.ExecutablePath -ieq $targetExe) -and ($_.CommandLine -match '--user-data-dir') -and ($_.CommandLine.IndexOf($targetProfile, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) }`,
    `$killed = @()`,
    `foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $killed += $p.ProcessId } catch {} }`,
    `Write-Output ($killed -join ',')`,
  ].join('; ');
}

function reapOrphanBrowsers(executablePath, profileDir) {
  if (process.platform !== 'win32') return [];
  try {
    const script = buildReapOrphansScript(executablePath, profileDir);
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000 }
    );
    const pids = out
      .trim()
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (pids.length > 0) {
      log(`Reaped orphaned dedicated Chrome process(es): ${pids.join(', ')}`);
    }
    return pids;
  } catch (err) {
    log(`Warning: orphan browser reap failed: ${err && err.message ? err.message : err}`);
    return [];
  }
}

/**
 * Builds a PowerShell script that hides top-level windows of our dedicated offscreen
 * Chrome instance from the Windows taskbar and Alt+Tab using WS_EX_TOOLWINDOW,
 * while keeping the window offscreen and active for Chromium rendering.
 */
function buildHideTaskbarScript(executablePath, profileDir, watchMs = 15000) {
  const normExe = path.resolve(executablePath).replace(/'/g, "''");
  const normProfile = path.resolve(profileDir).replace(/'/g, "''");
  const maxMs = Math.max(2000, Number(watchMs) || 15000);
  return `
$targetExe = '${normExe}'
$targetProfile = '${normProfile}'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class TgWindowHider {
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll", EntryPoint = "GetWindowLong")]
    private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
    private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", EntryPoint = "SetWindowLong")]
    private static extern int SetWindowLong32(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
    private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

    private const int GWL_EXSTYLE = -20;
    private const long WS_EX_TOOLWINDOW = 0x00000080L;
    private const long WS_EX_APPWINDOW = 0x00040000L;
    private const int SW_HIDE = 0;
    private const int SW_SHOWNOACTIVATE = 4;

    private static long GetExStyle(IntPtr hWnd) {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
        return GetWindowLong32(hWnd, GWL_EXSTYLE);
    }

    private static void SetExStyle(IntPtr hWnd, long style) {
        if (IntPtr.Size == 8) SetWindowLongPtr64(hWnd, GWL_EXSTYLE, new IntPtr(style));
        else SetWindowLong32(hWnd, GWL_EXSTYLE, (int)style);
    }

    public static int HideFromTaskbar(int[] pids) {
        if (pids == null || pids.Length == 0) return 0;
        var pidSet = new HashSet<uint>();
        foreach (int p in pids) {
            if (p > 0) pidSet.Add((uint)p);
        }
        int modified = 0;
        EnumWindows((hWnd, lParam) => {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!pidSet.Contains(pid)) return true;
            if (!IsWindowVisible(hWnd)) return true;
            long exStyle = GetExStyle(hWnd);
            if ((exStyle & WS_EX_TOOLWINDOW) == 0 || (exStyle & WS_EX_APPWINDOW) != 0) {
                ShowWindow(hWnd, SW_HIDE);
                long nextStyle = (exStyle | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
                SetExStyle(hWnd, nextStyle);
                ShowWindow(hWnd, SW_SHOWNOACTIVATE);
                modified++;
            }
            return true;
        }, IntPtr.Zero);
        return modified;
    }
}
"@

$checked = New-Object 'System.Collections.Generic.HashSet[int]'
$matched = New-Object 'System.Collections.Generic.HashSet[int]'
$deadline = [DateTime]::UtcNow.AddMilliseconds(${maxMs})
$hiddenAt = $null

while ([DateTime]::UtcNow -lt $deadline) {
    $chromeProcs = Get-Process -Name 'chrome' -ErrorAction SilentlyContinue
    if ($chromeProcs) {
        foreach ($cp in $chromeProcs) {
            $id = [int]$cp.Id
            if (-not $checked.Contains($id)) {
                [void]$checked.Add($id)
                try {
                    $wmi = Get-CimInstance Win32_Process -Filter "ProcessId = $id" -ErrorAction SilentlyContinue
                    if ($wmi -and $wmi.ExecutablePath -and $wmi.CommandLine -and ($wmi.ExecutablePath -ieq $targetExe) -and ($wmi.CommandLine -match '--user-data-dir') -and ($wmi.CommandLine.IndexOf($targetProfile, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                        [void]$matched.Add($id)
                    }
                } catch {}
            }
        }
    }
    if ($matched.Count -gt 0) {
        $arr = [int[]]@($matched)
        $count = [TgWindowHider]::HideFromTaskbar($arr)
        if ($count -gt 0 -and -not $hiddenAt) {
            $hiddenAt = [DateTime]::UtcNow
        }
    }
    if ($hiddenAt -and ([DateTime]::UtcNow - $hiddenAt).TotalMilliseconds -ge 2000) {
        break
    }
    Start-Sleep -Milliseconds 50
}
`.trim();
}

function spawnTaskbarHider(executablePath, profileDir, watchMs = 15000) {
  if (process.platform !== 'win32') return null;
  try {
    const script = buildHideTaskbarScript(executablePath, profileDir, watchMs);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { stdio: 'ignore', windowsHide: true }
    );
    child.on('error', () => {});
    return child;
  } catch (err) {
    log(`Warning: failed to spawn taskbar hider: ${err && err.message ? err.message : err}`);
    return null;
  }
}

/**
 * Resolves the owning interactive terminal/shell PID for a client CLI process on Windows.
 * Walks up the process tree, skipping transient cmd.exe wrappers for oracle.cmd,
 * and stops before long-lived desktop/IDE hosts like explorer.exe or Code.exe.
 */
function buildResolveOwnerPidScript(clientPid) {
  const startId = parseInt(clientPid, 10) || 0;
  return `
$startPid = ${startId}
$map = @{}
Get-CimInstance Win32_Process | ForEach-Object { $map[[int]$_.ProcessId] = $_ }
$stopList = @('explorer.exe','svchost.exe','services.exe','wininit.exe','winlogon.exe','lsass.exe','csrss.exe','smss.exe','system','code.exe','cursor.exe','windsurf.exe','devenv.exe','idea64.exe')
$shellNames = @('powershell.exe','pwsh.exe','cmd.exe','bash.exe','sh.exe','zsh.exe','fish.exe','nu.exe','elvish.exe','xonsh.exe')
$hostNames = @('conhost.exe','mintty.exe','wezterm-gui.exe','alacritty.exe','windowsterminal.exe','wt.exe','conemu64.exe','conemu.exe','tabby.exe','hyper.exe')

$shimPid = 0
$cur = $startPid
if ($map.ContainsKey($cur)) {
    $cur = [int]$map[$cur].ParentProcessId
} else {
    Write-Output $startPid
    exit 0
}

for ($depth = 0; $depth -lt 10; $depth++) {
    if ($cur -le 0 -or -not $map.ContainsKey($cur)) { break }
    $p = $map[$cur]
    $name = if ($p.Name) { $p.Name.ToLowerInvariant() } else { '' }
    $cmd = if ($p.CommandLine) { $p.CommandLine } else { '' }

    if ($stopList -contains $name) {
        break
    }

    if ($name -eq 'cmd.exe' -and ($cmd -match '(?i)\\s/c\\s') -and ($cmd -match '(?i)oracle')) {
        if ($shimPid -eq 0) { $shimPid = $cur }
    } elseif (($name -eq 'powershell.exe' -or $name -eq 'pwsh.exe') -and ($cmd -match '(?i)(?:\\s|^)-(?:c|command|f|file)\\s') -and ($cmd -match '(?i)oracle')) {
        if ($shimPid -eq 0) { $shimPid = $cur }
    } elseif ($shellNames -contains $name) {
        Write-Output $cur
        exit 0
    } elseif ($hostNames -contains $name) {
        Write-Output $cur
        exit 0
    }

    $next = [int]$p.ParentProcessId
    if ($next -eq $cur) { break }
    $cur = $next
}

if ($shimPid -gt 0) {
    Write-Output $shimPid
} else {
    Write-Output $startPid
}
`.trim();
}

function resolveOwnerTerminalPid(clientPid, fallbackPpid = null) {
  const parsedClient = parseInt(clientPid, 10);
  const parsedFallback = parseInt(fallbackPpid, 10);
  const defaultPid = Number.isInteger(parsedClient) && parsedClient > 0
    ? parsedClient
    : (Number.isInteger(parsedFallback) && parsedFallback > 0 ? parsedFallback : null);

  if (!defaultPid) return Promise.resolve(null);
  if (process.platform !== 'win32') {
    return Promise.resolve(Number.isInteger(parsedFallback) && parsedFallback > 0 ? parsedFallback : defaultPid);
  }

  return new Promise((resolve) => {
    const script = buildResolveOwnerPidScript(defaultPid);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve(Number.isInteger(parsedFallback) && parsedFallback > 0 ? parsedFallback : defaultPid);
    }, 4000);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(Number.isInteger(parsedFallback) && parsedFallback > 0 ? parsedFallback : defaultPid);
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const pid = parseInt(out.trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        resolve(pid);
      } else {
        resolve(Number.isInteger(parsedFallback) && parsedFallback > 0 ? parsedFallback : defaultPid);
      }
    });
  });
}

function verifyToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildSearchUrl(query, env = process.env) {
  const hl = (env.ORACLE_HL || 'en').trim() || 'en';
  const gl = env.ORACLE_GL ? env.ORACLE_GL.trim() : '';
  const url = new URL('https://www.google.com/search');
  url.searchParams.set('udm', '50');
  url.searchParams.set('hl', hl);
  if (gl) {
    url.searchParams.set('gl', gl);
  }
  if (query !== undefined && query !== null && String(query).length > 0) {
    url.searchParams.set('q', String(query));
  }
  return url.toString();
}

function isGoogleHost(hostname) {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  return /(^|\.)google\.[a-z.]+$/.test(h);
}

function isGoogleInternalNonRedirect(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, 'https://www.google.com');
  } catch {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }
  if (!isGoogleHost(parsed.hostname)) {
    return false;
  }
  // Allow /url?q= and /goto redirects to be resolved
  if (parsed.pathname === '/url' && parsed.searchParams.has('q')) {
    return false;
  }
  if (parsed.pathname === '/goto' || parsed.pathname.startsWith('/goto/')) {
    return false;
  }
  return true;
}

function resolveUrlQ(rawUrl) {
  try {
    const parsed = new URL(rawUrl, 'https://www.google.com');
    if (isGoogleHost(parsed.hostname) && parsed.pathname === '/url') {
      const q = parsed.searchParams.get('q');
      if (q && /^https?:\/\//i.test(q)) {
        return q;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function isGotoUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl, 'https://www.google.com');
    return isGoogleHost(parsed.hostname) && (parsed.pathname === '/goto' || parsed.pathname.startsWith('/goto/'));
  } catch {
    return false;
  }
}

function extractDestinationFromHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return null;
  // 1. Check <meta http-equiv="refresh" content="0;url=...">
  const metaMatch = html.match(
    /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]+content\s*=\s*["'][^"']*url\s*=\s*([^"'\s>]+)/i
  );
  if (metaMatch && metaMatch[1]) {
    try {
      const resolved = new URL(metaMatch[1].replace(/&amp;/g, '&'), baseUrl).toString();
      if (/^https?:\/\//i.test(resolved)) return resolved;
    } catch {
      // continue
    }
  }
  // 2. Fallback: first destination href in body
  const hrefRegex = /href\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  let match;
  while ((match = hrefRegex.exec(html)) !== null) {
    const candidate = match[1].replace(/&amp;/g, '&');
    if (!isGoogleInternalNonRedirect(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function resolveGotoUrl(rawUrl, fetchImpl = fetch, timeoutMs = GOTO_TIMEOUT_MS) {
  const fullUrl = new URL(rawUrl, 'https://www.google.com').toString();
  try {
    const getRes = await fetchImpl(fullUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const loc = getRes.headers && getRes.headers.get('location');
    if (loc) {
      if (getRes.body && typeof getRes.body.cancel === 'function') {
        getRes.body.cancel().catch(() => {});
      }
      return new URL(loc, fullUrl).toString();
    }
    const html = await getRes.text();
    const parsedDest = extractDestinationFromHtml(html, fullUrl);
    if (parsedDest) {
      return parsedDest;
    }
  } catch {
    // fallback to original URL
  }
  return fullUrl;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function runWorker() {
    while (nextIdx < items.length) {
      const current = nextIdx++;
      results[current] = await worker(items[current], current);
    }
  }
  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

function pickSourceTitle(rawTitle, ariaLabel, resolvedUrl) {
  const cleanText = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
  const t1 = cleanText(rawTitle);
  if (t1) return t1;
  const t2 = cleanText(ariaLabel);
  if (t2) return t2;
  try {
    return new URL(resolvedUrl).hostname || resolvedUrl;
  } catch {
    return String(resolvedUrl || 'Source');
  }
}

async function resolveSources(rawLinks, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || GOTO_TIMEOUT_MS;
  const concurrency = options.concurrency || GOTO_CONCURRENCY;
  const maxSources = options.maxSources || MAX_SOURCES;

  if (!Array.isArray(rawLinks) || rawLinks.length === 0) return [];

  // Filter out non-redirect internal Google links first
  const candidates = [];
  for (const link of rawLinks) {
    if (!link || !link.href) continue;
    let absoluteHref;
    try {
      absoluteHref = new URL(link.href, 'https://www.google.com').toString();
    } catch {
      continue;
    }
    if (isGoogleInternalNonRedirect(absoluteHref)) continue;
    candidates.push({
      href: absoluteHref,
      text: link.text || '',
      ariaLabel: link.ariaLabel || '',
    });
  }

  // Resolve /url?q= immediately and collect /goto indices
  const resolvedUrls = new Array(candidates.length);
  const gotoIndices = [];
  for (let i = 0; i < candidates.length; i++) {
    const href = candidates[i].href;
    const fromQ = resolveUrlQ(href);
    if (fromQ) {
      resolvedUrls[i] = fromQ;
    } else if (isGotoUrl(href)) {
      gotoIndices.push(i);
    } else {
      resolvedUrls[i] = href;
    }
  }

  if (gotoIndices.length > 0) {
    await mapWithConcurrency(gotoIndices, concurrency, async (idx) => {
      resolvedUrls[idx] = await resolveGotoUrl(candidates[idx].href, fetchImpl, timeoutMs);
    });
  }

  // Deduplicate by resolved URL preserving first-appearance order, capped at maxSources
  const seen = new Set();
  const sources = [];
  for (let i = 0; i < candidates.length; i++) {
    const finalUrl = resolvedUrls[i];
    if (!finalUrl || isGoogleInternalNonRedirect(finalUrl)) continue;
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);
    sources.push({
      title: pickSourceTitle(candidates[i].text, candidates[i].ariaLabel, finalUrl),
      url: finalUrl,
    });
    if (sources.length >= maxSources) break;
  }

  return sources;
}

/**
 * Block detection (locale-agnostic, top-level URL or challenge iframe only).
 */
async function detectBlock(page) {
  const currentUrl = page.url();
  let parsed;
  try {
    parsed = new URL(currentUrl);
  } catch {
    parsed = null;
  }

  if (parsed) {
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.includes('/sorry/')) {
      return { error: 'captcha', hint: 'Run: Oracle login' };
    }
    if (host === 'consent.google.com') {
      return { error: 'consent', hint: 'Run: Oracle login' };
    }
    if (host === 'accounts.google.com') {
      return { error: 'auth_required', hint: 'Run: Oracle login' };
    }
  }

  try {
    const isUdm50 = Boolean(parsed && isGoogleHost(parsed.hostname) && parsed.searchParams.get('udm') === '50');
    const domBlock = await page.evaluate((checkUnavailable) => {
      const isVisible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
      };
      if (isVisible(document.querySelector('iframe[src*="recaptcha"]'))) {
        return 'captcha';
      }
      if (isVisible(document.querySelector('iframe[src*="accounts.google.com"]'))) {
        return 'auth_required';
      }
      if (checkUnavailable && !document.querySelector('[role="main"]')) {
        const text = (document.body && document.body.innerText) || '';
        if (/AI Mode is not currently available/i.test(text)) {
          return 'ai_mode_unavailable';
        }
      }
      return null;
    }, isUdm50).catch(() => null);

    if (domBlock === 'captcha') {
      return { error: 'captcha', hint: 'Run: Oracle login' };
    }
    if (domBlock === 'auth_required') {
      return { error: 'auth_required', hint: 'Run: Oracle login' };
    }
    if (domBlock === 'ai_mode_unavailable') {
      return {
        error: 'ai_mode_unavailable',
        hint: 'Google blocked AI Mode in headless mode. Run: Oracle stop && Oracle start --offscreen',
      };
    }
  } catch {
    // ignore evaluation errors during navigation
  }

  return null;
}

/**
 * Counts locale-agnostic turn-feedback button groups inside [role="main"].
 * Returns the number of AI turn feedback clusters currently rendered.
 */
async function getFeedbackClusterCount(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[role="main"]') || document.body;
    if (!main) return 0;
    const pressedButtons = Array.from(main.querySelectorAll('button[aria-pressed]')).filter((btn) => {
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !btn.closest('form');
    });
    if (pressedButtons.length === 0) return 0;

    // Group buttons that share a close common ancestor (same turn feedback bar)
    const clusters = [];
    for (const btn of pressedButtons) {
      let container = btn.parentElement;
      for (let up = 0; up < 3 && container && container !== main; up++) {
        if (container.querySelectorAll('button[aria-pressed]').length >= 2) {
          break;
        }
        container = container.parentElement;
      }
      const key = container || btn;
      if (!clusters.includes(key)) {
        clusters.push(key);
      }
    }
    return clusters.length;
  }).catch(() => 0);
}

/**
 * Extracts formatted answer text and raw citation links from the newest AI turn.
 * Runs inside the browser page using only semantic/structural selectors.
 */
async function extractLatestAnswerFromPage(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[role="main"]') || document.body;
    if (!main) return { text: '', links: [] };

    // Locate the newest turn's feedback buttons
    const pressedButtons = Array.from(main.querySelectorAll('button[aria-pressed]')).filter((btn) => {
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && !btn.closest('form');
    });

    let answerContainer = null;
    if (pressedButtons.length > 0) {
      const lastBtn = pressedButtons[pressedButtons.length - 1];
      let node = lastBtn.parentElement;
      let bestCandidate = null;
      while (node && node !== main && node !== document.body) {
        if (node.tagName === 'FORM') {
          break;
        }
        // Stop before a container that holds multiple distinct feedback bars or search forms
        const containsForm = Boolean(node.querySelector('form'));
        const textLen = (node.innerText || '').trim().length;
        if (!containsForm && textLen > 20) {
          bestCandidate = node;
        }
        // If parent has more feedback clusters than current, stop walking up
        const parent = node.parentElement;
        if (parent && parent !== main) {
          const curPressed = node.querySelectorAll('button[aria-pressed]').length;
          const parentPressed = parent.querySelectorAll('button[aria-pressed]').length;
          if (bestCandidate && parentPressed > curPressed && curPressed >= 2) {
            break;
          }
        }
        node = parent;
      }
      answerContainer = bestCandidate;
    }

    if (!answerContainer) {
      answerContainer = main;
    }

    // Collect raw citation links before stripping nodes
    const rawLinks = Array.from(answerContainer.querySelectorAll('a[href]')).map((a) => ({
      href: a.getAttribute('href') || '',
      text: (a.innerText || a.textContent || '').trim(),
      ariaLabel: a.getAttribute('aria-label') || '',
    }));

    // Mark invisible and visually-hidden (sr-only / 1px clipped) elements on the live DOM before cloning
    const stamped = [];
    for (const el of answerContainer.querySelectorAll('*')) {
      const style = window.getComputedStyle(el);
      if (style.display === 'contents') continue;
      const rect = el.getBoundingClientRect();
      const isClippedSrOnly =
        rect.width <= 1 &&
        rect.height <= 1 &&
        (style.overflow === 'hidden' ||
          (style.clip && style.clip !== 'auto') ||
          (style.clipPath && style.clipPath !== 'none') ||
          el.children.length === 0);
      const isHidden =
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0' ||
        isClippedSrOnly;
      if (isHidden) {
        el.setAttribute('data-tg-skip', '1');
        stamped.push(el);
      }
    }

    // Clone and clean the answer container
    const clone = answerContainer.cloneNode(true);
    for (const el of stamped) {
      el.removeAttribute('data-tg-skip');
    }

    const removeSelectors = [
      '[data-tg-skip="1"]',
      'script',
      'style',
      'svg',
      'button',
      '[role="button"]',
      '[role="dialog"]',
      '[role="alert"]',
      '[role="status"]',
      '[role="tooltip"]',
      'form',
      'nav',
    ];
    for (const sel of removeSelectors) {
      clone.querySelectorAll(sel).forEach((el) => el.remove());
    }

    // Remove empty/decorative [aria-hidden="true"] nodes while preserving text-bearing inline separators
    clone.querySelectorAll('[aria-hidden="true"]').forEach((el) => {
      const text = (el.textContent || '').trim();
      if (!text) {
        el.remove();
      }
    });

    // Format semantic blocks cleanly for terminal output
    function renderNode(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue || '';
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return '';
      }
      const tag = node.tagName.toLowerCase();

      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n\n---\n\n';

      if (tag === 'pre') {
        const codeEl = node.querySelector('code');
        const codeText = (codeEl ? codeEl.textContent : node.textContent) || '';
        return `\n\n\`\`\`\n${codeText.replace(/\r\n/g, '\n').trimEnd()}\n\`\`\`\n\n`;
      }

      if (tag === 'code') {
        const inlineText = (node.textContent || '').trim();
        return inlineText ? `\`${inlineText}\`` : '';
      }

      if (tag === 'strong' || tag === 'b') {
        const raw = Array.from(node.childNodes).map(renderNode).join('');
        const trimmed = raw.trim();
        if (!trimmed) return raw;
        const lead = /^\s/.test(raw) ? ' ' : '';
        const trail = /\s$/.test(raw) ? ' ' : '';
        const wrapped = trimmed.startsWith('**') && trimmed.endsWith('**') ? trimmed : `**${trimmed}**`;
        return `${lead}${wrapped}${trail}`;
      }

      if (tag === 'blockquote') {
        const body = Array.from(node.childNodes).map(renderNode).join('').trim();
        if (!body) return '';
        const quoted = body
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => `> ${l}`)
          .join('\n');
        return quoted ? `\n\n${quoted}\n\n` : '';
      }

      if (tag === 'table') {
        const rows = Array.from(node.querySelectorAll('tr'))
          .map((tr) =>
            Array.from(tr.children)
              .filter((c) => c.tagName && (c.tagName.toLowerCase() === 'td' || c.tagName.toLowerCase() === 'th'))
              .map((c) => Array.from(c.childNodes).map(renderNode).join('').replace(/\s+/g, ' ').trim())
          )
          .filter((r) => r.length > 0 && r.some(Boolean));
        if (rows.length > 0) {
          const lines = rows.map((cells) => `| ${cells.join(' | ')} |`);
          return `\n\n${lines.join('\n')}\n\n`;
        }
        return '';
      }

      if (tag === 'ul' || tag === 'ol') {
        const items = Array.from(node.children).filter((c) => c.tagName && c.tagName.toLowerCase() === 'li');
        if (items.length === 0) {
          return Array.from(node.childNodes).map(renderNode).join('');
        }
        const lines = items.map((li, idx) => {
          const prefix = tag === 'ol' ? `${idx + 1}. ` : '- ';
          const body = Array.from(li.childNodes)
            .map(renderNode)
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          return body ? `${prefix}${body}` : '';
        }).filter(Boolean);
        return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
      }

      if (/^h[1-6]$/.test(tag)) {
        const level = Math.min(3, Math.max(1, parseInt(tag[1], 10) || 2));
        const heading = Array.from(node.childNodes)
          .map(renderNode)
          .join('')
          .replace(/\*\*/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        return heading ? `\n\n${'#'.repeat(level)} ${heading}\n\n` : '';
      }

      const inner = Array.from(node.childNodes).map(renderNode).join('');
      if (tag === 'p') {
        const trimmed = inner.trim();
        return trimmed ? `\n\n${trimmed}\n\n` : '';
      }
      const blockTags = new Set([
        'div',
        'section',
        'article',
        'li',
        'tr',
        'header',
        'footer',
      ]);
      if (blockTags.has(tag)) {
        const trimmed = inner.trim();
        return trimmed ? `\n${trimmed}\n` : '';
      }
      return inner;
    }

    const rawText = renderNode(clone)
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return { text: rawText, links: rawLinks };
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits until extracted text is non-empty and its length is unchanged
 * across two consecutive 400ms ticks (with abort support).
 */
async function waitForNonEmptyStability(getTextLength, isAborted, tickMs = 150, requiredTicks = 1) {
  let prevLen = 0;
  let stableTicks = 0;
  while (!isAborted()) {
    const len = await getTextLength();
    if (len > 0 && len === prevLen) {
      stableTicks += 1;
      if (stableTicks >= requiredTicks) {
        return true;
      }
    } else {
      stableTicks = 0;
      prevLen = len;
    }
    await sleep(tickMs);
  }
  return false;
}

/**
 * Lightweight text length probe inside [role="main"] (avoids expensive full DOM clone + getComputedStyle).
 */
async function getFastAnswerTextLength(page) {
  return page.evaluate(() => {
    const main = document.querySelector('[role="main"]') || document.body;
    if (!main) return 0;
    return (main.innerText || '').trim().length;
  }).catch(() => 0);
}

/**
 * Locale-agnostic, multi-turn safe stream completion waiter.
 * Races:
 *  1) feedbackCount > prevFeedbackCount + fast non-empty DOM stability
 *  2) best-effort /async/folwr response + fast non-empty DOM stability
 *  3) hard timeout (60s)
 * Always cleans up listeners in finally.
 */
async function waitForAnswerCompletion(page, prevFeedbackCount, options = {}) {
  const timeoutMs = options.timeoutMs || QUERY_TIMEOUT_MS;
  const tickMs = options.tickMs || 150;
  const getFeedbackCountFn = options.getFeedbackCountFn || (() => getFeedbackClusterCount(page));
  const getTextLengthFn = options.getTextLengthFn || (() => getFastAnswerTextLength(page));
  const detectBlockFn = options.detectBlockFn || (() => detectBlock(page));

  let aborted = false;
  let folwrResolved = false;
  let onFolwrResolve = null;

  const folwrPromise = new Promise((resolve) => {
    onFolwrResolve = resolve;
  });

  const responseListener = (res) => {
    try {
      const url = typeof res.url === 'function' ? res.url() : '';
      if (url.includes('/async/folwr')) {
        Promise.resolve(typeof res.finished === 'function' ? res.finished() : null)
          .catch(() => {})
          .finally(() => {
            folwrResolved = true;
            if (onFolwrResolve) onFolwrResolve();
          });
      }
    } catch {
      // ignore
    }
  };

  if (page && typeof page.on === 'function') {
    page.on('response', responseListener);
  }

  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new Error('Timed out waiting for Google AI Mode response'));
    }, timeoutMs);
  });

  const feedbackBranch = (async () => {
    let pollCount = 0;
    while (!aborted) {
      if (pollCount % 3 === 0) {
        const block = await detectBlockFn();
        if (block) {
          const err = new Error(block.error);
          err.block = block;
          throw err;
        }
      }
      pollCount += 1;
      const count = await getFeedbackCountFn();
      if (count > prevFeedbackCount) {
        const ok = await waitForNonEmptyStability(getTextLengthFn, () => aborted, tickMs, 1);
        if (ok) return 'feedback';
      }
      await sleep(100);
    }
    return 'aborted';
  })();

  const networkBranch = (async () => {
    await folwrPromise;
    if (aborted) return 'aborted';
    const block = await detectBlockFn();
    if (block) {
      const err = new Error(block.error);
      err.block = block;
      throw err;
    }
    const ok = await waitForNonEmptyStability(getTextLengthFn, () => aborted, tickMs, 2);
    if (ok) return 'folwr';
    return 'aborted';
  })();

  try {
    return await Promise.race([feedbackBranch, networkBranch, timeoutPromise]);
  } finally {
    aborted = true;
    clearTimeout(timeoutHandle);
    if (!folwrResolved && onFolwrResolve) {
      onFolwrResolve();
    }
    if (page && typeof page.off === 'function') {
      page.off('response', responseListener);
    } else if (page && typeof page.removeListener === 'function') {
      page.removeListener('response', responseListener);
    }
  }
}

async function findVisibleFollowupInput(page) {
  const currentUrl = page.url();
  let isUdm50 = false;
  try {
    const parsed = new URL(currentUrl);
    isUdm50 = isGoogleHost(parsed.hostname) && parsed.searchParams.get('udm') === '50';
  } catch {
    isUdm50 = false;
  }
  if (!isUdm50) return null;

  // Prefer textarea or role="textbox" inside the AI Mode follow-up bar (bottom/last visible textbox)
  const selectors = [
    () => page.locator('textarea'),
    () => page.getByRole('textbox'),
  ];

  for (const getLocator of selectors) {
    try {
      const loc = getLocator();
      const count = await loc.count();
      for (let i = count - 1; i >= 0; i--) {
        const candidate = loc.nth(i);
        const visible = await candidate.isVisible({ timeout: 200 }).catch(() => false);
        if (!visible) continue;
        const editable = await candidate.isEditable({ timeout: 200 }).catch(() => true);
        if (editable) {
          return candidate;
        }
      }
    } catch {
      // try next selector
    }
  }
  return null;
}

async function runQueryOnPage(page, { query, followup }, env = process.env) {
  let followupUsed = false;
  const prevFeedbackCount = await getFeedbackClusterCount(page);

  if (followup) {
    const input = await findVisibleFollowupInput(page);
    if (input) {
      await input.click({ timeout: 5000 });
      await input.fill(query, { timeout: 5000 });
      await input.press('Enter', { timeout: 5000 });
      followupUsed = true;
    }
  }

  if (!followupUsed) {
    const targetUrl = buildSearchUrl(query, env);
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  }

  const immediateBlock = await detectBlock(page);
  if (immediateBlock) {
    const err = new Error(immediateBlock.error);
    err.block = immediateBlock;
    throw err;
  }

  await waitForAnswerCompletion(page, followupUsed ? prevFeedbackCount : 0);

  const postBlock = await detectBlock(page);
  if (postBlock) {
    const err = new Error(postBlock.error);
    err.block = postBlock;
    throw err;
  }

  const extracted = await extractLatestAnswerFromPage(page);
  const sources = await resolveSources(extracted.links);

  return {
    text: extracted.text || '',
    sources,
    followupUsed,
  };
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > maxBytes) {
        rejected = true;
        const err = new Error('Payload too large');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!rejected) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    });

    req.on('error', (err) => {
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
  });
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function createDaemonServer(options) {
  const {
    token,
    mode,
    profileDir,
    getReady,
    onAsk,
    onShutdown,
    onRegisterClient,
    idleMinutes = DEFAULT_IDLE_MINUTES,
  } = options;

  let activeOrQueuedJobs = 0;
  let queueTail = Promise.resolve();
  let idleTimer = null;

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) return;
    if (activeOrQueuedJobs > 0) return;
    idleTimer = setTimeout(() => {
      if (activeOrQueuedJobs === 0) {
        log(`Idle timeout (${idleMinutes} min) reached. Shutting down gracefully.`);
        onShutdown();
      }
    }, idleMinutes * 60 * 1000);
    if (typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  function enqueueJob(fn) {
    activeOrQueuedJobs += 1;
    clearIdleTimer();

    const jobPromise = queueTail.then(async () => {
      let timer;
      try {
        return await Promise.race([
          fn(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('Job timed out after 60s');
              err.code = 'TIMEOUT';
              reject(err);
            }, QUERY_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });

    // Isolate rejections so subsequent requests are never deadlocked
    queueTail = jobPromise.catch(() => {});

    return jobPromise.finally(() => {
      activeOrQueuedJobs = Math.max(0, activeOrQueuedJobs - 1);
      resetIdleTimer();
    });
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      return sendJson(res, 200, {
        ok: true,
        ready: Boolean(getReady()),
        mode,
        pid: process.pid,
        profileDir,
      });
    }

    if (req.method === 'POST' && urlPath === '/shutdown') {
      const provided = req.headers['x-oracle-token'];
      if (!verifyToken(provided, token)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      sendJson(res, 200, { ok: true });
      setImmediate(() => onShutdown());
      return;
    }

    if (req.method === 'POST' && urlPath === '/register') {
      const provided = req.headers['x-oracle-token'];
      if (!verifyToken(provided, token)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      let rawBody;
      try {
        rawBody = await readRequestBody(req, MAX_BODY_BYTES);
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      let parsed = {};
      try {
        parsed = JSON.parse(rawBody || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      if (typeof onRegisterClient === 'function') {
        onRegisterClient(parsed.clientPid, parsed.clientPpid).catch(() => {});
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && urlPath === '/ask') {
      const provided = req.headers['x-oracle-token'];
      if (!verifyToken(provided, token)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (typeof onRegisterClient === 'function') {
        const hdrClientPid = req.headers['x-oracle-client-pid'];
        const hdrClientPpid = req.headers['x-oracle-client-ppid'];
        if (hdrClientPid) {
          onRegisterClient(hdrClientPid, hdrClientPpid).catch(() => {});
        }
      }

      let rawBody;
      try {
        rawBody = await readRequestBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err && err.code === 'PAYLOAD_TOO_LARGE') {
          return sendJson(res, 413, { error: 'payload_too_large' });
        }
        return sendJson(res, 400, { error: 'invalid_json' });
      }

      let parsed;
      try {
        parsed = JSON.parse(rawBody || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid_json' });
      }

      if (!parsed || typeof parsed.query !== 'string' || parsed.query.trim() === '') {
        return sendJson(res, 400, { error: 'missing_query' });
      }

      if (!getReady()) {
        return sendJson(res, 503, { error: 'not_ready', hint: 'Daemon browser is still starting' });
      }

      try {
        const result = await enqueueJob(() =>
          onAsk({ query: parsed.query.trim(), followup: Boolean(parsed.followup) })
        );
        return sendJson(res, 200, result);
      } catch (err) {
        if (err && err.block) {
          return sendJson(res, 503, err.block);
        }
        if (err && err.code === 'TIMEOUT') {
          return sendJson(res, 504, { error: 'timeout', message: err.message });
        }
        return sendJson(res, 500, {
          error: 'query_failed',
          message: err && err.message ? err.message : String(err),
        });
      }
    }

    return sendJson(res, 404, { error: 'not_found' });
  });

  return { server, resetIdleTimer, clearIdleTimer };
}

function parseArgInt(argv, flagName) {
  const idx = argv.indexOf(flagName);
  if (idx === -1 || idx + 1 >= argv.length) return null;
  const val = parseInt(argv[idx + 1], 10);
  return Number.isInteger(val) && val > 0 ? val : null;
}

async function startDaemon() {
  const argv = process.argv.slice(2);
  let mode = 'offscreen';
  if (argv.includes('--headed')) {
    mode = 'headed';
  } else if (argv.includes('--headless')) {
    mode = 'headless';
  } else if (argv.includes('--offscreen')) {
    mode = 'offscreen';
  }

  const initialOwnerClientPid = parseArgInt(argv, '--owner-pid');
  const initialOwnerClientPpid = parseArgInt(argv, '--owner-ppid');
  const detachFromTerminal = process.env.ORACLE_DETACH === '1' || mode === 'headed';

  const port = process.env.ORACLE_PORT
    ? parseInt(process.env.ORACLE_PORT, 10)
    : DEFAULT_PORT;
  const idleMinutes =
    process.env.ORACLE_IDLE_MINUTES !== undefined
      ? parseFloat(process.env.ORACLE_IDLE_MINUTES)
      : DEFAULT_IDLE_MINUTES;
  const profileDir = path.resolve(
    process.env.ORACLE_PROFILE_DIR || path.join(ROOT_DIR, 'profile')
  );
  const pidPath = path.join(ROOT_DIR, 'oracle.pid');
  const tokenPath = path.join(ROOT_DIR, 'oracle.token');

  // Resolve dedicated browser strictly (no system fallback)
  let executablePath;
  try {
    executablePath = resolveExecutablePath({ rootDir: ROOT_DIR });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }

  // Generate per-session token (written only after HTTP server binds successfully)
  const token = crypto.randomBytes(32).toString('hex');

  let ready = false;
  let context = null;
  let headedChild = null;
  let taskbarHiderChild = null;
  let page = null;
  let shuttingDown = false;
  let serverControl = null;

  // Owner terminal tracking: stop daemon automatically when all owning terminals close
  const watchedOwnerPids = new Set();
  const registeredClientPids = new Set();
  let hasRegisteredOwner = false;
  let pendingOwnerRegistrations = 0;
  let ownerWatchInterval = null;

  async function registerClient(clientPid, clientPpid) {
    if (detachFromTerminal || shuttingDown) return;
    const cPid = parseInt(clientPid, 10);
    const cPpid = parseInt(clientPpid, 10);
    if (!Number.isInteger(cPid) || cPid <= 0) return;
    if (registeredClientPids.has(cPid)) return;
    registeredClientPids.add(cPid);

    pendingOwnerRegistrations += 1;
    try {
      const resolvedPid = await resolveOwnerTerminalPid(cPid, Number.isInteger(cPpid) && cPpid > 0 ? cPpid : null);
      if (Number.isInteger(resolvedPid) && resolvedPid > 0) {
        if (!watchedOwnerPids.has(resolvedPid)) {
          watchedOwnerPids.add(resolvedPid);
          log(`Watching owning terminal PID ${resolvedPid} (from client PID ${cPid}).`);
        }
        hasRegisteredOwner = true;
      }
    } finally {
      pendingOwnerRegistrations = Math.max(0, pendingOwnerRegistrations - 1);
    }
  }

  function startOwnerWatcher() {
    if (detachFromTerminal || ownerWatchInterval) return;
    ownerWatchInterval = setInterval(() => {
      if (shuttingDown || !hasRegisteredOwner || pendingOwnerRegistrations > 0) return;
      for (const pid of Array.from(watchedOwnerPids)) {
        if (!isProcessAlive(pid)) {
          watchedOwnerPids.delete(pid);
        }
      }
      if (watchedOwnerPids.size === 0) {
        log('Owning terminal closed. Shutting down daemon...');
        shutdown(0);
      }
    }, 1000);
    if (typeof ownerWatchInterval.unref === 'function') {
      ownerWatchInterval.unref();
    }
  }

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    ready = false;
    if (ownerWatchInterval) {
      clearInterval(ownerWatchInterval);
      ownerWatchInterval = null;
    }
    if (serverControl) {
      serverControl.clearIdleTimer();
    }
    log('Shutting down daemon...');

    if (taskbarHiderChild && !taskbarHiderChild.killed && taskbarHiderChild.exitCode === null) {
      try {
        taskbarHiderChild.kill();
      } catch {
        // ignore
      }
      taskbarHiderChild = null;
    }

    await new Promise((resolve) => {
      if (serverControl && serverControl.server.listening) {
        serverControl.server.close(() => resolve());
        setTimeout(resolve, 2000).unref();
      } else {
        resolve();
      }
    });

    if (context) {
      try {
        await context.close();
      } catch (err) {
        log(`Warning closing browser context: ${err && err.message ? err.message : err}`);
      }
      context = null;
    }

    if (headedChild && !headedChild.killed && headedChild.exitCode === null) {
      try {
        headedChild.kill();
      } catch {
        // ignore
      }
      headedChild = null;
    }

    removeFileSafe(pidPath);
    removeFileSafe(tokenPath);
    process.exit(exitCode);
  }

  serverControl = createDaemonServer({
    token,
    mode,
    profileDir,
    getReady: () => ready,
    idleMinutes: mode === 'headed' ? 0 : idleMinutes,
    onAsk: async (payload) => {
      if (!page || page.isClosed()) {
        page = await context.newPage();
      }
      return runQueryOnPage(page, payload, process.env);
    },
    onRegisterClient: registerClient,
    onShutdown: () => shutdown(0),
  });

  // Start resolving the spawning CLI's terminal ancestor immediately (while CLI is still alive)
  const initialOwnerPromise = initialOwnerClientPid
    ? registerClient(initialOwnerClientPid, initialOwnerClientPpid).catch(() => {})
    : Promise.resolve();

  // 1. Bind HTTP server to 127.0.0.1 FIRST; on EADDRINUSE exit cleanly without touching live daemon files
  await new Promise((resolve, reject) => {
    serverControl.server.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        process.stderr.write(
          `Error: Port ${port} on 127.0.0.1 is already in use (another Oracle daemon may be running).\n`
        );
        process.exit(1);
      }
      reject(err);
    });
    serverControl.server.listen(port, '127.0.0.1', () => resolve());
  });

  // 2. Check for stale PID pointing to a dead process -> reap orphaned dedicated browser processes
  const existingPid = readJsonSafe(pidPath);
  if (existingPid && Number.isInteger(existingPid.pid) && !isProcessAlive(existingPid.pid)) {
    log(`Found stale PID ${existingPid.pid}; reaping any orphaned dedicated browser processes...`);
    reapOrphanBrowsers(existingPid.executablePath || executablePath, existingPid.profileDir || profileDir);
    removeFileSafe(pidPath);
    removeFileSafe(tokenPath);
  }

  // 3. Write PID and token files
  fs.writeFileSync(
    pidPath,
    JSON.stringify(
      {
        pid: process.pid,
        port,
        mode,
        profileDir,
        executablePath,
        startedAt: new Date().toISOString(),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  fs.writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 });

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  fs.mkdirSync(profileDir, { recursive: true });

  // In --headed login mode, launch the isolated dedicated Chrome binary directly WITHOUT
  // Playwright/Patchright automation/CDP flags so Google sign-in and 2FA prompts work reliably.
  if (mode === 'headed') {
    const loginUrl = buildSearchUrl('', process.env);
    log(`Opening clean headed login session at ${loginUrl}`);
    log('Complete any sign-in, consent, or CAPTCHA prompts, then close the browser window to exit.');

    headedChild = spawn(
      executablePath,
      [
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        loginUrl,
      ],
      { stdio: 'ignore' }
    );

    headedChild.on('exit', () => {
      if (!shuttingDown) {
        log('Headed browser window closed.');
        shutdown(0);
      }
    });

    headedChild.on('error', (err) => {
      log(`Failed to launch headed browser: ${err.message}`);
      shutdown(1);
    });

    ready = true;
    log(`Daemon ready on http://127.0.0.1:${port} (mode=${mode}, pid=${process.pid})`);
    return;
  }

  // 4. Launch persistent Patchright Chromium context (headless / offscreen)
  const { chromium } = require('patchright');

  const launchArgs = [];
  if (mode === 'headless') {
    launchArgs.push('--headless=new');
  } else if (mode === 'offscreen') {
    launchArgs.push(
      '--window-position=-32000,-32000',
      '--window-size=1280,800',
      '--disable-backgrounding-occluded-windows'
    );
  }

  const launchOptions = {
    executablePath,
    headless: false,
    viewport: null,
    args: launchArgs,
  };

  if (mode === 'offscreen') {
    taskbarHiderChild = spawnTaskbarHider(executablePath, profileDir);
  }

  try {
    context = await chromium.launchPersistentContext(profileDir, launchOptions);
  } catch (err) {
    // Retry once after reaping orphaned processes if profile was locked
    log(`Initial launchPersistentContext failed (${err.message}); reaping orphaned processes and retrying...`);
    reapOrphanBrowsers(executablePath, profileDir);
    await sleep(500);
    if (mode === 'offscreen') {
      if (taskbarHiderChild && !taskbarHiderChild.killed && taskbarHiderChild.exitCode === null) {
        try { taskbarHiderChild.kill(); } catch {}
      }
      taskbarHiderChild = spawnTaskbarHider(executablePath, profileDir);
    }
    try {
      context = await chromium.launchPersistentContext(profileDir, launchOptions);
    } catch (retryErr) {
      log(`Failed to launch browser context: ${retryErr.message}`);
      await shutdown(1);
      return;
    }
  }

  context.on('close', () => {
    if (!shuttingDown) {
      log('Browser context closed.');
      shutdown(0);
    }
  });

  const existingPages = context.pages();
  page = existingPages.length > 0 ? existingPages[0] : await context.newPage();

  await initialOwnerPromise;
  startOwnerWatcher();

  ready = true;
  serverControl.resetIdleTimer();
  log(`Daemon ready on http://127.0.0.1:${port} (mode=${mode}, pid=${process.pid})`);
}

if (require.main === module) {
  startDaemon().catch((err) => {
    process.stderr.write(`Fatal daemon error: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}

module.exports = {
  checkNodeVersion,
  resolveExecutablePath,
  buildReapOrphansScript,
  reapOrphanBrowsers,
  buildHideTaskbarScript,
  buildResolveOwnerPidScript,
  resolveOwnerTerminalPid,
  verifyToken,
  buildSearchUrl,
  isGoogleInternalNonRedirect,
  resolveUrlQ,
  isGotoUrl,
  resolveGotoUrl,
  resolveSources,
  detectBlock,
  waitForAnswerCompletion,
  waitForNonEmptyStability,
  findVisibleFollowupInput,
  runQueryOnPage,
  createDaemonServer,
  MAX_BODY_BYTES,
  DEFAULT_PORT,
};
