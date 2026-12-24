'use strict';
/*
 * جسر NEXUS BOT — يشتغل داخل مشروع البوت نفسه (discord.js v14).
 * يستقبل إعدادات لوحة التحكم ويطبّقها على data.json البوت، وينفّذ الإجراءات
 * التي لا تتم إلا من البوت: التحذير، البنك، القرارات، والبقاء في الروم 24/7.
 *
 * التركيب: انسخ هذا الملف بجنب ملف البوت، وفي آخر ملف البوت (حيث db وsave
 * في نفس النطاق) أضف سطرين:
 *
 *   const { startBridge } = require('./bot-bridge');
 *   startBridge(client, { db, save });
 *
 * متغيرات بيئة البوت: BOT_BRIDGE_PORT (افتراضي 3001) وBOT_API_KEY (سر مشترك
 * مع اللوحة). لا توكن في الكود أبدًا — التوكن من متغير بيئة DISCORD_TOKEN.
 */
const http = require('http');
const { EmbedBuilder } = require('discord.js');
let voice = null;
try { voice = require('@discordjs/voice'); } catch { /* اختياري: للبقاء 24/7 */ }

const PORT = process.env.BOT_BRIDGE_PORT || 3001;
const API_KEY = process.env.BOT_API_KEY || '';
const isId = v => typeof v === 'string' && /^\d{15,20}$/.test(v);
const emb = (title, desc, color = 0x2b6cb0) =>
  new EmbedBuilder().setTitle(title).setDescription(desc || null).setColor(color);

