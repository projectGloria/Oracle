'use strict';

const { isColorDisabled } = require('./ascii-loader');

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const ITALIC = '\x1b[3m';

const C_HEADING = '\x1b[1m\x1b[38;2;95;215;255m';
const C_SUBHEADING = '\x1b[1m\x1b[38;2;150;225;255m';
const C_BOLD = '\x1b[1m\x1b[38;2;255;255;255m';
const C_BULLET = '\x1b[38;2;0;205;255m';
const C_INLINE_CODE = '\x1b[38;2;255;205;115m';
const C_CODE_BLOCK = '\x1b[38;2;165;240;205m';
const C_CODE_BAR = '\x1b[38;5;240m';
const C_QUOTE = '\x1b[3m\x1b[38;5;250m';
const C_RULE = '\x1b[38;5;239m';
const C_SOURCE_NUM = '\x1b[38;2;0;205;255m';
const C_SOURCE_URL = '\x1b[2m\x1b[38;2;130;175;220m';

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(str) {
  return String(str).replace(ANSI_RE, '');
}

function visibleLength(str) {
  return Array.from(stripAnsi(str)).length;
}

/**
 * Applies inline markdown styling (**bold**, `code`) while keeping raw text clean if noColor.
 */
function styleInline(text, noColor) {
  if (!text) return '';

  // Tokenize inline code first so ** inside `code` isn't treated as bold
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        const inner = part.slice(1, -1);
        return noColor ? `\`${inner}\`` : `${C_INLINE_CODE}${inner}${RESET}`;
      }
      // Replace **bold** spans
      return part.replace(/\*\*([^*]+)\*\*/g, (_match, inner) => {
        return noColor ? inner : `${C_BOLD}${inner}${RESET}`;
      });
    })
    .join('');
}

/**
 * Word-wraps a single line (which may contain ANSI escapes) to `maxWidth` visible columns,
 * applying `firstPrefix` to the first line and `contPrefix` to continuation lines.
 */
function wrapStyledLine(styledText, maxWidth, firstPrefix = '', contPrefix = '') {
  const firstAvail = Math.max(20, maxWidth - visibleLength(firstPrefix));
  const contAvail = Math.max(20, maxWidth - visibleLength(contPrefix));

  const words = styledText.split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return firstPrefix ? [firstPrefix.trimEnd()] : [''];
  }

  const out = [];
  let current = '';
  let currentLen = 0;
  let isFirst = true;

  for (const word of words) {
    const wLen = visibleLength(word);
    const limit = isFirst ? firstAvail : contAvail;

    if (currentLen === 0) {
      current = word;
      currentLen = wLen;
    } else if (currentLen + 1 + wLen <= limit) {
      current += ' ' + word;
      currentLen += 1 + wLen;
    } else {
      out.push((isFirst ? firstPrefix : contPrefix) + current);
      isFirst = false;
      current = word;
      currentLen = wLen;
    }
  }

  if (currentLen > 0) {
    out.push((isFirst ? firstPrefix : contPrefix) + current);
  }

  return out;
}

function renderTableBlock(tableLines, margin, noColor) {
  const rows = tableLines.map((line) =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim())
  );

  // Skip pure markdown separator rows like |---|---|
  const filtered = rows.filter(
    (cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c))
  );
  if (filtered.length === 0) return [];

  const colCount = filtered.reduce((m, r) => Math.max(m, r.length), 0);
  const colWidths = new Array(colCount).fill(0);

  const styledRows = filtered.map((cells) =>
    cells.map((cell) => styleInline(cell, noColor))
  );

  for (const row of styledRows) {
    for (let c = 0; c < colCount; c++) {
      const cell = row[c] || '';
      colWidths[c] = Math.max(colWidths[c], visibleLength(cell));
    }
  }

  const sep = noColor ? ' │ ' : ` ${C_RULE}│${RESET} `;
  const out = [];

  styledRows.forEach((row, rIdx) => {
    const padded = [];
    for (let c = 0; c < colCount; c++) {
      const cell = row[c] || '';
      const pad = Math.max(0, colWidths[c] - visibleLength(cell));
      const formatted = rIdx === 0 && !noColor ? `${BOLD}${cell}${RESET}` : cell;
      padded.push(formatted + ' '.repeat(pad));
    }
    out.push(margin + padded.join(sep));

    if (rIdx === 0 && styledRows.length > 1) {
      const divider = colWidths.map((w) => '─'.repeat(Math.max(w, 1))).join('─┼─');
      out.push(margin + (noColor ? divider : `${C_RULE}${divider}${RESET}`));
    }
  });

  return out;
}

/**
 * Formats an Oracle answer result for terminal display.
 *
 * - Non-TTY (piped): clean plain text + Sources (no ANSI codes, no artificial wrapping).
 * - Interactive TTY: comfortable reading measure, left margin, styled headings/bold/code,
 *   hanging-indent lists, aligned tables, and a clean Sources footer.
 */
