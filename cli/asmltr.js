#!/usr/bin/env node
'use strict';
/**
 * asmltr — terminal client + TUI (plan §B9).
 *
 * Read-only commands (Phase 1) consume the live collector API. Runs host-local;
 * uses the control token from env when present. The `attach` cross-channel
 * takeover (claim → resume in tmux) lands with the control plane in Phase 4.
 *
 *   asmltr            live TUI dashboard (sessions + event log + cpu)
 *   asmltr ls         list active sessions
 *   asmltr brief      compact summary (the morning-brief JSON, rendered)
 *   asmltr events     recent events (--surface S --identity I --limit N)
 *   asmltr tail       live global event stream
 *   asmltr watch KEY  live event stream for one session
 *   asmltr system     current system metrics
 *   asmltr help
 */

const { spawnSync, execFileSync } = require('child_process');
const os = require('os');

const BASE = process.env.ASMLTR_COLLECTOR_BASE || 'http://127.0.0.1:3017';
const CORE_BASE = process.env.ASMLTR_CORE_BASE || 'http://127.0.0.1:3023';
const MANAGER_BASE = process.env.ASMLTR_MANAGER_BASE || 'http://127.0.0.1:3024';
const MANAGER_TOKEN = process.env.ASMLTR_MANAGER_TOKEN || '';
const TOKEN = process.env.ASMLTR_INSIGHTS_TOKEN || '';
const CONTROL_TOKEN = process.env.ASMLTR_INSIGHTS_CONTROL_TOKEN || '';
const authHeaders = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};
const controlHeaders = CONTROL_TOKEN ? { Authorization: `Bearer ${CONTROL_TOKEN}` } : {};
const ACTOR = `cli:${os.userInfo().username}@${(process.env.SSH_TTY || process.env.STY || 'local').split('/').pop()}`;

// --- tiny ansi helpers -------------------------------------------------------
const A = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  grn: (s) => `\x1b[32m${s}\x1b[0m`,
  yel: (s) => `\x1b[33m${s}\x1b[0m`,
  cyn: (s) => `\x1b[36m${s}\x1b[0m`,
  mag: (s) => `\x1b[35m${s}\x1b[0m`,
};
const SURFACE_COLOR = {
  discord: A.mag, telegram: A.cyn, github: A.grn, mcp: A.yel,
  'assistant-web': A.cyn, 'assistant-native': A.cyn, 'eve-assistant-web': A.cyn, 'eve-assistant-native': A.cyn, 'claude-code': A.bold, core: A.bold, system: A.dim,
};
const paint = (surface, s) => (SURFACE_COLOR[surface] || ((x) => x))(s);

