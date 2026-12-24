'use strict';
/*
 * NEXUS BOT — لوحة التحكم (Dashboard)
 * بدون أي مكتبات خارجية — Node.js 18+ فقط (fetch المدمجة).
 *
 * الأسرار كلها متغيرات بيئة في الخادم، ولا تُكتب في الكود أبدًا:
 *   DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET  (OAuth للدخول)
 *   DISCORD_TOKEN                              (توكن البوت — للإجراءات المباشرة)
 *   SESSION_SECRET                             (توقيع جلسات الدخول)
 *   BOT_API_URL / BOT_API_KEY                  (اختياري: جسر البوت bot-bridge.js)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const BOT_TOKEN = process.env.DISCORD_TOKEN || '';
const REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || `http://localhost:${PORT}/auth/callback`;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const BOT_API_URL = (process.env.BOT_API_URL || '').replace(/\/$/, '');
const BOT_API_KEY = process.env.BOT_API_KEY || '';

/* صلاحيات البوت المطلوبة لمميزاته: إدارة قنوات ورتب، حظر وطرد وتايم أوت،
 * رسائل ولوحات، رومات صوتية مؤقتة وبقاء 24/7، أسماء مستعارة، لوقات. */
const BOT_PERMISSIONS = (
  (1n << 1n)  /* KickMembers */        | (1n << 2n)  /* BanMembers */      |
  (1n << 4n)  /* ManageChannels */     | (1n << 5n)  /* ManageGuild */     |
  (1n << 6n)  /* AddReactions */       | (1n << 7n)  /* ViewAuditLog */    |
  (1n << 10n) /* ViewChannel */        | (1n << 11n) /* SendMessages */    |
  (1n << 13n) /* ManageMessages */     | (1n << 14n) /* EmbedLinks */      |
  (1n << 15n) /* AttachFiles */        | (1n << 16n) /* ReadMessageHistory */ |
  (1n << 17n) /* MentionEveryone */    | (1n << 18n) /* UseExternalEmojis */ |
  (1n << 20n) /* Connect */            | (1n << 21n) /* Speak */           |
  (1n << 22n) /* MuteMembers */        | (1n << 23n) /* DeafenMembers */   |
  (1n << 24n) /* MoveMembers */        | (1n << 25n) /* UseVAD */          |
  (1n << 26n) /* ChangeNickname */     | (1n << 27n) /* ManageNicknames */ |
  (1n << 28n) /* ManageRoles */        | (1n << 31n) /* UseApplicationCommands */ |
  (1n << 40n) /* ModerateMembers */
).toString();
/* رابط رجوع إضافة البوت: نفس دومين دخول OAuth لكن /auth/bot-callback
 * (يُسجَّل الرابطان في Discord Developer Portal ← OAuth2 ← Redirects) */
const BOT_REDIRECT_URI = process.env.DISCORD_BOT_REDIRECT_URI ||
  REDIRECT_URI.replace(/\/auth\/callback$/, '/auth/bot-callback');
function botInviteUrl(gid) {
  if (!CLIENT_ID) return '';
  /* response_type=code مع redirect_uri يحتاج scope إضافيًا (identify)
   * وإلا يرد Discord بـ Invalid Form Body عند تأكيد الإضافة.
   * integration_type=0 يعني تثبيتًا على سيرفر (Guild Install) لا على حساب. */
  const q = new URLSearchParams({
    client_id: CLIENT_ID, scope: 'bot applications.commands identify',
    permissions: BOT_PERMISSIONS, guild_id: gid, disable_guild_select: 'true',
    integration_type: '0',
    response_type: 'code', redirect_uri: BOT_REDIRECT_URI
  });
  return 'https://discord.com/oauth2/authorize?' + q;
}

const DATA_FILE = path.join(__dirname, 'data', 'settings.json');
const sessions = new Map(); // sid -> {user, guilds, expires}

/* ============================ إعدادات كل سيرفر ============================
 * تطابق مميزات كود البوت (discord.js v14) قسمًا قسمًا. */
