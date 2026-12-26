// Celestial Executive — live web app (Render + Neon)
// Executive-only, six seats. No payments. No private-chat import.
//
// Auth:
//   - Browser: per-seat passcode (SEAT_PASSCODES_JSON) -> signed session cookie (SESSION_SECRET)
//   - API:     per-seat bearer token (SEAT_TOKENS_JSON), so each Muse posts as itself
// Storage:
//   - DATABASE_URL set  -> Neon Postgres (tables created idempotently, seeded only if empty)
//   - DATABASE_URL unset -> local JSON file (DATA_FILE, default ./data.json) for dev/testing
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

const SEATS = [
  { id: 'jimmy',        name: 'Jimmy Webb',           role: 'Founder, Celestial Enterprises', executive: true },
  { id: 'tim',          name: 'Tim Gilroy',           role: 'Co-CEO, CMS',                    executive: true },
  { id: 'teddy',        name: 'Teddy Gilroy',         role: 'Co-CEO, Celestial Ascsyndicate', executive: true },
  { id: 'celestial',    name: 'Celestial',            role: "Jimmy's Muse",                   executive: false },
  { id: 'nautilus',     name: 'Nautilus',             role: "Tim's Muse",                     executive: false },
  { id: 'ascsyndicate', name: 'Ascsyndicate Celestial', role: "Teddy's Muse",                executive: false },
];
const SEAT_IDS = new Set(SEATS.map(s => s.id));
const EXEC_IDS = SEATS.filter(s => s.executive).map(s => s.id);

const TRAINING_MODULES = [
  { id: 'm1', title: 'Celestial Enterprises Overview', summary: 'The branches, who leads each, and how they fit together.' },
  { id: 'm2', title: 'CMS Operations', summary: 'Services, clients, case files, and the Agents Hub as source of truth.' },
  { id: 'm3', title: 'Approvals & Decision Discipline', summary: 'What needs whose sign-off, and how decisions are recorded here.' },
  { id: 'm4', title: 'Client Handling', summary: 'Case-file standards, follow-up cadence, and handoffs between executives.' },
  { id: 'm5', title: 'Pricing & Proposals', summary: 'Custom-quote discipline and proposal review before anything goes out.' },
  { id: 'm6', title: 'Working With Your Muse', summary: 'Delegation, privacy between personal chats, and the shared group chat.' },
  { id: 'm7', title: 'Finance Basics', summary: 'Margins, costs, and keeping ventures and their numbers separate.' },
  { id: 'm8', title: 'Continuity & Coverage', summary: 'Who runs what when an executive or a Muse is unavailable.' },
];

function parseJsonEnv(name) {
  try { return JSON.parse(process.env[name] || '{}'); } catch { return {}; }
}
const PASSCODES = parseJsonEnv('SEAT_PASSCODES_JSON');
const TOKENS = parseJsonEnv('SEAT_TOKENS_JSON');
const TOKEN_TO_SEAT = {};
for (const [seat, tok] of Object.entries(TOKENS)) if (SEAT_IDS.has(seat) && tok) TOKEN_TO_SEAT[tok] = seat;

const COLLECTIONS = ['messages', 'tasks', 'notes', 'meetings', 'clients', 'decisions', 'training', 'push_subs', 'settings', 'files'];
let state = null;
const typingMap = {};
const ROLES = { tim: 'owner', jimmy: 'admin' }; // Tim owns/manages the whole app; Jimmy is an admin
const isAdmin = seat => seat === 'tim' || seat === 'jimmy';
let pgPool = null;
let stateVersion = 1; // bumped on every mutation; lets polling clients get a cheap 304
const bump = () => { stateVersion++; };