async function api(path) {
  const res = await fetch(BASE + path, { headers: authHeaders });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${path}`);
  return res.json();
}
async function coreApi(path, method = 'GET', body) {
  const res = await fetch(CORE_BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `${res.status} — ${path}`);
  return j;
}
async function controlApi(path, method = 'POST', body) {
  const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...controlHeaders }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `${res.status} — ${path}`);
  return j;
}
const tmuxName = (key) => 'asmltr-' + key.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 60);
function tmuxHasSession(name) {
  try { execFileSync('tmux', ['has-session', '-t', name], { stdio: 'ignore' }); return true; } catch { return false; }
}

function ageOf(unixMs) {
  if (!unixMs) return '?';
  const s = Math.max(0, Math.floor((Date.now() - unixMs) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
function parsePayload(p) { try { return typeof p === 'string' ? JSON.parse(p) : (p || {}); } catch { return {}; } }
function pad(s, n) { s = String(s == null ? '' : s); return s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length); }

// --- flag parsing (--key val) ------------------------------------------------
function flags(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { f[argv[i].slice(2)] = argv[i + 1]; i++; }
  }
  return f;
}

// --- commands ----------------------------------------------------------------
async function cmdLs() {
  const { sessions } = await api('/api/sessions?active=1');
  if (!sessions.length) return console.log(A.dim('no active sessions'));
  console.log(A.bold(pad('SURFACE', 10) + pad('KIND', 11) + pad('AGE', 6) + pad('IDLE', 6) + pad('TOK', 8) + pad('MUX', 7) + 'DOING / KEY  (@where)'));
  for (const s of sessions) {
    // WHAT the session is doing (live activity rollup first, then title, then the static task/key), and
    // WHERE (working dir basename) when known — instead of the old spawn-derived "claude — <dir>" label.
    const where = s.working_dir ? String(s.working_dir).split('/').filter(Boolean).pop() : '';
    const what = s.activity || s.title || s.task || s.session_id;
    const label = String(what).slice(0, 52) + (where ? '  @' + where : '');
    const line = pad(s.surface, 10) + pad(s.kind, 11) + pad(ageOf(s.started_unix), 6) +
      pad(ageOf(s.last_activity_unix), 6) + pad(s.tokens_total || 0, 8) + pad(s.multiplexer || 'none', 7) + label;
    console.log(paint(s.surface, line));
  }
  console.log(A.dim(`\n${sessions.length} active`));
}

async function cmdBrief() {
  const b = await api('/api/brief');
  console.log(A.bold('asmltr brief'));
  console.log(`  active sessions : ${A.grn(b.active_sessions)}`);
  console.log(`  tokens (24h)    : ${b.tokens_24h}`);
  const bys = b.tokens_by_surface_24h || {};
  for (const [surf, tok] of Object.entries(bys)) console.log(`    ${pad(surf, 22)} ${tok}`);
  if (b.sessions && b.sessions.length) {
    console.log(A.bold('\n  active:'));
    for (const s of b.sessions) console.log(`    ${paint(s.surface, pad(s.surface, 10))} ${A.dim(s.kind)} ${String(s.activity || s.title || s.task || s.id).slice(0, 60)}`);
  }
}

async function cmdEvents(f) {
  const qs = new URLSearchParams();
  if (f.surface) qs.set('surface', f.surface);
  if (f.identity) qs.set('identity', f.identity);
  if (f.session) qs.set('session', f.session);
  qs.set('limit', f.limit || '40');
  const { events } = await api('/api/events?' + qs.toString());
  for (const e of events.reverse()) printEvent(e);
  console.log(A.dim(`\n${events.length} events`));
}

// Which event types `asmltr context` actually prints. Single source of truth: it drives BOTH the
// server-side `types` filter and the local render filter, so the two can never drift apart and make
// `-n` lie again. --full additionally shows tool results and thinking.
const DISPLAY_EVENTS = (full) => (full
  ? ['inbound', 'outbound', 'tool', 'tool_result', 'thinking']
  : ['inbound', 'outbound', 'tool']);

async function cmdContext(rest) {
  // asmltr context <session-id> [-n <events>] [--full]
  // A condensed, readable transcript + live status of one session, BY ID — the drill-down primitive:
  // copy an id off the dashboard and hand this output to another session to "pull context from X".
  let limit = 60, full = false; const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '-n' || t === '--limit') limit = Number(rest[++i]) || 60;
    else if (t === '--full') full = true;
    else words.push(t);
  }
  const id = words[0];
  if (!id) throw new Error('usage: asmltr context <session-id> [-n <events>] [--full]\n' +
    '  Condensed transcript + status of a session, by id (copy the id from the dashboard).\n' +
    '  --full also includes tool inputs/outputs and thinking. Ideal to hand to another session.');
  const { sessions } = await api('/api/sessions');
  const s = (sessions || []).find((x) => x.session_id === id) || (sessions || []).find((x) => String(x.session_id).includes(id));
  const sid = (s && s.session_id) || id;
  // Ask for exactly the event types we RENDER, so -n counts transcript lines. Without this the
  // limit is spent before the filter below ever runs: token-usage is the most common event type, so
  // `-n 60` on a busy session returned a handful of turns (`-n 6` on a 3,378-event session gave 3).
  // The type list must match the render filter, including --full's extra types, or the limit is
  // again approximate. An older collector ignores `types` and the filter below still protects us.
  const types = DISPLAY_EVENTS(full);
  const { events } = await api('/api/events?' + new URLSearchParams({ session: sid, types: types.join(','), limit: String(limit) }).toString());

  console.log(A.bold('═ session ') + sid);
  if (s) {
    console.log('  ' + [paint(s.surface, s.surface), s.identity, s.working_dir, s.status && A.dim(s.status)].filter(Boolean).join(' · '));
    if (s.title) console.log('  ' + A.dim('title:') + ' ' + s.title);
    if (s.activity) console.log('  ' + A.dim('doing:') + ' ' + s.activity);
    if (s.last_activity_unix) { const ms = s.last_activity_unix > 1e12 ? s.last_activity_unix : s.last_activity_unix * 1000; console.log('  ' + A.dim('last active: ' + ageOf(ms) + ' ago')); }
  } else {
    console.log(A.dim('  (session not in the live table — showing its recorded events)'));
  }
  const rows = (events || []).slice().reverse().filter((e) => types.includes(e.event_type));
  console.log(A.dim(`─ transcript · ${rows.length} events, oldest→newest ─`));
  const cap = full ? 100000 : 500;
  for (const e of rows) {
    const p = parsePayload(e.payload) || {};
    if (e.event_type === 'inbound') console.log(A.bold('User: ') + String(p.text || '').replace(/\s+/g, ' ').slice(0, cap));
    else if (e.event_type === 'outbound') console.log(A.grn('Asst: ') + String(p.text || '').replace(/\s+/g, ' ').slice(0, cap));
    else if (e.event_type === 'tool') console.log(A.dim('  · ' + (p.tool || 'tool') + (p.input ? ' ' + String(typeof p.input === 'object' ? JSON.stringify(p.input) : p.input).replace(/\s+/g, ' ').slice(0, full ? 2000 : 100) : '')));
    else if (full && e.event_type === 'tool_result') console.log(A.dim('    ↳ ' + String(typeof p.output === 'object' ? JSON.stringify(p.output) : (p.output || '')).replace(/\s+/g, ' ').slice(0, 2000)));
    else if (full && e.event_type === 'thinking') console.log(A.dim('  💭 ' + String(p.text || '').replace(/\s+/g, ' ').slice(0, 800)));
  }
  if (!full) console.log(A.dim('\n(--full adds tool i/o + thinking)'));
}

function printEvent(e) {
  const t = new Date(e.ts).toISOString().slice(11, 19);
  const pl = parsePayload(e.payload);
  const detail = pl.text || pl.decision || pl.tool || (pl.chars != null ? `${pl.chars} chars` : '') || '';
  const tok = (e.tokens_in || e.tokens_out) ? A.dim(` ${e.tokens_in}/${e.tokens_out}`) : '';
  console.log(`${A.dim(t)} ${paint(e.surface, pad(e.surface, 9))} ${pad(e.event_type, 19)} ${A.dim(pad(e.identity || '-', 12))} ${String(detail).slice(0, 60)}${tok}`);
}

async function cmdSystem() {
  const { samples } = await api('/api/system?since=' + (Date.now() - 600000));
  if (!samples.length) return console.log(A.dim('no samples yet'));
  const s = samples[0];
  console.log(A.bold('system') + A.dim(`  (${ageOf(s.ts)} ago)`));
  console.log(`  cpu   : ${s.cpu_pct}%   load ${s.load1}/${s.load5}`);
  console.log(`  mem   : ${s.mem_used_mb}/${s.mem_total_mb} MB`);
  if (s.swap_total_mb) console.log(`  swap  : ${s.swap_used_mb}/${s.swap_total_mb} MB`);
  console.log(`  disk  : ${s.disk_used_pct}% used, ${s.disk_free_gb} GB free`);
}

async function liveStream(filterKey) {
  let io;
  try { io = require('socket.io-client'); }
  catch { console.error('socket.io-client not installed — run: cd ' + __dirname + ' && npm install'); process.exit(1); }
  console.log(A.dim(`connecting to ${BASE} …${filterKey ? ' (session ' + filterKey + ')' : ''}  [Ctrl-C to quit]`));
  const socket = io(BASE, { transports: ['websocket', 'polling'], auth: TOKEN ? { token: TOKEN } : {} });
  socket.on('connect', () => console.log(A.grn('connected')));
  socket.on('event', (e) => { if (!filterKey || e.session_id === filterKey) printEvent(e); });
  socket.on('disconnect', () => console.log(A.red('disconnected')));
}

// --- control / takeover ------------------------------------------------------
async function cmdAttach(key, f) {
  if (!key) throw new Error('usage: asmltr attach <conversation_key>');
  const claim = await coreApi('/v2/claim', 'POST', { conversation_key: key, by: ACTOR });
  console.log(A.grn('claimed') + A.dim(` — channel paused; engine=${claim.engine_session_id.slice(0, 8)} cwd=${claim.working_dir}`));
  const name = tmuxName(key);
  if (!tmuxHasSession(name)) {
    // Strip nested-Claude env so `claude` can spawn inside tmux. IS_SANDBOX=1 (not 'true') + the
    // configured permission mode → the resumed takeover runs at the same autonomy as `asmltr claude`.
    let permMode = 'bypassPermissions';
    try { permMode = require('../shared/runtime').getCliPermissionMode(); } catch (_) {}
    const env = { ...process.env };
    if (permMode === 'bypassPermissions') env.IS_SANDBOX = '1';
    delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
    const permFlag = permMode !== 'default' ? `--permission-mode ${permMode} ` : '';
    const r = spawnSync('tmux', ['new-session', '-d', '-s', name, '-c', claim.working_dir, `claude ${permFlag}--resume ${claim.engine_session_id}`], { env });
    if (r.status !== 0) { await coreApi('/v2/release', 'POST', { conversation_key: key }); throw new Error('tmux new-session failed: ' + (r.stderr || '')); }
    console.log(A.dim(`tmux session '${name}' created (claude --resume)`));
  }
  if (process.stdin.isTTY && process.stdout.isTTY) {
    spawnSync('tmux', ['attach', '-t', name], { stdio: 'inherit' });
    // Returned: either detached (session still alive) or claude exited (gone).
    if (tmuxHasSession(name)) {
      console.log(A.yel(`detached — session '${name}' still running. re-attach: asmltr attach ${key}  ·  end: asmltr release ${key}`));
      if (!f.keep) console.log(A.dim('(channel stays paused until you `asmltr release` or the session ends)'));
    } else {
      await coreApi('/v2/release', 'POST', { conversation_key: key });
      console.log(A.grn('session ended — channel released'));
    }
  } else {
    console.log(A.yel(`no TTY — session created. Attach with: `) + A.bold(`tmux attach -t ${name}`));
    console.log(A.dim(`when done: asmltr release ${key}`));
  }
}

async function cmdRelease(key) {
  if (!key) throw new Error('usage: asmltr release <conversation_key>');
  const name = tmuxName(key);
  if (tmuxHasSession(name)) { try { execFileSync('tmux', ['kill-session', '-t', name]); console.log(A.dim(`killed tmux '${name}'`)); } catch {} }
  await coreApi('/v2/release', 'POST', { conversation_key: key });
  console.log(A.grn('released — channel resumes'));
}

async function cmdPlaces(rest, f) {
  // asmltr places [list] [-q X] [--surface S] [--kind K] [--role R]
  //             | get <surface> <id> | resolve <ref> [--surface S]
  //             | set <surface> <id> <label> [--role] [--note "…"] | unset <surface> <label>
  //             | refresh [--instance ID] [--surface S] | import [--surface S]
  // The directory of WHERE (core/src/places.js): what asmltr can talk to, by id, with the roles and
  // aliases a human gave it. Talks to the core over HTTP like every other asmltr subcommand.
  const subs = ['list', 'get', 'resolve', 'set', 'unset', 'refresh', 'import'];
  const sub = subs.includes(rest[0]) ? rest[0] : 'list';
  const args = subs.includes(rest[0]) ? rest.slice(1) : rest;
  const words = [];
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '-q' || t === '--query') o.q = args[++i];
    else if (t === '--surface') o.surface = args[++i];
    else if (t === '--kind') o.kind = args[++i];
    else if (t === '--role' && (sub === 'list')) o.role = args[++i];
    else if (t === '--role') o.asRole = true;
    else if (t === '--note') o.note = args[++i];
    else if (t === '--instance') o.instance_id = args[++i];
    else words.push(t);
  }
  // The CLI has no shared query helper; URLSearchParams is the idiom it already uses elsewhere.
  // Empty values are dropped so `?surface=` never reaches the route as a filter for "".
  const qs = (o2) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(o2 || {})) if (v != null && v !== '') sp.set(k, String(v));
    const t = sp.toString();
    return t ? '?' + t : '';
  };
  const url = (p) => CORE_BASE + p;
  // A label's `note` comes back only to a request carrying the manager token (see
  // core/src/places-routes.js). The CLI is the operator's own tool and runs on the host, so it
  // presents it; .env is read lazily here, the way the vault subcommands do it, rather than moving
  // loadenv to startup and changing env resolution for every other subcommand. Without a configured
  // token the listing simply has no notes in it.
  const placesToken = () => {
    if (MANAGER_TOKEN) return MANAGER_TOKEN;
    try { require('../shared/loadenv'); } catch (_) {}
    return process.env.ASMLTR_MANAGER_TOKEN || '';
  };
  const hit = async (method, p, body) => {
    const init = { method, headers: { Accept: 'application/json' } };
    const tok = placesToken();
    if (tok) init.headers.Authorization = 'Bearer ' + tok;
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    try {
      const r = await fetch(url(p), init);
      return { status: r.status, body: await r.json().catch(() => ({})) };
    } catch (e) { return { status: 0, body: { error: e.message } }; }
  };
  const fail = (r) => console.log(A.red(r.body.error || `core said ${r.status}`));
  // Everything printed here came from a platform or from another session, and an ANSI escape in a
  // channel name or a label would reach the terminal: \u001b[2K erases the line it is printed on, so
  // a listing could be made to hide a row. The store strips these on write; this is the sink guard
  // for rows written before it did, or by anything that writes the DB directly.
  const flat = (v, max = 120) => {
    const out = String(v == null ? '' : v).replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').replace(/\s+/g, ' ').trim();
    return out.length > max ? out.slice(0, max) : out;
  };
  const row = (p) => {
    const tags = [p.kind, ...(p.roles || []).map((x) => 'role:' + flat(x, 48)), ...(p.aliases || []).map((x) => flat(x, 48))].filter(Boolean);
    return `${pad(flat(p.surface, 32), 10)}${pad(flat(p.scope_id, 64), 22)}${A.bold(flat(p.display || p.name || p.scope_id))}${tags.length ? A.dim('  [' + tags.join(' ') + ']') : ''}`;
  };

  if (sub === 'resolve') {
    const ref = words.join(' ');
    if (!ref) throw new Error('usage: asmltr places resolve "<id|alias|role|name>" [--surface S]');
    const r = await hit('GET', `/v2/places/resolve${qs({ ref, surface: o.surface })}`);
    if (r.status === 409) {
      // Ambiguity is the answer, not an error to swallow: print the candidates so the next command
      // can name one.
      console.log(A.red(r.body.error));
      for (const c of r.body.candidates || []) console.log(`  ${pad(c.surface, 10)}${pad(c.scope_id, 22)}${c.display}`);
      return;
    }
    if (r.status !== 200) return fail(r);
    const p = r.body.place;
    console.log(row(p) + A.dim(`  (matched on ${r.body.matched_on})`));
    if (p.topic) console.log(A.dim('  ' + flat(p.topic, 400)));
    return;
  }

  if (sub === 'get') {
    const [surface, id] = [o.surface || words[0], words[o.surface ? 0 : 1]];
    if (!surface || !id) throw new Error('usage: asmltr places get <surface> <id>');
    const r = await hit('GET', `/v2/places/${encodeURIComponent(surface)}/${encodeURIComponent(id)}`);
    if (r.status !== 200) return fail(r);
    console.log(row(r.body));
    if (r.body.topic) console.log(A.dim('  ' + flat(r.body.topic, 400)));
    if (r.body.notes && r.body.notes.length) for (const n of r.body.notes) console.log(A.dim('  note: ' + flat(n, 300)));
    console.log(A.dim(`  source ${r.body.source || '?'}  ·  last seen ${r.body.last_seen ? ageOf(r.body.last_seen) + ' ago' : '?'}`));
    return;
  }

  if (sub === 'set') {
    const [surface, id, label] = words;
    if (!surface || !id || !label) throw new Error('usage: asmltr places set <surface> <id> <label> [--role] [--note "…"]');
    const r = await hit('POST', '/v2/places/label', { surface, scope_id: id, label, kind: o.asRole ? 'role' : 'alias', note: o.note, by: 'cli' });
    if (r.status !== 200) return fail(r);
    console.log(`${o.asRole ? 'role' : 'alias'} ${A.bold(label)} → ${row(r.body.place).trim()}`);
    return;
  }

  if (sub === 'unset') {
    const [surface, label] = words;
    if (!surface || !label) throw new Error('usage: asmltr places unset <surface> <label>');
    const r = await hit('DELETE', `/v2/places/${encodeURIComponent(surface)}/label/${encodeURIComponent(label)}`);
    return r.status === 200 ? console.log(`removed ${label}`) : fail(r);
  }

  if (sub === 'refresh') {
    const r = await hit('POST', '/v2/places/refresh', { instance_id: o.instance_id, surface: o.surface, by: 'cli' });
    if (r.status !== 200) return fail(r);
    for (const i of r.body.instances || []) {
      const what = `${i.guilds} server(s), ${i.channels} channel(s)`;
      console.log(`${pad(i.instance_id, 14)}${pad(i.surface, 10)}${i.error ? A.dim(what + '  ' + i.error) : what}`);
    }
    console.log(A.dim(`\n  ${r.body.guilds || 0} server(s) and ${r.body.channels || 0} channel(s) recorded`));
    if (!r.body.ok) console.log(A.dim('  nothing was reachable; is the connector manager running?'));
    return;
  }

  if (sub === 'import') {
    // No --file: the path is server-side config (ASMLTR_DISCORD_ALIASES_FILE), because the route
    // cannot accept a caller-supplied path without becoming an arbitrary file read.
    const r = await hit('POST', '/v2/places/import', { surface: o.surface, by: 'cli' });
    if (r.status !== 200) return fail(r);
    if (!r.body.ok) return console.log(A.red(r.body.error));
    console.log(`imported ${r.body.channels} described channel(s) and ${r.body.aliases} alias(es)` + A.dim(`\n  from ${r.body.file}`));
    return;
  }

  const r = await hit('GET', `/v2/places${qs({ surface: o.surface, kind: o.kind, role: o.role, q: o.q || words[0] })}`);
  if (r.status !== 200) return fail(r);
  const roles = r.body.roles || [];
  if (roles.length) {
    // Roles first: "what is the shift log" is the question this command exists to answer.
    console.log(A.bold('roles'));
    for (const x of roles) {
      const where = x.parent_name ? `${flat(x.parent_name)}#${flat(x.name || x.scope_id)}` : flat(x.name || x.scope_id);
      console.log(`  ${pad(flat(x.label, 48), 18)}${pad(flat(x.surface, 32), 10)}${pad(flat(x.scope_id, 64), 22)}${where}${x.note ? A.dim('  ' + flat(x.note)) : ''}`);
    }
    console.log('');
  }
  if (!(r.body.places || []).length) {
    return console.log(A.dim('no places recorded — run `asmltr places refresh` (live connectors) or `asmltr places import` (channel-aliases.json)'));
  }
  console.log(A.bold(pad('SURFACE', 10) + pad('ID', 22) + 'NAME'));
  for (const p of r.body.places) console.log(row(p));
  console.log(A.dim(`\n  ${r.body.places.length} of ${r.body.count} place(s)`));
}