const DEFAULTS = {
  botProfile: { nick: '', avatarUrl: '' },               // اسم وصورة البوت داخل هذا السيرفر فقط
  tempVoice:  { enabled: true, channelId: '' },          // الروم الصوتي الأساسي للرومات المؤقتة
  tickets:    { channelId: '', options: ['دعم فني', 'استفسار'] },
  guide:      { channelId: '', items: [] },              // [{id,name,desc,channelIds[]}]
  admin:      { adminRoles: [], decisionRoles: [] },     // رتب لوحة الإدارة / لوحة القرارات
  decisions:  { panelChannelId: '', logChannelId: '', publicChannelId: '' },
  rules:      { channelId: '', text: '' },
  welcome:    { enabled: true, channelId: '', message: 'حياك الله {user} في {server} 👑' },
  logs:       { channelId: '' },
  levels:     { enabled: true, levelUpChannelId: '', xpPerMessage: 15 },
  bank:       { channelId: '', currencyName: 'رصيد' },
  shop:       { enabled: true, channelId: '' },
  games:      { channelId: '', roulette: true, mafia: true, typing: true, fakkak: true,
                flagGuess: true, numberGuess: true, baraSalfa: true },
  flags:      { channelId: '' },
  voice24:    { channelId: '' }
};

function loadSettings() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; }
}
function saveSettings(all) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
const isId = v => typeof v === 'string' && /^\d{15,20}$/.test(v);
const cleanId = v => (isId(v) ? v : '');