function formatAnswerOutput(result, options = {}) {
  const stream = options.stream || process.stdout;
  const isTTY = options.isTTY !== undefined ? Boolean(options.isTTY) : Boolean(stream && stream.isTTY);
  const noColor = options.noColor !== undefined ? Boolean(options.noColor) : isColorDisabled(stream);

  const rawText = result && result.text ? String(result.text).trim() : '';
  const sources = result && Array.isArray(result.sources) ? result.sources : [];

  // Piped / non-TTY output: keep plain and script-friendly
  if (!isTTY) {
    const plainLines = [];
    if (rawText) {
      plainLines.push(rawText);
    }
    if (sources.length > 0) {
      plainLines.push('');
      plainLines.push('Sources:');
      sources.forEach((src, i) => {
        const title = src && src.title ? src.title : src.url;
        plainLines.push(`${i + 1}. ${title} — ${src.url}`);
      });
    }
    return plainLines.join('\n') + '\n';
  }

  const termCols = options.width || (stream && stream.columns) || 92;
  const margin = '  ';
  const maxWidth = Math.min(Math.max(termCols - 4, 48), 88);
  const ruleWidth = Math.min(maxWidth - 2, 48);

  const outputLines = [];
  outputLines.push('');

  if (rawText) {
    const srcLines = rawText.replace(/\r\n/g, '\n').split('\n');
    let inCodeBlock = false;
    let i = 0;

    while (i < srcLines.length) {
      const line = srcLines[i];
      const trimmed = line.trim();

      // Fenced code block toggle
      if (trimmed.startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        if (!inCodeBlock && outputLines[outputLines.length - 1] !== '') {
          outputLines.push('');
        }
        i += 1;
        continue;
      }

      if (inCodeBlock) {
        const bar = noColor ? '│ ' : `${C_CODE_BAR}│${RESET} `;
        const codeText = noColor ? line : `${C_CODE_BLOCK}${line}${RESET}`;
        outputLines.push(`${margin}${bar}${codeText}`);
        i += 1;
        continue;
      }

      // Blank line (collapse consecutive blanks)
      if (!trimmed) {
        if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== '') {
          outputLines.push('');
        }
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^[-*_]{3,}$/.test(trimmed)) {
        const rule = '─'.repeat(ruleWidth);
        outputLines.push(margin + (noColor ? rule : `${C_RULE}${rule}${RESET}`));
        i += 1;
        continue;
      }

      // Markdown table block (consecutive lines starting and ending with |)
      if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
        const tableLines = [];
        while (i < srcLines.length) {
          const t = srcLines[i].trim();
          if (t.startsWith('|') && t.endsWith('|')) {
            tableLines.push(t);
            i += 1;
          } else {
            break;
          }
        }
        if (outputLines.length > 1 && outputLines[outputLines.length - 1] !== '') {
          outputLines.push('');
        }
        outputLines.push(...renderTableBlock(tableLines, margin, noColor));
        outputLines.push('');
        continue;
      }

      // Headings (#, ##, ###)
      const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const headingText = headingMatch[2].replace(/\*\*/g, '').trim();
        if (outputLines.length > 1 && outputLines[outputLines.length - 1] !== '') {
          outputLines.push('');
        }
        if (noColor) {
          outputLines.push(`${margin}${headingText}`);
        } else {
          const color = level <= 2 ? C_HEADING : C_SUBHEADING;
          outputLines.push(`${margin}${color}${headingText}${RESET}`);
        }
        i += 1;
        continue;
      }

      // Blockquote (> ...)
      const quoteMatch = trimmed.match(/^>\s?(.*)$/);
      if (quoteMatch) {
        const bar = noColor ? '▎ ' : `${C_CODE_BAR}▎${RESET} `;
        const styled = noColor
          ? quoteMatch[1]
          : `${C_QUOTE}${styleInline(quoteMatch[1], false)}${RESET}`;
        outputLines.push(...wrapStyledLine(styled, maxWidth, `${margin}${bar}`, `${margin}${bar}`));
        i += 1;
        continue;
      }

      // Bullet list item (- or *)
      const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
      if (bulletMatch) {
        const bullet = noColor ? '• ' : `${C_BULLET}•${RESET} `;
        const styled = styleInline(bulletMatch[1], noColor);
        outputLines.push(
          ...wrapStyledLine(styled, maxWidth, `${margin}${bullet}`, `${margin}  `)
        );
        i += 1;
        continue;
      }

      // Numbered list item (1. ...)
      const numMatch = trimmed.match(/^(\d+\.)\s+(.+)$/);
      if (numMatch) {
        const numLabel = numMatch[1];
        const prefix = noColor ? `${numLabel} ` : `${C_BULLET}${numLabel}${RESET} `;
        const contIndent = `${margin}${' '.repeat(numLabel.length + 1)}`;
        const styled = styleInline(numMatch[2], noColor);
        outputLines.push(
          ...wrapStyledLine(styled, maxWidth, `${margin}${prefix}`, contIndent)
        );
        i += 1;
        continue;
      }

      // Regular paragraph line — wrap comfortably
      const styled = styleInline(trimmed, noColor);
      outputLines.push(...wrapStyledLine(styled, maxWidth, margin, margin));
      i += 1;
    }
  }

  // Trim trailing blank lines before Sources or end
  while (outputLines.length > 0 && outputLines[outputLines.length - 1] === '') {
    outputLines.pop();
  }

  if (sources.length > 0) {
    outputLines.push('');
    const divider = '─'.repeat(ruleWidth);
    outputLines.push(margin + (noColor ? divider : `${C_RULE}${divider}${RESET}`));
    outputLines.push(margin + (noColor ? 'Sources' : `${DIM}${BOLD}Sources${RESET}`));
    sources.forEach((src, idx) => {
      const num = `${idx + 1}.`;
      const title = src && src.title ? src.title : src.url;
      const numPrefix = noColor ? `${num} ` : `${C_SOURCE_NUM}${num}${RESET} `;
      const contIndent = `${margin}${' '.repeat(num.length + 1)}`;
      outputLines.push(...wrapStyledLine(title, maxWidth, `${margin}${numPrefix}`, contIndent));
      if (src && src.url && src.url !== title) {
        const urlStr = noColor ? src.url : `${C_SOURCE_URL}${src.url}${RESET}`;
        outputLines.push(`${contIndent}${urlStr}`);
      }
    });
  }

  outputLines.push('');
  return outputLines.join('\n') + '\n';
}

module.exports = {
  formatAnswerOutput,
  styleInline,
  wrapStyledLine,
  visibleLength,
  stripAnsi,
};
