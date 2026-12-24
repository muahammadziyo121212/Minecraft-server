const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')

const ACTIONS = ['follow', 'stop', 'collect_wood', 'collect_stone', 'collect_coal', 'eat', 'craft', 'give', 'sleep', 'defend', 'help_status', 'chat_only']
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
const HELP_COOLDOWN = 60000
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Bir qator, "/" bilan boshlanmaydi: konsol buyrug'i yuborib bo'lmaydi
const safe = t => String(t || '').replace(/[\r\n§]+/g, ' ').replace(/^[\s\/]+/, '').slice(0, 200)

async function askAI (key, text, status) {
  const system = `Sen Minecraft survival hamrohisan. Faqat qisqa o'zbek tilida javob ber. ` +
    `Faqat JSON qaytar: {"action":"${ACTIONS.join('|')}","item":"craft uchun minecraft inglizcha id, masalan stone_pickaxe","reply":"..."}. Buyruq yozma, item berma. Holat: ${status}`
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
  return { action: ACTIONS.includes(out.action) ? out.action : 'chat_only', reply: safe(out.reply), item: String(out.item || '') }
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

  async function collect (my, match, label) {
    let got = 0
    while (online && my === job && got < 5) {
      // Faqat ochiq turgan bloklar (yer ostiga o'zi qazib bormaydi)
      const pos = bot.findBlocks({ matching: b => match(b.name), maxDistance: 32, count: 64 })
        .find(p => [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]
          .some(([x, y, z]) => bot.blockAt(p.offset(x, y, z))?.boundingBox === 'empty'))
      if (!pos) break
      await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 3))
      if (my !== job) return
      const block = bot.blockAt(pos)
      const tool = bot.pathfinder.bestHarvestTool(block)
      if (tool) await bot.equip(tool, 'hand')
      if (!block.canHarvest(bot.heldItem?.type ?? null)) return say('Menga kirka kerak, yonimga tashlab ber.')
      if (!bot.canDigBlock(block)) break
      await bot.dig(block)
      await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1)).catch(() => {})
      got++
    }
    if (my === job) say(got ? `${got} ta ${label} qazdim.` : `Yaqinda ochiq ${label} yo'q.`)
  }

  // Material yetmasa, avval oraliq buyumlarni yasaydi (faqat o'z inventaridan)
  async function make (id, table, depth = 0) {
    let recipe = bot.recipesFor(id, null, 1, table)[0]
    if (!recipe && depth < 3) {
      for (const option of bot.recipesAll(id, null, table)) {
        // Bir necha marta: tayoqcha yasash taxtani sarflab qo'yishi mumkin
        for (let pass = 0; pass < 3 && !recipe; pass++) {
          for (const d of option.delta.filter(d => d.count < 0)) {
            while (bot.inventory.count(d.id, null) < -d.count) {
              if (!await make(d.id, table, depth + 1)) break
            }
          }
          recipe = bot.recipesFor(id, null, 1, table)[0]
        }
        if (recipe) break
      }
    }
    if (!recipe) return false
    await bot.craft(recipe, 1, recipe.requiresTable ? table : undefined)
    return true
  }

  async function getTable (my) {
    const find = () => bot.findBlock({ matching: b => b.name === 'crafting_table', maxDistance: 16 })
    let table = find()
    if (!table) {
      const type = bot.registry.itemsByName.crafting_table.id
      if (!bot.inventory.count(type, null) && !await make(type, null)) return null
      const base = bot.entity.position.floored()
      const spot = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, z]) => base.offset(x, -1, z))
        .find(p => bot.blockAt(p)?.boundingBox === 'block' && bot.blockAt(p.offset(0, 1, 0))?.name.endsWith('air'))
      if (!spot) return null
      await bot.equip(type, 'hand')
      await bot.placeBlock(bot.blockAt(spot), new Vec3(0, 1, 0))
      table = find()
    }
    if (table) {
      const p = table.position
      await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2))
    }
    return my === job ? table : null
  }

  async function craft (my, name) {
    const item = bot.registry.itemsByName[name]
    if (!item) return say('Bunday buyumni bilmayman: ' + name)
    // Avval stolsiz, bo'lmasa crafting table bilan
    if (bot.recipesAll(item.id, null, null).length && await make(item.id, null)) return say(name + ' tayyor.')
    const table = await getTable(my)
    if (my !== job) return
    if (table && await make(item.id, table)) return say(name + ' tayyor.')
    say(name + ' uchun material yetmayapti.')
  }

  async function eat () {
    const food = bot.inventory.items().find(i => bot.registry.foodsByName[i.name])
    if (!food) return say("Ovqatim yo'q.")
    if (bot.food >= 20) return say("Qornim to'q.")
    await bot.equip(food, 'hand')
    await bot.consume()
    say('Ovqatlandim.')
  }

  async function give (my) {
    const target = owner()
    if (!target) return say("Seni ko'rmayapman.")
    const p = target.position
    await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2))
    if (my !== job) return
    await bot.lookAt(p.offset(0, 1, 0))
    // Asbob va ovqat o'zida qoladi
    for (const item of bot.inventory.items()) {
      if (my !== job) return
      if (/_(pickaxe|axe|sword|shovel)$/.test(item.name) || bot.registry.foodsByName[item.name]) continue
      await bot.tossStack(item)
    }
    say('Mana, ol.')
  }

  async function sleepInBed (my) {
    const bed = bot.findBlock({ matching: b => bot.isABed(b), maxDistance: 32 })
    if (!bed) return say("Yaqinda to'shak yo'q.")
    const p = bed.position
    await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, 2))
    if (my !== job) return
    await bot.sleep(bed)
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

  function act (action, item = '') {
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
    if (action === 'collect_wood') collect(my, n => n.endsWith('_log'), "yog'och").catch(fail)
    if (action === 'collect_stone') collect(my, n => n === 'stone' || n === 'cobblestone', 'tosh').catch(fail)
    if (action === 'collect_coal') collect(my, n => n.endsWith('coal_ore'), "ko'mir").catch(fail)
    if (action === 'eat') eat().catch(fail)
    if (action === 'craft') craft(my, item.toLowerCase().replace(/^minecraft:/, '').replace(/ /g, '_')).catch(fail)
    if (action === 'give') give(my).catch(fail)
    if (action === 'sleep') sleepInBed(my).catch(fail)
    if (action === 'defend') defend(my).catch(fail)
    return 'Bajaryapman: ' + action
  }

  async function ask (text) {
    const [word, ...rest] = text.split(' ')
    if (word === 'craft' && rest.length) return act('craft', rest.join('_'))
    if (ACTIONS.includes(text)) return act(text)
    const key = getCfg().geminiKey
    if (!key) return 'Gemini kaliti kiritilmagan.'
    if (Date.now() - lastAI < 3000) return 'Biroz kuting.'
    lastAI = Date.now()
    try {
      const { action, reply, item } = await askAI(key, text, status())
      const result = action === 'chat_only' ? '' : act(action, item)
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
