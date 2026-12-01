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
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { execFile, execFileSync } = require('child_process');
const { createAsciiLoader } = require('./ascii-loader');

const ROOT_DIR = __dirname;
const DEFAULT_MANIFEST_URL =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const DEFAULT_PORT = 3847;

function resolvePlatform(arch = process.arch) {
  return arch === 'ia32' ? 'win32' : 'win64';
}

function parseManifest(manifest, arch = process.arch) {
  const platform = resolvePlatform(arch);
  const stable = manifest && manifest.channels && manifest.channels.Stable;
  if (!stable || !stable.version || !stable.downloads || !Array.isArray(stable.downloads.chrome)) {
    throw new Error('Invalid Chrome for Testing manifest: missing channels.Stable.downloads.chrome');
  }
  const entry = stable.downloads.chrome.find((item) => item && item.platform === platform);
  if (!entry || !entry.url) {
    throw new Error(`No Chrome for Testing download found for platform "${platform}"`);
  }
  return {
    version: stable.version,
    platform,
    url: entry.url,
  };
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
      // ignore cleanup errors
    }
  }
}

function httpPostJson(port, urlPath, token, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '2',
          ...(token ? { 'x-oracle-token': token } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, body });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
    req.write('{}');
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopRunningDaemon(rootDir = ROOT_DIR) {
  const pidPath = path.join(rootDir, 'oracle.pid');
  const tokenPath = path.join(rootDir, 'oracle.token');
  const pidInfo = readJsonSafe(pidPath);
  const port =
    (pidInfo && Number(pidInfo.port)) ||
    (process.env.ORACLE_PORT ? parseInt(process.env.ORACLE_PORT, 10) : DEFAULT_PORT);

  let token = null;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    token = null;
  }

  let shutdownSent = false;
  if (token) {
    try {
      const res = await httpPostJson(port, '/shutdown', token, 5000);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        shutdownSent = true;
      }
    } catch {
      // daemon may not be running or unreachable
    }
  }

  if (pidInfo && Number.isInteger(pidInfo.pid)) {
    if (shutdownSent) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && isProcessAlive(pidInfo.pid)) {
        await sleep(150);
      }
    }
    if (isProcessAlive(pidInfo.pid)) {
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill', ['/PID', String(pidInfo.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          // process may have exited already
        }
      } else {
        try {
          process.kill(pidInfo.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      const killDeadline = Date.now() + 3000;
      while (Date.now() < killDeadline && isProcessAlive(pidInfo.pid)) {
        await sleep(100);
      }
    }
    removeFileSafe(pidPath);
    removeFileSafe(tokenPath);
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

async function downloadFileStreaming(url, destPath, fetchImpl = fetch, onProgress = null) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) {
    throw new Error(`Download failed with HTTP ${res.status} ${res.statusText} (${url})`);
  }
  if (!res.body) {
    throw new Error('Download response had no readable body stream');
  }

  const totalBytes = parseInt(res.headers.get('content-length') || '0', 10) || 0;
  let downloaded = 0;
  let lastPrintTime = 0;
  let lastPct = -1;

  const progressStream = new Transform({
    transform(chunk, _encoding, callback) {
      downloaded += chunk.length;
      const now = Date.now();
      const pct = totalBytes > 0 ? Math.floor((downloaded / totalBytes) * 100) : -1;
      if (now - lastPrintTime >= 120 || (pct >= 0 && pct !== lastPct && pct % 5 === 0)) {
        lastPrintTime = now;
        lastPct = pct;
        if (onProgress) {
          onProgress({ downloaded, totalBytes, pct });
        } else if (totalBytes > 0) {
          process.stderr.write(
            `\rDownloading Chrome... ${pct}% (${formatBytes(downloaded)} / ${formatBytes(totalBytes)})   `
          );
        } else {
          process.stderr.write(`\rDownloading Chrome... ${formatBytes(downloaded)}   `);
        }
      }
      callback(null, chunk);
    },
  });

  const nodeReadable = typeof res.body.pipe === 'function' ? res.body : Readable.fromWeb(res.body);
  const fileWritable = fs.createWriteStream(destPath);
  await pipeline(nodeReadable, progressStream, fileWritable);

  if (onProgress) {
    onProgress({ downloaded, totalBytes, pct: 100 });
  } else if (totalBytes > 0) {
    process.stderr.write(
      `\rDownloading Chrome... 100% (${formatBytes(downloaded)} / ${formatBytes(totalBytes)})   \n`
    );
  } else {
    process.stderr.write(`\rDownloading Chrome... ${formatBytes(downloaded)} done\n`);
  }
}

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
}

