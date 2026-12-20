const express = require('express'), http = require('http'), crypto = require('crypto'), fs = require('fs');
const { WebSocketServer } = require('ws');
const TOKEN = process.env.BOT_TOKEN || '';
const FILE = process.env.STATS_FILE || 'stats.json';
let stats = {}; try { stats = JSON.parse(fs.readFileSync(FILE)); } catch {}
// Постоянное хранение: Upstash Redis (бесплатно). Без него рейтинг лежит в файле и может сбрасываться при перезапуске.
const RURL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, ''), RTOK = process.env.UPSTASH_REDIS_REST_TOKEN || '';
let redisReady = !RURL;
const rcall = (path, body) => fetch(RURL + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + RTOK }, body: body && JSON.stringify(body) }).then(r => r.json());
async function loadStats() {
  if (!RURL) return;
  try {
    const r = await rcall('/get/stats');
    if (r.result) stats = JSON.parse(r.result);
    redisReady = true;
    if (!r.result && Object.keys(stats).length) save();
  } catch (e) { console.log('Redis недоступен, повтор через 10 с:', e.message); setTimeout(loadStats, 10000); }
}
function save() {
  const s = JSON.stringify(stats); fs.writeFile(FILE, s, () => {});
  if (RURL && redisReady) rcall('', ['SET', 'stats', s]).catch(e => console.log('Redis save error:', e.message));
}
loadStats();

const app = express();
app.use(express.static(__dirname + '/public'));
app.get('/health', (q, r) => r.send('ok'));
app.get('/config', (q, r) => r.json({ bot: process.env.BOT_USERNAME || '', app: process.env.APP_NAME || '' }));
// Красивое приглашение: готовое сообщение с картинкой, текстом и кнопкой «Играть» (Bot API: savePreparedInlineMessage)
app.post('/invite', express.json(), async (req, res) => {
  const u = auth(req.body && req.body.init), room = req.body && req.body.room;
  if (!u || !TOKEN || !BASE || !/^[A-Za-z0-9_-]{4,16}$/.test(room || '')) return res.status(400).json({});
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const url = BOT && APPN ? `https://t.me/${BOT}/${APPN}?startapp=${room}` : `${BASE}/?room=${room}`;
  const r = await tgApi('savePreparedInlineMessage', {
    user_id: Number(u.id), allow_user_chats: true, allow_group_chats: true, allow_bot_chats: false, allow_channel_chats: false,
    result: {
      type: 'photo', id: 'inv' + room, photo_url: BASE + '/invite.jpg', thumbnail_url: BASE + '/invite.jpg', photo_width: 1280, photo_height: 720, title: 'Бильярд',
      caption: `🎱 <b>${esc(u.name)}</b> зовёт вас сыграть в бильярд!\nПартия в американский пул на двоих. Нажмите «Играть».`,
      parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: 'Играть', url }]] }
    }
  });
  if (!r.ok) console.log('savePreparedInlineMessage error:', r.description);
  res.json(r.ok ? { id: r.result.id } : {});
});
const srv = http.createServer(app);
const wss = new WebSocketServer({ server: srv });

// Проверка подписи Telegram. Без BOT_TOKEN работает тестовый режим (для запуска на компьютере).
function auth(init) {
  try {
    const p = new URLSearchParams(init || '');
    if (!TOKEN) {
      const u = p.get('user') ? JSON.parse(p.get('user')) : null;
      return u ? { id: String(u.id), name: u.first_name || 'Игрок' } : { id: 'g' + Math.random().toString(36).slice(2, 7), name: 'Гость' };
    }
    const hash = p.get('hash'); p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
    const u = JSON.parse(p.get('user'));
    return { id: String(u.id), name: u.first_name || 'Игрок' };
  } catch { return null; }
}

