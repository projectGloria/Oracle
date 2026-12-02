'use strict';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';
const TRACK_COLOR = '\x1b[38;5;238m';
const GOOD_COLOR = '\x1b[38;2;80;255;120m';
const ERR_COLOR = '\x1b[38;2;255;85;85m';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const THEMES = {
  fire: {
    bannerStops: [
      [200, 0, 0],
      [255, 95, 0],
      [255, 225, 40],
    ],
    barStops: [
      [0, 210, 90],
      [150, 255, 160],
    ],
    accent: [255, 165, 30],
  },
  ember: {
    bannerStops: [
      [255, 120, 0],
      [210, 40, 0],
      [120, 0, 0],
    ],
    barStops: [
      [255, 140, 40],
      [220, 50, 30],
    ],
    accent: [255, 110, 40],
  },
  cyber: {
    bannerStops: [
      [66, 133, 244],
      [0, 210, 255],
      [175, 65, 255],
      [234, 67, 130],
    ],
    barStops: [
      [0, 200, 255],
      [180, 70, 255],
    ],
    accent: [0, 215, 255],
  },
  matrix: {
    bannerStops: [
      [0, 140, 60],
      [40, 220, 110],
      [140, 255, 160],
    ],
    barStops: [
      [0, 200, 90],
      [140, 255, 160],
    ],
    accent: [80, 255, 130],
  },
  gold: {
    bannerStops: [
      [255, 130, 0],
      [255, 195, 30],
      [255, 240, 120],
    ],
    barStops: [
      [255, 160, 0],
      [255, 235, 90],
    ],
    accent: [255, 210, 60],
  },
};

const BANNERS = {
  daemon: [
    ' ██████╗  █████╗ ███████╗███╗   ███╗ ██████╗ ███╗   ██╗',
    ' ██╔══██╗██╔══██╗██╔════╝████╗ ████║██╔═══██╗████╗  ██║',
    ' ██║  ██║███████║█████╗  ██╔████╔██║██║   ██║██╔██╗ ██║',
    ' ██║  ██║██╔══██║██╔══╝  ██║╚██╔╝██║██║   ██║██║╚██╗██║',
    ' ██████╔╝██║  ██║███████╗██║ ╚═╝ ██║╚██████╔╝██║ ╚████║',
    ' ╚═════╝ ╚═╝  ╚═╝╚══════╝╚═╝     ╚═╝ ╚═════╝ ╚═╝  ╚═══╝',
  ],
  oracle: [
    '  ██████╗ ██████╗  █████╗  ██████╗██╗     ███████╗',
    ' ██╔═══██╗██╔══██╗██╔══██╗██╔════╝██║     ██╔════╝',
    ' ██║   ██║██████╔╝███████║██║     ██║     █████╗  ',
    ' ██║   ██║██╔══██╗██╔══██║██║     ██║     ██╔══╝  ',
    ' ╚██████╔╝██║  ██║██║  ██║╚██████╗███████╗███████╗',
    '  ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝╚══════╝╚══════╝',
  ],
  setup: [
    ' ███████╗███████╗████████╗██╗   ██╗██████╗ ',
    ' ██╔════╝██╔════╝╚══██╔══╝██║   ██║██╔══██╗',
    ' ███████╗█████╗     ██║   ██║   ██║██████╔╝',
    ' ╚════██║██╔══╝     ██║   ██║   ██║██╔═══╝ ',
    ' ███████║███████╗   ██║   ╚██████╔╝██║     ',
    ' ╚══════╝╚══════╝   ╚═╝    ╚═════╝ ╚═╝     ',
  ],
  login: [
    ' ██╗      ██████╗  ██████╗ ██╗███╗   ██╗',
    ' ██║     ██╔═══██╗██╔════╝ ██║████╗  ██║',
    ' ██║     ██║   ██║██║  ███╗██║██╔██╗ ██║',
    ' ██║     ██║   ██║██║   ██║██║██║╚██╗██║',
    ' ███████╗╚██████╔╝╚██████╔╝██║██║ ╚████║',
    ' ╚══════╝ ╚═════╝  ╚═════╝ ╚═╝╚═╝  ╚═══╝',
  ],
};

function isColorDisabled(stream = process.stderr) {
  if (!stream || !stream.isTTY) return true;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') {
    return true;
  }
  return false;
}