async function cmdSend(rest) {
  // asmltr send <channel> <target> "<text>"  OR  ... --file <path> [--caption "..."] [--subject "..."]
  let file = null, caption = null, subject = null;
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--file') file = rest[++i];
    else if (t === '--caption') caption = rest[++i];
    else if (t === '--subject') subject = rest[++i]; // email subject (ignored by channels without one)
    else words.push(t);
  }
  const channel = words[0], target = words[1], text = words.slice(2).join(' ');
  if (!channel || !target || (!text && !file)) {
    throw new Error('usage: asmltr send <channel> <target> "<text>"\n' +
      '       asmltr send <channel> <target> --file <path> [--caption "<text>"] [--subject "<subj>"]\n' +
      '  e.g.  asmltr send discord 123 "shipping now"   ·   asmltr send email a@b.com "the body" --subject "Hello" --file ~/report.pdf');
  }
  const body = file
    ? { channel, target, kind: 'file', path: file, caption: caption != null ? caption : (text || undefined), subject }
    : { channel, target, kind: 'text', text, subject };
  // Route through the CORE (/v2/send) so a cross-channel post is ASSIMILATED into the destination
  // session's context (it learns it "said" this, instead of it looking foreign on the next read).
  // Fall back to the manager's /send if the core is unreachable — delivery still works, just no assimilation.
  let r = await fetch(CORE_BASE + '/v2/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then((x) => x.json()).catch(() => null);
  if (!r || (r.error && /unreachable|ECONNREFUSED|fetch failed/i.test(r.error))) {
    const headers = { 'Content-Type': 'application/json' };
    if (MANAGER_TOKEN) headers.Authorization = 'Bearer ' + MANAGER_TOKEN;
    r = await fetch(MANAGER_BASE + '/send', { method: 'POST', headers, body: JSON.stringify(body) }).then((x) => x.json()).catch((e) => ({ ok: false, error: e.message }));
  }
  console.log(r.ok ? A.grn(`✓ sent ${file ? 'file ' + file : 'text'} to ${channel}:${target}${r.via ? ' (' + r.via + ')' : ''}${r.assimilated ? ' · assimilated' : ''}`) : A.red('send failed: ' + (r.error || JSON.stringify(r))));
}
async function cmdMap() {
  // WHAT each currently-active agent is doing + WHERE — grouped by repo (collision radar).
  const r = await api('/api/map');
  const list = r.sessions || [];
  if (!list.length) return console.log(A.dim('no agent active in the last 30 min.'));
  const groups = {};
  for (const s of list) { (groups[s.repo] = groups[s.repo] || []).push(s); }
  for (const [repo, ss] of Object.entries(groups).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`${A.bold(repo)}  ${ss.length > 1 ? A.red(`⚠ ${ss.length} agents — possible collision`) : A.dim('1 agent')}`);
    for (const s of ss) {
      const what = s.what ? String(s.what).slice(0, 64) : A.dim('(' + String(s.session_id).slice(0, 28) + ')');
      const sub = (s.dirs || []).filter((d) => d.hits > 0).map((d) => d.dir.replace(repo, '.') + (d.hits > 1 ? `(${d.hits})` : '')).join(' ');
      const who = s.identity ? ` ${A.dim(s.identity)}` : '';
      console.log(`   ${paint(s.surface, pad(s.surface, 11))}${who} ${what}  ${A.dim('· ' + ageOf(s.last_activity_unix) + ' ago' + (sub ? ' · ' + sub : ''))}`);
    }
  }
}
async function cmdWho(rest) {
  const p = rest[0];
  if (!p) throw new Error('usage: asmltr who <path>   (which sessions recently touched a file/dir)');
  const r = await api('/api/who?path=' + encodeURIComponent(p));
  if (r.error) return console.log(A.red(r.error));
  if (!r.sessions || !r.sessions.length) return console.log(A.dim(`no session has touched "${p}" in the last 6h`));
  console.log(A.bold(`sessions that recently touched "${p}":`));
  for (const s of r.sessions) {
    console.log(`  ${paint(s.surface, pad(s.surface, 11))} ${A.dim(ageOf(s.last_ts) + ' ago')}  ${s.hits} hits  ${A.dim(String(s.session_id).slice(0, 52))}`);
    if (s.sample) console.log(`     ${A.dim(s.sample)}`);
  }
}
async function cmdAnnounce(rest) {
  // asmltr announce "<text>" [--to <target>] [--urgent] [--ttl <seconds>]
  // Parse flags out of the args so the remaining words are the announcement text.
  const opts = { target: '*', priority: 'normal', from: ACTOR, ttl: null };
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--urgent') opts.priority = 'urgent';
    else if (t === '--to') opts.target = rest[++i];
    else if (t === '--from') opts.from = rest[++i];
    else if (t === '--ttl') opts.ttl = Number(rest[++i]);
    else words.push(t);
  }
  const text = words.join(' ');
  if (!text) throw new Error('usage: asmltr announce "<text>" [--to <target>] [--urgent] [--ttl <seconds>]\n' +
    '  target: * (all) · a session id · surface:discord · identity:<name>');
  const body = { text, target: opts.target, priority: opts.priority, from: opts.from, ttl: opts.ttl };
  const r = await fetch(CORE_BASE + '/v2/announce', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then((x) => x.json()).catch((e) => ({ error: e.message }));
  console.log(r.id ? A.grn(`📢 announced #${r.id} → ${r.target}  (${new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 19)} UTC)`) : A.red('announce failed: ' + (r.error || '')));
}
// asmltr notify "<text>" [--title T] [--force] [--silent] [--file <path>]  — proactive read-aloud /
// delivery ladder (Part A). Any session/schedule calls this to REACH the user (android read-aloud → push
// → text). --file attaches a file (android → inline media; text fallback → sent as a channel attachment).
async function cmdNotify(rest) {
  const opts = { force: false }; const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--title') opts.title = rest[++i];
    else if (t === '--force') opts.force = true;             // ignore quiet hours
    else if (t === '--silent' || t === '--no-speak') opts.speak = false; // skip the spoken step (text only)
    else if (t === '--file') opts.file = rest[++i];          // attach a file alongside the notification
    else words.push(t);
  }
  const text = words.join(' ');
  if (!text && !opts.file) throw new Error('usage: asmltr notify "<text>" [--title <t>] [--force] [--silent] [--file <path>]');
  const r = await fetch(CORE_BASE + '/v2/notify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, ...opts }) })
    .then((x) => x.json()).catch((e) => ({ error: e.message }));
  if (r && r.delivered) console.log(A.grn(`✓ notified via ${r.via}`));
  else console.log(A.yel('· not delivered') + A.dim(r && r.steps ? '  (' + r.steps.map((s) => `${s.step}:${s.ok ? 'ok' : (s.skipped || s.error || 'fail')}`).join(' ') + ')' : (r && r.error ? '  ' + r.error : '')));
}
function _parseSince(s) {
  const m = /^(\d+)\s*([smhd])$/.exec(String(s || '').trim());
  if (!m) return 0;
  return Number(m[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]]);
}
async function cmdUploads(rest) {
  // asmltr uploads [search words] [--channel x] [--sender s] [--since 2h|1d] [--limit N]
  // asmltr uploads get <id>   → print just the stored path (for piping into Read/tools)
  const uploads = require('../shared/uploads');
  if (rest[0] === 'get') {
    const rec = uploads.get(rest[1]);
    if (!rec) throw new Error(`no upload with id "${rest[1]}"`);
    return console.log(rec.path);
  }
  const o = { limit: 25 }; const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--channel') o.channel = rest[++i];
    else if (t === '--sender') o.sender = rest[++i];
    else if (t === '--limit') o.limit = Number(rest[++i]) || 25;
    else if (t === '--since') o.sinceMs = Date.now() - _parseSince(rest[++i]);
    else words.push(t);
  }
  if (words.length) o.query = words.join(' ');
  const items = uploads.list(o);
  if (!items.length) return console.log(A.dim('no uploads found' + (o.query ? ` for "${o.query}"` : '')));
  console.log(A.bold(`uploads · newest first · ${items.length}${o.channel ? ' · ' + o.channel : ''}${o.query ? ` · "${o.query}"` : ''}:`));
  for (const r of items) {
    const when = new Date(r.ts).toISOString().replace('T', ' ').slice(0, 16);
    const cap = r.caption ? `  ${A.dim('“' + r.caption.slice(0, 50) + '”')}` : '';
    console.log(`  ${paint(r.channel, pad(r.channel, 9))} ${A.dim(when)}  ${r.filename}  ${A.dim(`(${r.mime}, ${uploads.humanSize(r.size)})`)}${cap}`);
    console.log(`     ${A.dim(`id ${r.id} · from ${r.sender || '?'} · ${r.path}`)}`);
  }
}
// Topic/project event streams (roadmap §A). `asmltr streams` [·show·recall·new·rm]. Sessions check the
// list before starting longer-running work and create a stream when a task deserves its own thread.
async function cmdStreams(rest) {
  const sub = rest[0];
  if (sub === 'new' || sub === 'create') {
    const name = rest[1]; if (!name) { console.error(A.red('usage: asmltr streams new <name> ["description"]')); return process.exit(1); }
    const s = await coreApi('/v2/streams', 'POST', { name, description: rest.slice(2).join(' ') });
    if (s.error) { console.error(A.red('✗ ' + s.error)); return process.exit(1); }
    return void console.log(A.grn('✓ created stream ') + A.bold(s.slug) + A.dim('  ' + s.id));
  }
  if (sub === 'show' || sub === 'events') {
    const s = await coreApi('/v2/streams/' + encodeURIComponent(rest[1] || ''));
    if (s.error) { console.error(A.red('✗ ' + s.error)); return process.exit(1); }
    console.log(A.bold(s.name) + A.dim('  (' + s.slug + ')') + (s.description ? '\n' + A.dim(s.description) : ''));
    for (const e of (s.events || [])) console.log(A.dim(new Date(e.ts).toLocaleString() + ' [' + (e.kind || '') + '] ' + (e.source || '')) + '  ' + (e.text || ''));
    return;
  }
  if (sub === 'recall' || sub === 'search') {
    const r = await coreApi('/v2/streams/' + encodeURIComponent(rest[1] || '') + '/recall?q=' + encodeURIComponent(rest.slice(2).join(' ')));
    if (r.error) { console.error(A.red('✗ ' + r.error)); return process.exit(1); }
    if (!r.results || !r.results.length) return void console.log(A.dim('(no matches)'));
    for (const e of r.results) console.log(A.dim('[' + (e.kind || '') + '] ' + (e.source || '')) + '  ' + (e.text || ''));
    return;
  }
  if (sub === 'rm' || sub === 'delete') { await coreApi('/v2/streams/' + encodeURIComponent(rest[1] || ''), 'DELETE'); return void console.log(A.grn('✓ removed ' + rest[1])); }
  const { streams: list } = await coreApi('/v2/streams');
  if (!list || !list.length) return void console.log(A.dim('No streams yet. Create one: ') + 'asmltr streams new <name> ["description"]');
  for (const s of list) {
    const last = s.last_ts ? new Date(s.last_ts).toLocaleString() : '—';
    const active = (s.active_sessions || []).length;
    console.log(A.bold(s.slug.padEnd(22)) + A.dim(String(s.event_count).padStart(5) + ' events · last ' + last + (active ? '  · ' + active + ' active' : '')));
    if (s.description) console.log('  ' + A.dim(s.description));
  }
}

