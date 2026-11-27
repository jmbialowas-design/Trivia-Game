// Trivia Night — a zero-dependency multiplayer trivia server.
// Run:  node server.js        (Node 18 or newer)
// Host screen URL (with its secret key) is printed when it starts.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const BANK = require('./bank');

const PORT = Number(process.env.PORT) || 3000;
const HOST_KEY = process.env.HOST_KEY || crypto.randomBytes(4).toString('hex');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const AI_MODEL = process.env.TRIVIA_MODEL || 'claude-sonnet-5-5';
const QFILE = path.join(__dirname, 'questions.json');
const PUB = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;
const SERVABLE = new Set(['play.html', 'host.html', 'qrcode.js']);
const LEVELS = ['easy', 'medium', 'hard'];

// ---------- questions ----------
function cleanQ(x) {
  if (!x || typeof x.q !== 'string' || !x.q.trim()) return null;
  const options = Array.isArray(x.options)
    ? x.options.map(o => String(o).trim().slice(0, 200)).filter(Boolean).slice(0, 6) : [];
  const type = options.length >= 2 ? 'mc' : 'text';
  let answer;
  if (type === 'mc') answer = Number.isInteger(x.answer) && x.answer >= 0 && x.answer < options.length ? x.answer : 0;
  else answer = String(x.answer ?? '').trim().slice(0, 200);
  const out = { q: x.q.trim().slice(0, 500), type, options: type === 'mc' ? options : [], answer };
  if (x.level && LEVELS.includes(x.level)) out.level = x.level;
  if (x.subject) out.subject = String(x.subject).slice(0, 80);
  return out;
}
function loadQuestions() {
  try { const q = JSON.parse(fs.readFileSync(QFILE, 'utf8')); return Array.isArray(q) ? q.map(cleanQ).filter(Boolean) : []; }
  catch { return []; }
}
function saveQuestions() {
  try { fs.writeFileSync(QFILE, JSON.stringify(questions, null, 2)); } catch (e) { console.warn('Could not save questions.json:', e.message); }
}
let questions = loadQuestions();

const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function fromEntry(e, subject, level) {
  const [q, right, ...wrong] = e;
  const options = shuffle([right, ...wrong]);
  return { q, type: 'mc', options, answer: options.indexOf(right), subject, level };
}

function buildFromBank(subject, difficulty, count) {
  const subjects = subject === 'Mixed' ? Object.keys(BANK) : [subject];
  const levels = difficulty === 'mixed' ? LEVELS : [difficulty];
  const pools = {};
  for (const lv of levels) pools[lv] = shuffle(subjects.flatMap(s => (BANK[s]?.[lv] || []).map(e => [e, s])));
  const picked = [];
  if (difficulty === 'mixed') {
    // roughly a third each, ordered easy → hard
    const per = [Math.ceil(count / 3), Math.ceil((count - Math.ceil(count / 3)) / 2)];
    per.push(count - per[0] - per[1]);
    LEVELS.forEach((lv, i) => picked.push(...pools[lv].splice(0, per[i]).map(([e, s]) => fromEntry(e, s, lv))));
    // top up from any level if a pool ran short
    for (const lv of LEVELS) while (picked.length < count && pools[lv].length) { const [e, s] = pools[lv].shift(); picked.push(fromEntry(e, s, lv)); }
  } else {
    picked.push(...pools[difficulty].slice(0, count).map(([e, s]) => fromEntry(e, s, difficulty)));
  }
  return picked;
}