function rgb(r, g, b) {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function lerp(a, b, t) {
  return Math.round(a + (b - a) * t);
}

function sampleStops(stops, t) {
  const clamped = Math.max(0, Math.min(1, t));
  if (stops.length === 1) return stops[0];
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(Math.floor(scaled), stops.length - 2);
  const localT = scaled - idx;
  const c1 = stops[idx];
  const c2 = stops[idx + 1];
  return [
    lerp(c1[0], c2[0], localT),
    lerp(c1[1], c2[1], localT),
    lerp(c1[2], c2[2], localT),
  ];
}

/**
 * Applies a smooth horizontal truecolor gradient across a string (Unicode-safe).
 * Optional phase (0..1) creates a living animated wave across the gradient stops.
 */
function gradientText(text, stops, { noColor = false, phase = 0 } = {}) {
  if (noColor) return text;
  const chars = Array.from(text);
  const n = Math.max(chars.length - 1, 1);
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ') {
      out += ' ';
      continue;
    }
    // Ping-pong wave so the color flow seamlessly bounces without harsh seams
    const raw = (i / n + phase) % 2;
    const t = raw <= 1 ? raw : 2 - raw;
    const [r, g, b] = sampleStops(stops, t);
    out += `${rgb(r, g, b)}${ch}`;
  }
  return out + RESET;
}

function renderProgressBar(pct, barStops, { width = 24, noColor = false, pulsePos = -1 } = {}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filledCount = Math.round((clamped / 100) * width);
  const emptyCount = width - filledCount;

  if (noColor) {
    return '█'.repeat(filledCount) + '░'.repeat(emptyCount);
  }

  let filledStr = '';
  const denom = Math.max(width - 1, 1);
  for (let i = 0; i < filledCount; i++) {
    let [r, g, b] = sampleStops(barStops, i / denom);
    if (pulsePos >= 0) {
      const dist = Math.abs(i - pulsePos);
      if (dist < 2.2) {
        const boost = (1 - dist / 2.2) * 0.45;
        r = lerp(r, 255, boost);
        g = lerp(g, 255, boost);
        b = lerp(b, 255, boost);
      }
    }
    filledStr += `${rgb(r, g, b)}█`;
  }

  const emptyStr = emptyCount > 0 ? `${TRACK_COLOR}${'░'.repeat(emptyCount)}` : '';
  return `${filledStr}${emptyStr}${RESET}`;
}

function formatElapsed(ms) {
  const secs = ms / 1000;
  return `${secs.toFixed(1)}s`;
}

/**
 * Starts a colorful, stylized, animated ASCII art loading screen on stderr.
 *
 * Options:
 *  - banner: key in BANNERS ('daemon' | 'oracle' | 'setup' | 'login') or string[]
 *  - theme: key in THEMES ('fire' | 'ember' | 'cyber' | 'matrix' | 'gold')
 *  - label: initial status text (e.g. 'Starting daemon...')
 *  - expectedMs: time constant for asymptotic progress in indeterminate mode (default 4000)
 *  - clearOnFinish: erase the whole loading screen on stop/succeed (default true)
 *  - stream: output stream (default process.stderr)
 *  - barWidth: progress bar width in cells (default 24)
 */
