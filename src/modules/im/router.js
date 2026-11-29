import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('im:router');

function validMessageIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 50 &&
    ids.every(id => typeof id === 'string' && /^om_[a-zA-Z0-9]+$/.test(id));
}

export function createImModule(im, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /** 我所在的群。GET /im/chats */
  router.get('/chats', authed, async (req, res, next) => {
    try {
      res.json(await im.chats(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 群成员。GET /im/chats/:chatId/members?page_token=&role= */
  router.get('/chats/:chatId/members', authed, async (req, res, next) => {
    try {
      res.json(
        await im.chatMembers(req.session, String(req.params.chatId), {
          pageToken: String(req.query.page_token ?? ''),
          role: String(req.query.role ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 创建群聊。POST /im/chats */
  router.post('/chats', authed, async (req, res, next) => {
    try {
      res.json(await im.createChat(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 拉人进群。POST /im/chats/:chatId/members {id_list: [open_id...]} */
  router.post('/chats/:chatId/members', authed, async (req, res, next) => {
    try {
      res.json(
        await im.addChatMembers(req.session, String(req.params.chatId), req.body?.id_list),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 更新群公告。PUT /im/chats/:chatId/announcement {content} */
  router.put('/chats/:chatId/announcement', authed, async (req, res, next) => {
    try {
      const { content } = req.body ?? {};
      if (typeof content !== 'string') {
        return res.status(400).json({ error: 'invalid_announcement', message: '请提供公告正文' });
      }
      const result = await im.updateAnnouncement(req.session, String(req.params.chatId), content);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err) {
      next(err);
    }
  });

  /** 群设置（群信息 + 各项权限 + 发言权限）。GET /im/chats/:chatId/settings */
  router.get('/chats/:chatId/settings', authed, async (req, res, next) => {
    try {
      res.json(await im.chatSettings(req.session, String(req.params.chatId)));
    } catch (err) {
      next(err);
    }
  });

  /** 更新群设置。PUT /im/chats/:chatId/settings {name?|description?|add_member_permission?|…} */
  router.put('/chats/:chatId/settings', authed, async (req, res, next) => {
    try {
      res.json(
        await im.updateChatSettings(req.session, String(req.params.chatId), req.body ?? {}),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 群发言权限明细。GET /im/chats/:chatId/moderation?page_token= */
  router.get('/chats/:chatId/moderation', authed, async (req, res, next) => {
    try {
      res.json(await im.chatModeration(req.session, req.params.chatId, String(req.query.page_token ?? '')));
    } catch (err) {
      next(err);
    }
  });

  /** 生成群分享链接。POST /im/chats/:chatId/link { validity_period? } */
  router.post('/chats/:chatId/link', authed, async (req, res, next) => {
    const validityPeriod = req.body?.validity_period ?? 'week';
    if (!['week', 'year', 'permanently'].includes(validityPeriod)) {
      return res.status(400).json({ error: 'invalid_validity_period', message: '请选择有效的链接期限' });
    }
    try {
      res.json(await im.chatShareLink(req.session, req.params.chatId, validityPeriod));
    } catch (err) {
      next(err);
    }
  });

  /** 更新群发言权限。PUT /im/chats/:chatId/moderation {moderation_setting} */
  router.put('/chats/:chatId/moderation', authed, async (req, res, next) => {
    try {
      res.json(
        await im.updateModeration(
          req.session,
          String(req.params.chatId),
          req.body?.moderation_setting,
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 群详情（含公告）。GET /im/chats/:chatId */
  router.get('/chats/:chatId', authed, async (req, res, next) => {    try {
      res.json(await im.chatDetail(req.session, String(req.params.chatId)));
    } catch (err) {
      next(err);
    }
  });

  /** 会话历史。GET /im/messages?chat_id=&container_type=chat|p2p&page_token= */
  router.get('/messages', authed, async (req, res, next) => {
    try {
      res.json(
        await im.messages(req.session, {
          chatId: String(req.query.chat_id ?? ''),
          containerType: String(req.query.container_type ?? 'chat'),
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 批量获取消息详情。POST /im/messages/batch { message_ids } */
  router.post('/messages/batch', authed, async (req, res, next) => {
    const messageIds = req.body?.message_ids;
    if (!validMessageIds(messageIds)) {
      return res.status(400).json({ error: 'invalid_message_ids', message: '请提供 1 到 50 个有效消息 ID' });
    }
    try {
      res.json(await im.batchMessages(req.session, [...new Set(messageIds)]));
    } catch (err) {
      next(err);
    }
  });

  /** 批量查询当前用户的消息已读状态。POST /im/messages/read-status { message_ids } */
  router.post('/messages/read-status', authed, async (req, res, next) => {
    const messageIds = req.body?.message_ids;
    if (!validMessageIds(messageIds)) {
      return res.status(400).json({ error: 'invalid_message_ids', message: '请提供 1 到 50 个有效消息 ID' });
    }
    try {
      res.json(await im.readStatus(req.session, [...new Set(messageIds)]));
    } catch (err) {
      next(err);
    }
  });

  /** 已读回执。GET /im/messages/:messageId/read-users?page_token= */
  router.get('/messages/:messageId/read-users', authed, async (req, res, next) => {
    try {
      res.json(
        await im.readUsers(
          req.session,
          String(req.params.messageId),
          String(req.query.page_token ?? ''),
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 表情回复列表。GET /im/messages/:messageId/reactions?page_token=&reaction_type= */
  router.get('/messages/:messageId/reactions', authed, async (req, res, next) => {
    try {
      res.json(
        await im.reactions(req.session, String(req.params.messageId), {
          pageToken: String(req.query.page_token ?? ''),
          reactionType: String(req.query.reaction_type ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 发消息。POST /im/send { chat_id, msg_type?, content?, receive_id_type? } */
  router.post('/send', authed, async (req, res, next) => {
    try {
      res.json(await im.send(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 定时消息列表。GET /im/scheduled?chat_id= */
  router.get('/scheduled', authed, async (req, res, next) => {
    try {
      res.json(im.scheduledList(String(req.query.chat_id ?? '')));
    } catch (err) {
      next(err);
    }
  });

  /** 排一条定时消息。POST /im/scheduled { chat_id, text, send_at } */
  router.post('/scheduled', authed, async (req, res, next) => {
    try {
      res.json(im.scheduleMessage(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 取消定时消息。DELETE /im/scheduled/:id */
  router.delete('/scheduled/:id', authed, async (req, res, next) => {
    try {
      res.json(im.cancelScheduled(String(req.params.id)));
    } catch (err) {
      next(err);
    }
  });

  /** 回复消息。POST /im/reply { message_id, msg_type?, content?, reply_in_thread? } */
  router.post('/reply', authed, async (req, res, next) => {
    try {
      res.json(await im.reply(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /**
   * 合并转发。POST /im/messages/merge-forward { receive_id, message_id_list, receive_id_type? }
   * 必须注册在 /messages/:messageId 系路由之前，否则 'merge-forward' 会被当成 messageId。
   */
  router.post('/messages/merge-forward', authed, async (req, res, next) => {
    try {
      res.json(await im.mergeForward(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 真·转发。POST /im/messages/:messageId/forward { receive_id, receive_id_type?, uuid? } */
  router.post('/messages/:messageId/forward', authed, async (req, res, next) => {
    try {
      res.json(
        await im.forward(req.session, String(req.params.messageId), req.body ?? {}),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 编辑消息。PUT /im/messages/:messageId { msg_type?, content } （仅本人发出的 text/post） */
  router.put('/messages/:messageId', authed, async (req, res, next) => {
    try {
      res.json(
        await im.editMessage(req.session, String(req.params.messageId), req.body ?? {}),
      );
    } catch (err) {
      next(err);
    }
  });

  /** Pin 消息。POST /im/pins { message_id } */
  router.post('/pins', authed, async (req, res, next) => {
    try {
      res.json(await im.pinMessage(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 取消 Pin。DELETE /im/pins/:messageId */
  router.delete('/pins/:messageId', authed, async (req, res, next) => {
    try {
      res.json(await im.unpinMessage(req.session, String(req.params.messageId)));
    } catch (err) {
      next(err);
    }
  });

  /** 群内 Pin 列表。GET /im/pins?chat_id=&start_time=&end_time=&page_token= */
  router.get('/pins', authed, async (req, res, next) => {
    try {
      res.json(await im.listPins(req.session, {
        chatId: String(req.query.chat_id ?? ''),
        startTime: String(req.query.start_time ?? ''),
        endTime: String(req.query.end_time ?? ''),
        pageToken: String(req.query.page_token ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 取消自己加的表情回应。DELETE /im/messages/:messageId/reactions/:reactionId */
  router.delete('/messages/:messageId/reactions/:reactionId', authed, async (req, res, next) => {
    try {
      res.json(
        await im.removeReaction(
          req.session,
          String(req.params.messageId),
          String(req.params.reactionId),
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 单条消息内容。GET /im/messages/:messageId （与 DELETE/PUT 同路径不同方法，可共存） */
  router.get('/messages/:messageId', authed, async (req, res, next) => {
    try {
      res.json(await im.messageDetail(req.session, String(req.params.messageId)));
    } catch (err) {
      next(err);
    }
  });

  /** 加表情。POST /im/messages/:messageId/reactions { reaction_type } */
  router.post('/messages/:messageId/reactions', authed, async (req, res, next) => {
    try {
      res.json(
        await im.addReaction(
          req.session,
          String(req.params.messageId),
          req.body?.reaction_type,
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 撤回消息。DELETE /im/messages/:messageId */
  router.delete('/messages/:messageId', authed, async (req, res, next) => {
    try {
      res.json(await im.removeMessage(req.session, String(req.params.messageId)));
    } catch (err) {
      next(err);
    }
  });

  /** 加急。PATCH /im/messages/:messageId/urgent { user_ids?, type: app|phone|sms } */
  router.patch('/messages/:messageId/urgent', authed, async (req, res, next) => {
    try {
      res.json(
        await im.urgent(req.session, String(req.params.messageId), req.body ?? {}),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 发交互卡片。POST /im/cards { chat_id, card } */
  router.post('/cards', authed, async (req, res, next) => {
    try {
      res.json(await im.sendCard(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 打开会话：把读标记推到 now。POST /im/chats/:chatId/read { at? } */
  router.post('/chats/:chatId/read', authed, async (req, res, next) => {
    try {
      res.json(im.markRead(req.session, String(req.params.chatId), req.body?.at));
    } catch (err) {
      next(err);
    }
  });

  /** 传图片/文件。POST /im/upload { kind: image|file, name, mime, dataBase64 } */
  router.post('/upload', authed, async (req, res, next) => {
    try {
      res.json(await im.upload(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 消息资源（图片/文件）二进制代理。GET /im/resources?message_id=&key=&type=image */
  router.get('/resources', authed, async (req, res, next) => {
    try {
      const out = await im.resource(req.session, {
        messageId: String(req.query.message_id ?? ''),
        key: String(req.query.key ?? ''),
        type: String(req.query.type ?? 'image'),
      });
      res.set('Content-Type', out.mime).send(out.buffer);
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'im',
    path: '/im',
    router,
    routes: [
      'GET /im/chats',
      'POST /im/chats',
      'GET /im/chats/:chatId',
      'POST /im/chats/:chatId/read',
      'POST /im/upload',
      'GET /im/resources',
      'GET /im/chats/:chatId/members',
      'POST /im/chats/:chatId/members',
      'PUT /im/chats/:chatId/announcement',
      'GET /im/chats/:chatId/settings',
      'PUT /im/chats/:chatId/settings',
      'GET /im/chats/:chatId/moderation',
      'POST /im/chats/:chatId/link',
      'PUT /im/chats/:chatId/moderation',
      'GET /im/messages',
      'GET /im/messages/:messageId',
      'GET /im/messages/:messageId/read-users',
      'POST /im/messages/batch',
      'POST /im/messages/read-status',
      'GET /im/messages/:messageId/reactions',
      'POST /im/send',
      'GET /im/scheduled',
      'POST /im/scheduled',
      'DELETE /im/scheduled/:id',
      'POST /im/reply',
      'POST /im/messages/merge-forward',
      'POST /im/messages/:messageId/forward',
      'PUT /im/messages/:messageId',
      'POST /im/pins',
      'DELETE /im/pins/:messageId',
      'GET /im/pins',
      'POST /im/messages/:messageId/reactions',
      'DELETE /im/messages/:messageId/reactions/:reactionId',
      'DELETE /im/messages/:messageId',
      'PATCH /im/messages/:messageId/urgent',
      'POST /im/cards',
    ],
    log,
  };
}
