// E2E-Test der Lernkiste: echte index.html in Chromium, Supabase-Endpunkte per Playwright-Route nachgebaut.
// Start: cd tests && npm install && node e2e.cjs   (Playwright muss installiert sein)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const UMD = fs.readFileSync(path.join(path.dirname(require.resolve('@supabase/supabase-js/package.json')), 'dist/umd/supabase.js'), 'utf8');
const SB = 'https://jzlhjbarhrjzffeguytd.supabase.co';

// ---------- Fake-Datenbank ----------
const uuid = () => require('crypto').randomUUID();
const berlin = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const db = { users: [], profiles: [], tasks: [], rounds: [], activity: [] };
const seed = [
  ['Mathe', 'Was ist 7 · 8?', ['54', '56', '64'], 1, '7 · 8 = 56.'],
  ['Mathe', 'Wie viele Grad hat ein rechter Winkel?', ['45', '90', '180', '360'], 1, null],
  ['Geografie', 'Hauptstadt von Frankreich?', ['Lyon', 'Paris', 'Marseille'], 1, 'Paris ist seit dem Mittelalter Hauptstadt.'],
  ['Geografie', 'Längster Fluss Deutschlands?', ['Rhein', 'Elbe', 'Donau'], 0, null],
  ['Englisch', '„Apfel“ auf Englisch?', ['pear', 'apple', 'plum'], 1, null],
  ['Naturwissenschaft', 'Chemisches Symbol für Wasser?', ['H2O', 'CO2', 'O2'], 0, null],
  ['Geschichte', 'Wann fiel die Berliner Mauer?', ['1961', '1989', '1990'], 1, '<b>9. November 1989</b>'],
];
for (const [topic, question, options, correct_index, explanation] of seed)
  db.tasks.push({ id: uuid(), author_id: null, kind: 'choice', topic, question, options, correct_index, explanation, accepted: null, number_value: null, tolerance: 0, created_at: new Date().toISOString() });
// Ein anderer Nutzer mit Punkten für die Bestenliste
const other = uuid();
db.profiles.push({ id: other, username: 'Mira', points: 120, streak: 4, best_streak: 6, last_day: berlin(), answered: 20, correct: 15, rounds: 4 });
db.profiles.push({ id: uuid(), username: '<img src=x onerror=alert(1)>', points: 30, streak: 0, best_streak: 1, last_day: '2026-01-01', answered: 5, correct: 2, rounds: 1 });