async function buildWithAI(subject, difficulty, count) {
  const levelText = difficulty === 'mixed' ? 'a mix of easy, medium and hard, ordered from easiest to hardest' : difficulty;
  const prompt = `Write ${count} multiple-choice trivia questions about "${subject}". Difficulty: ${levelText}.
Rules: each question has exactly 4 short answer options and exactly one correct answer; facts must be accurate and not likely to change over time; no trick questions; no duplicate questions.
Reply with ONLY a JSON array, no other text, in this shape:
[{"q":"question text","correct":"the right answer","wrong":["wrong 1","wrong 2","wrong 3"],"level":"easy|medium|hard"}]`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: AI_MODEL, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] })
  });
  if (!r.ok) throw new Error(`AI request failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const data = await r.json();
  const text = (data.content || []).map(c => c.text || '').join('');
  const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
  const arr = JSON.parse(json);
  return arr.filter(x => x && x.q && x.correct && Array.isArray(x.wrong) && x.wrong.length >= 1)
    .slice(0, count)
    .map(x => fromEntry([String(x.q), String(x.correct), ...x.wrong.slice(0, 3).map(String)], subject,
      LEVELS.includes(x.level) ? x.level : (difficulty === 'mixed' ? undefined : difficulty)))
    .map(cleanQ).filter(Boolean);
}

if (!questions.length && !fs.existsSync(QFILE)) { questions = buildFromBank('Mixed', 'mixed', 10); saveQuestions(); }

// ---------- game state ----------
const players = new Map(); // id -> {id, token, name, joinedAt}
let game, answers;          // answers[qi] = [{pid, choice, at, ms, override}]
function resetGame() {
  game = { id: crypto.randomBytes(3).toString('hex'), status: 'lobby', qi: -1, openedAt: 0, locked: false, qs: null, revealed: [] };
  answers = [];
}
resetGame();

const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]/g, '');
function isCorrect(rec, q) {
  if (rec.override === true || rec.override === false) return rec.override;
  if (q.type === 'mc') return rec.choice === q.answer;
  return String(q.answer).split('|').map(norm).filter(Boolean).includes(norm(rec.choice));
}
function leaderboard() {
  const rows = [...players.values()].map(p => ({ id: p.id, name: p.name, score: 0, time: 0 }));
  const byId = new Map(rows.map(r => [r.id, r]));
  (game.qs || []).forEach((q, qi) => {
    if (!game.revealed[qi]) return;
    for (const rec of answers[qi] || []) {
      const r = byId.get(rec.pid);
      if (r && isCorrect(rec, q)) { r.score += 1; r.time += rec.ms; }
    }
  });
  rows.sort((a, b) => b.score - a.score || a.time - b.time || a.name.localeCompare(b.name));
  rows.forEach((r, i) => { r.rank = i > 0 && rows[i - 1].score === r.score && rows[i - 1].time === r.time ? rows[i - 1].rank : i + 1; });
  return rows;
}
const answerText = (q, choice) => q.type === 'mc' ? q.options[choice] : String(choice);
const correctText = q => q.type === 'mc' ? q.options[q.answer] : String(q.answer).split('|')[0];

function playerView(p) {
  const g = game, q = g.qs && g.qs[g.qi];
  const v = { status: g.status, gameId: g.id, qi: g.qi, total: g.qs ? g.qs.length : 0, locked: g.locked,
    playerCount: players.size, me: { id: p.id, name: p.name } };
  if (q && (g.status === 'question' || g.status === 'reveal')) {
    const recs = answers[g.qi] || [];
    const i = recs.findIndex(r => r.pid === p.id);
    v.question = { q: q.q, type: q.type, options: q.options, level: q.level || null };
    v.mine = i >= 0 ? { choice: recs[i].choice, order: i + 1, ms: recs[i].ms } : null;
    v.answeredCount = recs.length;
    if (g.status === 'reveal') v.reveal = { answer: q.type === 'mc' ? q.answer : null, text: correctText(q), correct: i >= 0 && isCorrect(recs[i], q) };
  }
  if (g.status === 'reveal' || g.status === 'done') {
    const lb = leaderboard();
    const me = lb.find(r => r.id === p.id);
    v.me.score = me ? me.score : 0; v.me.rank = me ? me.rank : null;
    v.leaderboard = lb.slice(0, 10).map(r => ({ name: r.name, score: r.score, rank: r.rank, me: r.id === p.id }));
  }
  return v;
}
function hostView(joinUrl) {
  const g = game, q = g.qs && g.qs[g.qi];
  const lb = leaderboard();
  const online = new Set([...clients].filter(c => c.role === 'player').map(c => c.pid));
  const v = { status: g.status, qi: g.qi, total: g.qs ? g.qs.length : questions.length, locked: g.locked, joinUrl,
    questions, ai: !!API_KEY, subjects: Object.keys(BANK),
    players: lb.map(r => ({ ...r, online: online.has(r.id) })) };
  if (q) {
    const recs = answers[g.qi] || [];
    v.question = q;
    v.submissions = recs.map((r, i) => ({ order: i + 1, pid: r.pid, name: players.get(r.pid)?.name || '(left)',
      answer: answerText(q, r.choice), choice: r.choice, ms: r.ms, correct: isCorrect(r, q), overridden: r.override === true || r.override === false }));
    if (q.type === 'mc') v.counts = q.options.map((_, i) => recs.filter(r => r.choice === i).length);
    const done = new Set(recs.map(r => r.pid));
    v.waiting = [...players.values()].filter(p => !done.has(p.id)).map(p => p.name);
  }
  return v;
}

// ---------- realtime (Server-Sent Events) ----------
const clients = new Set(); // {res, role, pid, joinUrl}
function push(c) {
  if (c.role === 'player') {
    const p = players.get(c.pid);
    if (!p) { c.res.write('event: gone\ndata: {}\n\n'); return; }
    c.res.write(`data: ${JSON.stringify(playerView(p))}\n\n`);
  } else c.res.write(`data: ${JSON.stringify(hostView(c.joinUrl))}\n\n`);
}
let pending = false;
function broadcast() {
  if (pending) return; pending = true;
  setImmediate(() => { pending = false; for (const c of clients) { try { push(c); } catch {} } });
}
setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch {} } }, 20000);

function lanIp() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return i.address;
  return 'localhost';
}
function joinUrlFor(req) {
  if (PUBLIC_URL) return PUBLIC_URL + '/';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const proto = req.headers['x-forwarded-proto'] || 'http';
  if (host && !/^(localhost|127\.|\[::1\])/.test(host)) return `${proto}://${host}/`;
  return `http://${lanIp()}:${PORT}/`;
}