async function cmdSteer(rest) {
  // asmltr steer <conversation_key> "<guidance>" [--from <label>] [--interrupt]
  // COERCIVE: pushes guidance into another session's LIVE turn. Off unless ASMLTR_MESH_STEER=on.
  let from = 'cli', interrupt = false; const words = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (t === '--from') from = rest[++i];
    else if (t === '--interrupt' || t === '--now') interrupt = true;
    else words.push(t);
  }
  const key = words[0], text = words.slice(1).join(' ');
  if (!key || !text) {
    throw new Error('usage: asmltr steer <session-key> "<guidance>" [--from <label>] [--interrupt]\n' +
      '  STEER pushes guidance into another session\'s LIVE turn — it acts on it now (coercive).\n' +
      '  --interrupt abandons its current turn; without it, guidance applies after the current turn.\n' +
      '  For a NON-coercive note the peer sees next turn and decides on itself, use `asmltr announce`.\n' +
      '  (Requires the operator to have enabled mesh steer: ASMLTR_MESH_STEER=on.)');
  }
  const r = await fetch(CORE_BASE + '/v2/inject', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_key: key, text, by: 'mesh:' + from, interrupt }),
  }).then((x) => x.json()).catch((e) => ({ error: e.message }));
  if (r.error) return console.log(A.red('steer failed: ' + r.error));
  console.log(A.grn(`↪ steered ${key}${interrupt ? ' (interrupted its turn)' : ''}`));
  if (r.reply) console.log(A.dim('  its reply: ') + String(r.reply).replace(/\s+/g, ' ').slice(0, 200));
}
async function cmdMail(rest) {
  // asmltr mail [list] [-n N] [--unseen] | read <uid> [--seen] | search "<query>" [-n N]
  const sub = rest[0] === 'read' || rest[0] === 'search' || rest[0] === 'list' ? rest[0] : 'list';
  const args = ['read', 'search', 'list'].includes(rest[0]) ? rest.slice(1) : rest;
  let n = 20, unseen = false, markSeen = false; const words = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '-n' || t === '--limit') n = Number(args[++i]) || 20;
    else if (t === '--unseen') unseen = true;
    else if (t === '--seen') markSeen = true;
    else words.push(t);
  }
  const post = (body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (MANAGER_TOKEN) headers.Authorization = 'Bearer ' + MANAGER_TOKEN;
    return fetch(MANAGER_BASE + '/read', { method: 'POST', headers, body: JSON.stringify({ channel: 'email', ...body }) })
      .then((x) => x.json()).catch((e) => ({ ok: false, error: e.message }));
  };

  if (sub === 'read') {
    if (!words[0]) throw new Error('usage: asmltr mail read <uid> [--seen]');
    const r = await post({ op: 'read', uid: Number(words[0]), markSeen });
    if (!r.ok) return console.log(A.red(r.error || 'read failed'));
    const m = r.message;
    console.log(A.bold(`#${m.uid}  ${m.subject}`));
    console.log(A.dim(`from ${m.from}${m.date ? '  ·  ' + new Date(m.date).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : ''}`));
    console.log('\n' + (m.text || A.dim('(no text body)')) + '\n');
    if (m.attachments && m.attachments.length) console.log(A.dim('📎 attachments (saved to uploads):\n   ' + m.attachments.map((a) => `${a.name} → ${a.path}`).join('\n   ')));
    return;
  }

  const isSearch = sub === 'search';
  const query = words.join(' ');
  if (isSearch && !query) throw new Error('usage: asmltr mail search "<query>"');
  const r = await post(isSearch ? { op: 'search', query, limit: n } : { op: 'list', limit: n, unseen });
  if (!r.ok) return console.log(A.red(r.error || 'read failed'));
  const msgs = r.messages || [];
  if (!msgs.length) return console.log(A.dim(isSearch ? `no mail matches "${query}"` : (unseen ? 'no unseen mail' : 'inbox empty')));
  console.log(A.bold(`${isSearch ? 'search: "' + query + '"' : 'inbox'} · ${msgs.length}${unseen ? ' unseen' : ''} (newest first):`));
  for (const m of msgs) {
    const dot = m.seen ? '  ' : A.grn('● ');
    const when = m.date ? new Date(m.date).toISOString().slice(5, 16).replace('T', ' ') : '     ';
    console.log(`  ${dot}${A.bold('#' + m.uid)}\t${A.dim(when)}  ${pad(m.from, 26)} ${m.subject}`);
  }
  console.log(A.dim('\n  read: asmltr mail read <uid>   ·   search: asmltr mail search "<q>"'));
}
async function cmdDrafts(rest) {
  // asmltr drafts [list] | show <id> | send <id> | discard <id>
  const sub = rest[0];
  const coreJson = (p, method = 'GET') => fetch(CORE_BASE + p, { method, headers: { 'Content-Type': 'application/json' } }).then((x) => x.json()).catch((e) => ({ error: e.message }));
  if (sub === 'show') {
    const d = await coreJson('/v2/drafts/' + rest[1]);
    if (d.error) return console.log(A.red(d.error));
    console.log(A.bold(`draft #${d.id}`) + `  ${paint(d.channel, d.channel)} → ${d.recipient || '?'}${d.subject ? '  ' + A.dim(d.subject) : ''}  ${A.dim(d.status)}`);
    if (d.reason) console.log(A.dim('held: ' + d.reason));
    console.log('\n' + d.body + '\n');
    if (d.attachments && d.attachments.length) console.log(A.dim('attachments: ' + d.attachments.join(', ')));
    return;
  }
  if (sub === 'send' || sub === 'approve') {
    const r = await coreJson('/v2/drafts/' + rest[1] + '/approve', 'POST');
    return console.log(r.ok ? A.grn(`✓ sent draft #${r.sent}`) : A.red('send failed: ' + (r.error || '')));
  }
  if (sub === 'discard') {
    const r = await coreJson('/v2/drafts/' + rest[1] + '/discard', 'POST');
    return console.log(r.ok ? A.grn(`🗑  discarded draft #${r.discarded}`) : A.red('discard failed: ' + (r.error || '')));
  }
  const r = await coreJson('/v2/drafts?status=pending');
  const items = r.drafts || [];
  if (!items.length) return console.log(A.dim('no drafts awaiting approval'));
  console.log(A.bold(`drafts awaiting approval · ${items.length}:`));
  for (const d of items) {
    const when = new Date(d.created_at).toISOString().replace('T', ' ').slice(0, 16);
    console.log(`  ${A.bold('#' + d.id)} ${paint(d.channel, pad(d.channel, 9))} ${A.dim(when)} → ${d.recipient || '?'}${d.subject ? '  ' + d.subject : ''}`);
    console.log(`     ${A.dim(String(d.body).replace(/\s+/g, ' ').slice(0, 100))}`);
  }
  console.log(A.dim('\n  approve: asmltr drafts send <id>   ·   drop: asmltr drafts discard <id>   ·   full: drafts show <id>'));
}
async function cmdAnnouncements() {
  const r = await fetch(CORE_BASE + '/v2/announcements').then((x) => x.json()).catch((e) => ({ announcements: [], error: e.message }));
  const list = r.announcements || [];
  if (!list.length) return console.log(A.dim('no live announcements'));
  for (const a of list) {
    const ts = new Date(a.created_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const exp = a.expires_at ? A.dim(` (expires ${new Date(a.expires_at).toISOString().replace('T', ' ').slice(11, 16)})`) : '';
    console.log(`${A.dim('#' + a.id)} ${A.dim(ts)}  ${a.priority === 'urgent' ? A.red('[URGENT]') : ''} → ${a.target}${exp}\n   ${a.text}`);
  }
}
async function cmdKill(id, f) {
  if (!id) throw new Error('usage: asmltr kill <session_id> [--hard]');
  const r = await controlApi('/api/control/kill', 'POST', { session_id: id, hard: !!f.hard });
  console.log(r.ok ? A.grn(`killed ${id} (pid ${r.pid}, ${r.comm})`) : A.red('kill failed: ' + r.error));
}
async function cmdStop(id) {
  if (!id) throw new Error('usage: asmltr stop <session_id>');
  const r = await controlApi('/api/control/stop', 'POST', { session_id: id });
  console.log(r.ok ? A.grn(`SIGINT sent to ${id} (pid ${r.pid})`) : A.red('stop failed: ' + r.error));
}
async function cmdDiff(id) {
  if (!id) throw new Error('usage: asmltr diff <session_id>');
  const r = await fetch(BASE + '/api/control/diff?session_id=' + encodeURIComponent(id), { headers: controlHeaders }).then((x) => x.json());
  if (!r.ok) return console.log(A.red('diff: ' + r.error));
  console.log(A.dim(`# ${r.worktree}`)); console.log(r.diff || A.dim('(no changes)'));
}

function cmdHelp() {
  console.log(`${A.bold('asmltr')} — asmltr insights terminal client

  asmltr                 live TUI dashboard
  asmltr ls              list active sessions
  asmltr map             active sessions grouped by working dir (collision radar)
  asmltr who <path>      which sessions recently touched a file/dir
  asmltr brief           compact summary
  asmltr events [..]     recent events  (--surface --identity --session --limit)
  asmltr tail            live global event stream
  asmltr watch <key>     live stream for one session
  asmltr context <id>    condensed, readable transcript + status of a session by id
       [-n <events>] [--full]         (hand this to another session to pull its context)
  asmltr system          current system metrics
  ${A.bold('cross-channel:')}
  asmltr notify "<text>"               REACH the owner out-of-band (read-aloud → push → text ladder;
       [--title T] [--force] [--silent]  honors quiet hours). Use this for scheduled briefs & alerts.
  asmltr send <ch> <target> "<text>"   deliver a message OUT through any connector
       ... --file <path> [--caption T]  attach a FILE (image/PDF/any) on channels that support it
       ... --subject "<subj>"           set the subject (email)
  asmltr places [list]                 the servers/channels/chats asmltr knows (-q X, --surface S)
       places resolve "<name|role>"    one place, by id, alias, role or loose name
       places set <surface> <id> <label> [--role] [--note "…"]
       places refresh · places import   fill it from live connectors / channel-aliases.json
  asmltr announce "<text>" [--to T]    post a cross-session announcement (--urgent, --ttl <sec>);
                                       delivered into other sessions' context on their next turn
  asmltr steer <key> "<guidance>"      push guidance into another session's LIVE turn (COERCIVE;
       [--from L] [--interrupt]         needs ASMLTR_MESH_STEER=on). Advisory alternative: announce
  asmltr announcements                 list live announcements (with timestamps)
  asmltr uploads [search]              files users sent on ANY channel (--channel --since 2h|1d --sender --limit)
       uploads get <id>                print the stored path of one upload
  asmltr drafts                        replies held for your approval (any connector)
       drafts show <id> · send <id> · discard <id>
  asmltr mail [list]                   browse the mailbox (-n N, --unseen)
       mail read <uid> [--seen] · mail search "<q>"
  ${A.bold('control / takeover:')}
  asmltr attach <key>    claim a channel session + resume it in tmux (attach/detach)
  asmltr release <key>   end a takeover; channel resumes
  asmltr kill <id>       SIGTERM an ephemeral session's pid (--hard = SIGKILL after grace)
  asmltr stop <id>       SIGINT an ephemeral session
  asmltr diff <id>       git diff of a session's worktree
  ${A.bold('sessions:')}
  asmltr claude [args]   launch a monitored, identity-anchored claude session (screen; takeover-able)
  asmltr provision-alias create a \`<agent-name>\` → \`asmltr claude\` command (from ASSISTANT_NAME;
       [name] [--force]  conflict-checked — won't shadow an existing command). \`unalias\` to remove
  ${A.bold('version & updates:')}
  asmltr version         installed + per-service versions; whether an update is available
  asmltr update          pull + install the latest & restart (deterministic; verifies, auto-rolls-back)
       [--dry-run] [--channel stable|edge] [--force] [--agent]
  asmltr help

  collector: ${BASE}   core: ${CORE_BASE}   ${TOKEN ? '(token set)' : A.dim('(no token — dev mode)')}`);
}

// --- version + update --------------------------------------------------------
async function cmdVersion() {
  const v = require('../shared/version');
  const info = v.info();
  console.log(A.bold('asmltr ') + A.grn('v' + info.version) + '  ' + A.dim(info.sha + (info.tag ? ' · ' + info.tag : '') + ' · ' + info.channel + ' channel'));
  for (const [name, base] of [['core', CORE_BASE], ['collector', BASE], ['manager', MANAGER_BASE]]) {
    try { const r = await fetch(base + '/version').then((x) => x.json()); console.log('  ' + pad(name, 10) + 'v' + (r.version || '?') + '  ' + A.dim('sha ' + (r.sha || '?'))); }
    catch (_) { console.log('  ' + pad(name, 10) + A.dim('offline')); }
  }
  try {
    const u = await fetch(CORE_BASE + '/v2/update/status').then((x) => x.json());
    if (u && u.available) console.log(A.yel(`\n  update available: ${u.behind} commit(s) behind on ${u.channel} (${u.target}) — run: asmltr update`));
    else if (u && u.ok) console.log(A.dim(`\n  up to date on the ${u.channel} channel`));
  } catch (_) {}
}

async function cmdUpdate(rest, f) {
  const path = require('path');
  const has = (x) => rest.includes('--' + x);
  if (has('agent')) { // LLM escape-hatch updater (detached via core)
    const r = await fetch(CORE_BASE + '/v2/update/run?mode=agent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'cli' }) }).then((x) => x.json()).catch((e) => ({ error: e.message }));
    return console.log(r && r.ok ? A.grn(`agent update session started (pid ${r.pid}) — watch it in the dashboard`) : A.red('failed: ' + (r && r.error)));
  }
  const args = [path.join(__dirname, '..', 'scripts', 'update.js')];
  if (has('dry-run') || has('n')) args.push('--dry-run');
  if (has('force')) args.push('--force');
  const channel = f.channel || (has('stable') ? 'stable' : has('edge') ? 'edge' : null);
  if (channel) args.push('--channel', channel);
  args.push('--by', 'cli');
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
  process.exit(r.status || 0);
}

// asmltr silo <verb> — browse/search/read/write a data silo (default: the Self silo).
async function cmdSilo(rest, f) {
  const fs = require('fs');
  const silo = require('../shared/silo');
  const identity = require('../shared/identity');
  const verb = rest[0] || 'overview';
  const pos = rest.slice(1).filter((a) => !a.startsWith('--')); // positional args (flags stripped)
  const has = (name) => rest.includes('--' + name);            // boolean-flag presence

  if (verb === 'list' || verb === 'ls-silos') {
    const all = silo.list();
    if (!all.length) return console.log(A.dim('(no silos)'));
    for (const m of all) console.log(`${A.bold(m.id.padEnd(16))} ${A.dim('[' + m.type + ']')} ${m.name}`);
    return;
  }
  if (verb === 'new' || verb === 'create') {
    const id = pos[0]; if (!id) throw new Error('usage: asmltr silo new <id> [--name "..."] [--template <type>]');
    const s = silo.create({ id, name: f.name || id, type: f.template || f.type || 'generic' });
    return console.log('created silo ' + A.bold(id) + ' at ' + s.dir);
  }

  const s = f.silo ? silo.open(f.silo) : silo.ensureSelf(identity.name());
  switch (verb) {
    case 'overview': return console.log(JSON.stringify(await s.overview(), null, 2));
    case 'ls': {
      const es = await s.ls(pos[0] || '');
      if (!es.length) return console.log(A.dim('(empty)'));
      for (const e of es) console.log(`${e.type === 'dir' ? A.cyn('d') : ' '} ${e.path}`);
      return;
    }
    case 'tree': {
      const es = await s.tree(pos[0] || '', f.depth ? +f.depth : Infinity);
      for (const e of es) console.log(`${'  '.repeat(Math.max(0, e.path.split('/').length - 1))}${e.type === 'dir' ? A.cyn(e.path.split('/').pop() + '/') : e.path.split('/').pop()}`);
      return;
    }
    case 'find': {
      const r = await s.find(pos[0] || '', { in: f.in, type: f.type, since: f.since, content: has('content') });
      if (!r.length) return console.log(A.dim('(no matches)'));
      for (const x of r) console.log(`${A.dim((x.match || 'name').padEnd(12))} ${x.path}`);
      return;
    }
    case 'stat': return console.log(JSON.stringify(await s.stat(pos[0]), null, 2));
    case 'get': process.stdout.write(await s.get(pos[0])); return;
    case 'put': {
      const src = pos[1];
      const data = src ? fs.readFileSync(src) : fs.readFileSync(0); // 2nd arg = file, else stdin
      const r = await s.put(pos[0], data);
      return console.log('put ' + r.path + ' (' + r.size + ' bytes)');
    }
    case 'mkdir': await s.mkdir(pos[0]); return console.log('mkdir ' + pos[0]);
    case 'rm': await s.rm(pos[0]); return console.log('rm ' + pos[0]);
    case 'mv': await s.mv(pos[0], pos[1]); return console.log('mv ' + pos[0] + ' -> ' + pos[1]);
    default:
      console.log('asmltr silo <overview|ls|tree|find|get|put|stat|mkdir|rm|mv|new|list> [path] [args]');
      console.log(A.dim('  --silo <id>   operate on a named silo (default: the Self silo)'));
      console.log(A.dim('  find: --content (full-text) --type <ext> --since <date> --in <subpath>'));
  }
}

// asmltr backup <create|list|verify|restore> — encrypted, restorable snapshots (scripts/backup.js).
async function cmdBackup(rest, f) {
  const backup = require('../scripts/backup');
  const verb = rest[0] || 'list';
  const pos = rest.slice(1).filter((a) => !a.startsWith('--'));
  const log = (m) => console.log(A.dim(m));
  const opts = { passphrase: f.passphrase, label: f.label, out: f.out, log };
  switch (verb) {
    case 'create': { const r = await backup.createBackup(opts); console.log(`${A.grn('✓')} ${r.file} ${A.dim('(' + (r.bytes / 1048576).toFixed(2) + ' MB)')}`); return; }
    case 'list': {
      const all = backup.listBackups();
      if (!all.length) return console.log(A.dim('(no backups)'));
      for (const b of all) console.log(`${A.bold(b.name)}  ${A.dim((b.bytes / 1048576).toFixed(2) + ' MB')}`);
      return;
    }
    case 'verify': {
      const r = await backup.verifyBackup(pos[0], opts);
      if (r.ok) console.log(`${A.grn('✓')} ${r.manifest.version}/${r.manifest.label} @ ${new Date(r.manifest.created_at).toISOString()} ${A.dim('(' + r.checked + ' artifacts verified)')}`);
      else console.log(`${A.red('✗ integrity FAILED')} — ${r.mismatches.map((m) => m.file).join(', ')}`);
      return;
    }
    case 'restore': { await backup.restoreBackup(pos[0], { ...opts, dryRun: f['dry-run'] || f.n, activate: f.activate, force: f.force }); return; }
    default: console.log('asmltr backup <create|list|verify|restore> [file] [--label x] [--passphrase x] [--dry-run] [--activate] [--force] [--out path]');
  }
}

// asmltr mesh <status|provision|enroll|resource|host-client> — the Pangolin networking plane (mesh/).
async function cmdMesh(rest, f) {
  try { require('../shared/loadenv'); } catch (_) {}
  const mesh = require('../mesh');
  const di = require('../mesh/deviceinstall');
  const verb = rest[0] || 'status';
  const pos = rest.slice(1).filter((a) => !a.startsWith('-'));
  const log = (m) => console.log(A.dim(m));
  const dot = (on) => (on ? A.grn('●') : A.dim('○'));
  switch (verb) {
    case 'status': {
      const s = await mesh.status();
      if (!s.enabled) return console.log(A.yel('mesh not configured — set ASMLTR_MESH_DASHBOARD_URL'));
      console.log(A.bold('mesh ') + A.dim(s.dashboardUrl) + A.dim(`  org=${s.org} subnet=${s.subnet}`));
      console.log(A.bold('  sites:     ') + (s.sites.map((x) => x.name + dot(x.online)).join('  ') || A.dim('(none)')));
      console.log(A.bold('  clients:   ') + (s.clients.map((x) => x.name + dot(x.online)).join('  ') || A.dim('(none)')));
      console.log(A.bold('  resources: ') + (s.resources.map((r) => `${r.name}${A.dim(' ' + r.alias + '→' + r.dest + ':' + (r.tcp || ''))}`).join('  ') || A.dim('(none)')));
      const key = require('../mesh/sshkey').detect();
      console.log(A.bold('  ssh key:   ') + (key.exists ? A.dim(key.fingerprint || key.path) : A.yel('none — `asmltr mesh sshkey create`')));
      return;
    }
    case 'provision': {
      const r = await mesh.provision({ log });
      console.log(r.skipped ? A.yel('· mesh not configured — skipped') : A.grn('✓ provisioned') + A.dim(` (admin=${r.adminChanged} org=${r.orgChanged} oidc=${r.oidcChanged})`));
      if (r.oidcChanged) console.log(A.yel('  ⚠ restart asmltr-core so the new OIDC client loads before first SSO login'));
      return;
    }
    case 'host-client': {
      const r = await mesh.ensureHostClient(pos[0] || 'host', { log });
      console.log(A.grn(`✓ host client '${r.name}'`) + A.dim(` (id ${r.clientId}${r.created ? ', created' : ''})`));
      return;
    }
    case 'enroll': {
      const device = pos[0];
      if (!device) return console.log('usage: asmltr mesh enroll <device> [--os windows|linux]');
      const site = await mesh.enrollSite(device, { log });
      const osk = (f.os || 'linux').toLowerCase();
      const cfg = mesh.meshConfig();
      const plan = di.installPlan({ role: 'site', os: osk, org: cfg.org, id: site.newtId || '<newt-id — see vault>', secret: site.newtSecret || '<newt-secret — see vault>', endpoint: cfg.dashboardUrl });
      console.log(A.grn(`✓ site '${site.name}' enrolled`) + A.dim(` (id ${site.siteId}${site.created ? ', created' : ', existing'})`));
      console.log(A.bold(`\nRun on the ${osk} device${osk === 'windows' ? ' (elevated — runs as SYSTEM):' : ':'}`));
      console.log(osk === 'windows' ? plan.powershell : (plan.service + '\n\n' + A.dim('# ' + plan.enable)));
      return;
    }
    case 'resource': {
      const [device, name] = pos;
      if (!device || !name || (!f.tcp && !f.udp)) return console.log('usage: asmltr mesh resource <device> <name> --tcp <ports>|--udp <ports> [--to <dest>] [--client <name>]');
      const clients = f.client ? (Array.isArray(f.client) ? f.client : [f.client]) : [];
      const r = await mesh.addResource(device, { name, tcp: f.tcp, udp: f.udp, destination: f.to || '127.0.0.1', clients, log });
      console.log(A.grn(`✓ resource '${name}'`) + A.dim(` alias ${r.alias} (${r.aliasAddress}) → ${r.destination}`));
      return;
    }
    case 'sshkey': {
      const sshkey = require('../mesh/sshkey');
      const sub = pos[0] || 'status';
      if (sub === 'create') {
        const r = sshkey.ensure({ create: true });
        if (r.created) { console.log(A.grn('✓ created mesh SSH identity') + A.dim(` ${r.path}`)); }
        else console.log(A.yel('· identity already present') + A.dim(` ${r.path}`));
        console.log(A.dim('  ' + (r.fingerprint || '')) + '\n  ' + r.publicKey);
        return;
      }
      const d = sshkey.detect();
      if (!d.exists) {
        console.log(A.yel('✗ no mesh SSH identity found') + A.dim(` (looked for ${d.suggestedPath} …)`));
        console.log(A.dim('  Portal provisioning installs this key on targets so asmltr can SSH in.'));
        console.log('  run ' + A.bold('asmltr mesh sshkey create') + ' to generate one.');
        return;
      }
      console.log(A.grn('✓ mesh SSH identity') + A.dim(` ${d.path}`));
      console.log(A.dim('  ' + (d.fingerprint || '')));
      console.log('  ' + d.publicKey);
      return;
    }
    default:
      console.log('asmltr mesh <status|provision|enroll <device> [--os ...]|resource <device> <name> --tcp N [--to dest] [--client c]|sshkey [status|create]|host-client [name]>');
  }
}

// asmltr vault <status|unseal|seal|init> — TRUST vault bootstrap + passphrase-unseal (shared/vault.js).
// --- asmltr device: the machines asmltr drives (docs/DEVICE-REGISTRY.md) -------------------------
async function cmdDevice(argv, f) {
  // The shared flags() helper leaves flags in the positional list and always consumes the next
  // token as a value, which mangles quoted names and makes a trailing boolean flag read as
  // undefined. Parse locally rather than changing a helper every other command already depends on.
  const BOOL = new Set(['forbid', 'open', 'no-victory']);
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { if (!BOOL.has(argv[i].slice(2))) i++; continue; }
    rest.push(argv[i]);
  }
  const bool = (n) => argv.includes('--' + n);
  const verb = rest[0] || 'ls';
  const fmtWhen = (t) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 16) : A.dim('never'));

  if (verb === 'ls' || verb === 'list') {
    const { devices } = await coreApi('/v2/devices');
    if (!devices.length) return console.log(A.dim('no devices registered — add one with `asmltr device add "<name>"`'));
    for (const d of devices) {
      const online = d.last_seen_at && Date.now() - d.last_seen_at < 120000;
      const wires = d.transports.map((t) => (t.enabled ? (t.enrolled ? A.grn(t.transport) : A.yel(t.transport + '?')) : A.red(t.transport))).join(' ') || A.dim('no transports');
      console.log(`${online ? A.grn('●') : A.dim('○')} ${d.name}  ${A.dim(d.id)}`);
      console.log(`   ${d.kind}${d.platform ? '/' + d.platform : ''} · ${wires} · seen ${fmtWhen(d.last_seen_at)}${d.owner_principal_id ? A.dim(' · owner ' + d.owner_principal_id) : ''}`);
    }
    console.log(A.dim('\n  ● online   green=enrolled  yellow=awaiting enrollment  red=revoked'));
    return;
  }
  if (verb === 'add') {
    const name = rest.slice(1).join(' ').trim();
    if (!name) return console.log(A.red('usage: asmltr device add "<name>" [--kind workstation] [--platform windows] [--owner <principal_id>]'));
    const d = await coreApi('/v2/devices', 'POST', { name, kind: f.kind || 'workstation', platform: f.platform || null, owner_principal_id: f.owner || null });
    console.log(A.grn(`✓ ${d.name}  ${A.dim(d.id)}`));
    if (f.owner) console.log(A.dim(`  owner ${f.owner} granted view/control/shell/file/wake (revocable like any grant)`));
    console.log(A.dim('  next: asmltr device enroll ' + d.id));
    return;
  }
  if (verb === 'enroll') {
    const id = rest[1];
    if (!id) return console.log(A.red('usage: asmltr device enroll <device_id> [--transport rd]'));
    const c = await coreApi(`/v2/devices/${encodeURIComponent(id)}/enroll`, 'POST', { transport: f.transport || 'rd' });
    console.log(`enrollment code for ${A.cyn(id)} (${c.transport}), valid until ${fmtWhen(c.expires_at)}:\n`);
    console.log('  ' + A.grn(c.code) + '\n');
    console.log(A.dim('  single-use. On the machine, run the host agent once with:'));
    console.log(A.dim(`    host-remote-desktop.exe -broker <broker-url> -enroll ${c.code}`));
    return;
  }
  // asmltr device rd-install <device_id> --ssh <user@host> --console-user <DOMAIN\\user>
  //
  // The remote-desktop counterpart to `provision`: `provision` puts a host on the MESH,
  // this puts the screen-capture agent on a Windows host and enrolls its `rd` transport.
  // They are separate because remote desktop deliberately does NOT ride the mesh — media
  // hole-punches peer-to-peer (docs/REMOTE-DESKTOP.md), so a host can have one without
  // the other.
  //
  // Everything it does, and WHY each step is shaped the way it is, lives in
  // agents/host-remote-desktop/scripts/provision-windows.sh. That file is the authority;
  // this verb only resolves defaults and shells out, so the recipe has one home. Doing it
  // by hand is what produced four separate false starts (an expired code, a device id
  // parsed as the code, a BOM'd config Go refused, and a Session-0 capture failure).
  // asmltr device transport <device_id> <transport> [--address host:port] [--param k=v ...]
  //
  // Records HOW a device is reached. Deliberately never accepts a secret: the registry stores a
  // vault key name and a hash, never a credential value (core/src/devices/store.js).
  if (verb === 'transport') {
    const [, id, transport] = rest;
    if (!id || !transport) {
      console.log(A.red('usage: asmltr device transport <device_id> <transport> [--address <host:port>] [--param k=v]'));
      return;
    }
    const params = {};
    for (const kv of [].concat(f.param || [])) {
      const i = String(kv).indexOf('=');
      if (i > 0) params[String(kv).slice(0, i)] = String(kv).slice(i + 1);
    }
    const body = { transport };
    if (f.address) body.address = f.address;
    if (Object.keys(params).length) body.params = params;
    const t = await coreApi(`/v2/devices/${encodeURIComponent(id)}/transports`, 'POST', body);
    console.log(A.grn(`\u2713 ${id} ${t.transport}`) + A.dim(` -> ${t.address || '(no address)'}`));
    return;
  }

  if (verb === 'rd-install') {
    const id = rest[1];
    if (!id || !f.ssh || !f['console-user']) {
      console.log(A.red('usage: asmltr device rd-install <device_id> --ssh <user@host> --console-user <DOMAIN\\user> [--broker <url>]'));
      console.log(A.dim('       [--capture gdigrab|ddagrab] [--fps 30] [--bitrate 8M] [--audio-device "<dshow name>"]'));
      console.log(A.dim('  --console-user is the account LOGGED IN AT THE SCREEN, which is usually NOT the'));
      console.log(A.dim('  --ssh account: capture only works in the interactive console session.'));
      return;
    }
    const broker = f.broker || process.env.ASMLTR_RD_BROKER || '';
    if (!broker) return console.log(A.red('no broker URL — pass --broker or set ASMLTR_RD_BROKER'));
    // Local requires: cmdDevice does not inherit the path/fs bindings that other
    // command functions declare for themselves.
    const path = require('path');
    const fs = require('fs');
    const script = path.join(__dirname, '..', 'agents', 'host-remote-desktop', 'scripts', 'provision-windows.sh');
    if (!fs.existsSync(script)) return console.log(A.red('provisioner missing: ' + script));
    const args = ['--device', id, '--ssh', f.ssh, '--console-user', f['console-user'], '--broker', broker];
    for (const k of ['capture', 'fps', 'bitrate', 'audio-device', 'app-dir', 'task']) {
      if (f[k]) args.push('--' + k, String(f[k]));
    }
    if (bool('no-build')) args.push('--no-build');
    const r = spawnSync(script, args, { stdio: 'inherit', timeout: 1800000 });
    if (r.status !== 0) {
      console.log(A.red('\u2717 rd-install failed — the device row and token survive, so it is re-runnable'));
      return;
    }
    console.log(A.dim('\n  grants are separate: asmltr device grant <principal_id> ' + id + ' view'));
    console.log(A.dim('                       asmltr device grant <principal_id> ' + id + ' control'));
    return;
  }

  // asmltr device provision <name> --ssh <user@host> — the SSH counterpart to the Portal
  // dongle's USB-HID bridge. Identical orchestration (POST /v2/portal/enroll: Fleet row +
  // ssh/rd transports at <slug>-*.mesh + mesh site/resource + one-time token); the only
  // difference is that the bootstrap one-liner is delivered over an SSH session we already have,
  // instead of being typed into the target by a dongle.
  //
  // WHY IT EXISTS: until 2026-11-16 the full orchestration was reachable ONLY via that REST
  // endpoint, which is shaped around the dongle. Provisioning a host you can already SSH into
  // therefore meant hand-assembling what portal/enroll.js does in one call — which is exactly
  // what had to be done for `johto`, by hand, against the Pangolin SQLite DB. This closes it.
  if (verb === 'provision') {
    const name = rest[1];
    const target = f.ssh;
    if (!name || !target) {
      return console.log(A.red('usage: asmltr device provision <name> --ssh <user@host> [--os linux|macos|windows] [--kind server] [--no-victory]'));
    }
    const osk = (f.os || 'linux').toLowerCase();
    console.log(A.dim(`\u00b7 enrolling '${name}' (${osk}) \u2026`));
    const r = await coreApi('/v2/portal/enroll', 'POST', { os: osk, deviceName: name });
    const wires = ((r.device && r.device.transports) || []).map((t) => `${t.transport}@${t.address || '-'}`).join(' ');
    console.log(A.grn(`\u2713 device '${r.device.id}'`) + A.dim(` registered \u2014 ${wires || 'no transports'}`));
    if (r.mesh) {
      const st = r.mesh.status || 'unknown';
      const bits = [st, r.mesh.site ? `site=${r.mesh.site.name}` : null, r.mesh.resources ? `resources=${r.mesh.resources.length}` : null].filter(Boolean).join(' ');
      console.log((st === 'ok' ? A.grn('\u2713 mesh ') : A.yel('\u00b7 mesh ')) + A.dim(bits));
      if (st === 'not-configured') console.log(A.yel('  mesh not provisioned \u2014 device + token kept; run `asmltr mesh provision`, then re-run'));
    }
    // A headless host is a 'server', not the 'workstation' the portal path assumes.
    if (f.kind) {
      await coreApi(`/v2/devices/${encodeURIComponent(r.device.id)}`, 'PATCH', { kind: f.kind });
      console.log(A.dim(`  kind set to ${f.kind}`));
    }
    console.log(A.dim(`\u00b7 running bootstrap on ${target} \u2026`));
    const sh = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', target, r.bootstrapCommand], { encoding: 'utf8', timeout: 600000 });
    if (sh.status !== 0) {
      // Deliberately non-destructive: the device row, transports and token all survive a
      // host-side failure, so this is safely re-runnable.
      console.log(A.red(`\u2717 bootstrap failed on ${target} (exit ${sh.status})`));
      console.log(A.dim(((sh.stderr || sh.stdout || '').trim().split('\n').slice(-6).join('\n')) || '(no output)'));
      console.log(A.dim('  device, transports and token are intact \u2014 fix the host and re-run, or run this on it by hand:'));
      console.log('  ' + r.bootstrapCommand);
      return;
    }
    console.log(A.grn('\u2713 mesh client installed on the host'));

    // VERIFY, do not trust the exit code. On 2026-11-18 the bootstrap reported success while
    // installing nothing: the dashboard's nginx was 401-ing the script path, curl -f wrote an
    // empty file, and `sh` on empty input exited 0. A green tick for a total no-op. The host is
    // the only authority on whether the mesh client is actually there, so ask it.
    const vg = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', target,
      'systemctl is-active "newt-*-mesh" 2>/dev/null | grep -qx active || ' +
      'systemctl list-units --all --no-legend 2>/dev/null | grep -qE "newt-.*-mesh.*active" || ' +
      'test -x /opt/newt/bin/newt'], { encoding: 'utf8', timeout: 60000 });
    if (vg.status !== 0) {
      console.log(A.red('\u2717 verification FAILED \u2014 no mesh client found on the host after bootstrap'));
      console.log(A.dim('  the bootstrap reported success but installed nothing. Run this on the host to see why:'));
      console.log('  ' + r.bootstrapCommand);
    } else {
      console.log(A.dim('  verified: mesh client present on the host'));

      // Resources are granted to the host client named by ASMLTR_MESH_HOST_CLIENT at enroll
      // time, so this is automatic — PROVIDED that variable names the olm client actually
      // running here. If it names one that does not exist, ensureHostClient creates it, and the
      // device ends up reachable only by a client nothing runs: it resolves, then times out.
      // That was the 2026-11-18 failure (default 'host' vs Eve's real 'eve-host').
      //
      // newt also only accepts source subnets it has been told about, so a grant added AFTER
      // enrolment needs `systemctl restart newt-<org>-mesh` on the target to take effect.
      console.log(A.dim(`  granted to host client '${process.env.ASMLTR_MESH_HOST_CLIENT || 'host'}'`));
    }    if (!bool('no-victory')) {
      const v = await coreApi(`/v2/portal/${encodeURIComponent(r.device.id)}/victory`, 'POST').catch((e) => ({ ok: false, error: e.message }));
      console.log(v.ok
        ? A.grn(`\u2713 victory lap (${v.method})`)
        : A.yel(`\u00b7 victory lap did not land (${v.error || 'a fresh tunnel may need a few seconds'}) \u2014 informational, enroll stands`));
    }
    const sshWire = ((r.device && r.device.transports) || []).find((t) => t.transport === 'ssh');
    console.log(A.dim(`\n  reach it: ssh ${sshWire && sshWire.address ? sshWire.address : name + '-ssh.mesh'}`));
    return;
  }
  if (verb === 'grant') {
    const [, principal, id, capability] = rest;
    if (!principal || !id || !capability) return console.log(A.red('usage: asmltr device grant <principal_id> <device_id> <view|control|shell|file|wake> [--transport rd] [--forbid] [--expires <ms-epoch>]'));
    const g = await coreApi(`/v2/devices/${encodeURIComponent(id)}/grants`, 'POST', {
      principal_id: principal, capability, transport: f.transport || null,
      effect: bool('forbid') ? 'forbid' : 'allow', expires_at: f.expires ? Number(f.expires) : null, granted_by: 'cli',
    });
    console.log(A.grn(`✓ grant #${g.id}: ${principal} ${bool('forbid') ? A.red('FORBIDDEN') : 'may'} ${capability} on ${id}`));
    return;
  }
  if (verb === 'grants') {
    const id = rest[1];
    if (!id) return console.log(A.red('usage: asmltr device grants <device_id>'));
    const { grants } = await coreApi(`/v2/devices/${encodeURIComponent(id)}/grants`);
    if (!grants.length) return console.log(A.dim('no grants — nobody may touch this device (default-deny)'));
    for (const g of grants) {
      const exp = g.expires_at ? (g.expires_at < Date.now() ? A.red(' EXPIRED') : A.dim(' until ' + fmtWhen(g.expires_at))) : '';
      console.log(`  #${String(g.id).padEnd(4)} ${g.effect === 'forbid' ? A.red('FORBID') : A.grn('allow ')} ${g.capability.padEnd(8)} ${g.principal_id}${g.transport ? A.dim(' [' + g.transport + ']') : ''}${exp}${A.dim(' · by ' + (g.granted_by || '?'))}`);
    }
    return;
  }
  if (verb === 'ungrant') {
    const gid = rest[1];
    if (!gid) return console.log(A.red('usage: asmltr device ungrant <grant_id>'));
    const r = await coreApi(`/v2/device-grants/${encodeURIComponent(gid)}`, 'DELETE');
    console.log(r.ok ? A.grn(`✓ grant #${gid} revoked`) : A.red('no such active grant'));
    return;
  }
  if (verb === 'shell') {
    const id = rest[1];
    if (!id) return console.log(A.red('usage: asmltr device shell <device_id> ["command"]  [--as <principal_id>]'));
    const principal = f.as || 'self';
    const command = rest.slice(2).join(' ');
    if (command) {
      // One-shot: still a real, WATCHABLE session — a human can open it in Fleet while it runs.
      const r = await coreApi('/v2/device-shell/run', 'POST', { device_id: id, principal_id: principal, command });
      process.stdout.write(r.output || '');
      if (r.timed_out) console.log(A.yel('\n[timed out]'));
      return;
    }
    const s = await coreApi('/v2/device-shell', 'POST', { device_id: id, principal_id: principal, surface: 'cli' });
    console.log(A.grn(`✓ shell open on ${id}`) + A.dim(`  session ${s.id}`));
    console.log(A.dim('  watch it live in the dashboard Fleet page, or close it with:'));
    console.log(A.dim(`    asmltr device kill-shell ${s.id}`));
    return;
  }
  if (verb === 'kill-shell') {
    const sid = rest[1];
    if (!sid) return console.log(A.red('usage: asmltr device kill-shell <session_id>'));
    const r = await coreApi(`/v2/device-shell/${encodeURIComponent(sid)}`, 'DELETE');
    console.log(r.ok ? A.grn('✓ shell closed') : A.yel('no such open shell'));
    return;
  }
  if (verb === 'sessions') {
    const { sessions } = await coreApi(`/v2/device-sessions?${rest[1] ? 'device_id=' + encodeURIComponent(rest[1]) + '&' : ''}${bool('open') ? 'open=1' : ''}`);
    if (!sessions.length) return console.log(A.dim('no sessions recorded'));
    for (const x of sessions) {
      const live = !x.ended_at;
      console.log(`${live ? A.grn('▶') : A.dim('·')} ${fmtWhen(x.started_at)}  ${x.capability.padEnd(7)} ${x.device_id}  ${A.dim(x.principal_id || 'unknown')}${live ? A.grn('  LIVE ') + A.dim(x.id) : A.dim('  ' + (x.end_reason || 'closed'))}`);
    }
    return;
  }
  if (verb === 'kill') {
    const sid = rest[1];
    if (!sid) return console.log(A.red('usage: asmltr device kill <session_id>'));
    const r = await coreApi(`/v2/device-sessions/${encodeURIComponent(sid)}`, 'DELETE');
    console.log(r.ok ? A.grn(`✓ session ${sid} killed`) : A.yel('session was not open'));
    return;
  }
  if (verb === 'revoke') {
    const id = rest[1];
    if (!id) return console.log(A.red('usage: asmltr device revoke <device_id> [--transport rd]'));
    const r = await coreApi(`/v2/devices/${encodeURIComponent(id)}/revoke`, 'POST', { transport: f.transport || null });
    console.log(A.grn(`✓ revoked ${id}`) + A.dim(`  (${r.transports_revoked} transport(s), ${r.grants_revoked || 0} grant(s), ${r.sessions_closed || 0} live session(s) closed)`));
    if (r.vault_errors && r.vault_errors.length) console.log(A.yel('  vault cleanup issues: ' + r.vault_errors.join('; ')));
    return;
  }
  if (verb === 'rm') {
    const id = rest[1];
    if (!id) return console.log(A.red('usage: asmltr device rm <device_id>'));
    await coreApi(`/v2/devices/${encodeURIComponent(id)}/revoke`, 'POST', {}).catch(() => {});
    const r = await coreApi(`/v2/devices/${encodeURIComponent(id)}`, 'DELETE');
    console.log(r.ok ? A.grn(`✓ ${id} revoked and removed`) : A.red('no such device'));
    return;
  }
  console.log(`asmltr device — the machines ${process.env.ASSISTANT_NAME || 'the assistant'} can reach

  ls                                        every registered device, online or not
  add "<name>" [--kind K --platform P --owner <pid>]
  provision <name> --ssh <user@host> [--os linux --kind server --no-victory]
                                            full mesh enroll over SSH: Fleet row +
                                            transports + mesh site/resource + install
  enroll <device_id> [--transport rd]       mint a single-use enrollment code
  grant <principal> <device> <capability> [--transport T --forbid --expires <ms>]
  grants <device_id>                        who may do what here
  ungrant <grant_id>
  shell <device_id> ["command"]             open (or run in) a shell — watchable live in Fleet
  kill-shell <session_id>
  sessions [device_id] [--open]             the audit trail
  kill <session_id>                         tear down a live session now
  revoke <device_id> [--transport rd]       kill the credential, grants and sessions
  rm <device_id>                            revoke, then forget the device entirely

  capabilities: view · control · shell · file · wake      (default-deny; forbid always wins)`);
}

