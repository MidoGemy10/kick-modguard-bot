const express = require('express');
const config = require('../config');
const shiftManager = require('../shiftManager');
const presencePanel = require('../discord/presencePanel');
const logs = require('../discord/logs');
const { parseModerationAction } = require('../utils/moderationParser');
const { verifyKickRequest } = require('./verifyWebhook');
const chatMessageHistory = require('../utils/chatMessageHistory');
const db = require('../db');

function hasModeratorBadge(sender) {
  const badges = sender?.identity?.badges || [];
  return badges.some((b) => String(b.type).toLowerCase() === 'moderator');
}

function createWebhookServer() {
  const app = express();

  app.get('/', (req, res) => {
    res.json({ ok: true, service: 'Kick ModGuard Bot' });
  });

  app.post('/kick/webhook', express.raw({ type: '*/*' }), async (req, res) => {
    try {
      const valid = await verifyKickRequest(req.headers, req.body);
      if (!valid) {
        console.error('[KICK_WEBHOOK_REJECTED] invalid signature', {
          eventType: req.headers['kick-event-type'] || 'unknown',
          messageId: req.headers['kick-event-message-id'] || 'missing'
        });
        return res.status(401).json({ ok: false, error: 'invalid signature' });
      }

      const messageId = req.headers['kick-event-message-id'];
      if (shiftManager.hasEventBeenProcessed(messageId)) {
        return res.status(200).json({ ok: true, duplicated: true });
      }

      const finish = (body, status = 200) => {
        // Mark only after successful handling. A failed request can then be retried by Kick.
        if (messageId) {
          const marked = shiftManager.markEventProcessed(messageId);
          if (!marked && !shiftManager.hasEventBeenProcessed(messageId)) {
            throw new Error(`Could not persist processed Kick event ${messageId}`);
          }
        } else {
          console.warn('[KICK_WEBHOOK_WARNING] missing kick-event-message-id; event cannot be deduplicated');
        }
        return res.status(status).json(body);
      };

      const eventType = req.headers['kick-event-type'];
      const payload = JSON.parse(req.body.toString('utf8'));
      console.log('[KICK_WEBHOOK_RECEIVED]', {
        eventType: eventType || 'unknown',
        messageId: messageId || 'missing'
      });

      if (config.kickBroadcasterUserId && payload?.broadcaster?.user_id) {
        if (String(payload.broadcaster.user_id) !== String(config.kickBroadcasterUserId)) {
          return finish({ ok: true, ignored: 'different broadcaster' });
        }
      }

      if (eventType === 'chat.message.sent') {
        const sender = payload.sender;
        if (!sender?.user_id) return finish({ ok: true, ignored: 'no sender' });
        // Save recent messages for all chatters so a later moderation log can show the target's last message.
        chatMessageHistory.storeChatMessage({
          kickUserId: sender.user_id,
          kickUsername: sender.username,
          content: payload.content,
          createdAt: payload.created_at
        });

        // ملاحظة: لو عايز تحسب رسائل المودات فقط لما بادج Moderator ظاهر، فعل الشرط ده.
        // حالياً بنعتمد على ربط الأدمن لليوزر، عشان بعض الأحداث/الحالات ممكن badge ما يظهرش فيها.
        const result = await shiftManager.recordActivityForKickUser({
          kickUserId: sender.user_id,
          kickUsername: sender.username,
          type: 'chat_message',
          content: payload.content,
          createdAt: payload.created_at,
          requireValidChat: true
        });

        return finish({ ok: true, counted: result.ok, reason: result.reason || null, moderatorBadge: hasModeratorBadge(sender) });
      }

      if (eventType === 'moderation.banned') {
        const details = parseModerationAction(payload);
        details.lastMessage = chatMessageHistory.getLastMessageBefore({
          kickUserId: details.targetUserId,
          kickUsername: details.targetUsername,
          before: details.createdAt
        })?.content || null;

        if (!details.moderatorUserId) {
          await logs.logModerationAction({
            mod: null,
            details,
            resultReason: 'لم يتم العثور على بيانات المود داخل حدث Kick'
          });
          db.prepare(`INSERT INTO active_kick_sanctions
            (target_user_id, target_username, sanction_type, moderator_user_id, moderator_username, created_at, expires_at, active)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1)`)
            .run(details.targetUserId, details.targetUsername, details.kind, null,
              details.moderatorUsername, details.createdAt, details.kind === 'timeout' ? details.expiresAt : null);
          return finish({ ok: true, logged: true, counted: false, reason: 'no moderator' });
        }

        const linkedMod = shiftManager.getModByKickUserId(details.moderatorUserId);
        let result = { ok: false, reason: 'لم يتم تسجيل الإجراء في إحصائيات المود' };
        try {
          result = await shiftManager.recordActivityForKickUser({
            kickUserId: details.moderatorUserId,
            kickUsername: details.moderatorUsername,
            type: details.type,
            content: details.summary,
            createdAt: details.createdAt,
            requireValidChat: false,
            logDetails: details
          });
        } catch (activityError) {
          // Do not let a statistics/database error suppress the moderation log itself.
          console.error('[MODERATION_STATS_ERROR]', activityError);
          result = { ok: false, reason: 'تعذر تحديث إحصائيات المود؛ تم إرسال اللوج' };
        }

        // Send the moderation log even when the moderator is not registered or stats fail.
        // If Discord rejects the log, logModerationAction throws and Kick receives HTTP 500,
        // so the event is not marked as processed and can be retried.
        await logs.logModerationAction({
          mod: result.ok ? result.mod : (linkedMod || null),
          details,
          resultReason: result.ok ? null : (result.reason || 'لم يتم احتساب الإجراء كنشاط')
        });
        db.prepare(`INSERT INTO active_kick_sanctions
          (target_user_id, target_username, sanction_type, moderator_user_id, moderator_username, created_at, expires_at, active)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1)`)
          .run(details.targetUserId, details.targetUsername, details.kind, details.moderatorUserId,
            details.moderatorUsername, details.createdAt, details.kind === 'timeout' ? details.expiresAt : null);

        return finish({ ok: true, logged: true, counted: result.ok, action: details.kind, reason: result.reason || null });
      }

      if (eventType === 'livestream.status.updated') {
        await shiftManager.updateStreamState(payload);
        await presencePanel.handleStreamStatusChanged(Boolean(payload.is_live));
        return finish({ ok: true, live: payload.is_live });
      }

      return finish({ ok: true, ignored: eventType });
    } catch (err) {
      console.error('[KICK_WEBHOOK_ERROR]', {
        message: err.message,
        eventType: req.headers['kick-event-type'] || 'unknown',
        messageId: req.headers['kick-event-message-id'] || 'missing',
        stack: err.stack
      });
      return res.status(500).json({ ok: false, error: 'server error' });
    }
  });

  return app;
}

function startWebhookServer() {
  const app = createWebhookServer();
  app.listen(config.port, () => {
    console.log(`[WEB] Listening on port ${config.port}`);
    console.log(`[WEB] Kick webhook: ${config.publicUrl || `http://localhost:${config.port}`}/kick/webhook`);
  });
}

module.exports = { createWebhookServer, startWebhookServer };
