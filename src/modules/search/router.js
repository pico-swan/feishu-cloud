import express from 'express';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('search:router');

export function createSearchModule(search, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /**
   * 全局搜索：消息/云文档/知识库/待办/日程/审批/群聊各调飞书原生检索接口
   * （通讯录走部门成员过滤、审批走最近任务本地过滤），按类别聚合后返回。
   * GET /search?q=&types=message,doc,wiki,contact,task,event,approval,chat&page_tokens={"message":"..."}
   *
   * `page_tokens` 是按类型翻页的 JSON（飞书各类的 token 不通用），
   * `page_token` 保留为「所有类型共用」的旧参数。
   *
   * 高级筛选：`days`（近 N 天）/ `since` / `until`（日期或 ISO）、`sender`（发送者 open_id）、
   * `doc_type`（DOCX/SHEET/BITABLE/MINDNOTE/SLIDES/FILE/FOLDER）、`title_only=1`。
   * 只有 title_only 是飞书真参数，其余按已拉取的这一页本地过滤（响应里的 sources.filters 说明）。
   */
  router.get('/', authed, async (req, res, next) => {
    try {
      res.json(
        await search.search(req.session, {
          q: String(req.query.q ?? ''),
          types: String(req.query.types ?? ''),
          pageToken: String(req.query.page_token ?? ''),
          pageTokens: String(req.query.page_tokens ?? ''),
          days: String(req.query.days ?? ''),
          since: String(req.query.since ?? ''),
          until: String(req.query.until ?? ''),
          sender: String(req.query.sender ?? ''),
          docType: String(req.query.doc_type ?? ''),
          titleOnly: String(req.query.title_only ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  return {
    name: 'search',
    path: '/search',
    router,
    routes: ['GET /search'],
    log,
  };
}