function startBridge(client, { db, save }) {
  const G = gid => {
    const g = (db[gid] = db[gid] || {});
    g.cfg ??= {}; g.ticketOptions ??= []; g.ticketPanels ??= []; g.warns ??= {}; g.levels ??= {};
    g.bank ??= {}; g.decisions ??= {}; g.rules ??= ''; g.adminRoles ??= []; g.decisionRoles ??= [];
    g.guideItems ??= []; g.guidePanels ??= []; g.gamePerks ??= {};
    return g;
  };
  const send = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  const readBody = req => new Promise((resolve, reject) => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });

  /* إعدادات اللوحة ← بنية data.json في كود البوت */
  function applySettings(gid, s) {
    const g = G(gid);
    const cfg = (key, id) => { if (isId(id)) g.cfg[key] = id; else delete g.cfg[key]; };
    cfg('temp_voice', s.tempVoice?.channelId);
    cfg('welcome', s.welcome?.enabled ? s.welcome.channelId : '');
    cfg('levelup', s.levels?.levelUpChannelId);
    cfg('bank', s.bank?.channelId);
    cfg('logs', s.logs?.channelId);
    cfg('decision_log', s.decisions?.logChannelId);
    cfg('decision_public', s.decisions?.publicChannelId);
    cfg('shop', s.shop?.channelId);
    cfg('games', s.games?.channelId);
    cfg('voice24', s.voice24?.channelId);
    if (Array.isArray(s.tickets?.options)) g.ticketOptions = s.tickets.options.slice(0, 25);
    if (Array.isArray(s.guide?.items)) g.guideItems = s.guide.items.slice(0, 25);
    if (typeof s.rules?.text === 'string') g.rules = s.rules.text;
    if (Array.isArray(s.admin?.adminRoles)) g.adminRoles = s.admin.adminRoles.filter(isId);
    if (Array.isArray(s.admin?.decisionRoles)) g.decisionRoles = s.admin.decisionRoles.filter(isId);
    g.dashboard = s; // نسخة كاملة لباقي الخيارات (تفعيل الألعاب، رسالة الترحيب، XP...)
    save();
  }

  async function runAction(gid, action, body) {
    const guild = client.guilds.cache.get(gid) || await client.guilds.fetch(gid).catch(() => null);
    if (!guild) throw new Error('البوت غير موجود في هذا السيرفر');
    const g = G(gid);
    const uid = body.userId;
    switch (action) {
      case 'warn': {
        if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
        const reason = String(body.reason || 'بدون سبب').slice(0, 500);
        (g.warns[uid] = g.warns[uid] || []).push({ reason, mod: 'dashboard', time: Math.floor(Date.now() / 1000) });
        save();
        const user = await client.users.fetch(uid).catch(() => null);
        const sent = user ? await user.send({ embeds: [emb('⚠️ تم تحذيرك', `**السيرفر:** ${guild.name}\n**السبب:** ${reason}`, 0xf6ad55)] }).then(() => true).catch(() => false) : false;
        return { ok: true, message: `تم تحذير العضو (عدد تحذيراته: ${g.warns[uid].length})${sent ? ' ووصلته رسالة خاصة ✅' : ''}` };
      }
      case 'unwarn': {
        if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
        const lst = g.warns[uid] || [];
        if (!lst.length) return { ok: true, message: 'هذا الشخص ما عنده تحذيرات.' };
        lst.pop(); save();
        return { ok: true, message: `تم حذف آخر تحذير (المتبقي: ${lst.length}) ✅` };
      }
      case 'bank-give': case 'bank-take': {
        if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
        const amount = Math.max(1, parseInt(body.amount) || 0);
        const acc = (g.bank[uid] = g.bank[uid] || { pin: null, balance: 0 });
        acc.balance = action === 'bank-give'
          ? (acc.balance || 0) + amount
          : Math.max(0, (acc.balance || 0) - amount);
        save();
        return { ok: true, message: `${action === 'bank-give' ? 'أُضيف' : 'سُحب'} ${amount.toLocaleString()} — الرصيد الآن ${acc.balance.toLocaleString()} 💰` };
      }
      case 'decision-create': {
        const text = String(body.text || '').trim().slice(0, 2000);
        if (!text) throw new Error('اكتب نص القرار');
        const id = Date.now().toString(36);
        g.decisions[id] = { text, status: 'pending', from: 'dashboard', time: Math.floor(Date.now() / 1000) };
        save();
        const logCh = g.cfg.decision_log && guild.channels.cache.get(g.cfg.decision_log);
        if (logCh?.isTextBased())
          await logCh.send({ embeds: [emb('📝 قرار جديد من لوحة التحكم', text, 0xed8936)] }).catch(() => {});
        return { ok: true, message: 'أُصدر القرار وسُجّل عند البوت 📝' };
      }
      case 'voice24-join': {
        if (!voice) throw new Error('مكتبة @discordjs/voice غير مثبتة في مشروع البوت');
        const cid = isId(body.channelId) ? body.channelId : g.cfg.voice24;
        const ch = cid && guild.channels.cache.get(cid);
        if (!ch) throw new Error('حدد الروم الصوتي واحفظ الإعدادات أولًا');
        g.cfg.voice24 = cid; save();
        voice.joinVoiceChannel({ channelId: cid, guildId: gid, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true });
        return { ok: true, message: `دخل البوت ${ch.name} وبيبقى فيه 24/7 🎧` };
      }
      case 'voice24-leave': {
        delete g.cfg.voice24; save();
        if (voice) voice.getVoiceConnection(gid)?.destroy();
        return { ok: true, message: 'خرج البوت من الروم ✅' };
      }
      default: throw new Error('إجراء غير معروف: ' + action);
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (API_KEY && req.headers.authorization !== `Bearer ${API_KEY}`)
        return send(res, 401, { error: 'غير مصرح' });
      if (url.pathname === '/health') return send(res, 200, { ok: true, app: 'nexus-bot-bridge' });
      const m = url.pathname.match(/^\/guilds\/(\d+)\/(settings|actions\/([a-z0-9-]+))$/);
      if (!m) return send(res, 404, { error: 'غير موجود' });
      const body = await readBody(req);
      if (m[2] === 'settings' && req.method === 'PUT') {
        applySettings(m[1], body);
        return send(res, 200, { ok: true });
      }
      if (m[3] && req.method === 'POST') return send(res, 200, await runAction(m[1], m[3], body));
      return send(res, 405, { error: 'طريقة غير مدعومة' });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  });
  server.listen(PORT, () => console.log(`NEXUS BOT bridge يعمل على المنفذ ${PORT}`));
  return server;
}

module.exports = { startBridge };