const rooms = new Map();
const send = (w, o) => w && w.readyState === 1 && w.send(JSON.stringify(o));
function info(r) {
  if (r.p[0] && r.p[1] && !r.started && !r.tossDone && !r.toss) r.toss = { caller: r.lastWin == null ? 1 : 1 - r.lastWin };
  r.p.forEach((x, i) => x && send(x.ws, { t: 'state', me: i, names: r.p.map(y => y && y.user.name), first: r.first, snap: r.snap, online: r.p.map(y => !!(y && y.ws)), toss: r.toss }));
}

function record(r, win) {
  const [w, l] = [r.p[win], r.p[1 - win]]; if (!w || !l) return;
  for (const [a, b, k] of [[w.user, l.user, 'w'], [l.user, w.user, 'l']]) {
    const s = stats[a.id] ||= { name: a.name, w: 0, l: 0, opp: [] };
    s.name = a.name; if (s.pts == null) s.pts = s.w * 10; s[k]++; if (k === 'w') s.pts += 10; if (!s.opp.includes(b.id)) s.opp.push(b.id);
  }
  save();
}

wss.on('connection', ws => {
  let room = null, me = -1;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'stats') {
      const u = auth(m.init); if (!u) return;
      const P = x => x.pts ?? x.w * 10, row = (id, x) => ({ name: x.name, w: x.w, l: x.l, pts: P(x), me: id === u.id });
      const by = (a, b) => b.pts - a.pts || a.l - b.l;
      const mine = stats[u.id];
      const friends = [u.id, ...(mine ? mine.opp : [])].map(id => stats[id] && row(id, stats[id])).filter(Boolean);
      if (!friends.some(x => x.me)) friends.push({ name: u.name, w: 0, l: 0, pts: 0, me: true });
      friends.sort(by);
      const sorted = Object.entries(stats).map(([id, x]) => row(id, x)).sort(by).map((x, i) => ({ ...x, rank: i + 1 }));
      const all = sorted.slice(0, 30), meRow = sorted.find(x => x.me);
      if (meRow && meRow.rank > 30) all.push(meRow);
      return send(ws, { t: 'stats', friends, all });
    }
    if (m.t === 'join') {
      const user = auth(m.init); if (!user) return send(ws, { t: 'err' });
      if (!/^[A-Za-z0-9_-]{4,16}$/.test(m.room || '')) return;
      if (!rooms.has(m.room)) rooms.set(m.room, { id: m.room, p: [null, null], first: 0, snap: null, done: false, started: false, tossDone: false, toss: null, lastWin: null });
      room = rooms.get(m.room);
      me = room.p.findIndex(x => x && x.user.id === user.id);
      if (me < 0) me = room.p.findIndex(x => !x);
      if (me < 0) { room = null; return send(ws, { t: 'full' }); }
      room.p[me] = { user, ws };
      return info(room);
    }
    if (!room) return;
    const other = room.p[1 - me];
    if (m.t === 'shot') { room.started = true; send(other && other.ws, m); }
    else if (m.t === 'end') {
      room.snap = m.snap; send(other && other.ws, m);
      if (m.snap.win != null && !room.done) { room.done = true; room.lastWin = m.snap.win; record(room, m.snap.win); }
    } else if (m.t === 'emo') {
      const pl = room.p[me], now = Date.now();
      if (!Number.isInteger(m.e) || m.e < 0 || m.e > 3 || now - (pl.lastEmo || 0) < 4500) return;
      pl.lastEmo = now; send(other && other.ws, { t: 'emo', e: m.e });
    } else if (m.t === 'leave') {
      const forfeit = room.started && !room.done;
      if (forfeit) { room.done = true; room.lastWin = 1 - me; record(room, 1 - me); }
      send(other && other.ws, { t: 'left', forfeit });
      room.p[me] = null;
      if (room.p.every(x => !x)) rooms.delete(room.id);
      room = null;
    } else if (m.t === 'rematch') {
      if (!room.done) return;
      room.started = false; room.snap = null; room.done = false; room.tossDone = false;
      room.toss = { caller: room.lastWin == null ? 1 : 1 - room.lastWin };
      room.p.forEach(x => x && send(x.ws, { t: 'toss', caller: room.toss.caller }));
    } else if (m.t === 'pick') {
      if (!room.toss || room.toss.caller !== me || !['h', 't'].includes(m.v)) return;
      const result = Math.random() < .5 ? 'h' : 't', first = result === m.v ? me : 1 - me;
      room.first = first; room.toss = null; room.tossDone = true;
      room.p.forEach(x => x && send(x.ws, { t: 'tossres', caller: me, pick: m.v, result, first }));
    }
  });
  ws.on('close', () => {
    if (!room || !room.p[me] || room.p[me].ws !== ws) return;
    room.p[me].ws = null; const r = room; info(r);
    if (r.p.every(x => !x || !x.ws)) setTimeout(() => { if (r.p.every(x => !x || !x.ws)) for (const [k, v] of rooms) if (v === r) rooms.delete(k); }, 30 * 60 * 1000);
  });
});

