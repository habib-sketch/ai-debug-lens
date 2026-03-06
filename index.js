'use strict';

/**
 * AI Debug Lens — v2.0
 *
 * A zero-dependency development utility that intercepts console.log / console.error
 * calls at runtime, enriches each error with its surrounding source-code snippet,
 * and exposes everything through a live, auto-refreshing dashboard at
 * http://localhost:8080.
 *
 * Usage
 * ─────
 *   const { startDashboard, getLogs } = require('./index');
 *   startDashboard();                 // boot the dashboard (call once at app start)
 *
 *   // Your normal application code — nothing else to change.
 *   console.log('Server started');
 *   console.error('Something broke');
 *
 * The dashboard will display every intercepted log with full source context and a
 * one-click "Copy for AI" button that assembles a ready-to-paste AI prompt.
 *
 * Module exports
 * ──────────────
 *   getLogs()        → LogEntry[]   – returns the full in-memory log vault
 *   startDashboard() → http.Server  – starts (or returns) the dashboard server
 */

const http = require('http');
const fs   = require('fs');

// ─── Types (JSDoc only — no runtime cost) ────────────────────────────────────

/**
 * @typedef {Object} CodeContext
 * @property {string} filePath  - Absolute path to the source file.
 * @property {number} lineNum   - 1-based line number of the console.error call.
 * @property {string} snippet   - 5-line window of source code centred on lineNum.
 */

/**
 * @typedef {Object} LogEntry
 * @property {'log'|'error'}  type       - Origin console method.
 * @property {string}         timestamp  - ISO-8601 timestamp.
 * @property {unknown[]}      messages   - Original arguments passed to console.
 * @property {CodeContext|null} [context] - Source snippet (errors only).
 */

// ─── Internal state ───────────────────────────────────────────────────────────

/** @type {LogEntry[]} In-memory store for all intercepted entries. */
const logVault = [];

/** Preserve references to the original console methods before patching. */
const _log   = console.log.bind(console);
const _error = console.error.bind(console);

// ─── Source-context extraction ────────────────────────────────────────────────

/**
 * Walks the current call stack to find the frame that called console.error,
 * then reads the corresponding source file and returns a ±2-line snippet.
 *
 * Returns null when the file cannot be read (e.g. native / internal frames).
 *
 * Stack-frame index breakdown:
 *   [0] Error (construction site — inside getErrorContext)
 *   [1] console.error patch (this file)
 *   [2] actual caller in user code  ← we want this one
 *
 * @returns {CodeContext|null}
 */
function getErrorContext() {
    const frames = new Error().stack.split('\n');
    const callerFrame = frames[3] ?? '';

    // Node formats stack frames as either:
    //   "    at functionName (file:line:col)"  → captured by first regex
    //   "    at file:line:col"                 → captured by second regex
    const match =
        callerFrame.match(/\((.+):(\d+):\d+\)/) ??
        callerFrame.match(/at (.+):(\d+):\d+/);

    if (!match) return null;

    const filePath = match[1];
    const lineNum  = parseInt(match[2], 10);

    try {
        const lines = fs.readFileSync(filePath, 'utf8').split('\n');

        // Show 2 lines before → error line → 2 lines after (clamped to file bounds).
        const start   = Math.max(0, lineNum - 3);
        const end     = Math.min(lines.length, lineNum + 2);
        const snippet = lines
            .slice(start, end)
            .map((line, i) => `${String(start + i + 1).padStart(4)} │ ${line}`)
            .join('\n');

        return { filePath, lineNum, snippet };
    } catch {
        // The file might be a compiled native module or otherwise unreadable.
        return null;
    }
}

// ─── Console patching ─────────────────────────────────────────────────────────

/**
 * Replaces console.log with a version that mirrors every call to logVault
 * while still writing to the original stream (no silent swallowing).
 */
console.log = function (...args) {
    logVault.push({
        type:      'log',
        timestamp: new Date().toISOString(),
        messages:  args,
    });
    _log(...args);
};

