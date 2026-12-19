const express = require('express'), http = require('http'), crypto = require('crypto'), fs = require('fs');
const { WebSocketServer } = require('ws');
const TOKEN = process.env.BOT_TOKEN || '';
const FILE = process.env.STATS_FILE || 'stats.json';
let stats = {}; try { stats = JSON.parse(fs.readFileSync(FILE)); } catch {}
const save = () => fs.writeFile(FILE, JSON.stringify(stats), () => {});

const app = express();
app.use(express.static(__dirname + '/public'));
app.get('/config', (q, r) => r.json({ bot: process.env.BOT_USERNAME || '', app: process.env.APP_NAME || '' }));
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
const info = r => r.p.forEach((x, i) => x && send(x.ws, { t: 'state', me: i, names: r.p.map(y => y && y.user.name), first: r.first, snap: r.snap, online: r.p.map(y => !!(y && y.ws)) }));

function record(r, win) {
  const [w, l] = [r.p[win], r.p[1 - win]]; if (!w || !l) return;
  for (const [a, b, k] of [[w.user, l.user, 'w'], [l.user, w.user, 'l']]) {
    const s = stats[a.id] ||= { name: a.name, w: 0, l: 0, opp: [] };
    s.name = a.name; s[k]++; if (!s.opp.includes(b.id)) s.opp.push(b.id);
  }
  save();
}

wss.on('connection', ws => {
  let room = null, me = -1;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'stats') {
      const u = auth(m.init); if (!u) return;
      const mine = stats[u.id] || { w: 0, l: 0, opp: [], name: u.name };
      const list = [u.id, ...mine.opp].map(id => stats[id] && { name: stats[id].name, w: stats[id].w, l: stats[id].l, me: id === u.id }).filter(Boolean);
      if (!list.some(x => x.me)) list.push({ name: u.name, w: 0, l: 0, me: true });
      return send(ws, { t: 'stats', list: list.sort((a, b) => b.w - a.w || a.l - b.l) });
    }
    if (m.t === 'join') {
      const user = auth(m.init); if (!user) return send(ws, { t: 'err' });
      if (!/^[A-Za-z0-9_-]{4,16}$/.test(m.room || '')) return;
      if (!rooms.has(m.room)) rooms.set(m.room, { id: m.room, p: [null, null], first: 0, snap: null, done: false, started: false });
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
      if (m.snap.win != null && !room.done) { room.done = true; record(room, m.snap.win); }
    } else if (m.t === 'leave') {
      const forfeit = room.started && !room.done;
      if (forfeit) { room.done = true; record(room, 1 - me); }
      send(other && other.ws, { t: 'left', forfeit });
      room.p[me] = null;
      if (room.p.every(x => !x)) rooms.delete(room.id);
      room = null;
    } else if (m.t === 'rematch') {
      room.started = false; room.first = 1 - room.first; room.snap = null; room.done = false;
      room.p.forEach(x => x && send(x.ws, { t: 'start', first: room.first }));
    }
  });
  ws.on('close', () => {
    if (!room || !room.p[me] || room.p[me].ws !== ws) return;
    room.p[me].ws = null; const r = room; info(r);
    if (r.p.every(x => !x || !x.ws)) setTimeout(() => { if (r.p.every(x => !x || !x.ws)) for (const [k, v] of rooms) if (v === r) rooms.delete(k); }, 30 * 60 * 1000);
  });
});

// Бот: команды /start и /play отправляют кнопку «Играть» (работает и в личке, и в группах)
const BOT = process.env.BOT_USERNAME || '', APPN = process.env.APP_NAME || '';
const tgApi = (method, body) => fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).catch(() => ({}));
async function poll() {
  let off = 0; await tgApi('deleteWebhook', {});
  for (;;) {
    const r = await tgApi('getUpdates', { offset: off, timeout: 30, allowed_updates: ['message'] });
    for (const u of r.result || []) {
      off = u.update_id + 1; const msg = u.message; if (!msg || !msg.text) continue;
      const c = msg.text.match(/^\/(\w+)(?:@(\w+))?/);
      if (!c || (c[2] && c[2].toLowerCase() !== BOT.toLowerCase()) || !['start', 'play'].includes(c[1])) continue;
      const room = Math.random().toString(36).slice(2, 8), group = msg.chat.type !== 'private';
      tgApi('sendMessage', {
        chat_id: msg.chat.id,
        text: group ? `${msg.from.first_name} зовёт сыграть в бильярд. Играют первые двое, кто нажмёт «Играть».` : 'Бильярд на двоих. Нажмите «Играть», затем отправьте приглашение другу.',
        reply_markup: { inline_keyboard: [[{ text: 'Играть', url: `https://t.me/${BOT}/${APPN}?startapp=${room}` }]] }
      });
    }
    if (!r.ok) await new Promise(res => setTimeout(res, 3000));
  }
}
if (TOKEN && BOT && APPN) poll();

srv.listen(process.env.PORT || 3000, () => console.log('Billiards server is running'));