// ---------- HTTP ----------
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((ok, bad) => {
    let s = ''; req.on('data', d => { s += d; if (s.length > 1e6) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { bad(new Error('bad json')); } });
  });
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml' };
function serveFile(res, name) {
  if (!SERVABLE.has(name)) { res.writeHead(404); return res.end('Not found'); }
  const f = path.join(PUB, name);
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
}

async function hostAction(action, b, res) {
  if (action === 'start') {
    if (!questions.length) return json(res, 400, { error: 'Add some questions first.' });
    resetGame(); game.qs = JSON.parse(JSON.stringify(questions));
  }
  const g = game;
  const nextOpen = qi => { g.qi = qi; g.status = 'question'; g.openedAt = Date.now(); g.locked = false; answers[qi] = answers[qi] || []; };
  switch (action) {
    case 'start': nextOpen(0); break;
    case 'lock': if (g.status === 'question') g.locked = !g.locked; break;
    case 'reveal': if (g.status === 'question') { g.status = 'reveal'; g.locked = true; g.revealed[g.qi] = true; } break;
    case 'next':
      if (!g.qs) break;
      if (g.status === 'question') { g.revealed[g.qi] = true; }
      if (g.qi + 1 < g.qs.length) nextOpen(g.qi + 1); else g.status = 'done';
      break;
    case 'end': if (g.qs) { if (g.qi >= 0) g.revealed[g.qi] = true; g.status = 'done'; } break;
    case 'reset': resetGame(); break;
    case 'mark': {
      const rec = (answers[g.qi] || []).find(r => r.pid === b.pid);
      if (rec) rec.override = b.correct === null ? undefined : !!b.correct;
      break;
    }
    case 'kick': players.delete(b.pid); answers.forEach((list, i) => { if (list) answers[i] = list.filter(r => r.pid !== b.pid); }); break;
    case 'questions':
      if (!Array.isArray(b.questions)) return json(res, 400, { error: 'questions must be a list' });
      questions = b.questions.map(cleanQ).filter(Boolean).slice(0, 200); saveQuestions(); break;
    case 'generate': {
      const count = Math.max(1, Math.min(50, parseInt(b.count, 10) || 10));
      const difficulty = ['easy', 'medium', 'hard', 'mixed'].includes(b.difficulty) ? b.difficulty : 'mixed';
      const subject = String(b.subject || 'Mixed').trim().slice(0, 80) || 'Mixed';
      let made, note = '';
      if (subject === 'Mixed' || BANK[subject]) {
        made = buildFromBank(subject, difficulty, count);
        if (made.length < count) note = `The built-in bank only had ${made.length} questions for that choice.`;
      } else {
        if (!API_KEY) return json(res, 400, { error: 'Custom subjects need an Anthropic API key (see README). Pick a built-in subject, or import your own questions.' });
        try { made = await buildWithAI(subject, difficulty, count); }
        catch (e) { return json(res, 502, { error: 'Could not generate questions: ' + e.message }); }
        if (!made.length) return json(res, 502, { error: 'The AI reply had no usable questions. Try again.' });
      }
      questions = b.mode === 'append' ? questions.concat(made).slice(0, 200) : made;
      saveQuestions(); broadcast();
      return json(res, 200, { ok: true, added: made.length, note });
    }
    default: return json(res, 404, { error: 'unknown action' });
  }
  broadcast(); json(res, 200, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/' || p === '/play') return serveFile(res, 'play.html');
      if (p === '/host') return serveFile(res, 'host.html');
      if (p === '/ping') return json(res, 200, { ok: true });
      if (p === '/events') {
        const role = url.searchParams.get('role');
        if (role === 'host' && url.searchParams.get('key') !== HOST_KEY) { res.writeHead(403); return res.end(); }
        const c = { res, role: role === 'host' ? 'host' : 'player', pid: url.searchParams.get('pid'), joinUrl: joinUrlFor(req) };
        if (c.role === 'player') { const pl = players.get(c.pid); if (!pl || pl.token !== url.searchParams.get('token')) c.pid = null; }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write('retry: 2000\n\n');
        clients.add(c); push(c); broadcast();
        req.on('close', () => { clients.delete(c); broadcast(); });
        return;
      }
      return serveFile(res, p.slice(1));
    }
    if (req.method === 'POST') {
      const b = await body(req);
      if (p === '/api/join') {
        let name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
        if (!name) return json(res, 400, { error: 'Please enter a name.' });
        const taken = new Set([...players.values()].map(x => x.name.toLowerCase()));
        let n = 2, base = name; while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
        const pl = { id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(12).toString('hex'), name, joinedAt: Date.now() };
        players.set(pl.id, pl); broadcast();
        return json(res, 200, { pid: pl.id, token: pl.token, name });
      }
      if (p === '/api/answer') {
        const pl = players.get(b.pid);
        if (!pl || pl.token !== b.token) return json(res, 403, { error: 'Please rejoin.' });
        const g = game, q = g.qs && g.qs[g.qi];
        if (g.status !== 'question' || !q) return json(res, 409, { error: 'No question is open.' });
        if (g.locked) return json(res, 409, { error: 'Answers are locked.' });
        if (b.qi !== g.qi) return json(res, 409, { error: 'That question has closed.' });
        const list = answers[g.qi];
        if (list.some(r => r.pid === pl.id)) return json(res, 409, { error: 'You already answered.' });
        let choice;
        if (q.type === 'mc') { choice = Number(b.choice); if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return json(res, 400, { error: 'Pick an answer.' }); }
        else { choice = String(b.choice || '').trim().slice(0, 100); if (!choice) return json(res, 400, { error: 'Type an answer.' }); }
        const at = Date.now();
        list.push({ pid: pl.id, choice, at, ms: at - g.openedAt });
        broadcast();
        return json(res, 200, { ok: true, order: list.length });
      }
      const m = p.match(/^\/api\/host\/([a-z]+)$/);
      if (m) {
        if (b.key !== HOST_KEY) return json(res, 403, { error: 'Wrong host key.' });
        return hostAction(m[1], b, res);
      }
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { json(res, 400, { error: e.message }); }
});

server.listen(PORT, () => {
  const base = PUBLIC_URL || `http://${lanIp()}:${PORT}`;
  console.log('\n  Trivia Night is running.\n');
  console.log(`  Host screen (keep this private):  http://localhost:${PORT}/host?key=${HOST_KEY}`);
  console.log(`  Players join at:                  ${base}/`);
  console.log(`  Custom AI subjects:               ${API_KEY ? 'on' : 'off (set ANTHROPIC_API_KEY to enable)'}\n`);
});
