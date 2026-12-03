const crypto = require('crypto');
const WebSocket = require('ws');
const config = require('../config');
const db = require('../db');
const logs = require('../discord/logs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let stopped = false;
let running = false;

async function getChannelInfo() {
  if (config.kickChatroomId && config.kickChannelId) {
    return { chatroomId: String(config.kickChatroomId), channelId: String(config.kickChannelId) };
  }
  if (!config.kickChannelSlug) throw new Error('Set KICK_CHANNEL_SLUG or both KICK_CHATROOM_ID and KICK_CHANNEL_ID');
  const response = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(config.kickChannelSlug)}`, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0', origin: 'https://kick.com', referer: 'https://kick.com/' }
  });
  if (!response.ok) throw new Error(`Kick channel lookup failed: HTTP ${response.status}; set KICK_CHATROOM_ID and KICK_CHANNEL_ID manually`);
  const body = await response.json();
  const chatroomId = body?.chatroom?.id;
  const channelId = body?.chatroom?.channel_id || body?.id;
  if (!chatroomId || !channelId) throw new Error('Kick channel response did not contain chatroom.id and channel_id');
  return { chatroomId: String(chatroomId), channelId: String(channelId) };
}

async function getRealtimeUrl(channelId, clientId) {
  const common = { client: { id: clientId, type: 'web' }, capabilities: { accepted_providers: [{ provider: 'centrifugo' }] } };
  const [connRes, tokenRes] = await Promise.all([
    fetch(`https://web.kick.com/api/v1/realtime/channels/${channelId}/chat/connection`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://kick.com', referer: 'https://kick.com/' }, body: JSON.stringify(common) }),
    fetch('https://web.kick.com/api/v1/realtime/auth/connection', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://kick.com', referer: 'https://kick.com/' }, body: JSON.stringify({ client_id: clientId }) })
  ]);
  if (!connRes.ok) throw new Error(`Kick realtime connection negotiation failed: HTTP ${connRes.status}`);
  if (!tokenRes.ok) throw new Error(`Kick realtime guest token failed: HTTP ${tokenRes.status}`);
  const [conn, token] = await Promise.all([connRes.json(), tokenRes.json()]);
  const url = conn?.data?.connections?.find((x) => x.provider === 'centrifugo')?.credentials?.url;
  const jwt = token?.data?.token;
  if (!url || !jwt) throw new Error('Kick realtime negotiation did not return Centrifugo URL/token');
  return { url, jwt };
}

function decodeData(value) {
  let data = value;
  for (let i = 0; i < 3 && typeof data === 'string'; i++) {
    try { data = JSON.parse(data); } catch { break; }
  }
  return data;
}

function parsePublication(frame) {
  let data = decodeData(frame);
  if (data?.push?.pub) data = data.push.pub;
  if (data?.pub) data = data.pub;
  if (data?.data) data = decodeData(data.data);
  if (data?.event && data?.data) return { name: data.event, payload: decodeData(data.data) };
  if (data?.type && data?.data) return { name: data.type, payload: decodeData(data.data) };
  return null;
}

function extractUser(user) {
  return {
    id: user?.id ?? user?.user_id ?? null,
    username: user?.username || user?.slug || 'unknown'
  };
}

async function handleUnban(payload) {
  const target = extractUser(payload.user || payload.banned_user || payload.target);
  const actor = extractUser(payload.unbanned_by || payload.banned_by || payload.moderator || payload.actor);
  if (!target.username || target.username === 'unknown') return;
  const now = new Date(payload.created_at || Date.now()).toISOString();
  const candidates = target.id
    ? db.prepare(`SELECT * FROM active_kick_sanctions WHERE active=1 AND target_user_id=? ORDER BY created_at DESC`).all(String(target.id))
    : db.prepare(`SELECT * FROM active_kick_sanctions WHERE active=1 AND target_username=? COLLATE NOCASE ORDER BY created_at DESC`).all(target.username);
  const sanction = candidates.find((row) => {
    if (row.sanction_type === 'ban') return true;
    return row.expires_at && new Date(row.expires_at).getTime() > new Date(now).getTime();
  });
  if (!sanction) return;
  const result = db.prepare(`UPDATE active_kick_sanctions SET active=0, removed_at=?, removal_event_id=? WHERE id=? AND active=1`)
    .run(now, String(payload.id || crypto.randomUUID()), sanction.id);
  if (!result.changes) return;
  try {
    await logs.logSanctionRemoval({ sanction, event: { actorUsername: actor.username, createdAt: now } });
    console.log(`[KICK_UNBAN_LOG_SENT] target=${sanction.target_username} actor=${actor.username} kind=${sanction.sanction_type}`);
  } catch (err) {
    // Restore active state so an operator can retry after fixing Discord delivery.
    db.prepare('UPDATE active_kick_sanctions SET active=1, removed_at=NULL, removal_event_id=NULL WHERE id=?').run(sanction.id);
    throw err;
  }
}

async function runConnection({ chatroomId, channelId }) {
  const clientId = crypto.randomUUID();
  const { url, jwt } = await getRealtimeUrl(channelId, clientId);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: 'https://kick.com' } });
    let connected = false;
    let commandId = 1;
    let pingTimer;
    const timeout = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('Centrifugo connection timeout')); }, 20000);
    const send = (obj) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
    ws.on('open', () => send({ id: commandId++, connect: { token: jwt, name: 'js' } }));
    ws.on('message', async (buffer) => {
      let frame;
      try { frame = JSON.parse(buffer.toString()); } catch { return; }
      const frames = Array.isArray(frame) ? frame : [frame];
      for (const item of frames) {
        if (item?.connect) {
          if (item.error) { clearTimeout(timeout); ws.close(); reject(new Error(`Centrifugo auth error ${item.error.code}: ${item.error.message}`)); return; }
          connected = true; clearTimeout(timeout);
          send({ id: commandId++, subscribe: { channel: `chatrooms.${chatroomId}.v2` } });
          pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{}'); }, 20000);
          console.log(`[KICK_CHAT] Centrifugo connected; subscribing chatrooms.${chatroomId}.v2`);
        }
        if (item?.push?.pub) {
          const event = parsePublication(item);
          if (event && /UserUnbannedEvent$/.test(event.name)) {
            try { await handleUnban(event.payload || {}); }
            catch (err) { console.error('[KICK_UNBAN_PROCESS_ERROR]', err.message); }
          }
        }
        if (item?.push?.ping || item?.ping) send({});
      }
    });
    ws.on('error', (err) => { clearTimeout(timeout); if (!connected) reject(err); });
    ws.on('close', () => { clearInterval(pingTimer); clearTimeout(timeout); resolve(); });
  });
}

async function startKickRealtimeMonitor() {
  if (running) return;
  running = true;
  while (!stopped) {
    try {
      const ids = await getChannelInfo();
      console.log(`[KICK_CHAT] Starting realtime monitor for chatroom ${ids.chatroomId}`);
      await runConnection(ids);
      if (!stopped) console.warn('[KICK_CHAT] Socket closed; reconnecting');
    } catch (err) {
      console.error('[KICK_CHAT_CONNECTION_ERROR]', err.message);
    }
    if (!stopped) await sleep(5000);
  }
  running = false;
}

function stopKickRealtimeMonitor() { stopped = true; }
module.exports = { startKickRealtimeMonitor, stopKickRealtimeMonitor, handleUnban };