function createAsciiLoader(options = {}) {
  const stream = options.stream || process.stderr;
  const isTTY = Boolean(stream && stream.isTTY);
  const noColor = options.noColor !== undefined ? Boolean(options.noColor) : isColorDisabled(stream);
  const theme = THEMES[options.theme] || THEMES.fire;
  const bannerLines =
    options.banner === null || options.banner === false
      ? []
      : Array.isArray(options.banner)
      ? options.banner
      : BANNERS[options.banner] || BANNERS.daemon;
  const barWidth = options.barWidth || 24;
  const expectedMs = options.expectedMs || 4000;
  const clearOnFinish = options.clearOnFinish !== undefined ? Boolean(options.clearOnFinish) : true;

  let label = options.label || 'Loading...';
  let detail = options.detail || '';
  let manualPct = null; // null => indeterminate animated progress
  let active = false;
  let finished = false;
  let tick = 0;
  let renderedLines = 0;
  let interval = null;
  const startedAt = Date.now();

  if (!isTTY) {
    return {
      update(next = {}) {
        if (typeof next.label === 'string') label = next.label;
        if (typeof next.detail === 'string') detail = next.detail;
        if (typeof next.percent === 'number') manualPct = next.percent;
      },
      succeed() {},
      fail() {},
      stop() {},
    };
  }

  function canFitBanner() {
    if (bannerLines.length === 0) return false;
    const cols = stream.columns || 80;
    const maxLen = bannerLines.reduce((m, l) => Math.max(m, Array.from(l).length), 0);
    return cols >= maxLen + 2;
  }

  function buildFrameLines({ finalPct = null, statusLine = null } = {}) {
    const lines = [];
    const showBanner = canFitBanner();
    const phase = (tick * 0.045) % 2;

    if (showBanner) {
      for (let i = 0; i < bannerLines.length; i++) {
        // Slight per-line diagonal phase shift makes the gradient shimmer diagonally
        const linePhase = (phase + i * 0.06) % 2;
        lines.push(gradientText(bannerLines[i], theme.bannerStops, { noColor, phase: linePhase }));
      }
      lines.push('');
    }

    const elapsedMs = Date.now() - startedAt;
    let pct;
    if (finalPct !== null) {
      pct = finalPct;
    } else if (manualPct !== null) {
      pct = Math.max(0, Math.min(100, Math.round(manualPct)));
    } else {
      pct = Math.min(95, Math.floor((1 - Math.exp(-elapsedMs / expectedMs)) * 96));
    }

    const pulsePos = finalPct !== null ? -1 : tick % (barWidth + 6);
    const bar = renderProgressBar(pct, theme.barStops, { width: barWidth, noColor, pulsePos });
    const spinnerChar = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
    const pctStr = String(pct).padStart(3, ' ');
    const elapsedStr = formatElapsed(elapsedMs);
    const detailSuffix = detail ? `  ${noColor ? detail : `${DIM}${detail}${RESET}`}` : '';

    if (noColor) {
      lines.push(
        `  ▸ ${label}  [${bar}]  ${pctStr}%  ${spinnerChar}  ${elapsedStr}${detailSuffix}`
      );
    } else {
      const [ar, ag, ab] = theme.accent;
      const accentAnsi = rgb(ar, ag, ab);
      lines.push(
        `  ${DIM}▸${RESET} ${BOLD}${label}${RESET}  [${bar}]  ${pctStr}%  ${accentAnsi}${spinnerChar}${RESET}  ${DIM}${elapsedStr}${RESET}${detailSuffix}`
      );
    }

    if (statusLine) {
      lines.push(statusLine);
    }

    return lines;
  }

  function writeFrame(lines) {
    let buf = '';
    if (renderedLines > 0) {
      buf += `\x1b[${renderedLines}A\r`;
    }
    for (const line of lines) {
      buf += `\x1b[2K${line}\n`;
    }
    // If the new frame has fewer lines than the previous one, clear any leftover lines below
    if (renderedLines > lines.length) {
      buf += '\x1b[J';
    }
    stream.write(buf);
    renderedLines = lines.length;
  }

  function clearFrame() {
    if (renderedLines > 0) {
      stream.write(`\x1b[${renderedLines}A\r\x1b[J`);
      renderedLines = 0;
    }
  }

  function restoreTerminal() {
    if (!noColor) {
      stream.write(RESET);
    }
    stream.write(SHOW_CURSOR);
  }

  function onProcessExit() {
    if (active) {
      active = false;
      restoreTerminal();
    }
  }

  // Start rendering immediately
  active = true;
  process.once('exit', onProcessExit);
  stream.write(HIDE_CURSOR);
  writeFrame(buildFrameLines());

  interval = setInterval(() => {
    if (!active) return;
    tick += 1;
    writeFrame(buildFrameLines());
  }, 75);

  if (typeof interval.unref === 'function') {
    interval.unref();
  }

  function teardown() {
    if (finished) return false;
    finished = true;
    active = false;
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
    process.removeListener('exit', onProcessExit);
    return true;
  }

  return {
    update(next = {}) {
      if (finished) return;
      if (typeof next.label === 'string') label = next.label;
      if (typeof next.detail === 'string') detail = next.detail;
      if (typeof next.percent === 'number') manualPct = next.percent;
      writeFrame(buildFrameLines());
    },

    succeed(doneText) {
      if (!teardown()) return;
      if (clearOnFinish) {
        clearFrame();
        if (doneText) {
          const line = noColor
            ? `  ✔ ${doneText}\n`
            : `  ${GOOD_COLOR}✔${RESET} ${BOLD}${doneText}${RESET}\n`;
          stream.write(line);
        }
      } else {
        const statusLine = doneText
          ? noColor
            ? `  ✔ ${doneText}`
            : `  ${GOOD_COLOR}✔${RESET} ${BOLD}${doneText}${RESET}`
          : null;
        writeFrame(buildFrameLines({ finalPct: 100, statusLine }));
      }
      restoreTerminal();
    },

    fail(errorText) {
      if (!teardown()) return;
      if (clearOnFinish) {
        clearFrame();
        if (errorText) {
          const line = noColor
            ? `  ✖ ${errorText}\n`
            : `  ${ERR_COLOR}✖${RESET} ${BOLD}${errorText}${RESET}\n`;
          stream.write(line);
        }
      } else {
        const statusLine = errorText
          ? noColor
            ? `  ✖ ${errorText}`
            : `  ${ERR_COLOR}✖${RESET} ${BOLD}${errorText}${RESET}`
          : null;
        writeFrame(buildFrameLines({ statusLine }));
      }
      restoreTerminal();
    },

    stop() {
      if (!teardown()) return;
      clearFrame();
      restoreTerminal();
    },
  };
}

module.exports = {
  BANNERS,
  THEMES,
  RESET,
  BOLD,
  DIM,
  isColorDisabled,
  gradientText,
  renderProgressBar,
  createAsciiLoader,
};