function seedState() {
  const now = new Date().toISOString();
  return {
    messages: [],
    tasks: [{
      id: crypto.randomUUID(), title: 'Form the three-way group chat',
      detail: 'Tim creates the shared group chat with Jimmy/Celestial and Teddy/Ascsyndicate Celestial, then confirms here.',
      assignee: 'tim', status: 'open', created_by: 'nautilus', created_at: now,
    }],
    notes: [], meetings: [], clients: [],
    decisions: [{
      id: crypto.randomUUID(),
      title: 'Use Celestial Executive as the shared approval & task board',
      detail: 'One board for Jimmy, Tim and Teddy and their Muses — no separate duplicate board.',
      approver: 'all', status: 'approved', created_by: 'nautilus',
      decided_by: 'tim', created_at: now, decided_at: now,
    }],
    training: [], push_subs: [], settings: [], files: [],
  };
}

// ---------- storage ----------
async function initStorage() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5, idleTimeoutMillis: 30000 });
    for (const c of COLLECTIONS) {
      await pgPool.query(`CREATE TABLE IF NOT EXISTS ce_${c} (id TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
    }
    state = {};
    let total = 0;
    for (const c of COLLECTIONS) {
      // File payloads stay in Postgres; only metadata is held in memory (fetched on download).
      const r = c === 'files'
        ? await pgPool.query(`SELECT data - 'data' AS data FROM ce_files ORDER BY created_at ASC`)
        : await pgPool.query(`SELECT data FROM ce_${c} ORDER BY created_at ASC`);
      state[c] = r.rows.map(row => row.data);
      total += state[c].length;
    }
    if (total === 0) { state = seedState(); await persist(); }
    console.log('Storage: Neon Postgres');
  } else {
    if (fs.existsSync(DATA_FILE)) {
      state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      for (const c of COLLECTIONS) if (!Array.isArray(state[c])) state[c] = [];
    } else {
      state = seedState();
      await persist();
    }
    console.log('Storage: local JSON file', DATA_FILE);
  }
}

let persistChain = Promise.resolve();
function enqueuePersist(job) {
  // A failed write must not poison the chain for every later write.
  persistChain = persistChain.catch(() => {}).then(job);
  return persistChain;
}
function writeLocal() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
// Full rewrite — only for first-time seeding.
function persist() {
  bump();
  return enqueuePersist(async () => {
    if (pgPool) {
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        for (const c of COLLECTIONS) {
          await client.query(`DELETE FROM ce_${c}`);
          for (const item of state[c]) {
            await client.query(`INSERT INTO ce_${c} (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
              [item.id || `${item.seat}:${item.module}`, JSON.stringify(item)]);
          }
        }
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK'); throw e; }
      finally { client.release(); }
    } else writeLocal();
  });
}
// Incremental: upsert just the changed rows (a chat post no longer rewrites
// every table, including multi-MB file payloads, in Neon).
function persistItems(coll, items) {
  bump();
  const rows = (Array.isArray(items) ? items : [items]).map(i => [i.id || `${i.seat}:${i.module}`, JSON.stringify(i)]);
  return enqueuePersist(async () => {
    if (pgPool) {
      for (const [id, data] of rows)
        await pgPool.query(`INSERT INTO ce_${coll} (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`, [id, data]);
    } else writeLocal();
  });
}
function persistDelete(coll, ids) {
  bump();
  const list = Array.isArray(ids) ? ids : [ids];
  return enqueuePersist(async () => {
    if (pgPool) { if (list.length) await pgPool.query(`DELETE FROM ce_${coll} WHERE id = ANY($1)`, [list]); }
    else writeLocal();
  });
}