async function extractArchive(zipPath, stagingDir) {
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    await execFileAsync('tar.exe', ['-xf', zipPath, '-C', stagingDir], {
      windowsHide: true,
    });
    return;
  } catch (tarErr) {
    if (!process.stderr.isTTY) {
      process.stderr.write(
        `tar.exe extraction failed (${tarErr.message}); falling back to PowerShell Expand-Archive...\n`
      );
    }
  }

  const psCmd = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${stagingDir.replace(/'/g, "''")}' -Force`,
  ];
  await execFileAsync('powershell.exe', psCmd, {
    windowsHide: true,
  });
}

function findExtractedChromeDir(stagingDir, platform) {
  const expected = path.join(stagingDir, `chrome-${platform}`);
  if (fs.existsSync(path.join(expected, 'chrome.exe'))) {
    return expected;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const candidate = path.join(stagingDir, entry.name);
      if (fs.existsSync(path.join(candidate, 'chrome.exe'))) {
        return candidate;
      }
    }
  }
  if (fs.existsSync(path.join(stagingDir, 'chrome.exe'))) {
    return stagingDir;
  }
  return null;
}

function clearPreviousBrowserFiles(browserDir, preserveNames) {
  const entries = fs.readdirSync(browserDir);
  for (const name of entries) {
    if (preserveNames.has(name)) continue;
    const fullPath = path.join(browserDir, name);
    fs.rmSync(fullPath, { recursive: true, force: true });
  }
}

function moveDirectoryContents(srcDir, destDir) {
  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);
    try {
      fs.renameSync(srcPath, destPath);
    } catch (err) {
      if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EBUSY')) {
        fs.cpSync(srcPath, destPath, { recursive: true, force: true });
        fs.rmSync(srcPath, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }
}

async function installBrowser(options = {}) {
  const {
    force = false,
    rootDir = ROOT_DIR,
    manifestUrl = DEFAULT_MANIFEST_URL,
    fetchImpl = fetch,
    arch = process.arch,
    extractFn = extractArchive,
    stopDaemonFn = stopRunningDaemon,
  } = options;

  const browserDir = path.join(rootDir, 'browser');
  const chromeExePath = path.join(browserDir, 'chrome.exe');
  const versionJsonPath = path.join(browserDir, 'version.json');

  if (!force && fs.existsSync(chromeExePath)) {
    const versionInfo = readJsonSafe(versionJsonPath);
    const versionLabel = versionInfo && versionInfo.version ? `v${versionInfo.version}` : 'unknown version';
    process.stdout.write(
      `Dedicated Chrome is already installed (${versionLabel}) at ${chromeExePath}.\n` +
        `Run with --force to reinstall or update.\n`
    );
    return { skipped: true, version: versionInfo ? versionInfo.version : null, chromeExePath };
  }

  if (force) {
    await stopDaemonFn(rootDir);
  }

  fs.mkdirSync(browserDir, { recursive: true });
  const zipPath = path.join(browserDir, '.download.zip');
  const stagingDir = path.join(browserDir, '.staging');

  const useLoader = Boolean(process.stderr.isTTY);
  const loader = useLoader
    ? createAsciiLoader({
        banner: 'setup',
        theme: 'matrix',
        label: 'Fetching Chrome for Testing manifest...',
        expectedMs: 12000,
        clearOnFinish: false,
      })
    : null;

  try {
    // Clean any leftover temp artifacts before starting
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });

    if (!loader) {
      process.stderr.write(`Fetching Chrome for Testing manifest...\n`);
    }
    const manifestRes = await fetchImpl(manifestUrl, { signal: AbortSignal.timeout(30000) });
    if (!manifestRes.ok) {
      throw new Error(`Failed to fetch manifest: HTTP ${manifestRes.status} ${manifestRes.statusText}`);
    }
    const manifest = await manifestRes.json();
    const { version, platform, url } = parseManifest(manifest, arch);

    if (loader) {
      loader.update({
        label: `Downloading Chrome ${version}...`,
        detail: platform,
        percent: 0,
      });
    } else {
      process.stderr.write(`Resolved Chrome for Testing Stable ${version} (${platform}).\n`);
    }
    await downloadFileStreaming(
      url,
      zipPath,
      fetchImpl,
      loader
        ? ({ downloaded, totalBytes, pct }) => {
            const detail =
              totalBytes > 0
                ? `${formatBytes(downloaded)} / ${formatBytes(totalBytes)}`
                : formatBytes(downloaded);
            loader.update({
              label: `Downloading Chrome ${version}...`,
              detail,
              percent: pct >= 0 ? Math.min(80, Math.round(pct * 0.8)) : undefined,
            });
          }
        : null
    );

    if (loader) {
      loader.update({
        label: 'Extracting Chrome archive...',
        detail: `${version} (${platform})`,
        percent: 85,
      });
    } else {
      process.stderr.write(`Extracting archive...\n`);
    }
    await extractFn(zipPath, stagingDir);

    const extractedDir = findExtractedChromeDir(stagingDir, platform);
    if (!extractedDir) {
      throw new Error(`Could not locate extracted chrome-${platform}/chrome.exe inside ${stagingDir}`);
    }

    if (loader) {
      loader.update({
        label: 'Installing Chrome...',
        detail: browserDir,
        percent: 95,
      });
    } else {
      process.stderr.write(`Installing Chrome into ${browserDir}...\n`);
    }
    clearPreviousBrowserFiles(browserDir, new Set(['.staging', '.download.zip']));
    moveDirectoryContents(extractedDir, browserDir);

    const metadata = {
      version,
      platform,
      url,
      installedAt: new Date().toISOString(),
    };
    fs.writeFileSync(versionJsonPath, JSON.stringify(metadata, null, 2) + '\n', 'utf8');

    if (!fs.existsSync(chromeExePath)) {
      throw new Error(`Installation verification failed: ${chromeExePath} not found after extraction`);
    }

    if (loader) {
      loader.succeed(`Chrome ${version} (${platform}) installed.`);
    }
    process.stdout.write(`Installed dedicated Google Chrome ${version} (${platform}) at ${chromeExePath}.\n`);
    return { skipped: false, ...metadata, chromeExePath };
  } catch (err) {
    if (loader) {
      loader.fail('Chrome installation failed.');
    }
    throw err;
  } finally {
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const force = args.includes('--force') || args.includes('-f');
  installBrowser({ force }).catch((err) => {
    process.stderr.write(`Error installing dedicated Chrome: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  });
}

module.exports = {
  checkNodeVersion,
  resolvePlatform,
  parseManifest,
  installBrowser,
  stopRunningDaemon,
  DEFAULT_MANIFEST_URL,
};