const jwt = (sub) => {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ sub, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, aud: 'authenticated' })}.sig`;
};
const sessionFor = (u) => ({ access_token: jwt(u.id), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r-' + u.id, user: userObj(u) });
const userObj = (u) => ({ id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, user_metadata: { username: u.username }, app_metadata: {}, created_at: new Date().toISOString() });
const uidFrom = (h) => { const t = (h.authorization || '').replace('Bearer ', ''); try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).sub; } catch { return null; } };
const leaderboard = () => db.profiles.map((p) => ({ ...p, current_streak: p.last_day && p.last_day >= addDays(berlin(), -1) ? p.streak : 0 }));
const pick = (o, cols) => Object.fromEntries(cols.map((c) => [c, o[c]]));
const pgErr = (status, message) => ({ status, body: { message, code: 'P0001' } });
const PUBLIC_TASK_COLS = ['id', 'author_id', 'topic', 'question', 'options', 'kind', 'created_at'];

function applyFilters(rows, q) {
  for (const [k, v] of q.entries()) {
    if (['select', 'order', 'limit', 'columns'].includes(k)) continue;
    const [op, ...rest] = v.split('.'); const val = rest.join('.');
    rows = rows.filter((r) => {
      const x = r[k];
      if (op === 'eq') return String(x) === val;
      if (op === 'gt') return Number(x) > Number(val);
      if (op === 'gte') return String(x) >= val;
      return true;
    });
  }
  const order = q.get('order');
  if (order) {
    const keys = order.split(',').map((s) => s.split('.'));
    rows = rows.slice().sort((a, b) => { for (const [c, dir] of keys) { const r = a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0; if (r) return dir === 'desc' ? -r : r; } return 0; });
  }
  if (q.get('limit')) rows = rows.slice(0, Number(q.get('limit')));
  return rows;
}

function rest(method, table, q, h, body, uid) {
  if (table.startsWith('rpc/')) return rpc(table.slice(4), body, uid);
  const sel = (q.get('select') || '*');
  if (table === 'tasks') {
    if (method === 'GET' && /correct_index|explanation|accepted|number_value|tolerance|\*/.test(sel)) return pgErr(401, 'permission denied for table tasks');
    if (method === 'GET') {
      let rows = applyFilters(db.tasks, q);
      return { body: rows.map((t) => ({ ...pick(t, PUBLIC_TASK_COLS), author: t.author_id ? { username: db.profiles.find((p) => p.id === t.author_id)?.username } : null })) };
    }
    if (!uid) return pgErr(401, 'permission denied');
    if (method === 'POST') {
      if ('author_id' in body) return pgErr(401, 'permission denied for table tasks');
      db.tasks.unshift({ id: uuid(), author_id: uid, created_at: new Date().toISOString(), kind: 'choice', options: [], accepted: null, number_value: null, tolerance: 0, ...body });
      return { status: 201, body: '' };
    }
    const id = (q.get('id') || '').slice(3);
    const t = db.tasks.find((x) => x.id === id && x.author_id === uid);
    if (method === 'PATCH') { if (t) Object.assign(t, body); return { status: 204, body: '' }; }
    if (method === 'DELETE') { if (t) db.tasks.splice(db.tasks.indexOf(t), 1); return { status: 204, body: '' }; }
  }
  if (table === 'profiles') {
    if (method === 'GET' || method === 'HEAD') {
      const rows = applyFilters(db.profiles, q);
      return { body: rows, count: rows.length };
    }
    if (method === 'PATCH') {
      if (Object.keys(body).some((k) => k !== 'username')) return pgErr(401, 'permission denied for table profiles');
      if (db.profiles.some((p) => p.id !== uid && p.username.toLowerCase() === body.username.toLowerCase())) return { status: 409, body: { message: 'duplicate key value violates unique constraint "profiles_username_lower_idx"', code: '23505' } };
      const p = db.profiles.find((x) => x.id === uid && q.get('id') === 'eq.' + uid); if (p) p.username = body.username;
      return { status: 204, body: '' };
    }
  }
  if (table === 'leaderboard') return { body: applyFilters(leaderboard(), q).map((r) => pick(r, sel.split(','))) };
  if (table === 'activity_days') return { body: applyFilters(db.activity.filter((a) => a.user_id === uid), q).map((a) => ({ day: a.day, rounds: a.rounds })) };
  return pgErr(404, 'not found ' + table);
}

function rpc(fn, a, uid) {
  if (fn === 'username_available') return { body: /^[A-Za-z0-9_.-]{3,20}$/.test(a.p_name) && !db.profiles.some((p) => p.username.toLowerCase() === a.p_name.toLowerCase()) };
  if (!uid) return pgErr(401, 'permission denied for function ' + fn);
  if (fn === 'my_tasks') return { body: db.tasks.filter((t) => t.author_id === uid) };
  if (fn === 'start_round') {
    const pool = db.tasks.filter((t) => !a.p_topic || t.topic === a.p_topic).sort(() => Math.random() - 0.5).slice(0, Math.min(Math.max(a.p_count || 5, 1), 10));
    if (!pool.length) return pgErr(400, 'Keine Aufgaben für dieses Thema');
    const r = { id: uuid(), user_id: uid, task_ids: pool.map((t) => t.id), answered: [], correct: 0, combo: 0, points: 0, finished_at: null };
    db.rounds.push(r);
    return { body: pool.map((t) => ({ round_id: r.id, task_id: t.id, topic: t.topic, question: t.question, options: t.options, kind: t.kind })) };
  }
  if (fn === 'submit_answer') {
    const r = db.rounds.find((x) => x.id === a.p_round && x.user_id === uid);
    if (!r) return pgErr(400, 'Runde nicht gefunden');
    if (r.finished_at) return pgErr(400, 'Runde ist bereits beendet');
    if (!r.task_ids.includes(a.p_task)) return pgErr(400, 'Aufgabe gehört nicht zu dieser Runde');
    if (r.answered.includes(a.p_task)) return pgErr(400, 'Aufgabe wurde schon beantwortet');
    const t = db.tasks.find((x) => x.id === a.p_task);
    let ok = false, solution = null;
    if (t && t.kind === 'number') {
      const v = String(a.p_text ?? '').replace(/\s/g, '').replace(',', '.');
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(v)) return pgErr(400, 'Bitte gib eine Zahl ein');
      ok = Math.abs(Number(v) - Number(t.number_value)) <= Number(t.tolerance);
      solution = String(t.number_value).replace('.', ',') + (Number(t.tolerance) > 0 ? ` (±${String(t.tolerance).replace('.', ',')})` : '');
    } else if (t && t.kind === 'text') {
      const n = (x) => String(x ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
      if (!n(a.p_text)) return pgErr(400, 'Bitte gib eine Antwort ein');
      ok = t.accepted.some((x) => n(x) === n(a.p_text)); solution = t.accepted[0];
    } else ok = !!t && a.p_choice === t.correct_index;
    let gained = 0, bonus = 0;
    if (ok) { r.combo++; r.correct++; gained = 10 + Math.min((r.combo - 1) * 2, 10); } else r.combo = 0;
    r.answered.push(a.p_task);
    const done = r.answered.length >= r.task_ids.length;
    if (done && r.correct === r.task_ids.length && r.task_ids.length >= 3) bonus = 20;
    r.points += gained + bonus;
    if (done) r.finished_at = new Date().toISOString();
    const p = db.profiles.find((x) => x.id === uid);
    p.points += gained + bonus; p.answered++; if (ok) p.correct++;
    if (done) {
      const today = berlin();
      const ns = p.last_day === today ? p.streak : p.last_day === addDays(today, -1) ? p.streak + 1 : 1;
      p.rounds++; p.streak = ns; p.best_streak = Math.max(p.best_streak, ns); p.last_day = today;
      const ad = db.activity.find((x) => x.user_id === uid && x.day === today);
      ad ? ad.rounds++ : db.activity.push({ user_id: uid, day: today, rounds: 1 });
    }
    return { body: { correct: ok, kind: t?.kind, solution, correct_index: t?.correct_index, explanation: t?.explanation, gained, bonus, combo: r.combo, round_points: r.points, round_correct: r.correct, finished: done, profile: { points: p.points, streak: p.streak, best_streak: p.best_streak, last_day: p.last_day } } };
  }
  return pgErr(404, 'no fn ' + fn);
}

function auth(method, p, q, body, uid) {
  if (p === 'signup') {
    if (db.users.some((u) => u.email === body.email)) return { status: 422, body: { msg: 'User already registered', code: 'user_already_exists' } };
    const u = { id: uuid(), email: body.email, password: body.password, username: body.data?.username };
    db.users.push(u);
    let base = (u.username || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 16); if (base.length < 3) base += 'lerner';
    db.profiles.push({ id: u.id, username: base, points: 0, streak: 0, best_streak: 0, last_day: null, answered: 0, correct: 0, rounds: 0 });
    return { body: sessionFor(u) };
  }
  if (p === 'token') {
    const u = q.get('grant_type') === 'password' ? db.users.find((x) => x.email === body.email && x.password === body.password)
      : db.users.find((x) => 'r-' + x.id === body.refresh_token);
    if (!u) return { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials', code: 'invalid_credentials' } };
    return { body: sessionFor(u) };
  }
  if (p === 'user') { const u = db.users.find((x) => x.id === uid); if (!u) return { status: 401, body: { msg: 'no user' } }; if (method === 'PUT' && body.password) u.password = body.password; return { body: userObj(u) }; }
  if (p === 'logout') return { status: 204, body: '' };
  if (p === 'recover') return { body: {} };
  return { status: 404, body: { msg: 'nope ' + p } };
}

// ---------- Statischer Server ----------
const server = http.createServer((req, res) => {
  let f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (f.endsWith('/')) f += 'index.html';
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end(); }
    const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); res.end(d);
  });
}).listen(3123);

const log = [];
const check = (cond, msg) => { log.push((cond ? 'OK   ' : 'FAIL ') + msg); if (!cond) process.exitCode = 1; };

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: Number(process.env.DSF || 1), hasTouch: true, colorScheme: process.env.SCHEME || 'light' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(m.text()); }); // 400 = absichtlich falsches Passwort
  page.on('dialog', (d) => { if (d.type() === 'alert') errors.push('ALERT: ' + d.message()); d.accept(); });

  await page.route('https://cdn.jsdelivr.net/**', (r) => r.fulfill({ contentType: 'text/javascript', body: UMD + '\nexport const createClient = supabase.createClient;' }));
  await page.route(SB + '/**', async (r) => {
    const req = r.request(), u = new URL(req.url()), h = req.headers();
    if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    let body = {}; try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch {}
    const uid = uidFrom(h);
    let out;
    if (u.pathname.startsWith('/auth/v1/')) out = auth(req.method(), u.pathname.slice(9), u.searchParams, body, uid);
    else out = rest(req.method(), u.pathname.slice(9), u.searchParams, h, body, uid);
    const headers = { 'access-control-allow-origin': '*', 'access-control-expose-headers': '*', 'content-type': 'application/json' };
    if (out.count !== undefined) headers['content-range'] = `0-${Math.max(out.count - 1, 0)}/${out.count}`;
    let b = out.body;
    if ((h.accept || '').includes('vnd.pgrst.object') && Array.isArray(b)) b = b[0] ?? null;
    const status = out.status || 200;
    r.fulfill({ status, headers, body: status === 204 || req.method() === 'HEAD' ? '' : typeof b === 'string' ? b : JSON.stringify(b) });
  });

  const shot = (n) => page.screenshot({ path: path.join(OUT, n + '.png') });
  await page.goto('http://localhost:3123/');
  await page.waitForSelector('form[data-form=login]');
  await shot('01-login');

  // Registrieren: Validierung
  await page.click('[data-act=auth-mode][data-mode=register]');
  await page.fill('#un', 'ab'); await page.fill('#em', 'kim@example.org'); await page.fill('#pw', 'geheim123');
  await page.click('form[data-form=register] button[type=submit]');
  check(await page.isVisible('.msg.e'), 'Benutzername zu kurz wird abgelehnt');
  check((await page.inputValue('#em')) === 'kim@example.org', 'Eingaben bleiben nach Fehlermeldung erhalten');
  await page.fill('#un', 'mira'); await page.click('form[data-form=register] button[type=submit]');
  await page.waitForTimeout(300);
  check(/vergeben/.test(await page.textContent('.msg.e')), 'Vergebener Benutzername (case-insensitiv) wird erkannt');
  await page.fill('#un', 'Kim'); await page.fill('#pw', 'kurz');
  await page.click('form[data-form=register] button[type=submit]');
  check(/8 Zeichen/.test(await page.textContent('.msg.e')), 'Passwort < 8 Zeichen wird abgelehnt');
  await page.fill('#pw', 'geheim123');
  await shot('02-register');
  await page.click('form[data-form=register] button[type=submit]');
  await page.waitForSelector('[data-act=start]');
  check((await page.textContent('h1')).includes('Kim'), 'Nach Registrierung angemeldet, Begrüßung mit Name');
  check(await page.isVisible('#nav a.on[href="#lernen"]'), 'Navigation aktiv: Lernen');
  await shot('03-lernen');

  // Thema wählen und Runde spielen
  await page.click('[data-act=topic][data-topic=Mathe]');
  check(await page.isVisible('.chip.on[data-topic=Mathe]'), 'Thema Mathe gewählt');
  await page.click('[data-act=topic][data-topic=Alle]');
  await page.click('[data-act=start]');
  await page.waitForSelector('.question');
  await shot('04-frage');
  // Antworten: erste per Taste 1, Rest per Klick auf die richtige Antwort, wo bekannt
  let answered = 0;
  for (let i = 0; i < 5; i++) {
    const q = await page.textContent('.question');
    const task = db.tasks.find((t) => t.question === q);
    const want = task.options[task.correct_index];
    const opts = await page.$$eval('.opt span:last-child', (els) => els.map((e) => e.textContent));
    const idx = i === 2 ? opts.findIndex((o) => o !== want) : opts.indexOf(want); // Frage 3 absichtlich falsch
    if (i === 0) await page.keyboard.press(String(idx + 1)); else await page.click(`.opt[data-i="${idx}"]`);
    await page.waitForSelector('.feedback');
    if (i === 2) {
      check(await page.isVisible('.opt.wrong') && await page.isVisible('.opt.right'), 'Falsche Antwort: rot markiert, richtige grün');
      await shot('05-falsch');
    }
    if (i === 1) {
      check((await page.textContent('.feedback .gain')).trim() === '+12', 'Combo: zweiter Treffer gibt 12 Punkte');
      await page.keyboard.press('3'); // darf nach Antwort nichts mehr ändern
    }
    if (task.explanation && task.explanation.startsWith('<b>')) check(!(await page.$('.feedback b')) && (await page.textContent('.feedback')).includes('<b>'), 'Erklärung wird maskiert (kein HTML)');
    answered++;
    await page.keyboard.press('ArrowRight');
  }
  await page.waitForSelector('.review');
  await shot('06-auswertung');
  const me = db.profiles.find((p) => p.username === 'Kim');
  check(me.answered === 5 && me.rounds === 1 && me.streak === 1, `Server-Zähler: 5 beantwortet, 1 Runde, Streak 1 (ist ${me.answered}/${me.rounds}/${me.streak})`);
  check(me.points === 10 + 12 + 0 + 10 + 12, `Punkte 44 (ist ${me.points})`);
  await page.waitForTimeout(300);
  check((await page.textContent('.top')).includes('44'), 'Kopfzeile zeigt aktualisierte Punkte');

  // Bestenliste
  await page.click('#nav a[href="#bestenliste"]');
  await page.waitForSelector('.lb');
  check(await page.isVisible('.lb li.me'), 'Eigener Eintrag hervorgehoben');
  check(!(await page.$('.lb img')), 'Benutzername mit HTML wird maskiert');
  const names = await page.$$eval('.lb .nm', (e) => e.map((x) => x.textContent));
  check(names[0] === 'Mira' && names[1] === 'Kim', 'Reihenfolge nach Punkten');
  check((await page.textContent('.top')).includes('#2'), 'Rang #2 im Kopf');
  await shot('07-bestenliste');
  await page.click('[data-act=lbmode][data-mode=streak]');
  const sn = await page.$$eval('.lb .nm', (e) => e.map((x) => x.textContent));
  check(sn[0] === 'Mira' && sn.length === 2, 'Streak-Liste: nur aktive Streaks, Mira vorn');

  // Aufgaben
  await page.click('#nav a[href="#aufgaben"]');
  await page.waitForSelector('#tasklist article');
  check(!(await page.$('[data-act=edit-task]')), 'Keine Bearbeiten-Buttons bei fremden Aufgaben');
  await page.click('[data-act=new-task]');
  await page.fill('#t-topic', 'Biologie');
  await page.fill('#t-q', 'Wie viele Beine hat eine Spinne?');
  const opt = await page.$$('input[name=opt]');
  await opt[0].fill('6'); await opt[1].fill('8'); await opt[2].fill('10');
  await page.click('[data-act=add-opt]');
  check((await page.$$('input[name=opt]')).length === 5, 'Antwort hinzufügen');
  check((await page.inputValue('#t-q')) === 'Wie viele Beine hat eine Spinne?', 'Eingaben bleiben beim Hinzufügen erhalten');
  await page.click('button[name=then][value=done]');
  check(/1–140|richtige/.test(await page.textContent('.msg.e')), 'Leere Antworten / fehlende Lösung werden gemeldet');
  await page.click('[data-act=del-opt][data-i="4"]'); await page.click('[data-act=del-opt][data-i="3"]');
  await page.check('input[name=correct][value="1"]');
  await page.fill('#t-ex', 'Spinnen sind Spinnentiere mit acht Beinen.');
  await shot('08-editor');
  await page.click('button[name=then][value=done]');
  await page.waitForSelector('[data-act=edit-task]');
  check(db.tasks.some((t) => t.question.includes('Spinne') && t.correct_index === 1 && t.options.length === 3), 'Aufgabe gespeichert (3 Antworten, richtige = 8)');
  await page.fill('[data-input=search]', 'spinne');
  check((await page.$$('#tasklist article')).length === 1, 'Suche findet eigene Aufgabe');
  await shot('09-aufgaben');
  await page.click('[data-act=edit-task]');
  await page.fill('#t-q', 'Wie viele Beine hat eine Kreuzspinne?');
  await page.click('button[name=then][value=done]');
  await page.waitForSelector('[data-act=edit-task]');
  check(db.tasks.some((t) => t.question === 'Wie viele Beine hat eine Kreuzspinne?'), 'Aufgabe bearbeitet');
  await page.fill('[data-input=search]', '');
  await page.click('[data-act=tfilter][data-f=meine]');
  check((await page.$$('#tasklist article')).length === 1, 'Filter „Meine“');

  // Neues Thema mit Zahl- und Wortaufgaben, „Speichern & nächste“
  await page.goto('http://localhost:3123/#aufgaben'); await page.waitForSelector('[data-act=new-task]');
  await page.click('[data-act=new-task]');
  await page.selectOption('#t-topicsel', '__new');
  check(await page.isVisible('#t-topic'), 'Neues Thema: Eingabefeld erscheint');
  await page.fill('#t-topic', 'Betriebssysteme');
  await page.click('[data-act=set-kind][data-kind=number]');
  check((await page.inputValue('#t-topic')) === 'Betriebssysteme', 'Thema bleibt beim Typwechsel erhalten');
  await page.fill('#t-q', 'Mittlere Wartezeit bei FCFS in ms?');
  await page.fill('#t-num', '7,25'); await page.fill('#t-tol', '0,1');
  await page.click('button[name=then][value=more]');
  await page.waitForSelector('.msg.s');
  check(/Betriebssysteme.*1 Aufgabe/.test(await page.textContent('.msg.s')), 'Speichern & nächste: Bestätigung mit Anzahl');
  check((await page.inputValue('#t-topicsel')) === 'Betriebssysteme' && (await page.inputValue('#t-q')) === '', 'Nächste Aufgabe: gleiches Thema, leere Frage');
  check(db.tasks.some((t) => t.kind === 'number' && t.number_value === 7.25 && t.tolerance === 0.1 && t.options.length === 0), 'Zahlaufgabe gespeichert (7.25 ± 0.1)');
  await page.click('[data-act=set-kind][data-kind=text]');
  await page.fill('#t-q', 'Wie heißt der Kern des Betriebssystems?');
  await page.fill('#t-acc', 'Kernel'); await page.fill('#t-alt', 'Kern\nkernel');
  await page.click('button[name=then][value=more]');
  await page.waitForSelector('.msg.s');
  check(db.tasks.some((t) => t.kind === 'text' && t.accepted.join('|') === 'Kernel|Kern'), 'Wortaufgabe gespeichert (Duplikate entfernt)');
  await page.click('[data-act=set-kind][data-kind=choice]');
  await page.fill('#t-q', 'Welcher Kernel hat möglichst viel im Kernel?');
  const o2 = await page.$$('input[name=opt]'); await o2[0].fill('Monolithisch'); await o2[1].fill('Mikrokernel');
  await page.click('[data-act=del-opt][data-i="3"]'); await page.click('[data-act=del-opt][data-i="2"]');
  await page.check('input[name=correct][value="0"]');
  await page.click('button[name=then][value=done]');
  await page.waitForSelector('.topic-group');
  const heads = await page.$$eval('.topic-head h2', (e) => e.map((x) => x.textContent));
  check(heads.some((h) => /Betriebssysteme.*3 Aufgaben/.test(h)), 'Aufgabenliste nach Thema gruppiert');
  await shot('12-themen');
  // Thema lernen
  await page.click('.topic-group:has(h2:text("Betriebssysteme")) [data-act=learn-topic]');
  await page.waitForSelector('.question');
  for (let i = 0; i < 3; i++) {
    const q = await page.textContent('.question');
    const t = db.tasks.find((x) => x.question === q);
    check(t.topic === 'Betriebssysteme', `Runde nur aus dem Thema (${i + 1})`);
    if (t.kind === 'number') {
      await page.fill('#answer', 'abc'); await page.keyboard.press('Enter');
      await page.waitForTimeout(200);
      check(!(await page.$('.feedback')) && await page.isVisible('#toast'), 'Zahl: ungültige Eingabe wird abgefangen');
      await page.fill('#answer', '7,3'); await page.keyboard.press('Enter');
      await page.waitForSelector('.feedback');
      check(await page.isVisible('.feedback.r') && await page.isVisible('.big-input.right'), 'Zahl 7,3 innerhalb der Toleranz richtig');
      await shot('13-zahl');
    } else if (t.kind === 'text') {
      await page.fill('#answer', '  KERN '); await page.click('form[data-form=answer] button');
      await page.waitForSelector('.feedback');
      check(await page.isVisible('.feedback.r'), 'Wort: alternative Schreibweise, Groß/Klein egal');
    } else {
      const opts = await page.$$eval('.opt span:last-child', (els) => els.map((e) => e.textContent));
      await page.click(`.opt[data-i="${opts.indexOf('Mikrokernel')}"]`);
      await page.waitForSelector('.feedback');
      check(/Monolithisch/.test(await page.textContent('.feedback')), 'Multiple Choice im Thema: Lösung angezeigt');
    }
    await page.keyboard.press('ArrowRight');
  }
  await page.waitForSelector('.review');
  check((await page.textContent('.review')).includes('Richtig: Monolithisch'), 'Auswertung zeigt Lösungen');
  // Bearbeiten einer Zahlaufgabe lädt die Werte
  await page.goto('http://localhost:3123/#aufgaben'); await page.waitForSelector('.topic-group');
  const numTask = db.tasks.find((t) => t.kind === 'number');
  await page.click(`[data-act=edit-task][data-id="${numTask.id}"]`);
  check((await page.inputValue('#t-num')) === '7,25' && (await page.inputValue('#t-tol')) === '0,1', 'Zahlaufgabe bearbeiten: Werte geladen');
  await page.click('[data-act=cancel-edit]');

  // Bestätigungsseite
  await page.goto('http://localhost:3123/?bestaetigt=1');
  await page.waitForSelector('text=E-Mail bestätigt!');
  await page.waitForTimeout(300);
  check((await page.textContent('#app')).includes('Kim') && await page.isHidden('#nav'), 'Bestätigungsseite mit Name, ohne Navigation');
  await shot('14-bestaetigt');
  await page.click('[data-act=confirm-done]');
  await page.waitForSelector('[data-act=start]');
  check(!page.url().includes('bestaetigt'), 'Nach „Los geht’s“: URL bereinigt, Lernen');
  await page.goto('http://localhost:3123/?bestaetigt=1#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  await page.waitForSelector('text=Link ungültig');
  check(await page.isVisible('form[data-form=resend]'), 'Abgelaufener Link: Formular für neuen Link');
  await page.goto('http://localhost:3123/#profil');

  // Profil
  await page.waitForSelector('#nav a[href="#profil"]');
  await page.waitForSelector('.cal');
  const st = await page.textContent('#profstats');
  check(st.includes('75%') && st.includes('eigene Aufgaben'), 'Profil: Trefferquote 75 % (6/8)');
  check((await page.$$('.cal .d')).length === 28 && !!(await page.$('.cal .d.today.a2')), 'Kalender: 28 Tage, heute 2 Runden');
  await shot('10-profil');
  await page.fill('#nu', 'Mira');
  await page.click('form[data-form=username] button[type=submit]');
  await page.waitForSelector('.msg.e');
  check(/vergeben/.test(await page.textContent('.msg.e')), 'Benutzername ändern: vergeben');
  await page.fill('#nu', 'Kim_2');
  await page.click('form[data-form=username] button[type=submit]');
  await page.waitForSelector('.msg.s');
  check(me.username === 'Kim_2' && (await page.textContent('h1')) === 'Kim_2', 'Benutzername geändert');

  // Abmelden / Anmelden
  await page.click('[data-act=logout]');
  await page.waitForSelector('form[data-form=login]');
  check(await page.isHidden('#nav'), 'Nach Abmelden: Anmeldeansicht ohne Navigation');
  await page.fill('#em', 'kim@example.org'); await page.fill('#pw', 'falsch123');
  await page.click('form[data-form=login] button[type=submit]');
  await page.waitForSelector('.msg.e');
  check(/falsch/.test(await page.textContent('.msg.e')), 'Falsches Passwort: deutsche Meldung');
  await page.fill('#pw', 'geheim123');
  await page.click('form[data-form=login] button[type=submit]');
  await page.waitForSelector('#nav:not([hidden])');
  await page.goto('http://localhost:3123/#lernen');
  await page.waitForSelector('[data-act=start]');
  check((await page.textContent('.top')).includes(String(db.profiles.find((p) => p.username === 'Kim_2').points)), 'Session bleibt nach Neuladen erhalten');
  check(true, 'Wieder angemeldet');

  // iPad hochkant und dunkel
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.click('[data-act=start]');
  await page.waitForSelector('.question');
  await page.keyboard.press('1');
  await page.waitForSelector('.feedback');
  await shot('11-dunkel-hochkant');

  check(errors.length === 0, 'Keine JS-Fehler/Alerts: ' + JSON.stringify(errors));
  console.log(log.join('\n'));
  console.log('Screenshots: ' + OUT);
  await browser.close(); server.close();
})().catch((e) => { console.error(e); console.log(log.join('\n')); process.exit(1); });
