const db = require('./db');
const config = require('./config');
const { nowIso, diffMinutes } = require('./utils/time');
const { dateRangeForLocalDay, localDateString } = require('./utils/reportDates');
const { isValidActivity, normalizeMessage } = require('./utils/activityFilter');
const logs = require('./discord/logs');

function getModByDiscord(discordId) {
  return db.prepare('SELECT * FROM mods WHERE discord_id = ? AND active = 1').get(String(discordId));
}

function getModByKickUserId(kickUserId) {
  return db.prepare('SELECT * FROM mods WHERE kick_user_id = ? AND active = 1').get(String(kickUserId));
}

function getModByKickUsername(username) {
  return db.prepare('SELECT * FROM mods WHERE lower(kick_username) = lower(?) AND active = 1').get(String(username));
}

function upsertKickUserId(modId, kickUserId) {
  db.prepare('UPDATE mods SET kick_user_id = ? WHERE id = ? AND (kick_user_id IS NULL OR kick_user_id = ?)')
    .run(String(kickUserId), modId, String(kickUserId));
}

function touchModActivity(modId, eventTime, type) {
  db.prepare('UPDATE mods SET last_activity_at = ?, last_activity_type = ? WHERE id = ?')
    .run(eventTime, type, modId);
}

function addMod({ discordId, kickUsername, kickUserId = null }) {
  const stmt = db.prepare(`
    INSERT INTO mods (discord_id, kick_user_id, kick_username, active)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(discord_id) DO UPDATE SET
      kick_user_id = COALESCE(excluded.kick_user_id, mods.kick_user_id),
      kick_username = excluded.kick_username,
      active = 1
  `);

  stmt.run(
    String(discordId),
    kickUserId ? String(kickUserId) : null,
    String(kickUsername)
  );

  return getModByDiscord(discordId);
}

function removeMod(discordId) {
  const mod = db.prepare('SELECT * FROM mods WHERE discord_id = ?').get(String(discordId));
  if (!mod) return { changes: 0 };
  db.prepare(`
    UPDATE presence_sessions
    SET status = 'closed', ended_at = last_activity_at, close_reason = 'تم حذف المود من النظام'
    WHERE mod_id = ? AND status = 'open'
  `).run(mod.id);
  return db.prepare('UPDATE mods SET active = 0 WHERE discord_id = ?').run(String(discordId));
}

function getOpenShift(modId) {
  return db.prepare(
    'SELECT * FROM shifts WHERE mod_id = ? AND status = ? ORDER BY id DESC LIMIT 1'
  ).get(modId, 'open');
}

async function startShiftForMod(mod) {
  const open = getOpenShift(mod.id);

  if (open) {
    return {
      alreadyOpen: true,
      shift: open
    };
  }

  const now = nowIso();

  const info = db.prepare(`
    INSERT INTO shifts (mod_id, started_at, last_activity_at, status)
    VALUES (?, ?, ?, 'open')
  `).run(mod.id, now, now);

  touchModActivity(mod.id, now, 'shift_start');

  const shift = db
    .prepare('SELECT * FROM shifts WHERE id = ?')
    .get(info.lastInsertRowid);

  await logs.logShiftStart({ mod, shift });

  return {
    alreadyOpen: false,
    shift
  };
}

async function startShiftByDiscord(discordId) {
  const mod = getModByDiscord(discordId);

  if (!mod) {
    return {
      ok: false,
      reason: 'المود مش متضاف في النظام.'
    };
  }

  if (config.countOnlyWhenLive && !isStreamLive()) {
    return {
      ok: false,
      reason: 'القناة ليست Live الآن، والتسجيل وقت الأوفلاين مقفول.'
    };
  }

  const result = await startShiftForMod(mod);

  return {
    ok: true,
    mod,
    ...result
  };
}

function computeShiftMinutes(shift, closedAtIso = nowIso()) {
  const total = diffMinutes(closedAtIso, shift.started_at);

  return {
    total,
    idle: 0,
    active: total
  };
}