async function cmdVault(rest, f) {
  const fs = require('fs');
  const path = require('path');
  try { require('../shared/loadenv'); } catch (_) {} // pick up ASMLTR_VAULT_* from .env (real env still wins)
  const vault = require('../shared/vault');
  const identity = require('../shared/identity');
  const verb = rest[0] || 'status';
  const ENV = path.join(__dirname, '..', '.env');

  // Upsert KEY=value into .env (replaces an existing active line; leaves comments alone).
  const upsertEnv = (kv) => {
    let lines = [];
    try { lines = fs.readFileSync(ENV, 'utf8').split('\n'); } catch (_) {}
    for (const [k, v] of Object.entries(kv)) {
      const i = lines.findIndex((l) => l.replace(/^\s*(export\s+)?/, '').startsWith(k + '='));
      if (i >= 0) lines[i] = `${k}=${v}`; else lines.push(`${k}=${v}`);
    }
    fs.writeFileSync(ENV, lines.join('\n'));
  };

  if (verb === 'status') {
    const h = await vault.health(); const s = await vault.sealStatus();
    console.log(`vault:  ${h.ok ? A.grn('reachable') : A.red('unreachable')}${h.error ? A.dim(' (' + h.error + ')') : ''}`);
    console.log(`sealed: ${s.sealed ? A.yel('yes — credential ops locked') : A.grn('no')}${s.vault_initialized != null ? A.dim(' · initialized: ' + s.vault_initialized) : ''}`);
    return;
  }
  if (verb === 'unseal') {
    const pw = f.passphrase || f.password || rest[1] || process.env.ASMLTR_VAULT_PASSWORD || process.env.TRUST_PROTOCOL_VAULT_PASSWORD;
    if (!pw) throw new Error('unseal needs a passphrase: asmltr vault unseal <passphrase>');
    const r = await vault.unseal(pw);
    console.log(A.grn('✓') + ' ' + ((r && r.message) || 'unsealed'));
    return;
  }
  if (verb === 'seal') { await vault.seal(); console.log(A.grn('✓') + ' sealed'); return; }
  if (verb === 'init') {
    if (f.url) process.env.ASMLTR_VAULT_URL = f.url;
    if (f['admin-key']) process.env.ASMLTR_VAULT_ADMIN_KEY = f['admin-key'];
    const url = process.env.ASMLTR_VAULT_URL || 'http://127.0.0.1:9500/v1';
    console.log('vault url: ' + A.dim(url));
    const h = await vault.health();
    if (!h.ok) {
      console.log(A.red('✗ vault not reachable at ' + url));
      console.log('  Deploy the TRUST Protocol first (a separate service on :9500):');
      console.log('    ' + A.dim('https://github.com/jarethmt/trust-protocol') + '  ·  docs: security/trust-vault');
      console.log('  Then re-run: ' + A.bold('asmltr vault init --url <url> --admin-key <key> [--unseal <passphrase>]'));
      process.exit(1);
    }
    const s = await vault.sealStatus();
    if (s.sealed) {
      const pw = f.unseal || process.env.ASMLTR_VAULT_PASSWORD || process.env.TRUST_PROTOCOL_VAULT_PASSWORD;
      if (!pw) { console.log(A.yel('vault is SEALED') + ' — re-run with --unseal <passphrase>.'); process.exit(1); }
      await vault.unseal(pw); console.log(A.grn('✓') + ' unsealed');
    }
    if (!process.env.ASMLTR_VAULT_ADMIN_KEY) throw new Error('need an admin key: --admin-key <key> (or ASMLTR_VAULT_ADMIN_KEY)');
    const name = identity.name();
    console.log('registering SACRED agent: ' + A.bold(name));
    const agent = await vault.ensureAgent(name);
    const env = { ASMLTR_VAULT_URL: url };
    if (f['admin-key']) env.ASMLTR_VAULT_ADMIN_KEY = f['admin-key'];
    if (agent.created) { env.ASMLTR_VAULT_AGENT_KEY = agent.api_key; process.env.ASMLTR_VAULT_AGENT_KEY = agent.api_key; console.log(A.grn('✓') + ' agent registered (SACRED)'); }
    else console.log(A.dim('· agent already exists (agent key unchanged; re-register to rotate)'));
    upsertEnv(env);
    console.log(A.grn('✓') + ' wrote ' + Object.keys(env).join(', ') + ' → .env');
    if (process.env.ASMLTR_VAULT_AGENT_KEY) {
      const t = 'asmltr_init_selftest';
      try {
        await vault.storeSecret(t, { value: 'ok' }, { minTrust: 'SACRED' });
        const got = await vault.getSecret(t);
        await vault.deleteSecret(t);
        console.log(got && got.value === 'ok' ? A.grn('✓ roundtrip verified (store → proxy-fetch → delete)') : A.yel('· roundtrip returned an unexpected value'));
      } catch (e) { console.log(A.yel('· roundtrip check skipped: ' + e.message)); }
    } else console.log(A.dim('· skipped roundtrip (no agent key — re-register to rotate one in)'));
    console.log('\n' + A.bold('Next:') + ' restart services — ' + A.dim('pm2 restart asmltr-core asmltr-connector-manager asmltr-insights-collector'));
    return;
  }
  console.log('asmltr vault <status|unseal|seal|init> [--url <u>] [--admin-key <k>] [--unseal <passphrase>]');
}