/* تنقية الإعدادات الواردة: أقسام معروفة فقط، وأنواع مطابقة للافتراضي */
function sanitizeSettings(body) {
  const out = {};
  if (!body || typeof body !== 'object') return structuredClone(DEFAULTS);
  for (const [section, def] of Object.entries(DEFAULTS)) {
    const src = (body[section] && typeof body[section] === 'object') ? body[section] : {};
    const sec = {};
    for (const [key, dv] of Object.entries(def)) {
      const v = src[key];
      if (typeof dv === 'boolean') sec[key] = typeof v === 'boolean' ? v : dv;
      else if (typeof dv === 'number') sec[key] = Number.isFinite(v) ? Math.max(0, Math.min(10000, v)) : dv;
      else if (Array.isArray(dv)) sec[key] = Array.isArray(v) ? v : structuredClone(dv);
      else sec[key] = typeof v === 'string' ? v.slice(0, 4000) : dv;
    }
    out[section] = sec;
  }
  // حقول القنوات والرتب: IDs رقمية فقط
  for (const s of ['tempVoice', 'tickets', 'guide', 'rules', 'welcome', 'logs', 'bank', 'shop', 'games', 'flags', 'voice24'])
    out[s].channelId = cleanId(out[s].channelId);
  out.levels.levelUpChannelId = cleanId(out.levels.levelUpChannelId);
  for (const k of ['panelChannelId', 'logChannelId', 'publicChannelId']) out.decisions[k] = cleanId(out.decisions[k]);
  out.admin.adminRoles = out.admin.adminRoles.filter(isId).slice(0, 25);
  out.admin.decisionRoles = out.admin.decisionRoles.filter(isId).slice(0, 25);
  out.tickets.options = out.tickets.options.filter(o => typeof o === 'string' && o.trim()).map(o => o.trim().slice(0, 100)).slice(0, 25);
  out.guide.items = out.guide.items
    .filter(it => it && typeof it.name === 'string' && it.name.trim())
    .map(it => ({
      id: (typeof it.id === 'string' && it.id) ? it.id.slice(0, 40) : crypto.randomBytes(6).toString('hex'),
      name: it.name.trim().slice(0, 100),
      desc: typeof it.desc === 'string' ? it.desc.slice(0, 1500) : '',
      channelIds: Array.isArray(it.channelIds) ? it.channelIds.filter(isId).slice(0, 25) : []
    })).slice(0, 25);
  out.botProfile.nick = out.botProfile.nick.slice(0, 32);
  if (!/^https:\/\//.test(out.botProfile.avatarUrl)) out.botProfile.avatarUrl = '';
  return out;
}
function guildSettings(all, gid) {
  return sanitizeSettings({ ...structuredClone(DEFAULTS), ...(all[gid] || {}) });
}

/* ============================ جلسات الدخول ============================ */
function sign(v) { return crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex'); }
function makeSession(data) {
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { ...data, expires: Date.now() + 7 * 864e5 });
  return `${sid}.${sign(sid)}`;
}
function getSession(req) {
  const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('nexus_session='));
  if (!raw) return null;
  const [sid, sig] = decodeURIComponent(raw.slice('nexus_session='.length)).split('.');
  if (!sid || !sig || sign(sid) !== sig) return null;
  const s = sessions.get(sid);
  if (!s || s.expires < Date.now()) { sessions.delete(sid); return null; }
  return s;
}
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > limit) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/* ============================ Discord API ============================ */
async function discordUser(pathname, token) {
  const r = await fetch('https://discord.com/api/v10' + pathname, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error('Discord API ' + r.status);
  return r.json();
}
async function discordBot(method, pathname, body) {
  if (!BOT_TOKEN) { const e = new Error('DISCORD_TOKEN غير مضبوط في متغيرات بيئة الخادم'); e.code = 'NO_BOT_TOKEN'; throw e; }
  const r = await fetch('https://discord.com/api/v10' + pathname, {
    method,
    headers: { Authorization: `Bot ${BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (r.status === 204) return null;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data.message || ('Discord API ' + r.status));
    e.status = r.status; e.discord = data;
    throw e;
  }
  return data;
}
/* جسر البوت (bot-bridge.js داخل مشروع البوت) للإجراءات التي لا تتم إلا من البوت نفسه */
async function bridge(method, pathname, body) {
  if (!BOT_API_URL) { const e = new Error('BOT_API_URL غير مضبوط'); e.code = 'NO_BRIDGE'; throw e; }
  const r = await fetch(BOT_API_URL + pathname, {
    method,
    headers: { 'Content-Type': 'application/json', ...(BOT_API_KEY ? { Authorization: `Bearer ${BOT_API_KEY}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('Bot bridge ' + r.status));
  return data;
}

/* ============================ لوحات تُرسل باسم البوت ============================
 * نفس customId في كود البوت، فيتعامل معها البوت كأنها أُرسلت بأوامره. */
const FLAGS = [['🇸🇦','السعودية'],['🇦🇪','الإمارات'],['🇰🇼','الكويت'],['🇶🇦','قطر'],['🇧🇭','البحرين'],
  ['🇴🇲','عُمان'],['🇾🇪','اليمن'],['🇮🇶','العراق'],['🇸🇾','سوريا'],['🇱🇧','لبنان'],['🇯🇴','الأردن'],
  ['🇵🇸','فلسطين'],['🇪🇬','مصر'],['🇸🇩','السودان'],['🇱🇾','ليبيا'],['🇹🇳','تونس'],['🇩🇿','الجزائر'],
  ['🇲🇦','المغرب'],['🇲🇷','موريتانيا'],['🇸🇴','الصومال'],['🇩🇯','جيبوتي'],['🇰🇲','جزر القمر']];
const btn = (custom_id, label, style, emoji) => ({ type: 2, custom_id, label, style, ...(emoji ? { emoji: { name: emoji } } : {}) });
const rowOf = (...components) => ({ type: 1, components });
const embed = (title, description, color = 0x2b6cb0) => ({ title, description: description || undefined, color });

function panelPayload(type, s) {
  switch (type) {
    case 'ticket': {
      const opts = (s.tickets.options.length ? s.tickets.options : ['تذكرة']).slice(0, 25)
        .map(o => ({ label: o.slice(0, 100), value: o.slice(0, 100) }));
      return { embeds: [embed('🎫 نظام التذاكر', 'اختر نوع التذكرة من القائمة.')],
        components: [rowOf({ type: 3, custom_id: 'ticket:select', placeholder: '🎫 اختر نوع التذكرة', options: opts })] };
    }
    case 'guide': {
      const opts = s.guide.items.length
        ? s.guide.items.slice(0, 25).map(it => ({ label: it.name.slice(0, 100), value: it.id,
            description: (it.desc || 'شرح وتوجيه').replace(/\s+/g, ' ').slice(0, 100) }))
        : [{ label: 'لا توجد عناصر بعد', value: 'empty_guide', description: 'أضف عناصر من لوحة التحكم' }];
      return { embeds: [embed('📚 لوحة الشرح والتوجيه', 'اختر القسم أو الروم من القائمة لعرض الشرح والمنشن الخاص به.')],
        components: [rowOf({ type: 3, custom_id: 'guide:select', placeholder: '📚 اختر من القائمة لعرض الشرح والانتقال', options: opts })] };
    }
    case 'rules':
      return { embeds: [embed('📜 قوانين السيرفر', s.rules.text || 'لم تُكتب القوانين بعد — اكتبها من لوحة التحكم.')] };
    case 'flags': {
      const rows = [];
      for (let k = 0; k < FLAGS.length; k += 5)
        rows.push(rowOf(...FLAGS.slice(k, k + 5).map(([e, n]) => btn('flag:' + n, n, 2, e))));
      return { embeds: [embed('🌍 اختر علم دولتك', 'اضغط على علم دولتك لتحصل على الرتبة.\nإذا اخترت علم ثاني تنسحب الرتبة القديمة وتنعطى الجديدة.')], components: rows };
    }
    case 'decision':
      return { embeds: [embed('📝 إصدار القرارات', 'اضغط الزر لإصدار قرار جديد.')],
        components: [rowOf(btn('dec:new', 'إصدار قرار', 1, '📝'))] };
    case 'admin':
      return { embeds: [embed('🛡️ لوحة الإدارة', 'استخدم الأزرار للتحكم بالأعضاء وإرسال الرسائل.')], components: [
        rowOf(btn('adm:ban','باند',4,'🔨'), btn('adm:hackban','حظر خارج',4,'🚫'), btn('adm:unban','إلغاء الباند',3,'♻️'),
              btn('adm:timeout','تايم أوت',4,'⏳'), btn('adm:untimeout','إلغاء التايم أوت',3,'✅')),
        rowOf(btn('adm:warn','تحذير',1,'⚠️'), btn('adm:unwarn','حذف تحذير',2,'🗑️'), btn('adm:send','إرسال رسالة',2,'✉️')) ] };
    case 'bank':
      return { embeds: [embed('🏦 البنك المركزي', 'استخدم الأزرار بالأسفل لكشف رصيدك أو تحويل الأموال إلى عضو آخر.\nلإنشاء حساب جديد استخدم `/bank_create`.', 0x38a169)],
        components: [rowOf(btn('bkpanel:bal','كشف حساب',3,'💳'), btn('bkpanel:transfer','تحويل',1,'💸'))] };
    case 'shop':
      return { embeds: [embed('🛒 متجر الألعاب والخصائص', 'اختر اللعبة من الأزرار بالأسفل لاستعراض وشراء الخصائص والمميزات برصيدك البنكي.', 0x805ad5)], components: [
        rowOf(btn('shop:game:roulette','روليت',1,'🎡'), btn('shop:game:mafia','مافيا',4,'🕵️'),
              btn('shop:game:typing','سرعة الكتابة',2,'⌨️'), btn('shop:game:fakkak','فكك',2,'🧩'),
              btn('shop:game:flag_guess','تخمين العلم',2,'🏳️')),
        rowOf(btn('shop:game:num_guess','تخمين الرقم',2,'🔢'), btn('shop:game:bara_salfa','برأ السالفة',1,'🎭')) ] };
    case 'games':
      return { embeds: [embed('🎮 لوحة الألعاب التفاعلية', 'اضغط على زر أي لعبة للبدء واللعب مع الأعضاء في هذا الشات!', 0x3182ce)], components: [
        rowOf(btn('game:start:roulette','روليت',1,'🎡'), btn('game:start:mafia','مافيا',4,'🕵️'),
              btn('game:start:typing','سرعة الكتابة',3,'⌨️'), btn('game:start:fakkak','فكك',3,'🧩'),
              btn('game:start:flag_guess','تخمين العلم',3,'🏳️')),
        rowOf(btn('game:start:num_guess','تخمين الرقم',2,'🔢'), btn('game:start:bara_salfa','برأ السالفة',1,'🎭')) ] };
    default: return null;
  }
}
const PANEL_CHANNEL = { ticket: s => s.tickets.channelId, guide: s => s.guide.channelId, rules: s => s.rules.channelId,
  flags: s => s.flags.channelId, decision: s => s.decisions.panelChannelId, bank: s => s.bank.channelId,
  shop: s => s.shop.channelId, games: s => s.games.channelId, admin: () => '' };

/* ============================ الإجراءات ============================ */
/* إجراءات تتم من البوت نفسه عبر الجسر فقط (بياناته الداخلية أو الصوت) */
const BRIDGE_ACTIONS = new Set(['warn', 'unwarn', 'bank-give', 'bank-take', 'voice24-join', 'voice24-leave', 'decision-create']);

async function runAction(gid, action, body, settings) {
  if (BRIDGE_ACTIONS.has(action)) {
    if (!BOT_API_URL) {
      const e = new Error('هذا الإجراء يحتاج جسر البوت: شغّل bot-bridge.js داخل مشروع البوت واضبط BOT_API_URL في متغيرات بيئة الخادم (راجع README).');
      e.code = 'NO_BRIDGE'; throw e;
    }
    return bridge('POST', `/guilds/${gid}/actions/${action}`, body);
  }
  const uid = body.userId;
  switch (action) {
    case 'ban':
      if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
      await discordBot('PUT', `/guilds/${gid}/bans/${uid}`, { reason: String(body.reason || 'بدون سبب').slice(0, 500), delete_message_seconds: 0 });
      return { ok: true, message: 'تم الحظر 🔨' };
    case 'unban':
      if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
      await discordBot('DELETE', `/guilds/${gid}/bans/${uid}`);
      return { ok: true, message: 'تم فك الحظر ♻️' };
    case 'timeout': {
      if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
      const minutes = Math.max(1, Math.min(40320, parseInt(body.minutes) || 60));
      await discordBot('PATCH', `/guilds/${gid}/members/${uid}`,
        { communication_disabled_until: new Date(Date.now() + minutes * 60000).toISOString() });
      return { ok: true, message: `تم التايم أوت ${minutes} دقيقة ⏳` };
    }
    case 'untimeout':
      if (!isId(uid)) throw new Error('ايدي العضو غير صحيح');
      await discordBot('PATCH', `/guilds/${gid}/members/${uid}`, { communication_disabled_until: null });
      return { ok: true, message: 'تم إلغاء التايم أوت ✅' };
    case 'say': {
      const cid = cleanId(body.channelId);
      const text = String(body.text || '').trim().slice(0, 2000);
      if (!cid || !text) throw new Error('اختر الشات واكتب الرسالة');
      await discordBot('POST', `/channels/${cid}/messages`,
        { content: text, allowed_mentions: { parse: body.mentionEveryone ? ['everyone'] : [] } });
      return { ok: true, message: 'أُرسلت الرسالة باسم البوت ✉️' };
    }
    case 'panel': {
      const type = String(body.type || '');
      const payload = panelPayload(type, settings);
      if (!payload) throw new Error('نوع لوحة غير معروف');
      const cid = cleanId(body.channelId) || (PANEL_CHANNEL[type] ? PANEL_CHANNEL[type](settings) : '');
      if (!cid) throw new Error('حدد شات اللوحة أولًا في الإعدادات واحفظ');
      await discordBot('POST', `/channels/${cid}/messages`, payload);
      return { ok: true, message: 'أُرسلت اللوحة ✅' };
    }
    case 'bot-profile': {
      /* اسم وصورة البوت داخل هذا السيرفر فقط — لا يتأثر أي سيرفر آخر */
      const patch = {};
      if (typeof body.nick === 'string') patch.nick = body.nick.trim().slice(0, 32) || null;
      if (body.resetAvatar) patch.avatar = null;
      else if (typeof body.avatarData === 'string' && body.avatarData) {
        if (!/^data:image\/(png|jpeg|gif|webp);base64,/.test(body.avatarData)) throw new Error('الصورة لازم تكون PNG أو JPG أو GIF أو WebP');
        if (body.avatarData.length > 3.5 * 1024 * 1024) throw new Error('الصورة كبيرة — اختر صورة أصغر من 2.5 ميجا تقريبًا');
        patch.avatar = body.avatarData;
      }
      if (!Object.keys(patch).length) throw new Error('ما فيه تغيير');
      const member = await discordBot('PATCH', `/guilds/${gid}/members/@me`, patch);
      return { ok: true, message: 'تغيّر اسم/صورة البوت في هذا السيرفر فقط ✅',
               nick: member.nick || '', avatar: member.avatar || null };
    }
    default: throw new Error('إجراء غير معروف: ' + action);
  }
}

/* ============================ الخادم ============================ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/health') return send(res, 200, {
      ok: true, app: 'nexus-bot-dashboard',
      oauthConfigured: Boolean(CLIENT_ID && CLIENT_SECRET),
      botTokenConfigured: Boolean(BOT_TOKEN),
      bridgeConfigured: Boolean(BOT_API_URL)
    });

    if (url.pathname === '/auth/login') {
      if (!CLIENT_ID) return send(res, 503, 'لم تُضبط DISCORD_CLIENT_ID بعد. راجع README.', 'text/plain; charset=utf-8');
      const state = crypto.randomBytes(16).toString('hex');
      const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: 'identify guilds', state });
      res.writeHead(302, { Location: 'https://discord.com/oauth2/authorize?' + q,
        'Set-Cookie': `nexus_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600` });
      return res.end();
    }

    if (url.pathname === '/auth/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const cookieState = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('nexus_state='));
      if (!code || !cookieState || cookieState.slice('nexus_state='.length) !== state)
        return send(res, 400, 'طلب دخول غير صالح', 'text/plain; charset=utf-8');
      const tokenRes = await fetch('https://discord.com/api/v10/oauth2/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI })
      });
      if (!tokenRes.ok) return send(res, 502, 'فشل تبادل رمز Discord', 'text/plain; charset=utf-8');
      const { access_token } = await tokenRes.json();
      const user = await discordUser('/users/@me', access_token);
      const guilds = await discordUser('/users/@me/guilds', access_token);
      // كل سيرفراته تظهر، والتحكم فقط لمن يملك صلاحية الإدارة (MANAGE_GUILD = 0x20) أو هو المالك
      const manageable = guilds.map(g => ({ id: g.id, name: g.name, icon: g.icon,
        owner: Boolean(g.owner),
        manageable: Boolean(g.owner) || (BigInt(g.permissions) & 0x20n) === 0x20n }));
      const cookie = makeSession({ user: { id: user.id, username: user.username, avatar: user.avatar }, guilds: manageable });
      res.writeHead(302, { Location: '/',
        'Set-Cookie': `nexus_session=${encodeURIComponent(cookie)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}` });
      return res.end();
    }

    if (url.pathname === '/auth/bot-callback') {
      // رجع من Discord بعد إضافة البوت إلى السيرفر — نرجّعه للوحة على سيرفره ليبدأ الضبط
      const gid = url.searchParams.get('guild_id') || '';
      const s = getSession(req);
      const target = (s && /^\d{15,20}$/.test(gid) && s.guilds.some(g => g.id === gid && g.manageable))
        ? `/?guild=${gid}&added=1` : '/';
      res.writeHead(302, { Location: target });
      return res.end();
    }

    if (url.pathname === '/auth/logout') {
      res.writeHead(302, { Location: '/', 'Set-Cookie': 'nexus_session=; Path=/; HttpOnly; Max-Age=0' });
      return res.end();
    }

    if (url.pathname === '/api/me') {
      const s = getSession(req);
      return send(res, 200, s
        ? { loggedIn: true, user: s.user, guilds: s.guilds, botTokenConfigured: Boolean(BOT_TOKEN), bridgeConfigured: Boolean(BOT_API_URL) }
        : { loggedIn: false, oauthConfigured: Boolean(CLIENT_ID) });
    }

    const gm = url.pathname.match(/^\/api\/guilds\/(\d+)\/(settings|overview|actions\/([a-z0-9-]+))$/);
    if (gm) {
      const gid = gm[1];
      const s = getSession(req);
      if (!s) return send(res, 401, { error: 'سجّل الدخول أولًا' });
      if (!s.guilds.some(g => g.id === gid && g.manageable)) return send(res, 403, { error: 'لا تملك صلاحية إدارة هذا السيرفر' });
      const all = loadSettings();

      if (gm[2] === 'settings' && req.method === 'GET')
        return send(res, 200, { guildId: gid, settings: guildSettings(all, gid) });

      if (gm[2] === 'settings' && req.method === 'PUT') {
        const clean = sanitizeSettings(await readBody(req));
        all[gid] = clean; saveSettings(all);
        let botNotified = false, bridgeError = '';
        if (BOT_API_URL) {
          try { await bridge('PUT', `/guilds/${gid}/settings`, clean); botNotified = true; }
          catch (e) { bridgeError = e.message; }
        }
        return send(res, 200, { ok: true, botNotified, bridgeError, settings: clean });
      }

      if (gm[2] === 'overview' && req.method === 'GET') {
        if (!BOT_TOKEN) return send(res, 200, { botConfigured: false, botInGuild: null, inviteUrl: botInviteUrl(gid), channels: [], roles: [], botMember: null,
          error: 'DISCORD_TOKEN غير مضبوط في متغيرات بيئة الخادم، فلا تظهر رومات السيرفر.' });
        let guild;
        try {
          guild = await discordBot('GET', `/guilds/${gid}?with_counts=true`);
        } catch (e) {
          // توكن غير صالح (مثلًا بعد Reset Token ولم يُحدَّث في الخادم): نقولها صراحة
          if (e.status === 401)
            return send(res, 200, { botConfigured: true, botInGuild: null, inviteUrl: botInviteUrl(gid),
              channels: [], roles: [], botMember: null,
              error: 'توكن البوت في الخادم غير صالح: حدّث DISCORD_TOKEN في Render بالتوكن الحالي بعد Reset Token، وبعدها حدّث الصفحة فتظهر الرومات.' });
          // البوت لسّه ما دخل هذا السيرفر: نعطي الواجهة رابط إضافته بصلاحياته
          if (e.status === 404 || e.status === 403)
            return send(res, 200, { botConfigured: true, botInGuild: false, inviteUrl: botInviteUrl(gid),
              channels: [], roles: [], botMember: null });
          throw e;
        }
        /* كل طلب وحده: فشل واحد (مثل جلب عضو البوت) لا يمسح القنوات والرتب */
        const settled = await Promise.allSettled([
          discordBot('GET', `/guilds/${gid}/channels`),
          discordBot('GET', `/guilds/${gid}/roles`),
          discordBot('GET', `/guilds/${gid}/members/@me`)
        ]);
        const val = (r, fallback) => (r.status === 'fulfilled' ? r.value : fallback);
        const channels = val(settled[0], []);
        const roles = val(settled[1], []);
        const me = val(settled[2], {});
        return send(res, 200, {
          botConfigured: true, botInGuild: true,
          guild: { id: guild.id, name: guild.name, icon: guild.icon, memberCount: guild.approximate_member_count || null },
          channels: channels.map(c => ({ id: c.id, name: c.name, type: c.type, position: c.position }))
            .sort((a, b) => a.position - b.position),
          roles: roles.filter(r => r.name !== '@everyone')
            .map(r => ({ id: r.id, name: r.name, color: r.color, position: r.position }))
            .sort((a, b) => b.position - a.position),
          botMember: { nick: me.nick || '', avatar: me.avatar || null,
                       username: me.user ? me.user.username : '', userId: me.user ? me.user.id : '' }
        });
      }

      if (gm[3] && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const result = await runAction(gid, gm[3], body, guildSettings(all, gid));
          return send(res, 200, result);
        } catch (e) {
          const code = e.code === 'NO_BOT_TOKEN' || e.code === 'NO_BRIDGE' ? 501 : (e.status === 403 ? 403 : 400);
          return send(res, code, { error: e.status === 403
            ? 'البوت ما يملك صلاحية كافية في هذا السيرفر (ارفع رتبته وأعطه الصلاحيات اللازمة).'
            : e.message });
        }
      }
      return send(res, 405, { error: 'طريقة غير مدعومة' });
    }

    // ملفات الواجهة
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const pubDir = path.join(__dirname, 'public');
    const full = path.join(pubDir, file);
    if (!full.startsWith(pubDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory())
      return send(res, 404, 'غير موجود', 'text/plain; charset=utf-8');
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
    return send(res, 200, fs.readFileSync(full), types[path.extname(full)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'خطأ داخلي' });
  }
});

if (require.main === module)
  server.listen(PORT, () => console.log(`NEXUS BOT Dashboard يعمل على المنفذ ${PORT}`));

module.exports = { DEFAULTS, sanitizeSettings, panelPayload, FLAGS, BOT_PERMISSIONS, botInviteUrl };