async function closeShift(shiftId, reason = 'مغلق يدويًا') {
  const shift = db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId);

  if (!shift || shift.status !== 'open') {
    return null;
  }

  const endedAt = nowIso();
  const minutes = computeShiftMinutes(shift, endedAt);

  db.prepare(`
    UPDATE shifts
    SET ended_at = ?,
        status = 'closed',
        close_reason = ?,
        total_minutes = ?,
        active_minutes = ?,
        idle_minutes = ?
    WHERE id = ?
  `).run(
    endedAt,
    reason,
    minutes.total,
    minutes.active,
    minutes.idle,
    shiftId
  );

  const closed = db.prepare('SELECT * FROM shifts WHERE id = ?').get(shiftId);
  const mod = db.prepare('SELECT * FROM mods WHERE id = ?').get(shift.mod_id);

  await logs.logShiftClosed({
    mod,
    shift: closed,
    reason
  });

  return closed;
}

async function closeShiftByDiscord(discordId, reason = 'خروج يدوي') {
  const mod = getModByDiscord(discordId);

  if (!mod) {
    return {
      ok: false,
      reason: 'المود مش متضاف في النظام.'
    };
  }

  const shift = getOpenShift(mod.id);

  if (!shift) {
    return {
      ok: false,
      reason: 'لا يوجد شيفت مفتوح لهذا المود.'
    };
  }

  const closed = await closeShift(shift.id, reason);

  return {
    ok: true,
    mod,
    shift: closed
  };
}

function isStreamLive() {
  const state = db.prepare('SELECT * FROM stream_state WHERE id = 1').get();
  return Boolean(state?.is_live);
}

async function updateStreamState(payload) {
  const isLive = payload.is_live ? 1 : 0;
  const wasLive = isStreamLive();

  db.prepare(`
    UPDATE stream_state
    SET is_live = ?,
        title = ?,
        started_at = ?,
        ended_at = ?,
        last_event_at = ?
    WHERE id = 1
  `).run(
    isLive,
    payload.title || null,
    payload.started_at || null,
    payload.ended_at || null,
    nowIso()
  );

  if (!isLive || wasLive !== Boolean(isLive)) {
    closeAllPresenceSessions(isLive ? 'بداية بث جديد على Kick' : 'انتهى اللايف على Kick');
  }

  if (!isLive && config.closeShiftWhenStreamEnds) {
    await closeAllOpenShifts('انتهى اللايف على Kick');
  }
}

async function closeAllOpenShifts(reason) {
  const shifts = db.prepare(
    'SELECT * FROM shifts WHERE status = ?'
  ).all('open');

  for (const shift of shifts) {
    await closeShift(shift.id, reason);
  }
}

