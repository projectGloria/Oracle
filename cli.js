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
const readline = require('readline');
const { spawn, execFileSync } = require('child_process');
const { createAsciiLoader } = require('./ascii-loader');

const ROOT_DIR = __dirname;
const DEFAULT_PORT = 3847;
const MAX_LOG_BYTES = 1024 * 1024; // 1 MB
const STARTUP_TIMEOUT_MS = 20000;
const SHUTDOWN_TIMEOUT_MS = 5000;
const ASK_TIMEOUT_MS = 65000;

function getPaths(rootDir = ROOT_DIR) {
  return {
    pidPath: path.join(rootDir, 'oracle.pid'),
    tokenPath: path.join(rootDir, 'oracle.token'),
    lockPath: path.join(rootDir, 'oracle.lock'),
    logPath: path.join(rootDir, 'oracle.log'),
    daemonScript: path.join(rootDir, 'daemon.js'),
    installerScript: path.join(rootDir, 'install-browser.js'),
  };
}

function getPort(pidInfo) {
  if (process.env.ORACLE_PORT) {
    const parsed = parseInt(process.env.ORACLE_PORT, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  if (pidInfo && Number.isInteger(pidInfo.port) && pidInfo.port > 0) {
    return pidInfo.port;
  }
  return DEFAULT_PORT;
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

function readTokenSafe(tokenPath) {
  try {
    const t = fs.readFileSync(tokenPath, 'utf8').trim();
    return t || null;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpRequestJson({ port, method, urlPath, token, body, headers: extraHeaders, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = Object.assign({}, extraHeaders || {});
    if (payload !== null) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    if (token) {
      headers['x-oracle-token'] = token;
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode, json, text });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request to ${method} ${urlPath} timed out`));
    });
    req.on('error', reject);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function fetchHealth(port, timeoutMs = 2000) {
  try {
    const res = await httpRequestJson({
      port,
      method: 'GET',
      urlPath: '/health',
      timeoutMs,
    });
    if (res.statusCode === 200 && res.json && res.json.ok) {
      return res.json;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Atomic startup mutex using fs.openSync(..., 'wx') with stale-lock recovery.
 * Returns { acquired: true, release } or { acquired: false }.
 */
function tryAcquireStartupLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        release() {
          try {
            const ownerPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
            if (!Number.isInteger(ownerPid) || ownerPid === process.pid) {
              removeFileSafe(lockPath);
            }
          } catch {
            removeFileSafe(lockPath);
          }
        },
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
      // Check if lock owner PID is still alive
      let ownerPid = NaN;
      try {
        ownerPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      } catch {
        // File may have been removed just now; retry once
        continue;
      }
      if (Number.isInteger(ownerPid) && isProcessAlive(ownerPid)) {
        return { acquired: false, ownerPid };
      }
      // Stale lock (owner dead or corrupt) — remove and retry once
      removeFileSafe(lockPath);
    }
  }
  return { acquired: false };
}

function openDaemonLogFd(logPath) {
  let flags = 'a';
  try {
    const stat = fs.statSync(logPath);
    if (stat.size > MAX_LOG_BYTES) {
      flags = 'w';
    }
  } catch {
    flags = 'a';
  }
  return fs.openSync(logPath, flags);
}

async function registerClientWithDaemon(port, tokenPath) {
  const token = readTokenSafe(tokenPath);
  if (!token) return;
  try {
    await httpRequestJson({
      port,
      method: 'POST',
      urlPath: '/register',
      token,
      body: { clientPid: process.pid, clientPpid: process.ppid },
      timeoutMs: 2500,
    });
  } catch {
    // best-effort
  }
}

function spawnDetachedDaemon(daemonScript, logPath, mode = 'offscreen') {
  const args = [daemonScript];
  if (mode === 'headless') {
    args.push('--headless');
  } else if (mode === 'offscreen') {
    args.push('--offscreen');
  }
  args.push('--owner-pid', String(process.pid), '--owner-ppid', String(process.ppid));

  const logFd = openDaemonLogFd(logPath);
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(logFd);
  }
}

async function waitForDaemonReady(port, timeoutMs = STARTUP_TIMEOUT_MS, daemonPid = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchHealth(port, 1500);
    if (health && health.ready === true) {
      return health;
    }
    if (daemonPid && !isProcessAlive(daemonPid)) {
      throw new Error(
        'Daemon exited during startup. Check oracle.log for details.'
      );
    }
    await sleep(200);
  }
  throw new Error(
    `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for daemon to become ready. Check oracle.log for details.`
  );
}

/**
 * Race-free daemon auto-start.
 * Only one CLI acquires oracle.lock and spawns the daemon;
 * concurrent CLIs poll GET /health until ready === true.
 */
async function ensureDaemonRunning(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const mode = options.mode || 'offscreen';
  const timeoutMs = options.timeoutMs || STARTUP_TIMEOUT_MS;
  const onStarting = typeof options.onStarting === 'function' ? options.onStarting : null;
  const paths = getPaths(rootDir);
  const pidInfo = readJsonSafe(paths.pidPath);
  const port = options.port || getPort(pidInfo);

  // Fast path: already ready
  const existingHealth = await fetchHealth(port, 1500);
  if (existingHealth && existingHealth.ready === true) {
    await registerClientWithDaemon(port, paths.tokenPath);
    return { health: existingHealth, startedByUs: false };
  }

  let notifiedStarting = false;
  function notifyStarting() {
    if (!notifiedStarting && onStarting) {
      notifiedStarting = true;
      onStarting();
    }
  }

  const lock = tryAcquireStartupLock(paths.lockPath);
  if (lock.acquired) {
    try {
      // Re-check health after acquiring lock
      const recheck = await fetchHealth(port, 1500);
      if (recheck && recheck.ready === true) {
        await registerClientWithDaemon(port, paths.tokenPath);
        return { health: recheck, startedByUs: false };
      }
      notifyStarting();
      if (recheck && recheck.ready === false) {
        const readyHealth = await waitForDaemonReady(port, timeoutMs, recheck.pid);
        await registerClientWithDaemon(port, paths.tokenPath);
        return { health: readyHealth, startedByUs: false };
      }

      const spawnedPid = spawnDetachedDaemon(paths.daemonScript, paths.logPath, mode);
      const readyHealth = await waitForDaemonReady(port, timeoutMs, spawnedPid);
      return { health: readyHealth, startedByUs: true };
    } finally {
      lock.release();
    }
  } else {
    // Another CLI holds the live startup lock — do NOT spawn a second daemon
    notifyStarting();
    const readyHealth = await waitForDaemonReady(port, timeoutMs);
    await registerClientWithDaemon(port, paths.tokenPath);
    return { health: readyHealth, startedByUs: false };
  }
}

async function stopDaemon(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const paths = getPaths(rootDir);
  const pidInfo = readJsonSafe(paths.pidPath);
  const port = options.port || getPort(pidInfo);
  const token = readTokenSafe(paths.tokenPath);

  let gracefulSent = false;
  if (token) {
    try {
      const res = await httpRequestJson({
        port,
        method: 'POST',
        urlPath: '/shutdown',
        token,
        body: {},
        timeoutMs: SHUTDOWN_TIMEOUT_MS,
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        gracefulSent = true;
      }
    } catch {
      // fall through to PID check
    }
  }

  const pid = pidInfo && Number.isInteger(pidInfo.pid) ? pidInfo.pid : null;

  if (gracefulSent) {
    const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (pid && !isProcessAlive(pid)) {
        break;
      }
      const h = await fetchHealth(port, 500);
      if (!h) break;
      await sleep(150);
    }
  }

  let forceKilled = false;
  if (pid && isProcessAlive(pid)) {
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        forceKilled = true;
      } catch {
        // may have exited right before taskkill
      }
    } else {
      try {
        process.kill(pid, 'SIGKILL');
        forceKilled = true;
      } catch {
        // ignore
      }
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await sleep(100);
    }
  }

  const hadFiles = fs.existsSync(paths.pidPath) || fs.existsSync(paths.tokenPath);
  removeFileSafe(paths.pidPath);
  removeFileSafe(paths.tokenPath);

  return {
    stopped: gracefulSent || forceKilled || hadFiles,
    graceful: gracefulSent && !forceKilled,
    forceKilled,
  };
}

async function getDaemonStatus(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const paths = getPaths(rootDir);
  const pidInfo = readJsonSafe(paths.pidPath);
  const port = options.port || getPort(pidInfo);

  const health = await fetchHealth(port, 1500);
  if (health) {
    if (health.ready) {
      return {
        state: 'running',
        text: `running (ready, ${health.mode || 'unknown'})`,
        health,
        pidInfo,
      };
    }
    return {
      state: 'starting',
      text: 'starting (browser not ready)',
      health,
      pidInfo,
    };
  }

  if (pidInfo && Number.isInteger(pidInfo.pid)) {
    if (isProcessAlive(pidInfo.pid)) {
      return {
        state: 'starting',
        text: 'starting (browser not ready)',
        health: null,
        pidInfo,
      };
    }
    return {
      state: 'stale',
      text: 'stale PID (process dead)',
      health: null,
      pidInfo,
    };
  }

  return {
    state: 'stopped',
    text: 'stopped',
    health: null,
    pidInfo: null,
  };
}

function startLoader({ banner = 'daemon', theme = 'fire', label = 'Loading...', expectedMs = 4000, clearOnFinish = true } = {}) {
  return createAsciiLoader({
    banner,
    theme,
    label,
    expectedMs,
    clearOnFinish,
  });
}

function formatErrorHint(statusCode, json, fallbackText) {
  const code = json && json.error;
  if (code === 'captcha') {
    return `Google presented a CAPTCHA challenge. ${json.hint || 'Run: oracle login'}`;
  }
  if (code === 'consent') {
    return `Google requires consent confirmation. ${json.hint || 'Run: oracle login'}`;
  }
  if (code === 'auth_required') {
    return `Google sign-in is required for AI Mode. ${json.hint || 'Run: oracle login'}`;
  }
  if (code === 'ai_mode_unavailable') {
    return `Google AI Mode is unavailable in this mode. ${json.hint || 'Run: oracle stop && oracle start --offscreen'}`;
  }
  if (code === 'unauthorized') {
    return 'Daemon rejected auth token (unauthorized). Try running: oracle stop';
  }
  if (json && json.message) {
    return `Error (${code || statusCode}): ${json.message}`;
  }
  return `Daemon returned HTTP ${statusCode}: ${fallbackText || code || 'unknown error'}`;
}

function formatAnswerOutput(result) {
  const lines = [];
  if (result && result.text) {
    lines.push(result.text.trimEnd());
  }
  if (result && Array.isArray(result.sources) && result.sources.length > 0) {
    lines.push('');
    lines.push('Sources:');
    result.sources.forEach((src, i) => {
      const title = src && src.title ? src.title : src.url;
      lines.push(`${i + 1}. ${title} — ${src.url}`);
    });
  }
  return lines.join('\n') + '\n';
}

async function askQuestion(query, { followup = false, rootDir = ROOT_DIR, _retriedOffscreen = false } = {}) {
  const paths = getPaths(rootDir);
  let daemonLoader = null;
  let health;
  try {
    const ensured = await ensureDaemonRunning({
      rootDir,
      onStarting() {
        daemonLoader = startLoader({
          banner: 'daemon',
          theme: 'fire',
          label: 'Opening daemon...',
          expectedMs: 4500,
          clearOnFinish: true,
        });
      },
    });
    health = ensured.health;
    if (daemonLoader) daemonLoader.stop();
  } catch (err) {
    if (daemonLoader) daemonLoader.stop();
    throw err;
  }

  const pidInfo = readJsonSafe(paths.pidPath);
  const port = getPort(pidInfo);
  const token = readTokenSafe(paths.tokenPath);

  if (!token) {
    throw new Error('Daemon token file is missing. Try running: oracle stop');
  }

  const queryLoader = startLoader({
    banner: 'oracle',
    theme: 'cyber',
    label: followup ? 'Querying Oracle (follow-up)...' : 'Querying Oracle...',
    expectedMs: 6500,
    clearOnFinish: true,
  });
  try {
    const res = await httpRequestJson({
      port,
      method: 'POST',
      urlPath: '/ask',
      token,
      headers: {
        'x-oracle-client-pid': String(process.pid),
        'x-oracle-client-ppid': String(process.ppid),
      },
      body: { query, followup },
      timeoutMs: ASK_TIMEOUT_MS,
    });
    queryLoader.stop();

    if (
      !_retriedOffscreen &&
      res.json &&
      res.json.error === 'ai_mode_unavailable' &&
      health &&
      health.mode === 'headless'
    ) {
      const switchLoader = startLoader({
        banner: 'daemon',
        theme: 'ember',
        label: 'Switching daemon to offscreen mode...',
        expectedMs: 5000,
        clearOnFinish: true,
      });
      try {
        await stopDaemon({ rootDir });
        await ensureDaemonRunning({ rootDir, mode: 'offscreen' });
        switchLoader.stop();
      } catch (retryErr) {
        switchLoader.stop();
        throw retryErr;
      }
      return askQuestion(query, { followup, rootDir, _retriedOffscreen: true });
    }

    if (res.statusCode !== 200 || !res.json) {
      const err = new Error(formatErrorHint(res.statusCode, res.json, res.text));
      err.code = res.json && res.json.error ? res.json.error : `http_${res.statusCode}`;
      throw err;
    }

    return { result: res.json, health };
  } catch (err) {
    queryLoader.stop();
    throw err;
  }
}

function runForegroundNodeScript(scriptPath, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code, signal) => {
      if (typeof code === 'number') {
        resolve(code);
      } else {
        resolve(signal ? 1 : 0);
      }
    });
    child.on('error', (err) => {
      process.stderr.write(`Error spawning ${scriptPath}: ${err.message}\n`);
      resolve(1);
    });
  });
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function runRepl() {
  process.stderr.write(
    'Oracle interactive mode. Commands: clear (new thread), exit / quit / Ctrl+C.\n'
  );

  // Ensure daemon is warm before first prompt
  const loader = startLoader({
    banner: 'daemon',
    theme: 'fire',
    label: 'Opening daemon...',
    expectedMs: 4500,
    clearOnFinish: false,
  });
  try {
    const { health } = await ensureDaemonRunning();
    loader.succeed(`Daemon online (${health && health.mode ? health.mode : 'ready'}).`);
    process.stderr.write('\n');
  } catch (err) {
    loader.fail('Failed to start daemon.');
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(1);
  }

  let hasActiveThread = false;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: true,
    prompt: 'oracle> ',
  });

  rl.on('SIGINT', () => {
    process.stderr.write('\n');
    rl.close();
  });

  const onTerminalClose = () => {
    rl.close();
  };
  process.once('SIGHUP', onTerminalClose);

  rl.prompt();

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) {
        rl.prompt();
        continue;
      }
      const lower = line.toLowerCase();
      if (lower === 'exit' || lower === 'quit') {
        rl.close();
        break;
      }
      if (lower === 'clear') {
        hasActiveThread = false;
        process.stderr.write('Started a new thread.\n');
        rl.prompt();
        continue;
      }

      try {
        const { result } = await askQuestion(line, { followup: hasActiveThread });
        process.stdout.write(formatAnswerOutput(result));
        hasActiveThread = true;
      } catch (err) {
        process.stderr.write(`${err.message}\n`);
      }

      rl.prompt();
    }
  } finally {
    process.removeListener('SIGHUP', onTerminalClose);
  }
}

function printUsage() {
  process.stderr.write(
    [
      'Usage:',
      '  oracle setup [--force]     Download and install dedicated Google Chrome into ./browser/',
      '  oracle "your question"     Ask Google AI Mode a question (one-shot)',
      '  oracle -- <literal words>  Ask a literal query (even if it matches a command name)',
      '  oracle                     Start interactive REPL (or read one-shot query from piped stdin)',
      '  oracle login               Open visible browser to sign in / clear consent or CAPTCHA',
      '  oracle start [--offscreen] Start background daemon',
      '  oracle stop                Stop background daemon',
      '  oracle status              Show daemon status',
      '',
    ].join('\n')
  );
}

async function main(argv = process.argv.slice(2)) {
  const paths = getPaths(ROOT_DIR);

  // Explicit literal query via `--`
  if (argv[0] === '--') {
    const query = argv.slice(1).join(' ').trim();
    if (!query) {
      process.stderr.write('Error: missing query after "--".\n');
      process.exit(1);
    }
    const { result } = await askQuestion(query, { followup: false });
    process.stdout.write(formatAnswerOutput(result));
    return;
  }

  // No arguments: piped stdin one-shot OR interactive TTY REPL
  if (argv.length === 0) {
    if (!process.stdin.isTTY) {
      const stdinText = (await readAllStdin()).trim();
      if (!stdinText) {
        process.stderr.write('Error: no query provided on stdin.\n');
        process.exit(1);
      }
      const { result } = await askQuestion(stdinText, { followup: false });
      process.stdout.write(formatAnswerOutput(result));
      return;
    }
    await runRepl();
    return;
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printUsage();
    return;
  }

  if (cmd === 'setup') {
    const force = rest.includes('--force') || rest.includes('-f');
    if (force) {
      await stopDaemon();
    }
    const code = await runForegroundNodeScript(paths.installerScript, force ? ['--force'] : []);
    process.exit(code);
  }

  if (cmd === 'login') {
    const loader = startLoader({
      banner: 'login',
      theme: 'gold',
      label: 'Preparing login browser...',
      expectedMs: 2000,
      clearOnFinish: true,
    });
    try {
      await stopDaemon();
      loader.stop();
    } catch (err) {
      loader.stop();
      throw err;
    }
    const code = await runForegroundNodeScript(paths.daemonScript, ['--headed']);
    process.exit(code);
  }

  if (cmd === 'start') {
    if (rest.includes('--headed')) {
      process.stderr.write(
        'Error: --headed is not supported with "start". Use "oracle login" instead.\n'
      );
      process.exit(1);
    }
    const requestedMode = rest.includes('--headless') ? 'headless' : 'offscreen';
    const current = await getDaemonStatus();
    if (current.state === 'running') {
      if (current.health && current.health.mode === requestedMode) {
        process.stdout.write(`Oracle daemon is already ${current.text}.\n`);
        return;
      }
      process.stderr.write(
        `Oracle daemon is already running in ${current.health.mode} mode. ` +
          `Run "oracle stop" first to switch to ${requestedMode} mode.\n`
      );
      process.exit(1);
    }

    const loader = startLoader({
      banner: 'daemon',
      theme: 'fire',
      label: `Opening daemon (${requestedMode})...`,
      expectedMs: 4500,
      clearOnFinish: false,
    });
    try {
      const { health } = await ensureDaemonRunning({ mode: requestedMode });
      loader.succeed(`Daemon online (${health.mode}).`);
      process.stdout.write(`Oracle daemon started (ready, ${health.mode}).\n`);
    } catch (err) {
      loader.fail('Failed to start daemon.');
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
    return;
  }

  if (cmd === 'stop') {
    const loader = startLoader({
      banner: 'daemon',
      theme: 'ember',
      label: 'Stopping daemon...',
      expectedMs: 2500,
      clearOnFinish: true,
    });
    let res;
    try {
      res = await stopDaemon();
      loader.stop();
    } catch (err) {
      loader.stop();
      throw err;
    }
    if (res.stopped) {
      process.stdout.write(
        res.forceKilled
          ? 'Oracle daemon force-stopped.\n'
          : 'Oracle daemon stopped.\n'
      );
    } else {
      process.stdout.write('Oracle daemon is not running.\n');
    }
    return;
  }

  if (cmd === 'status') {
    const status = await getDaemonStatus();
    process.stdout.write(`${status.text}\n`);
    return;
  }

  // Otherwise treat all args as a one-shot question
  const query = argv.join(' ').trim();
  const { result } = await askQuestion(query, { followup: false });
  process.stdout.write(formatAnswerOutput(result));
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : err}\n`);
    process.exit(1);
  });
}

module.exports = {
  checkNodeVersion,
  tryAcquireStartupLock,
  ensureDaemonRunning,
  stopDaemon,
  getDaemonStatus,
  formatAnswerOutput,
  formatErrorHint,
  openDaemonLogFd,
};
