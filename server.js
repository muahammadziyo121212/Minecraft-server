const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const { createCompanion } = require('./bot')

const { TURSO_DATABASE_URL: TURL, TURSO_AUTH_TOKEN: TTOKEN } = process.env
const MAX_BOTS = Number(process.env.MAX_BOTS || 2)
let db = { users: {} }
const sessions = new Map(); const bots = new Map(); const polls = new Map(); const tries = new Map()

// ---------- saqlash ----------
// Turso HTTP API
async function sql (query, args = []) {
  const r = await fetch(TURL.trim().replace(/^libsql:/, 'https:') + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TTOKEN.trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [
      { type: 'execute', stmt: { sql: query, args: args.map(value => ({ type: 'text', value })) } },
      { type: 'close' }
    ] }),
    signal: AbortSignal.timeout(15000)
  })
  if (!r.ok) throw new Error('Turso ' + r.status)
  const first = (await r.json()).results[0]
  if (first.type !== 'ok') throw new Error('Turso: ' + first.error.message)
  return first.response.result.rows
}
async function load () {
  if (TURL) {
    await sql('CREATE TABLE IF NOT EXISTS panel (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
    const rows = await sql('SELECT data FROM panel WHERE id = ?', ['db'])
    if (rows.length) db = JSON.parse(rows[0][0].value)
    console.log('Turso ulandi')
  } else if (fs.existsSync('db.json')) db = JSON.parse(fs.readFileSync('db.json', 'utf8'))
}
async function save () {
  if (TURL) await sql('INSERT INTO panel (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data', ['db', JSON.stringify(db)])
  else fs.writeFileSync('db.json', JSON.stringify(db))
}

const hash = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex')
function setPassword (u, p) { u.salt = crypto.randomBytes(16).toString('hex'); u.pass = hash(p, u.salt) }
const nickOk = n => /^[A-Za-z0-9_]{3,20}$/.test(n)
function newUser (nick, password) {
  const u = { id: crypto.randomUUID(), nick, cfg: { port: '25565', version: '1.20.4', botName: 'Hamroh' }, linkCode: crypto.randomBytes(4).toString('hex') }
  setPassword(u, password)
  db.users[u.id] = u
  return u
}
const findUser = nick => Object.values(db.users).find(u => u.nick.toLowerCase() === String(nick).toLowerCase())

// ---------- Telegram ----------
async function tg (token, method, body, signal) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
  })
  const j = await r.json()
  if (!j.ok) throw new Error(j.description)
  return j.result
}
const notify = (u, text) => {
  if (u.cfg.tgToken && u.chatId) tg(u.cfg.tgToken, 'sendMessage', { chat_id: u.chatId, text }).catch(() => {})
}
function companion (u) {
  if (!bots.has(u.id)) bots.set(u.id, createCompanion(() => u.cfg, t => notify(u, t)))
  return bots.get(u.id)
}
function startBot (u) {
  if (!u.cfg.host || !u.cfg.owner) return 'Avval server manzili va oʻyindagi nikingizni kiriting.'
  if (companion(u).status() !== 'offline') return 'Bot allaqachon ishlayapti.'
  const running = [...bots.values()].filter(b => b.status() !== 'offline').length
  if (running >= MAX_BOTS) return 'Server band (bot limiti).'
  companion(u).start()
  return 'Bot ulanmoqda.'
}
async function onTelegram (u, chatId, text) {
  if (text === '/start ' + u.linkCode) {
    u.chatId = chatId; await save()
    return 'Ulandi! /join, /leave, /status, /follow, /stop, /collect_wood, /defend yoki oddiy matn yozing.'
  }
  if (chatId !== u.chatId) return 'Ruxsat yoʻq. Saytdagi /start kodini yuboring.'
  if (text === '/join') return startBot(u)
  if (text === '/leave') { companion(u).stop(); return 'Bot chiqdi.' }
  if (text === '/status') return companion(u).status()
  return companion(u).ask(text.replace(/^\//, ''))
}
function startTelegram (u) {
  polls.get(u.id)?.abort()
  const token = u.cfg.tgToken
  if (!token) return
  const ac = new AbortController(); polls.set(u.id, ac)
  ;(async () => {
    let offset = 0
    while (!ac.signal.aborted) {
      try {
        const updates = await tg(token, 'getUpdates', { offset, timeout: 30 }, AbortSignal.any([ac.signal, AbortSignal.timeout(40000)]))
        for (const up of updates) {
          offset = up.update_id + 1
          const m = up.message
          if (!m?.text || m.chat.type !== 'private') continue
          const reply = await onTelegram(u, m.chat.id, m.text.trim())
          if (reply) await tg(token, 'sendMessage', { chat_id: m.chat.id, text: reply })
        }
      } catch (e) {
        if (!ac.signal.aborted) { console.error('TG:', e.message); await new Promise(r => setTimeout(r, 5000)) }
      }
    }
  })()
}

// ---------- sayt ----------
const PAGE = `<!doctype html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MC Hamroh</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui;max-width:420px;margin:auto;padding:16px}input,button{box-sizing:border-box;width:100%;padding:12px;margin:4px 0;font:inherit}[hidden]{display:none}</style>
<h2>MC Hamroh</h2><p id="msg"></p>
<div id="auth"><input id="nick" placeholder="Nik"><input id="password" type="password" placeholder="Parol (kamida 8 belgi)">
<button onclick="auth('login')">Kirish</button><button onclick="auth('register')">Roʻyxatdan oʻtish</button></div>
<div id="panel" hidden><p id="info"></p>
<button onclick="api('start',{}).then(show)">Botni ishga tushirish</button><button onclick="api('stop',{}).then(show)">Toʻxtatish</button>
<h3>Sozlamalar</h3><div id="cfg"></div><button onclick="saveCfg()">Saqlash</button>
<h3>Akkaunt</h3><input id="newNick" placeholder="Yangi nik"><input id="newPassword" type="password" placeholder="Yangi parol"><input id="oldPassword" type="password" placeholder="Hozirgi parol"><button onclick="account()">Oʻzgartirish</button>
<button onclick="api('logout',{}).then(()=>location.reload())">Chiqish</button></div>
<script>
const $=id=>document.getElementById(id)
const F={host:'Server manzili (xxx.aternos.me)',port:'Port',version:'Versiya',botName:'Bot niki',owner:'Sizning oʻyindagi nikingiz',tgToken:'Telegram bot token',geminiKey:'Gemini API key'}
for(const k in F){const i=document.createElement('input');i.id=k;i.placeholder=F[k];if(k==='tgToken'||k==='geminiKey')i.type='password';$('cfg').append(i)}
async function api(path,body){const r=await fetch('/api/'+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});const j=await r.json();$('msg').textContent=j.msg||'';return j}
function show(j,fill){if(!j.user)return;$('auth').hidden=true;$('panel').hidden=false;$('info').textContent=j.user+' | bot: '+j.status+' | Telegramda yuboring: /start '+j.linkCode
if(fill===true)for(const k in F){$(k).value=j.cfg[k]||'';if(j.has[k])$(k).placeholder=F[k]+' (saqlangan)'}}
const me=()=>api('me').then(j=>show(j,true))
function auth(p){api(p,{nick:$('nick').value,password:$('password').value}).then(j=>j.ok&&me())}
function saveCfg(){const b={};for(const k in F)b[k]=$(k).value;api('config',b).then(j=>j.ok&&show(j,true))}
function account(){api('account',{nick:$('newNick').value,password:$('newPassword').value,old:$('oldPassword').value}).then(show)}
me();setInterval(()=>{if(!$('panel').hidden&&!$('msg').textContent)api('me').then(show)},5000)
</script></html>`

const view = u => ({
  ok: true, user: u.nick, status: companion(u).status(), linkCode: u.linkCode,
  cfg: { ...u.cfg, tgToken: '', geminiKey: '' },
  has: { tgToken: !!u.cfg.tgToken, geminiKey: !!u.cfg.geminiKey }
})

async function route (req, res) {
  const send = (code, obj, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)) }
  const fail = (msg, code = 400) => send(code, { msg })
  if (req.url === '/health') return res.end('ok')
  if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE) }
  if (!req.url.startsWith('/api/')) return fail('Topilmadi', 404)
  const path = req.url.slice(5)
  let body = {}
  if (req.method === 'POST') {
    if (!String(req.headers['content-type']).startsWith('application/json')) return fail('JSON kerak')
    let raw = ''
    for await (const chunk of req) { raw += chunk; if (raw.length > 5000) return fail('Juda katta') }
    body = JSON.parse(raw || '{}')
  }
  const login = u => {
    const sid = crypto.randomBytes(32).toString('hex'); sessions.set(sid, u.id)
    send(200, { ok: true }, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${process.env.RENDER ? '; Secure' : ''}` })
  }
  if (req.method === 'POST' && (path === 'login' || path === 'register')) {
    const nick = String(body.nick || ''); const pass = String(body.password || '')
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim()
    const t = tries.get(ip) || { n: 0, at: Date.now() }
    if (Date.now() - t.at > 600000) { t.n = 0; t.at = Date.now() }
    tries.set(ip, t)
    if (++t.n > 10) return fail('Juda koʻp urinish, 10 daqiqa kuting', 429)
    let u = findUser(nick)
    if (path === 'register') {
      if (u) return fail('Bu nik band')
      if (!nickOk(nick) || pass.length < 8) return fail('Nik 3-20 harf/raqam, parol kamida 8 belgi')
      u = newUser(nick, pass); await save()
    } else if (!u || hash(pass, u.salt) !== u.pass) return fail('Nik yoki parol xato', 401)
    return login(u)
  }
  const sid = /(?:^|; )sid=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1]
  const u = db.users[sessions.get(sid)]
  if (!u) return send(401, {})
  if (path === 'me') return send(200, view(u))
  if (req.method !== 'POST') return fail('Topilmadi', 404)
  if (path === 'logout') { sessions.delete(sid); return send(200, { ok: true }) }
  if (path === 'start') return send(200, { ...view(u), msg: startBot(u), status: companion(u).status() })
  if (path === 'stop') { companion(u).stop(); return send(200, view(u)) }
  if (path === 'config') {
    const c = { ...u.cfg }
    for (const k of ['host', 'port', 'version', 'botName', 'owner', 'tgToken', 'geminiKey']) {
      const v = String(body[k] || '').trim().slice(0, 200)
      if (v || !['tgToken', 'geminiKey'].includes(k)) c[k] = v
    }
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/i.test(c.host)) return fail('Bu manzil mumkin emas')
    if (!/^\w{3,16}$/.test(c.botName)) return fail('Bot niki 3-16 harf/raqam')
    if (c.tgToken && !/^\d+:[\w-]+$/.test(c.tgToken)) return fail('Token formati xato')
    if (c.tgToken && Object.values(db.users).some(o => o !== u && o.cfg.tgToken === c.tgToken)) return fail('Bu token band')
    const newToken = c.tgToken !== u.cfg.tgToken
    if (newToken) delete u.chatId
    Object.assign(u.cfg, c); await save()
    if (newToken) startTelegram(u)
    return send(200, { ...view(u), msg: 'Saqlandi (bot sozlamasi qayta ulanganda qoʻllanadi)' })
  }
  if (path === 'account') {
    if (hash(String(body.old || ''), u.salt) !== u.pass) return fail('Hozirgi parol xato')
    const nick = String(body.nick || ''); const pass = String(body.password || '')
    if (nick && (!nickOk(nick) || (findUser(nick) && findUser(nick) !== u))) return fail('Nik yaroqsiz yoki band')
    if (pass && pass.length < 8) return fail('Parol kamida 8 belgi')
    if (nick) u.nick = nick
    if (pass) {
      setPassword(u, pass)
      for (const [s, id] of sessions) if (id === u.id && s !== sid) sessions.delete(s)
    }
    await save()
    return send(200, { ...view(u), msg: 'Oʻzgartirildi' })
  }
  fail('Topilmadi', 404)
}

async function main () {
  await load()
  const { ADMIN_NICK, ADMIN_PASSWORD, GEMINI_API_KEY } = process.env
  if (ADMIN_NICK && ADMIN_PASSWORD && !Object.values(db.users).some(u => u.admin)) {
    const u = findUser(ADMIN_NICK) || newUser(ADMIN_NICK, ADMIN_PASSWORD)
    setPassword(u, ADMIN_PASSWORD)
    u.admin = true
    u.cfg.geminiKey ||= GEMINI_API_KEY || ''
    await save()
  }
  Object.values(db.users).forEach(startTelegram)
  http.createServer((req, res) => route(req, res).catch(e => {
    console.error(e.message)
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end('{"msg":"Server xatosi"}')
  })).listen(process.env.PORT || 3000, '0.0.0.0', () => console.log('Tayyor'))
}
process.on('unhandledRejection', e => console.error(e))
main().catch(e => { console.error(e); process.exit(1) })