function recordPresenceEvent({ mod, type, content, eventTime, logDetails = null }) {
  const eventMs = new Date(eventTime).getTime();
  if (!Number.isFinite(eventMs)) throw new Error('وقت حدث Kick غير صالح');

  const gapLimitSeconds = config.activityGapMaxMinutes * 60;
  const countPresence = isStreamLive() || !config.countOnlyWhenLive;
  const moderationKind = type === 'moderation_ban'
    ? 'ban'
    : type === 'moderation_timeout'
      ? 'timeout'
      : null;

  const transaction = db.transaction(() => {
    let session = countPresence ? db.prepare(`
      SELECT * FROM presence_sessions
      WHERE mod_id = ? AND status = 'open'
      ORDER BY id DESC LIMIT 1
    `).get(mod.id) : null;

    let sessionId = null;
    let creditedSeconds = 0;
    let pointsAwarded = 0;
    let shouldUpdateLastActivity = countPresence;

    if (countPresence && session) {
      const lastMs = new Date(session.last_activity_at).getTime();
      const gapSeconds = Math.floor((eventMs - lastMs) / 1000);

      if (gapSeconds < 0) {
        // Late/out-of-order webhook: keep its history, but never rewind the active session.
        shouldUpdateLastActivity = false;
        sessionId = session.id;
      } else if (gapSeconds <= gapLimitSeconds) {
        creditedSeconds = gapSeconds;
        sessionId = session.id;
        db.prepare(`
          UPDATE presence_sessions
          SET last_activity_at = ?, active_seconds = active_seconds + ?
          WHERE id = ?
        `).run(eventTime, creditedSeconds, session.id);
      } else {
        db.prepare(`
          UPDATE presence_sessions
          SET status = 'closed', ended_at = last_activity_at, close_reason = 'انتهاء النشاط بسبب عدم وجود تفاعل'
          WHERE id = ?
        `).run(session.id);
        session = null;
      }
    }

    if (countPresence && !session) {
      const result = db.prepare(`
        INSERT INTO presence_sessions (mod_id, started_at, last_activity_at, status)
        VALUES (?, ?, ?, 'open')
      `).run(mod.id, eventTime, eventTime);
      sessionId = Number(result.lastInsertRowid);
    }

    const score = db.prepare('SELECT * FROM mod_scores WHERE mod_id = ?').get(mod.id);
    const oldSeconds = Number(score?.active_seconds ?? ((score?.active_minutes || 0) * 60));
    const newSeconds = oldSeconds + creditedSeconds;
    pointsAwarded = Math.max(0, Math.floor(newSeconds / 60) - Math.floor(oldSeconds / 60));
    const isChat = type === 'chat_message';
    const isModeration = Boolean(moderationKind);
    const isBan = moderationKind === 'ban';
    const isTimeout = moderationKind === 'timeout';

    db.prepare(`
      INSERT INTO mod_scores (
        mod_id, points, active_minutes, active_seconds, messages_count,
        moderation_count, ban_count, timeout_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mod_id) DO UPDATE SET
        points = mod_scores.points + excluded.points,
        active_minutes = CAST(excluded.active_seconds / 60 AS INTEGER),
        active_seconds = excluded.active_seconds,
        messages_count = mod_scores.messages_count + excluded.messages_count,
        moderation_count = mod_scores.moderation_count + excluded.moderation_count,
        ban_count = mod_scores.ban_count + excluded.ban_count,
        timeout_count = mod_scores.timeout_count + excluded.timeout_count
    `).run(
      mod.id,
      pointsAwarded,
      Math.floor(newSeconds / 60),
      newSeconds,
      isChat ? 1 : 0,
      isModeration ? 1 : 0,
      isBan ? 1 : 0,
      isTimeout ? 1 : 0
    );

    db.prepare(`
      INSERT INTO activity_events (
        mod_id, session_id, event_type, content, moderation_kind,
        target_username, created_at, credited_seconds, points_awarded, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      mod.id,
      sessionId,
      type,
      content || null,
      moderationKind,
      logDetails?.targetUsername || null,
      eventTime,
      creditedSeconds,
      pointsAwarded,
      logDetails ? JSON.stringify(logDetails) : null
    );

    if (shouldUpdateLastActivity) {
      db.prepare(`
        UPDATE mods
        SET last_activity_at = ?, last_activity_type = ?
        WHERE id = ? AND (last_activity_at IS NULL OR last_activity_at <= ?)
      `).run(eventTime, type, mod.id, eventTime);
    }

    // Preserve the legacy activity history when an old manual shift is still open.
    const legacyShift = getOpenShift(mod.id);
    if (legacyShift) {
      db.prepare(`
        INSERT INTO mod_activity (shift_id, mod_id, type, content, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(legacyShift.id, mod.id, type, normalizeMessage(content || type), eventTime);
      if (shouldUpdateLastActivity) {
        db.prepare('UPDATE shifts SET last_activity_at = ? WHERE id = ? AND last_activity_at <= ?')
          .run(eventTime, legacyShift.id, eventTime);
      }
    }

    return { sessionId, creditedSeconds, pointsAwarded, session: db.prepare('SELECT * FROM presence_sessions WHERE id = ?').get(sessionId) };
  });

  return transaction();
}

async function recordActivityForKickUser({
  kickUserId,
  kickUsername,
  type,
  content,
  createdAt,
  requireValidChat = true,
  logDetails = null
}) {
  let mod = kickUserId ? getModByKickUserId(kickUserId) : null;

  if (!mod && kickUsername) {
    mod = getModByKickUsername(kickUsername);
    if (mod && kickUserId) {
      upsertKickUserId(mod.id, kickUserId);
      mod = getModByKickUserId(kickUserId) || mod;
    }
  }

  if (!mod) {
    return { ok: false, reason: 'اليوزر مش مربوط بأي مود.' };
  }

  if (config.countOnlyWhenLive && !isStreamLive() && type === 'chat_message') {
    return { ok: false, reason: 'القناة ليست Live.' };
  }

  let storedContent = content || type;
  if (type === 'chat_message' && requireValidChat) {
    const check = isValidActivity(content, mod.id);
    if (!check.ok) return { ok: false, reason: check.reason };
    storedContent = check.normalized;
  }

  const parsedTime = createdAt ? new Date(createdAt) : new Date();
  if (Number.isNaN(parsedTime.getTime())) {
    return { ok: false, reason: 'وقت الحدث غير صالح.' };
  }
  const eventTime = parsedTime.toISOString();
  const result = recordPresenceEvent({ mod, type, content: normalizeMessage(storedContent), eventTime, logDetails });

  // Moderation events are logged once by the webhook after target history is attached.
  if (!String(type || '').startsWith('moderation_')) {
    await logs.logActivity({ mod, type, content: storedContent, details: logDetails });
  }

  return {
    ok: true,
    mod,
    shift: null,
    session: result.session,
    creditedSeconds: result.creditedSeconds,
    pointsAwarded: result.pointsAwarded
  };
}

function hasEventBeenProcessed(messageId) {
  if (!messageId) return false;
  return Boolean(db.prepare('SELECT 1 FROM processed_events WHERE message_id = ?').get(String(messageId)));
}

function markEventProcessed(messageId) {
  if (!messageId) return true;
  try {
    db.prepare('INSERT INTO processed_events (message_id) VALUES (?)').run(String(messageId));
    return true;
  } catch {
    return false;
  }
}

function closeInactivePresenceSessions() {
  const cutoff = new Date(Date.now() - config.activityGapMaxMinutes * 60000).toISOString();
  return db.prepare(`
    UPDATE presence_sessions
    SET status = 'closed', ended_at = last_activity_at, close_reason = 'انتهاء النشاط بسبب عدم وجود تفاعل'
    WHERE status = 'open' AND last_activity_at < ?
  `).run(cutoff);
}

function closeAllPresenceSessions(reason = 'انتهى اللايف على Kick') {
  return db.prepare(`
    UPDATE presence_sessions
    SET status = 'closed', ended_at = last_activity_at, close_reason = ?
    WHERE status = 'open'
  `).run(reason);
}

function reportQuery(since, until) {
  const dateFilter = since ? 'AND e.created_at >= ?' : '';
  const untilFilter = until ? 'AND e.created_at < ?' : '';
  const args = [];
  if (since) args.push(since);
  if (until) args.push(until);
  return db.prepare(`
    SELECT
      m.discord_id,
      m.kick_username,
      COUNT(e.id) AS events_count,
      COALESCE(SUM(e.credited_seconds), 0) AS active_seconds,
      COALESCE(SUM(e.points_awarded), 0) AS points,
      COALESCE(SUM(CASE WHEN e.event_type = 'chat_message' THEN 1 ELSE 0 END), 0) AS messages_count,
      COALESCE(SUM(CASE WHEN e.moderation_kind IS NOT NULL THEN 1 ELSE 0 END), 0) AS moderation_count,
      COALESCE(SUM(CASE WHEN e.moderation_kind = 'ban' THEN 1 ELSE 0 END), 0) AS ban_count,
      COALESCE(SUM(CASE WHEN e.moderation_kind = 'timeout' THEN 1 ELSE 0 END), 0) AS timeout_count,
      CAST(COALESCE(SUM(e.credited_seconds), 0) / 60 AS INTEGER) AS active_minutes,
      CAST(COALESCE(SUM(e.credited_seconds), 0) / 60 AS INTEGER) AS total_minutes,
      0 AS idle_minutes
    FROM mods m
    LEFT JOIN activity_events e
      ON e.mod_id = m.id ${dateFilter} ${untilFilter}
    WHERE m.active = 1
    GROUP BY m.id
    ORDER BY points DESC, active_seconds DESC, moderation_count DESC
  `).all(...args);
}

function getReport(period = 'today', hours = null) {
  if (period === 'all') {
    return db.prepare(`
      SELECT
        m.discord_id,
        m.kick_username,
        COALESCE(s.points, 0) AS points,
        COALESCE(s.active_seconds, COALESCE(s.active_minutes, 0) * 60) AS active_seconds,
        CAST(COALESCE(s.active_seconds, COALESCE(s.active_minutes, 0) * 60) / 60 AS INTEGER) AS active_minutes,
        CAST(COALESCE(s.active_seconds, COALESCE(s.active_minutes, 0) * 60) / 60 AS INTEGER) AS total_minutes,
        0 AS idle_minutes,
        COALESCE(s.messages_count, 0) AS messages_count,
        COALESCE(s.moderation_count, 0) AS moderation_count,
        COALESCE(s.ban_count, 0) AS ban_count,
        COALESCE(s.timeout_count, 0) AS timeout_count,
        COALESCE(legacy.legacy_shift_minutes, 0) AS legacy_shift_minutes
      FROM mods m
      LEFT JOIN mod_scores s ON s.mod_id = m.id
      LEFT JOIN (
        SELECT mod_id, SUM(active_minutes) AS legacy_shift_minutes
        FROM shifts
        WHERE status = 'closed'
        GROUP BY mod_id
      ) legacy ON legacy.mod_id = m.id
      WHERE m.active = 1
      ORDER BY points DESC, active_seconds DESC, moderation_count DESC
    `).all();
  }

  let since;
  if (period === 'hours') {
    const parsedHours = Number(hours);
    if (!Number.isInteger(parsedHours) || parsedHours < 1 || parsedHours > 8760) {
      throw new Error('عدد الساعات يجب أن يكون رقمًا صحيحًا من 1 إلى 8760.');
    }
    since = new Date(Date.now() - parsedHours * 60 * 60 * 1000).toISOString();
  } else if (period === 'week') {
    since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  } else if (period === 'month') {
    since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  } else {
    since = dateRangeForLocalDay(localDateString()).start;
  }
  return reportQuery(since, null);
}

function getDailyReport(dateString = localDateString()) {
  const range = dateRangeForLocalDay(dateString);
  return {
    date: dateString,
    ...range,
    rows: reportQuery(range.start, range.end)
  };
}

function getDailyActivityLog(dateString = localDateString()) {
  const range = dateRangeForLocalDay(dateString);
  const events = db.prepare(`
    SELECT
      e.id, e.event_type, e.content, e.moderation_kind, e.target_username,
      e.created_at, e.credited_seconds, e.points_awarded, e.metadata_json,
      m.discord_id, m.kick_username
    FROM activity_events e
    INNER JOIN mods m ON m.id = e.mod_id
    WHERE e.created_at >= ? AND e.created_at < ?
    ORDER BY e.created_at ASC, e.id ASC
  `).all(range.start, range.end);

  const totals = events.reduce((acc, event) => {
    acc.activeSeconds += Number(event.credited_seconds || 0);
    acc.points += Number(event.points_awarded || 0);
    if (event.event_type === 'chat_message') acc.messages += 1;
    if (event.moderation_kind === 'ban') acc.bans += 1;
    if (event.moderation_kind === 'timeout') acc.timeouts += 1;
    return acc;
  }, { activeSeconds: 0, points: 0, messages: 0, bans: 0, timeouts: 0 });

  return { date: dateString, ...range, events, totals };
}

function getModStatus(discordId) {
  const mod = getModByDiscord(discordId);
  if (!mod) return null;
  const score = db.prepare('SELECT * FROM mod_scores WHERE mod_id = ?').get(mod.id) || {};
  const live = isStreamLive();
  const lastActivityMs = mod.last_activity_at ? new Date(mod.last_activity_at).getTime() : 0;
  const isPresent = Boolean(live && lastActivityMs && Date.now() - lastActivityMs <= config.presenceActiveMinutes * 60000);
  const session = db.prepare(`
    SELECT * FROM presence_sessions
    WHERE mod_id = ? AND status = 'open'
    ORDER BY id DESC LIMIT 1
  `).get(mod.id) || null;
  return {
    mod,
    live,
    isPresent,
    activeSeconds: Number(score.active_seconds ?? ((score.active_minutes || 0) * 60)),
    points: Number(score.points || 0),
    messagesCount: Number(score.messages_count || 0),
    moderationCount: Number(score.moderation_count || 0),
    banCount: Number(score.ban_count || 0),
    timeoutCount: Number(score.timeout_count || 0),
    session
  };
}

module.exports = {
  addMod,
  removeMod,
  getModByDiscord,
  getModByKickUserId,
  getOpenShift,
  startShiftByDiscord,
  closeShiftByDiscord,
  closeShift,
  closeAllOpenShifts,
  recordActivityForKickUser,
  updateStreamState,
  hasEventBeenProcessed,
  markEventProcessed,
  getReport,
  getDailyReport,
  getDailyActivityLog,
  getModStatus,
  isStreamLive,
  closeInactivePresenceSessions,
  closeAllPresenceSessions
};
