const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')

const ACTIONS = ['follow', 'stop', 'collect_wood', 'defend', 'help_status', 'chat_only']
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
const HELP_COOLDOWN = 60000
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Bir qator, "/" bilan boshlanmaydi: konsol buyrug'i yuborib bo'lmaydi
const safe = t => String(t || '').replace(/[\r\n§]+/g, ' ').replace(/^[\s\/]+/, '').slice(0, 200)

async function askAI (key, text, status) {
  const system = `Sen Minecraft survival hamrohisan. Faqat qisqa o'zbek tilida javob ber. ` +
    `Faqat JSON qaytar: {"action":"${ACTIONS.join('|')}","reply":"..."}. Buyruq yozma, item berma. Holat: ${status}`
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: text.slice(0, 300) }] }],
      generationConfig: { responseMimeType: 'application/json' }
    }),
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error('Gemini ' + res.status)
  const data = await res.json()
  const out = JSON.parse(data.candidates[0].content.parts.map(p => p.text || '').join(''))
  return { action: ACTIONS.includes(out.action) ? out.action : 'chat_only', reply: safe(out.reply) }
}

// getCfg(): {host, port, version, botName, owner, geminiKey}
function createCompanion (getCfg, notify) {
  let bot = null; let wanted = false; let online = false
  let timer = null; let delay = 10000; let job = 0; let lastHelp = 0; let lastAI = 0

  const say = t => { if (online && safe(t)) bot.chat(safe(t)) }
  const owner = () => bot.players[getCfg().owner]?.entity
  const status = () => online
    ? `online, sog'liq ${Math.round(bot.health)}/20, ochlik ${bot.food}/20`
    : 'offline'

  function halt () {
    job++
    if (!online) return
    bot.pathfinder.setGoal(null)
    bot.stopDigging()
  }

  async function collectWood (my) {
    let got = 0
    while (online && my === job && got < 5) {
      const block = bot.findBlock({ matching: b => b.name.endsWith('_log'), maxDistance: 32 })
      if (!block) break
      const p = block.position
      await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 3))
      if (my !== job) return
      if (!bot.canDigBlock(block)) break
      await bot.dig(block)
      await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 1)).catch(() => {})
      got++
    }
    if (my === job) say(got ? `${got} ta yog'och kesdim.` : "Yaqinda yetib boradigan yog'och yo'q.")
  }

  async function defend (my) {
    const end = Date.now() + 30000
    while (online && my === job && Date.now() < end) {
      const me = bot.entity.position
      const mob = bot.nearestEntity(e => (e.type === 'hostile' || e.kind === 'Hostile mobs') &&
        e.name !== 'creeper' && e.position.distanceTo(me) < 10)
      if (mob) {
        if (mob.position.distanceTo(me) > 3) {
          bot.pathfinder.setGoal(new goals.GoalFollow(mob, 2), true)
        } else {
          await bot.lookAt(mob.position.offset(0, mob.height * 0.8, 0))
          bot.attack(mob)
        }
      }
      await sleep(650)
    }
    if (online && my === job) bot.pathfinder.setGoal(null)
  }

  function act (action) {
    if (!ACTIONS.includes(action)) return 'Ruxsat etilmagan amal.'
    if (!online) return "Bot o'yinda emas."
    if (action === 'help_status') return status()
    if (action === 'chat_only') return ''
    halt()
    const my = job
    const fail = e => { if (my === job) say('Bajarolmadim: ' + e.message) }
    if (action === 'follow') {
      const target = owner()
      if (!target) return "Seni ko'rmayapman, yaqinroq kel."
      bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true)
    }
    if (action === 'collect_wood') collectWood(my).catch(fail)
    if (action === 'defend') defend(my).catch(fail)
    return 'Bajaryapman: ' + action
  }

  async function ask (text) {
    if (ACTIONS.includes(text)) return act(text)
    const key = getCfg().geminiKey
    if (!key) return 'Gemini kaliti kiritilmagan.'
    if (Date.now() - lastAI < 3000) return 'Biroz kuting.'
    lastAI = Date.now()
    try {
      const { action, reply } = await askAI(key, text, status())
      const result = action === 'chat_only' ? '' : act(action)
      return action === 'help_status' ? result : (reply || result)
    } catch (e) {
      console.error(e.message)
      return 'AI hozir javob bermadi.'
    }
  }

  function connect () {
    const c = getCfg()
    bot = mineflayer.createBot({ host: c.host, port: Number(c.port), username: c.botName, version: c.version || false, auth: 'offline' })
    const current = bot
    current.loadPlugin(pathfinder)
    current.once('spawn', () => {
      online = true; delay = 10000
      const moves = new Movements(current)
      moves.canDig = false
      current.pathfinder.setMovements(moves)
      notify("Bot o'yinga kirdi.")
    })
    current.on('chat', async (name, message) => {
      if (name !== getCfg().owner || name === current.username) return
      say(await ask(message))
    })
    current.on('health', () => {
      if (current.health >= 8 || Date.now() - lastHelp < HELP_COOLDOWN) return
      lastHelp = Date.now()
      const msg = `Yordam! Sog'ligim ${Math.round(current.health)}/20`
      say(msg); notify(msg)
    })
    current.on('death', halt)
    current.on('kicked', r => notify('Kick: ' + JSON.stringify(r).slice(0, 200)))
    current.on('error', e => console.error('MC:', e.message))
    current.once('end', () => {
      online = false; job++
      if (!wanted) return
      timer = setTimeout(connect, delay)
      delay = Math.min(delay * 2, 120000)
    })
  }

  return {
    start () {
      if (wanted) return
      wanted = true; delay = 10000
      try { connect() } catch (e) { wanted = false; throw e }
    },
    stop () {
      wanted = false; clearTimeout(timer); halt(); online = false
      if (bot) bot.end()
      bot = null
    },
    ask,
    status: () => wanted && !online ? 'ulanmoqda...' : status()
  }
}

module.exports = { createCompanion }