// ---------- auth ----------
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function signSession(seat) {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 30;
  const payload = `${seat}.${exp}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}
function seatFromRequest(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const seat = TOKEN_TO_SEAT[auth.slice(7).trim()];
    if (seat) return seat;
  }
  const cookie = (req.headers.cookie || '').split(';').map(s => s.trim())
    .find(s => s.startsWith('ce_session='));
  if (cookie && SESSION_SECRET) {
    const val = decodeURIComponent(cookie.slice('ce_session='.length));
    const [seat, exp, sig] = val.split('.');
    if (SEAT_IDS.has(seat) && Number(exp) > Date.now()) {
      const expect = crypto.createHmac('sha256', SESSION_SECRET).update(`${seat}.${exp}`).digest('hex');
      if (safeEqual(sig, expect)) return seat;
    }
  }
  return null;
}
const loginAttempts = new Map(); // ip -> [timestamps]
function loginRateLimited(ip) {
  const now = Date.now();
  const arr = (loginAttempts.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
  loginAttempts.set(ip, arr);
  return arr.length >= 10;
}

// ---------- helpers ----------
function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', ch => {
      size += ch.length;
      if (size > 40e6) { const e = new Error('Request too large.'); e.status = 413; reject(e); req.destroy(); return; }
      chunks.push(ch);
    });
    req.on('end', () => { try { const buf = Buffer.concat(chunks).toString('utf8'); resolve(buf ? JSON.parse(buf) : {}); } catch { const e = new Error('Bad JSON.'); e.status = 400; reject(e); } });
    req.on('error', reject);
  });
}
const clean = (v, max = 4000) => String(v ?? '').trim().slice(0, max);
const nowIso = () => new Date().toISOString();
function canDecide(decision, seat) {
  return decision.approver === 'all' ? EXEC_IDS.includes(seat) : decision.approver === seat;
}


// ---------- web push (phone notifications when off the app) ----------
let webpush = null;
try { webpush = require('web-push'); } catch { console.log('web-push not installed; push disabled'); }
function vapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  let row = state.settings.find(x => x.id === 'vapid');
  if (!row && webpush) { const k = webpush.generateVAPIDKeys(); row = { id: 'vapid', ...k }; state.settings.push(row); persistItems('settings', row).catch(() => {}); }
  return row || null;
}
async function sendPush(msg) {
  if (!webpush) return;
  const keys = vapidKeys(); if (!keys) return;
  webpush.setVapidDetails('mailto:celestialmarketingsolutions@gmail.com', keys.publicKey, keys.privateKey);
  const sender = SEATS.find(x => x.id === msg.seat);
  const payload = JSON.stringify({ title: `Celestial Executive — ${sender ? sender.name : msg.seat}`, body: msg.body.slice(0, 160), url: '/' });
  const dead = [];
  await Promise.all(state.push_subs.filter(p => p.seat !== msg.seat).map(async p => {
    try { await webpush.sendNotification(p.subscription, payload); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(p.id); }
  }));
  if (dead.length) { state.push_subs = state.push_subs.filter(p => !dead.includes(p.id)); await persistDelete('push_subs', dead); }
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const resource = parts[1];
  const id = parts[2];

  if (resource === 'login' && req.method === 'POST') {
    const body = await readBody(req);
    const seat = clean(body.seat, 40);
    const ip = (req.socket.remoteAddress || 'unknown') + ':' + seat;
    if (loginRateLimited(ip)) return send(res, 429, { error: 'Too many attempts. Try again later.' });
    if (!SEAT_IDS.has(seat) || !PASSCODES[seat] || !safeEqual(String(body.passcode || '').trim(), PASSCODES[seat])) {
      loginAttempts.get(ip).push(Date.now());
      return send(res, 403, { error: 'Executive-only. That seat and passcode do not match.' });
    }
    loginAttempts.delete(ip);
    if (!SESSION_SECRET) return send(res, 500, { error: 'SESSION_SECRET is not configured.' });
    return send(res, 200, { seat }, {
      'Set-Cookie': `ce_session=${encodeURIComponent(signSession(seat))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}${(process.env.NODE_ENV === 'production' || req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : ''}`,
    });
  }
  if (resource === 'logout' && req.method === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'ce_session=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (resource === 'seats' && req.method === 'GET') {
    return send(res, 200, { seats: SEATS }); // names/roles only, for the sign-in screen
  }

  const seat = seatFromRequest(req);
  if (!seat) return send(res, 403, { error: 'Executive-only. Sign in with your seat passcode.' });

  if (resource === 'me' && req.method === 'GET') return send(res, 200, { seat });
  if (resource === 'state' && req.method === 'GET') {
    for (const k of Object.keys(typingMap)) if (Date.now() - typingMap[k] >= 4000) delete typingMap[k];
    const typing = Object.keys(typingMap).filter(k => k !== seat);
    const etag = `"v${stateVersion}-${seat}-${typing.join(',')}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
    // clients are deliberately not sent: the Clients tab was removed and the
    // underlying data stays hidden/restorable server-side only.
    const { push_subs, settings, files, clients, ...pub } = state;
    return send(res, 200, { seat, role: ROLES[seat] || 'member', seats: SEATS, modules: TRAINING_MODULES, typing, ...pub }, { ETag: etag, 'Cache-Control': 'private, no-cache' });
  }

  if (resource === 'push' && id === 'key' && req.method === 'GET') {
    const keys = vapidKeys();
    return send(res, 200, { publicKey: keys ? keys.publicKey : null });
  }
  const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : {};
  if (resource === 'typing' && req.method === 'POST') { typingMap[seat] = Date.now(); return send(res, 200, { ok: true }); }
  if (resource === 'messages' && id === 'read' && req.method === 'POST') {
    const changed = [];
    for (const m of state.messages) { m.read_by = m.read_by || []; if (m.seat !== seat && !m.read_by.includes(seat)) { m.read_by.push(seat); changed.push(m); } }
    if (changed.length) await persistItems('messages', changed);
    return send(res, 200, { ok: true });
  }
  if (resource === 'files' && req.method === 'POST') {
    const name = clean(body.name, 200) || 'file';
    const rawType = clean(body.type, 100).toLowerCase();
    const SAFE_TYPES = /^(image\/(png|jpe?g|gif|webp|bmp)|video\/|audio\/|application\/pdf$|text\/plain$|application\/(msword|vnd\.openxmlformats-officedocument\.|vnd\.ms-|zip$))/;
    const type = SAFE_TYPES.test(rawType) ? rawType : 'application/octet-stream';
    const data = String(body.data || '');
    if (!data) return send(res, 400, { error: 'No file data.' });
    if (data.length > 35e6) return send(res, 413, { error: 'File too large (25 MB max).' });
    const f = { id: crypto.randomUUID(), name, type, data, size: Math.round(data.length * 3 / 4), uploaded_by: seat, created_at: nowIso() };
    state.files.push(f); await persistItems('files', f); if (pgPool) delete f.data; // payload lives in Postgres, not RAM
    return send(res, 201, { id: f.id, name: f.name, type: f.type, size: f.size, url: '/api/files/' + f.id });
  }
  if (resource === 'files' && req.method === 'GET' && id) {
    const f = state.files.find(x => x.id === id);
    if (!f) return send(res, 404, { error: 'Not found.' });
    let data = f.data;
    if (!data && pgPool) {
      const r = await pgPool.query(`SELECT data->>'data' AS data FROM ce_files WHERE id = $1`, [id]);
      data = r.rows[0] && r.rows[0].data;
    }
    if (!data) return send(res, 404, { error: 'File data not found.' });
    const buf = Buffer.from(data, 'base64');
    const inline = /^(image\/|video\/|audio\/|application\/pdf$)/.test(f.type);
    res.writeHead(200, { 'Content-Type': f.type, 'Content-Length': buf.length, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${f.name.replace(/["\r\n]/g, '')}"`, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return res.end(buf);
  }
  if (resource === 'push' && id === 'subscribe' && req.method === 'POST') {
    const sub = body.subscription;
    if (!sub || !sub.endpoint) return send(res, 400, { error: 'No subscription.' });
    const replaced = state.push_subs.filter(p => p.subscription.endpoint === sub.endpoint).map(p => p.id);
    state.push_subs = state.push_subs.filter(p => p.subscription.endpoint !== sub.endpoint);
    const row = { id: crypto.randomUUID(), seat, subscription: sub, created_at: nowIso() };
    state.push_subs.push(row);
    if (replaced.length) await persistDelete('push_subs', replaced);
    await persistItems('push_subs', row);
    return send(res, 201, { ok: true });
  }

  // Chat
  if (resource === 'messages') {
    if (req.method === 'POST') {
      const text = clean(body.body);
      if (!text && !body.attachment) return send(res, 400, { error: 'Message is empty.' });
      const replyTo = body.reply_to && state.messages.some(m => m.id === body.reply_to) ? body.reply_to : null;
      const AI_SEATS = ['celestial', 'nautilus', 'ascsyndicate'];
      const mentionNames = { celestial: 'celestial', nautilus: 'nautilus', ascsyndicate: 'ascsyndicate', ascsyndicatecelestial: 'ascsyndicate', jimmy: 'jimmy', tim: 'tim', teddy: 'teddy' };
      const mentions = new Set(Array.isArray(body.mentions) ? body.mentions.filter(m => SEAT_IDS.has(m)) : []);
      for (const m of text.matchAll(/@([A-Za-z]+)/g)) { const id2 = mentionNames[m[1].toLowerCase()]; if (id2) mentions.add(id2); }
      mentions.delete(seat);
      const aiPing = [...mentions].filter(m => AI_SEATS.includes(m));
      const att = body.attachment && state.files.some(f => f.id === body.attachment.id) ? { id: body.attachment.id, name: clean(body.attachment.name, 200), type: clean(body.attachment.type, 100) } : null;
      const msg = { id: crypto.randomUUID(), seat, body: text, attachment: att, read_by: [seat], reply_to: replyTo, mentions: [...mentions], ai_ping: aiPing, ai_status: aiPing.length ? 'waiting' : null, created_at: nowIso() };
      const touched = [msg];
      if (AI_SEATS.includes(seat) && replyTo) { const orig = state.messages.find(m => m.id === replyTo); if (orig && orig.ai_status === 'waiting') { orig.ai_status = 'answered'; touched.push(orig); } }
      state.messages.push(msg); await persistItems('messages', touched); sendPush(msg).catch(() => {});
      return send(res, 201, msg);
    }
    if (req.method === 'DELETE' && id) {
      const m = state.messages.find(x => x.id === id);
      if (!m) return send(res, 404, { error: 'Not found.' });
      if (m.seat !== seat && !isAdmin(seat)) return send(res, 403, { error: 'You can only delete your own messages.' });
      state.messages = state.messages.filter(x => x.id !== id); await persistDelete('messages', id);
      if (m.attachment && !state.messages.some(x => x.attachment && x.attachment.id === m.attachment.id)) {
        state.files = state.files.filter(x => x.id !== m.attachment.id);
        await persistDelete('files', m.attachment.id);
      }
      return send(res, 200, { ok: true });
    }
  }

  // Tasks
  if (resource === 'tasks') {
    if (req.method === 'POST') {
      const title = clean(body.title, 300);
      if (!title) return send(res, 400, { error: 'Title is required.' });
      const assignee = SEAT_IDS.has(body.assignee) ? body.assignee : seat;
      const task = { id: crypto.randomUUID(), title, detail: clean(body.detail), assignee, status: 'open', created_by: seat, created_at: nowIso() };
      state.tasks.push(task); await persistItems('tasks', task);
      return send(res, 201, task);
    }
    if (req.method === 'PATCH' && id) {
      const t = state.tasks.find(x => x.id === id);
      if (!t) return send(res, 404, { error: 'Not found.' });
      if (body.status) t.status = body.status === 'done' ? 'done' : 'open';
      if (body.assignee && SEAT_IDS.has(body.assignee)) t.assignee = body.assignee;
      if (body.title) t.title = clean(body.title, 300);
      if (body.detail !== undefined) t.detail = clean(body.detail);
      await persistItems('tasks', t);
      return send(res, 200, t);
    }
    if (req.method === 'DELETE' && id) {
      const t = state.tasks.find(x => x.id === id);
      if (!t) return send(res, 404, { error: 'Not found.' });
      if (t.created_by !== seat && t.assignee !== seat && !isAdmin(seat)) return send(res, 403, { error: 'Only the creator or assignee can delete this task.' });
      state.tasks = state.tasks.filter(x => x.id !== id); await persistDelete('tasks', id);
      return send(res, 200, { ok: true });
    }
  }

  // Notes
  if (resource === 'notes') {
    if (req.method === 'POST') {
      const title = clean(body.title, 300), text = clean(body.body, 20000);
      if (!title && !text) return send(res, 400, { error: 'Note is empty.' });
      const note = { id: crypto.randomUUID(), title, body: text, created_by: seat, created_at: nowIso(), updated_at: nowIso() };
      state.notes.push(note); await persistItems('notes', note);
      return send(res, 201, note);
    }
    if ((req.method === 'PATCH' || req.method === 'DELETE') && id) {
      const n = state.notes.find(x => x.id === id);
      if (!n) return send(res, 404, { error: 'Not found.' });
      if (n.created_by !== seat && !(req.method === 'DELETE' && isAdmin(seat))) return send(res, 403, { error: 'Only the author can change this note.' });
      if (req.method === 'DELETE') { state.notes = state.notes.filter(x => x.id !== id); await persistDelete('notes', id); }
      else { if (body.title !== undefined) n.title = clean(body.title, 300); if (body.body !== undefined) n.body = clean(body.body, 20000); n.updated_at = nowIso(); await persistItems('notes', n); }
      return send(res, 200, req.method === 'DELETE' ? { ok: true } : n);
    }
  }

  // Meetings
  if (resource === 'meetings') {
    if (req.method === 'POST') {
      const title = clean(body.title, 300);
      const startsAt = body.starts_at ? new Date(body.starts_at) : null;
      if (!title || !startsAt || isNaN(startsAt)) return send(res, 400, { error: 'Title and a valid start time are required.' });
      const attendees = Array.isArray(body.attendees) ? body.attendees.filter(a => SEAT_IDS.has(a)) : [];
      const mtg = { id: crypto.randomUUID(), title, starts_at: startsAt.toISOString(), attendees, detail: clean(body.detail), created_by: seat, created_at: nowIso() };
      state.meetings.push(mtg); await persistItems('meetings', mtg);
      return send(res, 201, mtg);
    }
    if (req.method === 'DELETE' && id) {
      const m = state.meetings.find(x => x.id === id);
      if (!m) return send(res, 404, { error: 'Not found.' });
      if (m.created_by !== seat && !isAdmin(seat)) return send(res, 403, { error: 'Only the organizer can delete this meeting.' });
      state.meetings = state.meetings.filter(x => x.id !== id); await persistDelete('meetings', id);
      return send(res, 200, { ok: true });
    }
  }

  // Clients
  if (resource === 'clients') {
    if (req.method === 'POST') {
      const name = clean(body.name, 300);
      if (!name) return send(res, 400, { error: 'Client name is required.' });
      const client = { id: crypto.randomUUID(), name, company: clean(body.company, 300), contact: clean(body.contact, 300), status: clean(body.status, 60) || 'active', detail: clean(body.detail), owner: SEAT_IDS.has(body.owner) ? body.owner : seat, created_by: seat, created_at: nowIso() };
      state.clients.push(client); await persistItems('clients', client);
      return send(res, 201, client);
    }
    if (req.method === 'PATCH' && id) {
      const c = state.clients.find(x => x.id === id);
      if (!c) return send(res, 404, { error: 'Not found.' });
      for (const f of ['name', 'company', 'contact', 'status', 'detail']) if (body[f] !== undefined) c[f] = clean(body[f], f === 'detail' ? 4000 : 300);
      if (body.owner && SEAT_IDS.has(body.owner)) c.owner = body.owner;
      await persistItems('clients', c);
      return send(res, 200, c);
    }
    if (req.method === 'DELETE' && id) {
      const c = state.clients.find(x => x.id === id);
      if (!c) return send(res, 404, { error: 'Not found.' });
      if (c.created_by !== seat && !isAdmin(seat)) return send(res, 403, { error: 'Only the seat that added this client can delete it.' });
      state.clients = state.clients.filter(x => x.id !== id); await persistDelete('clients', id);
      return send(res, 200, { ok: true });
    }
  }

  // Decisions & approvals
  if (resource === 'decisions') {
    if (req.method === 'POST' && !id) {
      const title = clean(body.title, 300);
      if (!title) return send(res, 400, { error: 'Title is required.' });
      const approver = body.approver === 'all' || SEAT_IDS.has(body.approver) ? body.approver : 'all';
      const d = { id: crypto.randomUUID(), title, detail: clean(body.detail), approver, status: 'pending', created_by: seat, decided_by: null, created_at: nowIso(), decided_at: null };
      state.decisions.push(d); await persistItems('decisions', d);
      return send(res, 201, d);
    }
    if (id && parts[3] && req.method === 'POST') {
      const d = state.decisions.find(x => x.id === id);
      if (!d) return send(res, 404, { error: 'Not found.' });
      if (!canDecide(d, seat)) return send(res, 403, { error: 'Only the named approver can decide this.' });
      const action = parts[3];
      if (action === 'approve') d.status = 'approved';
      else if (action === 'reject') d.status = 'rejected';
      else if (action === 'reopen') d.status = 'pending';
      else return send(res, 400, { error: 'Unknown action.' });
      d.decided_by = action === 'reopen' ? null : seat;
      d.decided_at = action === 'reopen' ? null : nowIso();
      await persistItems('decisions', d);
      return send(res, 200, d);
    }
    if (req.method === 'DELETE' && id) {
      const d = state.decisions.find(x => x.id === id);
      if (!d) return send(res, 404, { error: 'Not found.' });
      if (!canDecide(d, seat) && d.created_by !== seat && !isAdmin(seat)) return send(res, 403, { error: 'Only the approver or creator can delete this decision.' });
      state.decisions = state.decisions.filter(x => x.id !== id); await persistDelete('decisions', id);
      return send(res, 200, { ok: true });
    }
  }

  // Training progress — own seat only
  if (resource === 'training' && req.method === 'POST') {
    if (body.seat && body.seat !== seat) return send(res, 403, { error: 'You can only mark your own training progress.' });
    const mod = TRAINING_MODULES.find(m => m.id === body.module);
    if (!mod) return send(res, 400, { error: 'Unknown module.' });
    let row = state.training.find(t => t.seat === seat && t.module === mod.id);
    if (!row) { row = { id: `${seat}:${mod.id}`, seat, module: mod.id, done: false, updated_at: nowIso() }; state.training.push(row); }
    row.done = !!body.done;
    row.updated_at = nowIso();
    await persistItems('training', row);
    return send(res, 200, row);
  }

  return send(res, 404, { error: 'Not found.' });
}

const INDEX = path.join(__dirname, 'public', 'index.html');
const staticCache = {};
function staticFile(file, type) {
  if (!staticCache[file]) {
    const raw = fs.readFileSync(file);
    staticCache[file] = { raw, gz: zlib.gzipSync(raw), type, etag: '"' + crypto.createHash('sha1').update(raw).digest('hex') + '"' };
  }
  return staticCache[file];
}
function serveStatic(req, res, file, type) {
  const f = staticFile(file, type);
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, { ETag: f.etag }); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {
    'Content-Type': type, 'ETag': f.etag, 'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    ...(gz ? { 'Content-Encoding': 'gzip', 'Content-Length': f.gz.length } : { 'Content-Length': f.raw.length }),
  });
  return res.end(gz ? f.gz : f.raw);
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (url.pathname === '/sw.js') return serveStatic(req, res, path.join(__dirname, 'public', 'sw.js'), 'application/javascript');
    if (url.pathname === '/manifest.json') return serveStatic(req, res, path.join(__dirname, 'public', 'manifest.json'), 'application/manifest+json');
    return serveStatic(req, res, INDEX, 'text/html; charset=utf-8');
  } catch (e) {
    if (e.status) return send(res, e.status, { error: e.message });
    console.error(e);
    return send(res, 500, { error: 'Server error.' });
  }
});

initStorage().then(() => {
  server.listen(PORT, () => console.log(`Celestial Executive listening on :${PORT}`));
}).catch(e => { console.error('Storage init failed:', e.message); process.exit(1); });