/**
 * Replaces console.error with a version that:
 *   1. Captures surrounding source code via getErrorContext().
 *   2. Stores the enriched entry in logVault.
 *   3. Emits a diagnostic hint to stdout (not stderr) so it stays visible.
 *   4. Forwards the original arguments to the real console.error.
 */
console.error = function (...args) {
    const context = getErrorContext();

    logVault.push({
        type:      'error',
        timestamp: new Date().toISOString(),
        messages:  args,
        context,
    });

    _log('[AI-Debug-Lens] Error intercepted — context captured for dashboard.');
    _error(...args);
};

// ─── Dashboard HTML builder ───────────────────────────────────────────────────

/**
 * Escapes characters that would break an HTML attribute value.
 * Used when embedding arbitrary strings inside onclick="…".
 *
 * @param {string} str
 * @returns {string}
 */
function escapeHtmlAttr(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Serialises logVault into a complete, self-contained HTML page.
 * The page includes:
 *   • A polished dark-mode UI.
 *   • Auto-refresh every 3 seconds (via <meta http-equiv="refresh">).
 *   • Per-entry "Copy for AI" buttons that assemble a ready-to-paste prompt.
 *
 * @returns {string} Full HTML document.
 */
function buildDashboardHtml() {
    const entryHtml = logVault.length === 0
        ? '<p class="empty">No logs captured yet. Your app\'s console output will appear here.</p>'
        : [...logVault].reverse().map(renderEntry).join('\n');

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="3">
  <title>AI Debug Lens</title>
  <style>
    /* ── Reset & tokens ── */
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg:        #0d1117;
      --surface:   #161b22;
      --border:    #30363d;
      --text:      #c9d1d9;
      --muted:     #8b949e;
      --green:     #3fb950;
      --red:       #f85149;
      --blue:      #58a6ff;
      --yellow:    #e3b341;
      --code-bg:   #010409;
      --code-text: #79c0ff;
      --radius:    8px;
      --font-mono: 'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace;
    }

    /* ── Layout ── */
    body        { background: var(--bg); color: var(--text); font-family: var(--font-mono); padding: 2rem; min-height: 100vh; }
    header      { display: flex; align-items: baseline; gap: 1rem; margin-bottom: 2rem; border-bottom: 1px solid var(--border); padding-bottom: 1rem; }
    header h1   { font-size: 1.4rem; color: var(--blue); letter-spacing: .03em; }
    header span { font-size: .8rem; color: var(--muted); }
    .stats      { display: flex; gap: 1.5rem; margin-bottom: 1.5rem; font-size: .8rem; color: var(--muted); }
    .stat b     { color: var(--text); }
    .entries    { display: flex; flex-direction: column; gap: 1rem; }
    .empty      { color: var(--muted); font-size: .9rem; padding: 2rem 0; }

    /* ── Entry card ── */
    .entry {
      background: var(--surface);
      border: 1px solid var(--border);
      border-left: 4px solid var(--green);
      border-radius: var(--radius);
      padding: 1rem 1.25rem;
      font-size: .85rem;
    }
    .entry.is-error { border-left-color: var(--red); }

    .entry-header { display: flex; align-items: center; gap: .75rem; margin-bottom: .5rem; }
    .badge {
      display: inline-block; padding: .15rem .5rem;
      border-radius: 4px; font-size: .7rem; font-weight: 700; text-transform: uppercase; letter-spacing: .05em;
    }
    .badge-log   { background: #1a3a1a; color: var(--green); }
    .badge-error { background: #3a1a1a; color: var(--red); }
    .timestamp   { color: var(--muted); font-size: .75rem; margin-left: auto; }

    .message { color: var(--text); word-break: break-word; white-space: pre-wrap; line-height: 1.6; }

    /* ── Code snippet ── */
    .snippet-wrap { margin-top: .85rem; }
    .snippet-label {
      font-size: .7rem; text-transform: uppercase; letter-spacing: .08em;
      color: var(--muted); margin-bottom: .35rem;
    }
    .snippet-label span { color: var(--yellow); }
    pre.snippet {
      background: var(--code-bg); color: var(--code-text);
      padding: .85rem 1rem; border-radius: var(--radius);
      overflow-x: auto; line-height: 1.7; font-size: .8rem;
      border: 1px solid var(--border);
    }

    /* ── Copy button ── */
    .copy-btn {
      margin-top: .75rem; padding: .4rem .9rem;
      background: transparent; color: var(--blue);
      border: 1px solid var(--blue); border-radius: var(--radius);
      font-family: var(--font-mono); font-size: .78rem;
      cursor: pointer; transition: background .15s, color .15s;
    }
    .copy-btn:hover  { background: var(--blue); color: var(--bg); }
    .copy-btn:active { transform: scale(.97); }
  </style>
</head>
<body>
  <header>
    <h1>⬡ AI Debug Lens</h1>
    <span>auto-refreshes every 3 s</span>
  </header>

  <div class="stats">
    <div class="stat">Total <b>${logVault.length}</b></div>
    <div class="stat">Errors <b>${logVault.filter(e => e.type === 'error').length}</b></div>
    <div class="stat">Logs <b>${logVault.filter(e => e.type === 'log').length}</b></div>
  </div>

  <div class="entries">
    ${entryHtml}
  </div>
</body>
</html>`;
}

/**
 * Renders a single LogEntry as an HTML string.
 *
 * @param {LogEntry} entry
 * @returns {string}
 */
function renderEntry(entry) {
    const isError    = entry.type === 'error';
    const badgeClass = isError ? 'badge-error' : 'badge-log';
    const cardClass  = isError ? 'entry is-error' : 'entry';

    // Stringify each argument individually (mirrors how DevTools displays args).
    const messageText = entry.messages
        .map(m => (typeof m === 'string' ? m : JSON.stringify(m, null, 2)))
        .join(' ');

    let snippetHtml = '';

    if (isError && entry.context) {
        const { filePath, lineNum, snippet } = entry.context;

        // Build the prompt the user will paste into their AI assistant.
        const prompt = [
            `I got this error:\n${messageText}`,
            `\nCode context — ${filePath} (line ${lineNum}):\n\n${snippet}`,
            '\nHow do I fix this?',
        ].join('\n');

        // encodeURIComponent makes the string safe for an onclick attribute; we
        // additionally replace single-quotes because the onclick value itself is
        // wrapped in single-quotes in the HTML we generate below.
        const safePrompt = encodeURIComponent(prompt).replace(/'/g, '%27');

        snippetHtml = /* html */`
      <div class="snippet-wrap">
        <div class="snippet-label">source context — <span>${escapeHtmlAttr(filePath)}:${lineNum}</span></div>
        <pre class="snippet">${escapeHtmlAttr(snippet)}</pre>
        <button
          class="copy-btn"
          onclick="navigator.clipboard.writeText(decodeURIComponent('${safePrompt}')).then(()=>this.textContent='✓ Copied!').catch(()=>this.textContent='Copy failed')"
        >✦ Copy context for AI</button>
      </div>`;
    }

    return /* html */`
  <div class="${cardClass}">
    <div class="entry-header">
      <span class="badge ${badgeClass}">${entry.type}</span>
      <span class="timestamp">${entry.timestamp}</span>
    </div>
    <div class="message">${escapeHtmlAttr(messageText)}</div>
    ${snippetHtml}
  </div>`;
}

// ─── Dashboard server ─────────────────────────────────────────────────────────

/** @type {http.Server|null} Singleton server instance. */
let _server = null;

/**
 * Starts the AI Debug Lens dashboard on the given port (default 8080).
 *
 * Calling this function more than once returns the existing server without
 * binding a second port.
 *
 * @param {number} [port=8080]
 * @returns {http.Server}
 */
function startDashboard(port = 8080) {
    if (_server) return _server;

    _server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildDashboardHtml());
    });

    _server.listen(port, () => {
        _log(`[AI-Debug-Lens] Dashboard → http://localhost:${port}`);
    });

    return _server;
}

// ─── Public API ───────────────────────────────────────────────────────────────

module.exports = {
    /**
     * Returns a shallow copy of the log vault so callers cannot mutate
     * the internal array directly.
     *
     * @returns {LogEntry[]}
     */
    getLogs: () => [...logVault],

    /** @see startDashboard */
    startDashboard,
};