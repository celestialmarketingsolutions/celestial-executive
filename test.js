// Local verification: JSON-file storage, throwaway test passcodes/tokens only.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dataFile = path.join(os.tmpdir(), `ce-test-${Date.now()}.json`);
let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name); }
}
async function req(method, p, { body, cookie, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') || '' };
}

(async () => {
  const env = {
    ...process.env, PORT: String(PORT), DATA_FILE: dataFile,
    SESSION_SECRET: 'test-secret-not-real',
    SEAT_PASSCODES_JSON: JSON.stringify({ tim: 'test-tim-pass', jimmy: 'test-jimmy-pass', teddy: 'test-teddy-pass' }),
    SEAT_TOKENS_JSON: JSON.stringify({ nautilus: 'test-nautilus-token', celestial: 'test-celestial-token' }),
  };
  delete env.DATABASE_URL;
  const srv = spawn('node', ['server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(BASE + '/healthz'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    check('server starts + healthz', log.includes('listening'));

    let r = await req('GET', '/api/state');
    check('unauthenticated state denied (403, no room data)', r.status === 403 && !r.data.tasks);

    r = await req('POST', '/api/login', { body: { seat: 'tim', passcode: 'wrong' } });
    check('wrong passcode denied', r.status === 403);

    r = await req('POST', '/api/login', { body: { seat: 'tim', passcode: 'test-tim-pass' } });
    check('correct passcode allowed', r.status === 200 && r.setCookie.includes('ce_session='));
    const timCookie = r.setCookie.split(';')[0];

    r = await req('GET', '/api/state', { cookie: timCookie });
    check('seed task present, assigned to Tim', r.data.tasks.length === 1 && r.data.tasks[0].assignee === 'tim' && /three-way group chat/i.test(r.data.tasks[0].title));
    check('seed approved decision present', r.data.decisions.length === 1 && r.data.decisions[0].status === 'approved');
    check('eight training modules', r.data.modules.length === 8);
    check('six seats', r.data.seats.length === 6);

    // Chat post + quoted reply; Muse posts as itself via token
    r = await req('POST', '/api/messages', { cookie: timCookie, body: { body: 'Board is live.' } });
    check('chat post as Tim', r.status === 201 && r.data.seat === 'tim');
    const msgId = r.data.id;
    r = await req('POST', '/api/messages', { token: 'test-nautilus-token', body: { body: 'Confirmed.', reply_to: msgId } });
    check('chat reply as Nautilus via API token', r.status === 201 && r.data.seat === 'nautilus' && r.data.reply_to === msgId);
    r = await req('POST', '/api/messages', { token: 'bogus-token', body: { body: 'intruder' } });
    check('bogus API token denied', r.status === 403);

    // Task add assigned to a Muse seat
    r = await req('POST', '/api/tasks', { cookie: timCookie, body: { title: 'Verify access from Jimmy side', assignee: 'celestial' } });
    check('task add, assignable to Muse seat', r.status === 201 && r.data.assignee === 'celestial');

    // Decision: approver-only
    r = await req('POST', '/api/decisions', { cookie: timCookie, body: { title: 'Approve launch post', approver: 'jimmy' } });
    const decId = r.data.id;
    check('decision raised, pending', r.status === 201 && r.data.status === 'pending');
    r = await req('POST', `/api/decisions/${decId}/approve`, { cookie: timCookie, body: {} });
    check('non-approver (Tim) cannot approve Jimmy decision', r.status === 403);
    r = await req('POST', '/api/login', { body: { seat: 'jimmy', passcode: 'test-jimmy-pass' } });
    const jimmyCookie = r.setCookie.split(';')[0];
    r = await req('POST', `/api/decisions/${decId}/approve`, { cookie: jimmyCookie, body: {} });
    check('named approver (Jimmy) can approve', r.status === 200 && r.data.status === 'approved' && r.data.decided_by === 'jimmy');
    // approver=all: Muse seat cannot decide, executive can reopen
    r = await req('POST', '/api/decisions', { cookie: timCookie, body: { title: 'All-executives item', approver: 'all' } });
    const allId = r.data.id;
    r = await req('POST', `/api/decisions/${allId}/approve`, { token: 'test-nautilus-token', body: {} });
    check('Muse seat cannot decide approver=all', r.status === 403);
    r = await req('POST', `/api/decisions/${allId}/approve`, { cookie: timCookie, body: {} });
    check('executive can decide approver=all', r.status === 200 && r.data.status === 'approved');

    // Notes / meeting / client
    r = await req('POST', '/api/notes', { cookie: timCookie, body: { title: 'Note', body: 'Hello' } });
    check('note add', r.status === 201);
    r = await req('POST', '/api/meetings', { cookie: timCookie, body: { title: 'Exec sync', starts_at: new Date(Date.now() + 864e5).toISOString(), attendees: ['jimmy', 'tim', 'teddy'] } });
    check('meeting setup', r.status === 201 && r.data.attendees.length === 3);
    r = await req('POST', '/api/clients', { cookie: timCookie, body: { name: 'Test Client', status: 'lead' } });
    check('client add', r.status === 201);

    // Training own-progress only
    r = await req('POST', '/api/training', { cookie: timCookie, body: { module: 'm1', done: true } });
    check('training mark own progress', r.status === 200 && r.data.done === true && r.data.seat === 'tim');
    r = await req('POST', '/api/training', { cookie: timCookie, body: { module: 'm2', done: true, seat: 'jimmy' } });
    check('training cannot mark another seat', r.status === 403);

    // Clients stay hidden from /api/state (tab removed; data server-side only)
    r = await req('GET', '/api/state', { cookie: timCookie });
    check('clients hidden from state payload', r.data.clients === undefined);

    // ETag polling: unchanged state returns 304
    const st1 = await fetch(BASE + '/api/state', { headers: { Cookie: timCookie } });
    const etag = st1.headers.get('etag'); await st1.text();
    const st2 = await fetch(BASE + '/api/state', { headers: { Cookie: timCookie, 'If-None-Match': etag } });
    check('unchanged state poll returns 304', !!etag && st2.status === 304);

    // Invalid meeting date rejected, not stored
    r = await req('POST', '/api/meetings', { cookie: timCookie, body: { title: 'Bad date', starts_at: 'not-a-date' } });
    check('invalid meeting date rejected (400)', r.status === 400);

    // Admin (Jimmy) can delete another seat's note; UI already offered it
    r = await req('POST', '/api/notes', { cookie: timCookie, body: { title: 'Admin delete me', body: 'x' } });
    const noteId = r.data.id;
    r = await req('DELETE', '/api/notes/' + noteId, { cookie: jimmyCookie });
    check('admin can delete another seat note', r.status === 200);

    // Uploaded HTML/SVG is neutralized to octet-stream (no stored XSS inline)
    r = await req('POST', '/api/files', { cookie: timCookie, body: { name: 'evil.html', type: 'text/html', data: Buffer.from('<script>alert(1)</script>').toString('base64') } });
    check('html upload type neutralized', r.status === 201 && r.data.type === 'application/octet-stream');
    const dl = await fetch(BASE + '/api/files/' + r.data.id, { headers: { Cookie: timCookie } });
    check('file download has nosniff + sandbox CSP', dl.headers.get('x-content-type-options') === 'nosniff' && /sandbox/.test(dl.headers.get('content-security-policy') || ''));
    await dl.text();

    // Index served gzipped with ETag
    const ix = await fetch(BASE + '/', { headers: { 'Accept-Encoding': 'gzip' } });
    check('index has ETag', !!ix.headers.get('etag')); await ix.text();

    // Persistence: data file written
    check('JSON storage persisted', fs.existsSync(dataFile) && JSON.parse(fs.readFileSync(dataFile, 'utf8')).messages.length === 2);
  } finally {
    srv.kill();
    try { fs.unlinkSync(dataFile); } catch {}
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