// Бот: команды /start, /play, /wake и кнопки «Играть» / «Разбудить сервер» (личка и группы).
// Бот работает через webhook: когда сервер спит, любое сообщение или нажатие кнопки в Telegram будит его.
const BOT = process.env.BOT_USERNAME || '', APPN = process.env.APP_NAME || '';
const BASE = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const SECRET = crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 32);
const tgApi = (method, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(() => ({}));
const newRoom = () => Math.random().toString(36).slice(2, 8);
const inviteKb = () => ({ inline_keyboard: [[{ text: 'Играть', url: `https://t.me/${BOT}/${APPN}?startapp=${newRoom()}` }], [{ text: 'Разбудить сервер', callback_data: 'wake' }]] });

async function onUpdate(u) {
  const cb = u.callback_query;
  if (cb) {
    const a = await tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Сервер проснулся. Нажмите «Играть»' });
    if (!a.ok && cb.message) tgApi('sendMessage', { chat_id: cb.message.chat.id, text: 'Сервер проснулся. Нажмите «Играть».', reply_markup: inviteKb() });
    return;
  }
  const msg = u.message; if (!msg || !msg.text) return;
  const c = msg.text.match(/^\/(\w+)(?:@(\w+))?/);
  if (!c || (c[2] && c[2].toLowerCase() !== BOT.toLowerCase()) || !['start', 'play', 'wake'].includes(c[1])) return;
  const group = msg.chat.type !== 'private';
  const text = c[1] === 'wake' ? 'Сервер проснулся и готов. Нажмите «Играть».'
    : group ? `${msg.from.first_name} зовёт сыграть в бильярд. Играют первые двое, кто нажмёт «Играть».`
    : 'Бильярд на двоих. Нажмите «Играть», затем отправьте приглашение другу.';
  tgApi('sendMessage', { chat_id: msg.chat.id, text, reply_markup: inviteKb() });
}

// Запасной режим для запуска на компьютере (без публичного адреса)
async function poll() {
  let off = 0; await tgApi('deleteWebhook', {});
  for (;;) {
    const r = await tgApi('getUpdates', { offset: off, timeout: 30, allowed_updates: ['message', 'callback_query'] });
    for (const u of r.result || []) { off = u.update_id + 1; onUpdate(u); }
    if (!r.ok) await new Promise(res => setTimeout(res, 3000));
  }
}

if (TOKEN && BOT && APPN) {
  tgApi('setMyCommands', { commands: [
    { command: 'play', description: 'Сыграть в бильярд' },
    { command: 'wake', description: 'Разбудить сервер' },
    { command: 'start', description: 'Меню игры' }
  ] });
  if (BASE) {
    app.use(express.json());
    app.post('/tg', (req, res) => {
      if (req.get('x-telegram-bot-api-secret-token') !== SECRET) return res.sendStatus(403);
      res.sendStatus(200); onUpdate(req.body);
    });
    tgApi('setWebhook', { url: BASE + '/tg', secret_token: SECRET, allowed_updates: ['message', 'callback_query'] });
    tgApi('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: BASE } } });
  } else poll();
}

srv.listen(process.env.PORT || 3000, () => console.log('Billiards server is running'));
