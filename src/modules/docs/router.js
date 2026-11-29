import express from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('docs:router');

export function createDocsModule(docs, auth) {
  const router = express.Router();
  const authed = requireSession(auth);

  /* ------------------------- 保留端点 ------------------------- */

  /** 我的空间文件列表，按最近修改倒序。GET /docs/files */
  router.get('/files', authed, async (req, res, next) => {
    try {
      const folderToken = String(req.query.folder_token ?? '').trim();
      if (folderToken && !/^[A-Za-z0-9_-]{1,128}$/.test(folderToken)) {
        return res.status(400).json({ error: 'invalid_folder', message: '文件夹链接无效' });
      }
      res.json(await docs.files(req.session, folderToken));
    } catch (err) {
      next(err);
    }
  });

  /** docx 文档纯文本正文。GET /docs/content?token=xxx */
  router.get('/content', authed, async (req, res, next) => {
    try {
      res.json(await docs.content(req.session, String(req.query.token ?? '')));
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- 置顶（中继本地存） ------------------------- */

  /** 置顶的文档 token 列表。GET /docs/pins */
  router.get('/pins', authed, async (req, res, next) => {
    try {
      res.json({ tokens: docs.pinnedTokens(req.session), fetchedAt: Date.now() });
    } catch (err) {
      next(err);
    }
  });

  /** 置顶 / 取消置顶。POST /docs/pins { token, pinned } */
  router.post('/pins', authed, async (req, res, next) => {
    try {
      const { token = '', pinned = true } = req.body ?? {};
      res.json(docs.togglePin(req.session, String(token), Boolean(pinned)));
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- docx blocks ------------------------- */

  /** 读取文档素材。GET /docs/media/:fileToken */
  router.get('/media/:fileToken', authed, async (req, res, next) => {
    try {
      const media = await docs.downloadMedia(req.session, req.params.fileToken);
      res.set({
        'Content-Type': media.mime,
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      }).send(media.buffer);
    } catch (err) {
      next(err);
    }
  });

  /** 列出块；block_id 存在时只读该块子节点。GET /docs/:token/blocks?block_id=&page_token= */
  router.get('/:token/blocks', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.listBlocks(req.session, String(req.params.token), {
          blockId: String(req.query.block_id ?? ''),
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 插入块。POST /docs/:token/blocks */
  router.post('/:token/blocks', authed, async (req, res, next) => {
    try {
      res.json(await docs.insertBlock(req.session, String(req.params.token), req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 更新块。PATCH /docs/:token/blocks/:blockId */
  router.patch('/:token/blocks/:blockId', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.updateBlock(
          req.session,
          String(req.params.token),
          String(req.params.blockId),
          req.body ?? {},
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 删除块。DELETE /docs/:token/blocks/:blockId?parent_block_id=&index= */
  router.delete('/:token/blocks/:blockId', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.deleteBlock(req.session, String(req.params.token), String(req.params.blockId), {
          parent_block_id: String(req.query.parent_block_id ?? ''),
          index: req.query.index,
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- sheets ------------------------- */

  /** 工作表列表。GET /docs/sheets/:token/sheets */
  router.get('/sheets/:token/sheets', authed, async (req, res, next) => {
    try {
      res.json(await docs.listSheets(req.session, String(req.params.token)));
    } catch (err) {
      next(err);
    }
  });

  /** 读单元格区域。GET /docs/sheets/:token/values?range= */
  router.get('/sheets/:token/values', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.readValues(req.session, String(req.params.token), String(req.query.range ?? ''), {
          valueRenderOption: String(req.query.valueRenderOption ?? ''),
          dateTimeRenderOption: String(req.query.dateTimeRenderOption ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 写单元格区域。POST /docs/sheets/:token/values */
  router.post('/sheets/:token/values', authed, async (req, res, next) => {
    try {
      res.json(await docs.writeValues(req.session, String(req.params.token), req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- bitable ------------------------- */

  /** 多维表列表。GET /docs/bitable/:token/tables */
  router.get('/bitable/:token/tables', authed, async (req, res, next) => {
    try {
      res.json(await docs.bitableTables(req.session, String(req.params.token)));
    } catch (err) {
      next(err);
    }
  });

  /** 记录列表。GET /docs/bitable/:token/tables/:tableId/records?view_id=&page_token= */
  router.get('/bitable/:token/tables/:tableId/records', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.bitableRecords(req.session, String(req.params.token), String(req.params.tableId), {
          viewId: String(req.query.view_id ?? ''),
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 新建记录。POST /docs/bitable/:token/tables/:tableId/records */
  router.post('/bitable/:token/tables/:tableId/records', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.createRecord(req.session, String(req.params.token), String(req.params.tableId), req.body ?? {}),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 更新记录。PATCH /docs/bitable/:token/tables/:tableId/records/:recordId */
  router.patch('/bitable/:token/tables/:tableId/records/:recordId', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.updateRecord(
          req.session,
          String(req.params.token),
          String(req.params.tableId),
          String(req.params.recordId),
          req.body ?? {},
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 删除记录。DELETE /docs/bitable/:token/tables/:tableId/records/:recordId */
  router.delete('/bitable/:token/tables/:tableId/records/:recordId', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.deleteRecord(
          req.session,
          String(req.params.token),
          String(req.params.tableId),
          String(req.params.recordId),
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 视图列表。GET /docs/bitable/:token/tables/:tableId/views */
  router.get('/bitable/:token/tables/:tableId/views', authed, async (req, res, next) => {
    try {
      res.json(await docs.bitableViews(req.session, String(req.params.token), String(req.params.tableId)));
    } catch (err) {
      next(err);
    }
  });

  /** 读取多维表格字段类型和日期格式。GET /docs/bitable/:token/tables/:tableId/fields */
  router.get('/bitable/:token/tables/:tableId/fields', authed, async (req, res, next) => {
    try {
      res.json(await docs.bitableFields(req.session, String(req.params.token), String(req.params.tableId)));
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- wiki ------------------------- */

  /** 知识空间列表。GET /docs/wiki/spaces */
  router.get('/wiki/spaces', authed, async (req, res, next) => {
    try {
      res.json(await docs.wikiSpaces(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 空间节点树。GET /docs/wiki/spaces/:spaceId/nodes?page_token= */
  router.get('/wiki/spaces/:spaceId/nodes', authed, async (req, res, next) => {
    try {
      res.json(
        await docs.wikiNodes(req.session, String(req.params.spaceId), {
          pageToken: String(req.query.page_token ?? ''),
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  /** 节点详情。GET /docs/wiki/nodes/:nodeToken */
  router.get('/wiki/nodes/:nodeToken', authed, async (req, res, next) => {
    try {
      res.json(await docs.wikiNode(req.session, String(req.params.nodeToken)));
    } catch (err) {
      next(err);
    }
  });

  /* ------------------------- drive ------------------------- */

  router.get('/drive/upload-part', authed, (_req, res) => res.json({ supported: true }));

  router.post('/drive/upload-part', authed, async (req, res, next) => {
    try {
      const { uploadId, seq, content } = req.body ?? {};
      if (typeof uploadId !== 'string' || !uploadId || !Number.isSafeInteger(seq) || seq < 0 ||
          typeof content !== 'string' || !content || content.length > 22369624) {
        return res.status(400).json({ message: '上传分片参数无效' });
      }
      await docs.uploadPart(req.session, uploadId, seq, Buffer.from(content, 'base64'));
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

  router.delete('/drive/files/:token', authed, async (req, res, next) => {
    try {
      const type = String(req.query.type ?? '');
      if (!['file', 'doc', 'docx', 'sheet', 'bitable', 'mindnote', 'slides', 'folder'].includes(type)) {
        return res.status(400).json({ message: '不支持删除此资源类型' });
      }
      const result = await docs.authed(req.session, 'DELETE',
        '/open-apis/drive/v1/files/' + encodeURIComponent(req.params.token), { query: { type } });
      res.json({ taskId: result?.data?.task_id || '' });
    } catch (err) { next(err); }
  });

  /** 协作者列表。GET /docs/drive/files/:token/permissions?type=docx（type 为云文档类型，必填） */
  router.get('/drive/files/:token/permissions', authed, async (req, res, next) => {
    try {
      res.json(await docs.drivePermissions(
        req.session,
        String(req.params.token),
        String(req.query.type ?? ''),
      ));
    } catch (err) {
      next(err);
    }
  });

  /** 读取全文或划词评论。GET /docs/drive/files/:token/comments?type=&whole=&solved=&page_token= */
  router.get('/drive/files/:token/comments', authed, async (req, res, next) => {
    try {
      res.json(await docs.fileComments(req.session, req.params.token, {
        type: String(req.query.type ?? 'docx'),
        whole: req.query.whole !== 'false',
        solved: req.query.solved === 'true',
        pageToken: String(req.query.page_token ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 发表全文或段落评论。POST /docs/drive/files/:token/comments */
  router.post('/drive/files/:token/comments', authed, async (req, res, next) => {
    try {
      res.json(await docs.postFileComment(req.session, req.params.token, {
        type: String(req.query.type ?? 'docx'), text: req.body?.text, blockId: String(req.body?.blockId ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 解决或恢复云文档评论。PATCH /docs/drive/files/:token/comments/:commentId */
  router.patch('/drive/files/:token/comments/:commentId', authed, async (req, res, next) => {
    try {
      res.json(await docs.changeFileCommentStatus(req.session, req.params.token, req.params.commentId, {
        type: String(req.query.type ?? 'docx'), solved: req.body?.solved,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 分页读取回复。GET /docs/drive/files/:token/comments/:commentId/replies?type=&page_token= */
  router.get('/drive/files/:token/comments/:commentId/replies', authed, async (req, res, next) => {
    try {
      res.json(await docs.fileCommentReplies(req.session, req.params.token, req.params.commentId, {
        type: String(req.query.type ?? 'docx'), pageToken: String(req.query.page_token ?? ''),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 回复云文档评论。POST /docs/drive/files/:token/comments/:commentId/replies */
  router.post('/drive/files/:token/comments/:commentId/replies', authed, async (req, res, next) => {
    try {
      res.json(await docs.postFileComment(req.session, req.params.token, {
        type: String(req.query.type ?? 'docx'), text: req.body?.text, commentId: req.params.commentId,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 添加协作者。POST /docs/drive/files/:token/permissions（真调 drive/v1，失败透出飞书错误） */
  router.post('/drive/files/:token/permissions', authed, async (req, res, next) => {
    try {
      res.json(await docs.addDrivePermission(req.session, String(req.params.token), req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 创建导入任务。POST /docs/drive/import-tasks */
  router.post('/drive/import-tasks', authed, async (req, res, next) => {
    try {
      res.json(await docs.createImportTask(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 查询导入任务。GET /docs/drive/import-tasks/:ticket */
  router.get('/drive/import-tasks/:ticket', authed, async (req, res, next) => {
    try {
      res.json(await docs.getImportTask(req.session, String(req.params.ticket)));
    } catch (err) {
      next(err);
    }
  });

  /** 创建导出任务。POST /docs/drive/export-tasks */
  router.post('/drive/export-tasks', authed, async (req, res, next) => {
    try {
      res.json(await docs.createExportTask(req.session, req.body ?? {}));
    } catch (err) {
      next(err);
    }
  });

  /** 查询导出任务。GET /docs/drive/export-tasks/:ticket?token= */
  router.get('/drive/export-tasks/:ticket', authed, async (req, res, next) => {
    try {
      res.json(await docs.getExportTask(req.session, String(req.params.ticket), String(req.query.token ?? '')));
    } catch (err) {
      next(err);
    }
  });

  /** 下载导出的文件。GET /docs/drive/export-files/:fileToken */
  router.get('/drive/export-files/:fileToken', authed, async (req, res, next) => {
    try {
      const result = await docs.exportFile(req.session, req.params.fileToken);
      if (!result.body) throw new Error('导出文件没有内容');
      res.set({
        'Content-Type': result.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      await pipeline(Readable.fromWeb(result.body), res);
    } catch (err) {
      if (res.headersSent) res.destroy(err);
      else next(err);
    }
  });

  router.get('/drive/download-files/:fileToken', authed, async (req, res, next) => {
    try {
      const result = await docs.remoteBinary(req.session, `/open-apis/drive/v1/files/${encodeURIComponent(req.params.fileToken)}/download`, 120_000);
      if (!result.body) throw new Error('下载文件没有内容');
      res.set({
        'Content-Type': result.headers.get('content-type') ?? 'application/octet-stream',
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      });
      await pipeline(Readable.fromWeb(result.body), res);
    } catch (err) {
      if (res.headersSent) res.destroy(err);
      else next(err);
    }
  });

  return {
    name: 'docs',
    path: '/docs',
    router,
    routes: [
      'GET /docs/files',
      'GET /docs/content',
      'GET /docs/pins',
      'POST /docs/pins',
      'GET /docs/:token/blocks',
      'GET /docs/media/:fileToken',
      'POST /docs/:token/blocks',
      'PATCH /docs/:token/blocks/:blockId',
      'DELETE /docs/:token/blocks/:blockId',
      'GET /docs/sheets/:token/values',
      'GET /docs/sheets/:token/sheets',
      'POST /docs/sheets/:token/values',
      'GET /docs/bitable/:token/tables',
      'GET /docs/bitable/:token/tables/:tableId/records',
      'POST /docs/bitable/:token/tables/:tableId/records',
      'PATCH /docs/bitable/:token/tables/:tableId/records/:recordId',
      'DELETE /docs/bitable/:token/tables/:tableId/records/:recordId',
      'GET /docs/bitable/:token/tables/:tableId/views',
      'GET /docs/bitable/:token/tables/:tableId/fields',
      'GET /docs/wiki/spaces',
      'GET /docs/wiki/spaces/:spaceId/nodes',
      'GET /docs/wiki/nodes/:nodeToken',
      'DELETE /docs/drive/files/:token',
      'GET /docs/drive/files/:token/permissions',
      'GET /docs/drive/files/:token/comments',
      'POST /docs/drive/files/:token/comments',
      'PATCH /docs/drive/files/:token/comments/:commentId',
      'GET /docs/drive/files/:token/comments/:commentId/replies',
      'POST /docs/drive/files/:token/comments/:commentId/replies',
      'POST /docs/drive/files/:token/permissions',
      'POST /docs/drive/import-tasks',
      'GET /docs/drive/import-tasks/:ticket',
      'POST /docs/drive/export-tasks',
      'GET /docs/drive/export-tasks/:ticket',
      'GET /docs/drive/export-files/:fileToken',
    ],
    log,
  };
}