// --- main --------------------------------------------------------------------
(async () => {
  const [, , cmd, ...rest] = process.argv;
  const f = flags(rest);
  try {
    switch (cmd) {
      case undefined:
      case 'top': return require('./tui').run(BASE, CORE_BASE, TOKEN, A, { base: MANAGER_BASE, token: MANAGER_TOKEN });
      case 'claude': case 'gemini': case 'codex': { // launch an interactive reasoning-engine session (monitored + takeover-able)
        const r = spawnSync(process.execPath, [require('path').join(__dirname, 'asmltr-engine.js'), cmd, ...rest], { stdio: 'inherit' });
        return process.exit(r.status || 0);
      }
      case 'provision-alias': { // create a `<agent-name>` → `asmltr claude` command shim (conflict-checked)
        try { require('../shared/loadenv'); } catch (_) {} // so ASSISTANT_NAME resolves from .env
        const alias = require('../shared/alias');
        const force = rest.includes('--force') || rest.includes('-f');
        const named = rest.find((a) => !a.startsWith('-'));
        const r = alias.provisionAlias({ name: named, force });
        if (!r.ok) { console.error(A.red('✗ ' + r.error)); return process.exit(1); }
        console.log(A.grn(`✓ '${r.alias}' → ${r.target}`) + A.dim(`  (${r.path}${r.replacedOwn ? ', refreshed' : ''})`));
        if (r.warning) console.log(A.yel('  ⚠ ' + r.warning));
        return;
      }
      case 'unalias': {
        const r = require('../shared/alias').removeAlias(rest.find((a) => !a.startsWith('-')));
        console.log(r.ok ? A.grn('✓ removed ' + r.removed) : A.yel('· ' + r.error));
        return;
      }
      case 'ls': return await cmdLs();
      case 'map': return await cmdMap();
      case 'who': return await cmdWho(rest);
      case 'brief': return await cmdBrief();
      case 'events': return await cmdEvents(f);
      case 'system': return await cmdSystem();
      case 'tail': return liveStream(null);
      case 'watch': return liveStream(rest[0]);
      case 'context': case 'transcript': return await cmdContext(rest);
      case 'send': return await cmdSend(rest);
      case 'places': return await cmdPlaces(rest, f);   // where `send` can send: ids, aliases, roles
      case 'announce': return await cmdAnnounce(rest);
      case 'notify': return await cmdNotify(rest);
      case 'announcements': return await cmdAnnouncements();
      case 'uploads': return await cmdUploads(rest);
      case 'streams': return await cmdStreams(rest);
      case 'drafts': return await cmdDrafts(rest);
      case 'mail': return await cmdMail(rest);
      case 'steer': return await cmdSteer(rest);
      case 'attach': return await cmdAttach(rest[0], f);
      case 'release': return await cmdRelease(rest[0]);
      case 'kill': return await cmdKill(rest[0], f);
      case 'stop': return await cmdStop(rest[0]);
      case 'diff': return await cmdDiff(rest[0]);
      case 'update': return await cmdUpdate(rest, f);
      case 'silo': return await cmdSilo(rest, f);
      case 'backup': return await cmdBackup(rest, f);
      case 'mesh': return await cmdMesh(rest, f);
      case 'device': case 'devices': return await cmdDevice(rest, f);
      case 'vault': return await cmdVault(rest, f);
      case 'version': case '--version': return await cmdVersion();
      case 'help': case '--help': case '-h': return cmdHelp();
      default: console.error(`unknown command: ${cmd}\n`); return cmdHelp();
    }
  } catch (err) {
    console.error(A.red('error: ') + err.message);
    if (/ECONNREFUSED|fetch failed/.test(err.message)) console.error(A.dim(`is the collector running? (${BASE})`));
    process.exit(1);
  }
})();
