import express from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from '../../lib/logger.js';
import { requireSession } from '../../lib/session-guard.js';

const log = createLogger('docs:router');

function isSheetValueRange(value) {
  return typeof value?.range === 'string' && value.range.trim() &&
    Array.isArray(value.values) && value.values.length > 0 &&
    value.values.every(row => Array.isArray(row) && row.length > 0);
}

function isBitableRecordId(id) {
  return typeof id === 'string' && /^rec[A-Za-z0-9]+$/.test(id);
}

function bitableBatchWrite(docs, action) {
  return async (req, res, next) => {
    const { records } = req.body ?? {};
    if (!Array.isArray(records) || records.length === 0 || records.length > 1000 ||
        !records.every(record => record?.fields && typeof record.fields === 'object' &&
          !Array.isArray(record.fields) &&
          (action === 'batch_create' || isBitableRecordId(record.record_id)))) {
      return res.status(400).json({ error: 'invalid_records', message: '请提供 1 到 1000 条记录及其字段' });
    }
    if (action === 'batch_update' && new Set(records.map(record => record.record_id)).size !== records.length) {
      return res.status(400).json({ error: 'duplicate_record_ids', message: '更新记录 ID 不能重复' });
    }
    const { token, tableId } = req.params;
    try {
      const suffix = `/tables/${encodeURIComponent(tableId)}/records/${action}`;
      const body = { records: records.map(({ fields, record_id }) =>
        action === 'batch_create' ? { fields } : { record_id, fields }
      ) };
      const query = { user_id_type: 'open_id', client_token: req.query.client_token };
      res.json(await docs.bitableResource(req.session, 'POST', token, { suffix, query, body }));
    } catch (err) {
      next(err);
    }
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bitableFormRequest(docs, method, { fields = false, upgrade = false } = {}) {
  return async (req, res, next) => {
    const { token, tableId, formId, fieldId } = req.params;
    let suffix = `/tables/${encodeURIComponent(tableId)}/forms/${encodeURIComponent(formId)}`;
    if (fields) suffix += '/fields' + (fieldId ? '/' + encodeURIComponent(fieldId) : '');
    if (upgrade) suffix += '/upgrade';

    const input = req.body ?? {};
    let body;
    let query;
    if (upgrade) {
      const { form_name, display_mode } = input;
      if (typeof form_name !== 'string' || !form_name.trim() ||
          !['traditional', 'one_question_per_page'].includes(display_mode)) {
        return res.status(400).json({ error: 'invalid_form_upgrade', message: '请填写收集表名称和有效的显示模式' });
      }
      body = { form_name: form_name.trim(), display_mode };
    } else if (method === 'PATCH') {
      const strings = fields ? ['pre_field_id', 'title', 'description'] : ['name', 'description'];
      const booleans = fields ? ['required', 'visible'] : ['shared', 'submit_limit_once'];
      const extra = fields ? 'rich_description' : 'shared_limit';
      body = Object.fromEntries([...strings, ...booleans, extra]
        .filter(key => input[key] !== undefined).map(key => [key, input[key]]));
      if (!Object.keys(body).length ||
          strings.some(key => body[key] !== undefined && typeof body[key] !== 'string') ||
          booleans.some(key => body[key] !== undefined && typeof body[key] !== 'boolean') ||
          (body.name !== undefined && !body.name.trim()) ||
          (body.shared_limit !== undefined && !['off', 'tenant_editable', 'anyone_editable'].includes(body.shared_limit)) ||
          (body.rich_description !== undefined && (!Array.isArray(body.rich_description) ||
            !body.rich_description.every(segment => typeof segment?.text === 'string' &&
              (segment.segment_type === 'text' || (segment.segment_type === 'url' &&
                typeof segment.link === 'string' && /^https?:[/][/]/i.test(segment.link))))))) {
        return res.status(400).json({ error: 'invalid_form_update', message: '请填写有效的表单或问题属性' });
      }
    } else if (fields) {
      const { page_size, page_token } = req.query;
      if ((page_size !== undefined && (typeof page_size !== 'string' ||
          !/^[1-9][0-9]*$/.test(page_size) || Number(page_size) > 100)) ||
          (page_token !== undefined && (typeof page_token !== 'string' || !page_token.trim()))) {
        return res.status(400).json({ error: 'invalid_pagination', message: '请检查表单问题分页参数' });
      }
      query = { page_size, page_token };
    }
    try {
      res.json(await docs.bitableResource(req.session, method, token, { suffix, query, body }));
    } catch (err) {
      next(err);
    }
  };
}

function bitableFieldWrite(docs) {
  return async (req, res, next) => {
    const { field_name: name, type, property } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || /[\[\]]/.test(name) || !Number.isInteger(type) || type <= 0 ||
        (property !== undefined && !isObject(property))) {
      return res.status(400).json({ error: 'invalid_field', message: '请输入有效的字段名称、类型和属性' });
    }
    const { token, tableId, fieldId } = req.params;
    try {
      const suffix = `/tables/${encodeURIComponent(tableId)}/fields` +
        (fieldId ? `/${encodeURIComponent(fieldId)}` : '');
      res.json(await docs.bitableResource(req.session, fieldId ? 'PUT' : 'POST', token, {
        suffix,
        body: { field_name: name.trim(), type, property },
      }));
    } catch (err) {
      next(err);
    }
  };
}

const DRIVE_TRANSFER_TYPES = ['file', 'doc', 'docx', 'sheet', 'bitable', 'slides', 'mindnote'];

function driveFileTransfer(docs, action) {
  return async (req, res, next) => {
    const { name, type, folder_token: folderToken } = req.body ?? {};
    const copy = action === 'copy';
    const supportedType = DRIVE_TRANSFER_TYPES.includes(type) || (!copy && type === 'folder');
    if (!supportedType || typeof folderToken !== 'string' ||
        (copy && (typeof name !== 'string' || !name.trim()))) {
      return res.status(400).json({ error: 'invalid_file_transfer', message: '请提供有效的目标文件夹、文件类型和副本名称' });
    }
    try {
      const path = `/files/${encodeURIComponent(req.params.token)}/${action}`;
      res.json(await docs.driveResource(req.session, 'POST', path, {
        body: { type, folder_token: folderToken.trim(), ...(copy ? { name: name.trim() } : {}) },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function wikiNodeTransfer(docs, action) {
  return async (req, res, next) => {
    const { spaceId, nodeToken } = req.params;
    const { target_space_id: targetSpace = spaceId, target_parent_token: parent, title } = req.body ?? {};
    if (typeof targetSpace !== 'string' || !targetSpace.trim() ||
        (parent != null && (typeof parent !== 'string' || !parent.trim() || (action === 'move' && parent.trim() === nodeToken))) ||
        (title != null && (action !== 'copy' || typeof title !== 'string' || !title.trim()))) {
      return res.status(400).json({ error: 'invalid_node_transfer', message: '请提供有效的目标空间、父节点及副本标题' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(spaceId)}/nodes/${encodeURIComponent(nodeToken)}/${action}`;
      res.json(await docs.wikiResource(req.session, 'POST', path, {
        target_space_id: targetSpace.trim(),
        ...(parent ? { target_parent_token: parent.trim() } : {}),
        ...(title ? { title: title.trim() } : {}),
      }));
    } catch (err) {
      next(err);
    }
  };
}

function isValidWorksheetTitle(title) {
  return Boolean(title) && [...title].length <= 100 && !/[\\/?*\[\]:]/.test(title);
}

function sheetFilterWrite(docs, method) {
  return async (req, res, next) => {
    const { range, col, condition } = req.body ?? {};
    const createsFilter = method === 'POST';
    if ((createsFilter && (typeof range !== 'string' || !range.trim())) ||
        typeof col !== 'string' || !/^[A-Za-z]+$/.test(col.trim()) ||
        !isObject(condition) || typeof condition.filter_type !== 'string' ||
        !condition.filter_type.trim() ||
        (condition.compare_type !== undefined && typeof condition.compare_type !== 'string') ||
        (condition.expected !== undefined && (!Array.isArray(condition.expected) ||
          !condition.expected.every(value => typeof value === 'string')))) {
      return res.status(400).json({ error: 'invalid_filter', message: '请输入有效的筛选列、范围和条件' });
    }
    try {
      const { token, sheetId } = req.params;
      const suffix = '/sheets/' + encodeURIComponent(sheetId) + '/filter';
      const body = { col: col.trim().toUpperCase(), condition, ...(createsFilter ? { range: range.trim() } : {}) };
      res.json(await docs.sheetResource(req.session, method, token, { suffix, body }));
    } catch (err) {
      next(err);
    }
  };
}

const MAX_DRIVE_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_DRIVE_UPLOAD_BASE64 = 4 * Math.ceil(MAX_DRIVE_UPLOAD_BYTES / 3);

function driveUpload(docs, resource) {
  return async (req, res, next) => {
    const {
      file_name: fileName, parent_node: parentNode = '', parent_type: parentType = 'explorer',
      file_base64: content, mime = 'application/octet-stream', extra,
    } = req.body ?? {};
    if (typeof fileName !== 'string' || !fileName.trim() || typeof parentNode !== 'string' ||
        typeof parentType !== 'string' || !parentType.trim() || typeof mime !== 'string' ||
        (resource === 'files' && !['explorer', 'wiki'].includes(parentType)) ||
        (extra !== undefined && typeof extra !== 'string' && !isObject(extra))) {
      return res.status(400).json({ error: 'invalid_upload', message: '请填写有效的文件名、上传位置和素材属性' });
    }
    if (typeof content !== 'string' || content.length > MAX_DRIVE_UPLOAD_BASE64 ||
        content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
      return res.status(400).json({ error: 'invalid_file_content', message: '请提供有效的 Base64 文件内容，大小不超过 20 MiB' });
    }
    const bytes = Buffer.from(content, 'base64');
    if (!bytes.length || bytes.length > MAX_DRIVE_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'invalid_file_size', message: '文件大小须在 1 字节到 20 MiB 之间' });
    }
    try {
      res.json(await docs.uploadDriveFile(req.session, resource, {
        fileName: fileName.trim(), parentNode: parentNode.trim(), parentType: parentType.trim(),
        bytes, mime, extra: typeof extra === 'string' ? extra : JSON.stringify(extra),
      }));
    } catch (err) {
      next(err);
    }
  };
}

function prepareDriveUpload(docs, resource) {
  return async (req, res, next) => {
    const { file_name: name, size, parent_type: type, parent_node: parent = '', extra } = req.body ?? {};
    const media = resource === 'medias';
    const parentType = type === undefined ? (media ? '' : 'explorer') : type;
    if (typeof name !== 'string' || !name.trim() || !Number.isSafeInteger(size) || size <= 0 ||
        typeof parentType !== 'string' || !parentType.trim() || typeof parent !== 'string' ||
        (!media && !['explorer', 'wiki'].includes(parentType)) ||
        (media && extra !== undefined && typeof extra !== 'string' && !isObject(extra))) {
      return res.status(400).json({ error: 'invalid_upload', message: '请输入有效的文件名、大小和上传位置' });
    }
    const body = { file_name: name.trim(), size, parent_type: parentType.trim(), parent_node: parent.trim() };
    if (media && extra !== undefined) body.extra = typeof extra === 'string' ? extra : JSON.stringify(extra);
    try {
      res.json(await docs.driveResource(req.session, 'POST', `/${resource}/upload_prepare`, { body }));
    } catch (err) {
      next(err);
    }
  };
}

function finishDriveUpload(docs, resource) {
  return async (req, res, next) => {
    const { upload_id: id, block_num: count } = req.body ?? {};
    if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(count) || count <= 0) {
      return res.status(400).json({ error: 'invalid_upload', message: '请输入有效的上传 ID 和分片数量' });
    }
    try {
      res.json(await docs.driveResource(req.session, 'POST', `/${resource}/upload_finish`, {
        body: { upload_id: id.trim(), block_num: count },
      }));
    } catch (err) {
      next(err);
    }
  };
}

const isSheetDimension = value => value === 'ROWS' || value === 'COLUMNS';
const isNonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

function sheetDimensionRange(docs, action) {
  return async (req, res, next) => {
    // 本地接口的 start、end 均是从 1 起算的闭区间。DELETE 参数来自查询字符串。
    const removing = action === 'remove';
    const { dimension: axis, start, end, inherit_style, visible, size_px, destination } =
      (removing ? req.query : req.body) ?? {};
    const first = removing && typeof start === 'string' && /^\d+$/.test(start) ? Number(start) : start;
    const last = removing && typeof end === 'string' && /^\d+$/.test(end) ? Number(end) : end;
    if (!isSheetDimension(axis) || !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
        first < 1 || last < first) {
      return res.status(400).json({ error: 'invalid_dimension', message: '请输入行或列和有效范围，起止位置从 1 开始且包含两端' });
    }

    const { token, sheetId } = req.params;
    let method, options;
    const dimension = { sheetId, majorDimension: axis, startIndex: first, endIndex: last };
    switch (action) {
      case 'insert': {
        if (inherit_style !== undefined && !['BEFORE', 'AFTER'].includes(inherit_style)) {
          return res.status(400).json({ error: 'invalid_dimension_style', message: '样式继承只能用 BEFORE 或 AFTER' });
        }
        method = 'POST';
        options = {
          version: 'v2', suffix: '/insert_dimension_range',
          body: { dimension: { ...dimension, startIndex: first - 1 }, inheritStyle: inherit_style },
        };
        break;
      }
      case 'update': {
        if ((visible === undefined && size_px === undefined) ||
            (visible !== undefined && typeof visible !== 'boolean') ||
            (size_px !== undefined && (!Number.isSafeInteger(size_px) || size_px < 1)) ||
            last - first + 1 > 5000) {
          return res.status(400).json({ error: 'invalid_dimension_properties', message: '请输入可见性或正整数像素尺寸，单次最多调整 5000 行或列' });
        }
        method = 'PUT';
        options = {
          version: 'v2', suffix: '/dimension_range',
          body: { dimension, dimensionProperties: { visible, fixedSize: size_px } },
        };
        break;
      }
      case 'remove': {
        method = 'DELETE';
        options = { version: 'v2', suffix: '/dimension_range', body: { dimension } };
        break;
      }
      case 'move': {
        if (!Number.isSafeInteger(destination) || destination < 1) {
          return res.status(400).json({ error: 'invalid_destination', message: '目标位置须为从 1 开始的行号或列号' });
        }
        method = 'POST';
        options = {
          suffix: `/sheets/${encodeURIComponent(sheetId)}/move_dimension`,
          body: {
            source: { major_dimension: axis, start_index: first - 1, end_index: last - 1 },
            destination_index: destination - 1,
          },
        };
      }
    }
    try {
      res.json(await docs.sheetResource(req.session, method, token, options));
    } catch (err) {
      next(err);
    }
  };
}

function sheetCellRange(sheetId, value) {
  if (typeof value !== 'string') return null;
  const range = value.trim();
  const prefix = sheetId + '!';
  const cells = range.startsWith(prefix) ? range.slice(prefix.length) : range;
  const match = /^([A-Z]+[1-9]\d*)(?::([A-Z]+[1-9]\d*))?$/i.exec(cells);
  if (!match) return null;
  const [, from, to = from] = match;
  return prefix + from.toUpperCase() + ':' + to.toUpperCase();
}

function changeSheetMerge(docs, merge) {
  return async (req, res, next) => {
    const { token, sheetId } = req.params;
    const { range: input, merge_type: mergeType = 'MERGE_ALL' } = req.body ?? {};
    const range = sheetCellRange(sheetId, input);
    if (!range || (merge && !['MERGE_ALL', 'MERGE_ROWS', 'MERGE_COLUMNS'].includes(mergeType))) {
      return res.status(400).json({ error: 'invalid_merge', message: '请填写当前工作表的单元格范围和有效合并方式' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', token, {
        version: 'v2', suffix: merge ? '/merge_cells' : '/unmerge_cells',
        body: merge ? { range, mergeType } : { range },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function writeSheetDropdown(docs, update) {
  return async (req, res, next) => {
    const { token, sheetId } = req.params;
    const { range, ranges, values, multiple = false, colors } = req.body ?? {};
    const requested = update ? ranges : [range];
    const validRanges = Array.isArray(requested) && requested.length > 0 && requested.length <= 100
      ? requested.map(item => sheetCellRange(sheetId, item)) : [];
    if (!validRanges.length || validRanges.some(item => !item) ||
        !Array.isArray(values) || !values.length || values.length > 500 ||
        !values.every(value => typeof value === 'string' && value.trim() &&
          !value.includes(',') && Buffer.byteLength(value, 'utf8') <= 100) ||
        typeof multiple !== 'boolean' ||
        (colors !== undefined && (!Array.isArray(colors) || colors.length !== values.length ||
          !colors.every(color => typeof color === 'string' && /^#[\da-f]{6}$/i.test(color))))) {
      return res.status(400).json({ error: 'invalid_dropdown', message: '请填写有效的单元格范围、选项和对应颜色' });
    }

    const dataValidation = {
      conditionValues: values,
      options: { multipleValues: multiple, highlightValidData: colors !== undefined, colors },
    };
    try {
      res.json(await docs.sheetResource(req.session, update ? 'PUT' : 'POST', token, {
        version: 'v2',
        suffix: update ? '/dataValidation/' + encodeURIComponent(sheetId) : '/dataValidation',
        body: {
          ...(update ? { ranges: [...new Set(validRanges)] } : { range: validRanges[0] }),
          dataValidationType: 'list', dataValidation,
        },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function querySheetDropdown(docs, remove = false) {
  return async (req, res, next) => {
    const range = sheetCellRange(req.params.sheetId, req.query.range);
    if (!range) {
      return res.status(400).json({ error: 'invalid_dropdown_range', message: '请填写当前工作表的单元格范围' });
    }
    const options = { version: 'v2', suffix: '/dataValidation' };
    if (remove) options.body = { dataValidationRanges: [{ range }] };
    else options.query = { range, dataValidationType: 'list' };
    try {
      res.json(await docs.sheetResource(req.session, remove ? 'DELETE' : 'GET', req.params.token, options));
    } catch (err) {
      next(err);
    }
  };
}

function sheetFloatImage(docs, method) {
  return async (req, res, next) => {
    const { token, sheetId, imageId } = req.params;
    if (imageId && !/^[A-Za-z0-9]{10}$/.test(imageId)) {
      return res.status(400).json({ error: 'invalid_float_image_id', message: '请填写有效的浮动图片 ID' });
    }
    const suffix = `/sheets/${encodeURIComponent(sheetId)}/float_images` +
      (imageId ? '/' + encodeURIComponent(imageId) : method === 'GET' ? '/query' : '');
    let body;
    if (method === 'POST' || method === 'PATCH') {
      const { float_image_id, float_image_token, range: input, width, height, offset_x, offset_y } = req.body ?? {};
      const creating = method === 'POST';
      const range = sheetCellRange(sheetId, input);
      const [firstCell, lastCell] = range?.slice(sheetId.length + 1).split(':') ?? [];
      if (((creating || float_image_token !== undefined) &&
          (typeof float_image_token !== 'string' || !float_image_token.trim())) ||
          ((creating || input !== undefined) && (!range || firstCell !== lastCell)) ||
          [width, height].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 20)) ||
          [offset_x, offset_y].some(value => value !== undefined && !isNonNegativeInteger(value)) ||
          (float_image_id !== undefined && (!creating || typeof float_image_id !== 'string' || !/^[A-Za-z0-9]{10}$/.test(float_image_id)))) {
        return res.status(400).json({ error: 'invalid_float_image', message: '请填写有效的图片素材、锚点、尺寸和偏移' });
      }
      body = {
        float_image_id, float_image_token: float_image_token?.trim(), range: range ?? undefined,
        width, height, offset_x, offset_y,
      };
      if (!Object.values(body).some(value => value !== undefined)) {
        return res.status(400).json({ error: 'invalid_float_image', message: '请填写至少一项要更新的属性' });
      }
    }
    try {
      res.json(await docs.sheetResource(req.session, method, token, { suffix, body }));
    } catch (err) {
      next(err);
    }
  };
}

function isValidBitableAppName(name, creating = false) {
  if (typeof name !== 'string' || !name.trim()) return false;
  const title = name.trim();
  return Array.from(title).length <= (creating ? 255 : 100) &&
    (creating || !/[?\/\\*:\[\]]/.test(title));
}

function writeBitableApp(docs, operation) {
  return async (req, res, next) => {
    const { name, folder_token, time_zone, without_content } = req.body ?? {};
    const copying = operation === 'copy';
    if (((!copying || name !== undefined) && !isValidBitableAppName(name, !copying)) ||
        (folder_token !== undefined && typeof folder_token !== 'string') ||
        (time_zone !== undefined && (typeof time_zone !== 'string' || !time_zone.trim())) ||
        (without_content !== undefined && (!copying || typeof without_content !== 'boolean'))) {
      return res.status(400).json({ error: 'invalid_bitable', message: '请填写有效的多维表格名称、文件夹和复制设置' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'POST', req.params.token ?? '', {
        suffix: copying ? '/copy' : '',
        body: {
          name: name?.trim(), folder_token: folder_token?.trim() || undefined,
          time_zone: time_zone?.trim(), without_content,
        },
      }));
    } catch (err) {
      next(err);
    }
  };
}

function deleteBitableTableItem(docs, resource, routeParam, idPattern) {
  return async (req, res, next) => {
    const { token, tableId } = req.params;
    const id = req.params[routeParam];
    if (!/^tbl[A-Za-z0-9]+$/.test(tableId) || !idPattern.test(id)) {
      return res.status(400).json({ error: 'invalid_bitable_item', message: '请填写有效的数据表和资源 ID' });
    }
    const suffix = `/tables/${encodeURIComponent(tableId)}/${resource}/${encodeURIComponent(id)}`;
    try {
      res.json(await docs.bitableResource(req.session, 'DELETE', token, { suffix }));
    } catch (err) {
      next(err);
    }
  };
}

function validWikiMember(memberType, role, permission) {
  return typeof memberType === 'string' && Boolean(memberType.trim()) && ['admin', 'member'].includes(role) &&
    (permission === undefined || (typeof permission === 'string' && Boolean(permission.trim())));
}

function sheetFilterCondition(docs, method) {
  return async (req, res, next) => {
    const { token, sheetId, viewId, conditionId } = req.params;
    let body;
    const column = method === 'POST' ? req.body?.condition_id : conditionId;
    if ((method === 'POST' || conditionId !== undefined) &&
        (typeof column !== 'string' || !/^[A-Za-z]+$/.test(column.trim()))) {
      return res.status(400).json({ error: 'invalid_filter_column', message: '请输入有效的筛选列字母' });
    }
    if (method === 'POST' || method === 'PUT') {
      const { filter_type, compare_type, expected } = req.body ?? {};
      if ((method === 'POST' && filter_type === undefined) ||
          (filter_type !== undefined && (typeof filter_type !== 'string' || !filter_type.trim())) ||
          (compare_type !== undefined && typeof compare_type !== 'string') ||
          (expected !== undefined && (!Array.isArray(expected) || !expected.every(item => typeof item === 'string'))) ||
          [filter_type, compare_type, expected].every(item => item === undefined)) {
        return res.status(400).json({ error: 'invalid_filter_condition', message: '请输入有效的筛选类型、比较方式或筛选参数' });
      }
      body = { filter_type, compare_type, expected };
      if (method === 'POST') body.condition_id = column.trim().toUpperCase();
    }
    const path = `/sheets/${encodeURIComponent(sheetId)}/filter_views/${encodeURIComponent(viewId)}/conditions`;
    const suffix = conditionId !== undefined ? path + '/' + column.trim().toUpperCase() :
      method === 'GET' ? path + '/query' : path;
    try {
      res.json(await docs.sheetResource(req.session, method, token, { suffix, body }));
    } catch (err) {
      next(err);
    }
  };
}

function validConditionalFormat(rule, sheetId, update) {
  if (!isObject(rule) || (update && (typeof rule.cf_id !== 'string' || !rule.cf_id.trim())) ||
      typeof rule.rule_type !== 'string' || !rule.rule_type.trim() ||
      !Array.isArray(rule.ranges) || !rule.ranges.length ||
      (rule.style !== undefined && !isObject(rule.style)) ||
      (rule.attrs !== undefined && (!Array.isArray(rule.attrs) || !rule.attrs.every(isObject)))) return false;
  return rule.ranges.every(range => typeof range === 'string' &&
    (range === sheetId || (range.startsWith(sheetId + '!') && range.length > sheetId.length + 1)));
}

function sheetConditionalFormatBatch(docs, action) {
  return async (req, res, next) => {
    const deleting = action === 'batch_delete';
    const key = deleting ? 'sheet_cf_ids' : 'sheet_condition_formats';
    const entries = req.body?.[key];
    if (!Array.isArray(entries) || !entries.length || entries.length > 10 ||
        !entries.every(item => typeof item?.sheet_id === 'string' && item.sheet_id.trim() &&
          (deleting ? typeof item.cf_id === 'string' && item.cf_id.trim() :
            validConditionalFormat(item.condition_format, item.sheet_id, action === 'batch_update')))) {
      return res.status(400).json({ error: 'invalid_conditional_formats', message: '请提供 1 到 10 条有效的工作表条件格式或规则 ID' });
    }
    try {
      res.json(await docs.sheetResource(req.session, deleting ? 'DELETE' : 'POST', req.params.token, {
        version: 'v2', suffix: '/condition_formats/' + action, body: { [key]: entries },
      }));
    } catch (err) {
      next(err);
    }
  };
}

const isSheetProtectionId = id => typeof id === 'string' && /^\d+$/.test(id);

function isSheetProtectedDimension(dimension) {
  return typeof dimension?.sheetId === 'string' && dimension.sheetId.trim() &&
    isSheetDimension(dimension.majorDimension) && Number.isSafeInteger(dimension.startIndex) &&
    Number.isSafeInteger(dimension.endIndex) && dimension.startIndex > 0 && dimension.endIndex >= dimension.startIndex;
}

function validSheetProtectionEditors(editors) {
  return isObject(editors) && [editors.addEditors, editors.delEditors].every(list => list === undefined ||
    (Array.isArray(list) && list.every(item => ['openId', 'userId', 'unionId'].includes(item?.memberType) &&
      typeof item.memberId === 'string' && item.memberId.trim())));
}

function sheetProtectionWrite(docs, operation) {
  return async (req, res, next) => {
    const removing = operation === 'remove';
    const updating = operation === 'update';
    const key = removing ? 'protectIds' : updating ? 'requests' : 'addProtectedDimension';
    const items = req.body?.[key];
    const valid = item => {
      if (removing) return isSheetProtectionId(item);
      if (!isObject(item) || (item.lockInfo !== undefined && typeof item.lockInfo !== 'string')) return false;
      if (updating) return isSheetProtectionId(item.protectId) &&
        (item.dimension !== undefined || item.editors !== undefined || item.lockInfo !== undefined) &&
        (item.dimension === undefined || isSheetProtectedDimension(item.dimension)) &&
        (item.editors === undefined || validSheetProtectionEditors(item.editors));
      return isSheetProtectedDimension(item.dimension) &&
        (item.users === undefined || (Array.isArray(item.users) &&
          item.users.every(id => typeof id === 'string' && /^ou_[a-zA-Z0-9]+$/.test(id))));
    };
    if (!Array.isArray(items) || !items.length || (removing && items.length > 10) || !items.every(valid)) {
      return res.status(400).json({ error: 'invalid_sheet_protection', message: '请填写有效的保护范围、规则 ID 或可编辑成员' });
    }
    const suffix = removing ? '/protected_range_batch_del' : updating ? '/protected_range_batch_update' : '/protected_dimension';
    const query = operation === 'create' ? { user_id_type: 'open_id' } : undefined;
    try {
      res.json(await docs.sheetResource(req.session, removing ? 'DELETE' : 'POST', req.params.token, {
        version: 'v2', suffix, query, body: { [key]: items },
      }));
    } catch (err) {
      next(err);
    }
  };
}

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

  /** 创建新版云文档。POST /docs/docx { title, folder_token? } */
  router.post('/docx', authed, async (req, res, next) => {
    const { title, folder_token: folderToken } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim() || (folderToken != null && typeof folderToken !== 'string')) {
      return res.status(400).json({ error: 'invalid_document', message: '请输入有效的文档标题和文件夹' });
    }
    try {
      res.json(await docs.docxResource(req.session, 'POST', '', {
        title: title.trim(), ...(folderToken?.trim() ? { folder_token: folderToken.trim() } : {}),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 新版云文档详情。GET /docs/docx/:token */
  router.get('/docx/:token', authed, async (req, res, next) => {
    try {
      res.json(await docs.docxResource(req.session, 'GET', `/${encodeURIComponent(req.params.token)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 转换 Markdown 或 HTML 为文档块。POST /docs/docx/blocks/convert */
  router.post('/docx/blocks/convert', authed, async (req, res, next) => {
    const { content_type: format, content } = req.body ?? {};
    if (!['markdown', 'html'].includes(format) || typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: 'invalid_conversion', message: '请输入有效的 Markdown 或 HTML 内容' });
    }
    try {
      res.json(await docs.docxResource(req.session, 'POST', '/blocks/convert', { content_type: format, content }));
    } catch (err) {
      next(err);
    }
  });

  /** 插入带层级的文档块。POST /docs/:token/blocks/:blockId/descendants */
  router.post('/:token/blocks/:blockId/descendants', authed, async (req, res, next) => {
    const { children_id: children, descendants, index } = req.body ?? {};
    if (!Array.isArray(children) || !children.length ||
        !Array.isArray(descendants) || !descendants.length || descendants.length > 1000 ||
        !descendants.every(block => typeof block?.block_id === 'string' && block.block_id.trim() &&
          Number.isInteger(block.block_type)) ||
        (index !== undefined && (!Number.isInteger(index) || index < -1))) {
      return res.status(400).json({ error: 'invalid_descendants', message: '请提供 1 到 1000 个有效内容块及根块 ID' });
    }
    const blockIds = new Set(descendants.map(block => block.block_id));
    if (blockIds.size !== descendants.length || children.some(id => !blockIds.has(id)) ||
        new Set(children).size !== children.length) {
      return res.status(400).json({ error: 'invalid_block_ids', message: '内容块 ID 不能重复，根块必须存在于提交的内容块中' });
    }
    try {
      const { token, blockId } = req.params;
      const path = `/${encodeURIComponent(token)}/blocks/${encodeURIComponent(blockId)}/descendant`;
      const blocks = descendants.map(block => {
        if (!isObject(block.table?.property)) return block;
        const property = { ...block.table.property };
        delete property.merge_info;
        return { ...block, table: { ...block.table, property } };
      });
      const { document_revision_id, client_token } = req.query;
      res.json(await docs.docxResource(req.session, 'POST', path, {
        children_id: children, descendants: blocks, index,
      }, { document_revision_id, client_token }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量更新云文档块。PATCH /docs/:token/blocks/batch-update */
  router.patch('/:token/blocks/batch-update', authed, async (req, res, next) => {
    const { requests } = req.body ?? {};
    if (!Array.isArray(requests) || !requests.length || requests.length > 100 ||
        !requests.every(item => typeof item?.block_id === 'string' && item.block_id.trim()) ||
        new Set(requests.map(item => item.block_id)).size !== requests.length) {
      return res.status(400).json({ error: 'invalid_block_updates', message: '请提供 1 到 100 项不同内容块的更新' });
    }
    try {
      const path = `/${encodeURIComponent(req.params.token)}/blocks/batch_update`;
      res.json(await docs.docxResource(req.session, 'PATCH', path, { requests }, {
        document_revision_id: req.query.document_revision_id,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 云文档内容块详情。GET /docs/:token/blocks/:blockId */
  router.get('/:token/blocks/:blockId', authed, async (req, res, next) => {
    try {
      const { token, blockId } = req.params;
      const path = `/${encodeURIComponent(token)}/blocks/${encodeURIComponent(blockId)}`;
      res.json(await docs.docxResource(req.session, 'GET', path));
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

  /** 电子表格详情。GET /docs/sheets/:token */
  router.get('/sheets/:token', authed, async (req, res, next) => {
    try {
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token));
    } catch (err) {
      next(err);
    }
  });

  /** 工作表详情。GET /docs/sheets/:token/sheets/:sheetId */
  router.get('/sheets/:token/sheets/:sheetId', authed, async (req, res, next) => {
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}`;
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量读取单元格区域。POST /docs/sheets/:token/values/batch-read */
  router.post('/sheets/:token/values/batch-read', authed, async (req, res, next) => {
    const { ranges, valueRenderOption, dateTimeRenderOption } = req.body ?? {};
    if (!Array.isArray(ranges) || !ranges.length || ranges.length > 50 ||
        !ranges.every(range => typeof range === 'string' && range.trim() && !range.includes(','))) {
      return res.status(400).json({ error: 'invalid_ranges', message: '请输入 1 到 50 个有效单元格区域' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, {
        version: 'v2',
        suffix: '/values_batch_get',
        query: { ranges: ranges.map(range => range.trim()).join(','), valueRenderOption, dateTimeRenderOption },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 在指定区域查找内容。POST /docs/sheets/:token/sheets/:sheetId/find */
  router.post('/sheets/:token/sheets/:sheetId/find', authed, async (req, res, next) => {
    const { find, find_condition: condition } = req.body ?? {};
    if (typeof find !== 'string' || !find.length || typeof condition?.range !== 'string' || !condition.range.trim()) {
      return res.status(400).json({ error: 'invalid_find', message: '请输入查找内容和区域' });
    }
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}/find`;
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        suffix,
        body: { find, find_condition: condition },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 替换工作表单元格内容。POST /docs/sheets/:token/sheets/:sheetId/replace */
  router.post('/sheets/:token/sheets/:sheetId/replace', authed, async (req, res, next) => {
    const { find, replacement, find_condition: condition } = req.body ?? {};
    const { token, sheetId } = req.params;
    const range = sheetCellRange(sheetId, condition?.range);
    const { match_case, match_entire_cell, search_by_regex, include_formulas } = condition ?? {};
    const flags = { match_case, match_entire_cell, search_by_regex, include_formulas };
    if (!range || typeof find !== 'string' || !find.length || typeof replacement !== 'string' ||
        Object.values(flags).some(value => value !== undefined && typeof value !== 'boolean')) {
      return res.status(400).json({ error: 'invalid_replace', message: '请输入当前工作表的查找范围、查找文本和替换文本' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', token, {
        suffix: `/sheets/${encodeURIComponent(sheetId)}/replace`,
        body: { find, replacement, find_condition: { range, ...flags } },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 合并工作表单元格。POST /docs/sheets/:token/sheets/:sheetId/merge */
  router.post('/sheets/:token/sheets/:sheetId/merge', authed, changeSheetMerge(docs, true));

  /** 取消合并工作表单元格。POST /docs/sheets/:token/sheets/:sheetId/unmerge */
  router.post('/sheets/:token/sheets/:sheetId/unmerge', authed, changeSheetMerge(docs, false));

  /** 查询工作表下拉选项。GET /docs/sheets/:token/sheets/:sheetId/dropdowns */
  router.get('/sheets/:token/sheets/:sheetId/dropdowns', authed, querySheetDropdown(docs));

  /** 创建工作表下拉选项。POST /docs/sheets/:token/sheets/:sheetId/dropdowns */
  router.post('/sheets/:token/sheets/:sheetId/dropdowns', authed, writeSheetDropdown(docs, false));

  /** 更新工作表下拉选项。PUT /docs/sheets/:token/sheets/:sheetId/dropdowns */
  router.put('/sheets/:token/sheets/:sheetId/dropdowns', authed, writeSheetDropdown(docs, true));

  /** 移除工作表下拉选项。DELETE /docs/sheets/:token/sheets/:sheetId/dropdowns */
  router.delete('/sheets/:token/sheets/:sheetId/dropdowns', authed, querySheetDropdown(docs, true));

  /** 设置单元格样式。PUT /docs/sheets/:token/sheets/:sheetId/style */
  router.put('/sheets/:token/sheets/:sheetId/style', authed, async (req, res, next) => {
    const { token, sheetId } = req.params;
    const { range: input, style } = req.body ?? {};
    const range = sheetCellRange(sheetId, input);
    if (!range || !isObject(style) || !Object.keys(style).length) {
      return res.status(400).json({ error: 'invalid_style', message: '请填写当前工作表的单元格范围和样式' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'PUT', token, {
        version: 'v2', suffix: '/style', body: { appendStyle: { range, style } },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量设置单元格样式。PUT /docs/sheets/:token/sheets/:sheetId/styles/batch-update */
  router.put('/sheets/:token/sheets/:sheetId/styles/batch-update', authed, async (req, res, next) => {
    const { token, sheetId } = req.params;
    const data = req.body?.data;
    if (!Array.isArray(data) || !data.length || !data.every(item => isObject(item?.style) &&
        Object.keys(item.style).length && Array.isArray(item.ranges) && item.ranges.length)) {
      return res.status(400).json({ error: 'invalid_style', message: '请为每组样式提供有效的单元格范围' });
    }
    const groups = data.map(({ ranges, style }) => ({
      ranges: ranges.map(range => sheetCellRange(sheetId, range)), style,
    }));
    if (groups.some(group => group.ranges.includes(null))) {
      return res.status(400).json({ error: 'invalid_style_range', message: '请填写当前工作表的单元格范围' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'PUT', token, {
        version: 'v2', suffix: '/styles_batch_update', body: { data: groups },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询工作表浮动图片。GET /docs/sheets/:token/sheets/:sheetId/float-images */
  router.get('/sheets/:token/sheets/:sheetId/float-images', authed, sheetFloatImage(docs, 'GET'));

  /** 创建工作表浮动图片。POST /docs/sheets/:token/sheets/:sheetId/float-images */
  router.post('/sheets/:token/sheets/:sheetId/float-images', authed, sheetFloatImage(docs, 'POST'));

  /** 获取工作表浮动图片。GET /docs/sheets/:token/sheets/:sheetId/float-images/:imageId */
  router.get('/sheets/:token/sheets/:sheetId/float-images/:imageId', authed, sheetFloatImage(docs, 'GET'));

  /** 更新工作表浮动图片。PATCH /docs/sheets/:token/sheets/:sheetId/float-images/:imageId */
  router.patch('/sheets/:token/sheets/:sheetId/float-images/:imageId', authed, sheetFloatImage(docs, 'PATCH'));

  /** 删除工作表浮动图片。DELETE /docs/sheets/:token/sheets/:sheetId/float-images/:imageId */
  router.delete('/sheets/:token/sheets/:sheetId/float-images/:imageId', authed, sheetFloatImage(docs, 'DELETE'));

  /** 筛选视图列表。GET /docs/sheets/:token/sheets/:sheetId/filter-views */
  router.get('/sheets/:token/sheets/:sheetId/filter-views', authed, async (req, res, next) => {
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}/filter_views/query`;
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 创建筛选视图。POST /docs/sheets/:token/sheets/:sheetId/filter-views */
  router.post('/sheets/:token/sheets/:sheetId/filter-views', authed, async (req, res, next) => {
    const { filter_view_name: name, range } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || typeof range !== 'string' || !range.trim()) {
      return res.status(400).json({ error: 'invalid_filter_view', message: '请输入视图名称和筛选范围' });
    }
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}/filter_views`;
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        suffix,
        body: { filter_view_name: name.trim(), range: range.trim() },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 电子表格改名。PATCH /docs/sheets/:token { title } */
  router.patch('/sheets/:token', authed, async (req, res, next) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title) return res.status(400).json({ error: 'invalid_title', message: '请输入表格标题' });
    try {
      res.json(await docs.sheetResource(req.session, 'PATCH', req.params.token, { body: { title } }));
    } catch (err) {
      next(err);
    }
  });

  /** 工作表改名。PATCH /docs/sheets/:token/sheets/:sheetId { title } */
  router.patch('/sheets/:token/sheets/:sheetId', authed, async (req, res, next) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!isValidWorksheetTitle(title)) {
      return res.status(400).json({ error: 'invalid_title', message: '请输入符合飞书命名规则的工作表标题' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2',
        suffix: '/sheets_batch_update',
        body: { requests: [{ updateSheet: { properties: { sheetId: req.params.sheetId, title } } }] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 追加工作表行列。POST /docs/sheets/:token/sheets/:sheetId/dimensions/append */
  router.post('/sheets/:token/sheets/:sheetId/dimensions/append', authed, async (req, res, next) => {
    const { dimension: axis, count } = req.body ?? {};
    if (!isSheetDimension(axis) || !Number.isSafeInteger(count) || count < 1 || count > 5000) {
      return res.status(400).json({ error: 'invalid_dimension', message: '请选择行或列并填写 1 到 5000 之间的数量' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2', suffix: '/dimension_range',
        body: { dimension: { sheetId: req.params.sheetId, majorDimension: axis, length: count } },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 插入工作表行列（起止位置从 1 开始，包含两端）。POST /docs/sheets/:token/sheets/:sheetId/dimensions/insert */
  router.post('/sheets/:token/sheets/:sheetId/dimensions/insert', authed, sheetDimensionRange(docs, 'insert'));

  /** 设置工作表行高列宽与可见性（起止位置从 1 开始，包含两端）。PATCH /docs/sheets/:token/sheets/:sheetId/dimensions */
  router.patch('/sheets/:token/sheets/:sheetId/dimensions', authed, sheetDimensionRange(docs, 'update'));

  /** 删除工作表行列（起止位置从 1 开始，包含两端）。DELETE /docs/sheets/:token/sheets/:sheetId/dimensions */
  router.delete('/sheets/:token/sheets/:sheetId/dimensions', authed, sheetDimensionRange(docs, 'remove'));

  /** 移动工作表行列（位置从 1 开始，源范围包含两端）。POST /docs/sheets/:token/sheets/:sheetId/dimensions/move */
  router.post('/sheets/:token/sheets/:sheetId/dimensions/move', authed, sheetDimensionRange(docs, 'move'));

  /** 设置工作表冻结行列（0 表示取消冻结）。PATCH /docs/sheets/:token/sheets/:sheetId/freeze */
  router.patch('/sheets/:token/sheets/:sheetId/freeze', authed, async (req, res, next) => {
    const { rows, columns } = req.body ?? {};
    if ((rows === undefined && columns === undefined) ||
        [rows, columns].some(value => value !== undefined && !isNonNegativeInteger(value))) {
      return res.status(400).json({ error: 'invalid_freeze', message: '请至少填写一项，冻结行数和列数须为非负整数' });
    }
    const properties = { sheetId: req.params.sheetId, frozenRowCount: rows, frozenColCount: columns };
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2', suffix: '/sheets_batch_update',
        body: { requests: [{ updateSheet: { properties } }] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量查询条件格式。GET /docs/sheets/:token/conditional-formats */
  router.get('/sheets/:token/conditional-formats', authed, async (req, res, next) => {
    const input = req.query.sheet_ids;
    const ids = typeof input === 'string' ? input.split(',').map(id => id.trim()) : [];
    if (!ids.length || ids.length > 10 || ids.some(id => !id)) {
      return res.status(400).json({ error: 'invalid_sheet_ids', message: '请填写 1 到 10 个工作表 ID，以英文逗号分隔' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, {
        version: 'v2', suffix: '/condition_formats', query: { sheet_ids: [...new Set(ids)].join(',') },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量创建条件格式。POST /docs/sheets/:token/conditional-formats/batch-create */
  router.post('/sheets/:token/conditional-formats/batch-create', authed, sheetConditionalFormatBatch(docs, 'batch_create'));

  /** 批量更新条件格式。POST /docs/sheets/:token/conditional-formats/batch-update */
  router.post('/sheets/:token/conditional-formats/batch-update', authed, sheetConditionalFormatBatch(docs, 'batch_update'));

  /** 批量删除条件格式。POST /docs/sheets/:token/conditional-formats/batch-delete */
  router.post('/sheets/:token/conditional-formats/batch-delete', authed, sheetConditionalFormatBatch(docs, 'batch_delete'));

  /** 列出工作簿保护范围。GET /docs/sheets/:token/protected-ranges */
  router.get('/sheets/:token/protected-ranges', authed, async (req, res, next) => {
    try {
      const data = await docs.sheetResource(req.session, 'GET', req.params.token, {
        version: 'v2', suffix: '/metainfo', query: { extFields: 'protectedRange', user_id_type: 'open_id' },
      });
      const sheets = (data.sheets ?? []).map(sheet => ({
        sheetId: sheet.sheetId, title: sheet.title, protectedRanges: sheet.protectedRange ?? sheet.protectedRanges ?? [],
      }));
      res.json({ sheets, mock: data.mock });
    } catch (err) {
      next(err);
    }
  });

  /** 批量查询保护范围详情。GET /docs/sheets/:token/protected-ranges/details */
  router.get('/sheets/:token/protected-ranges/details', authed, async (req, res, next) => {
    const input = req.query.protectIds;
    const ids = typeof input === 'string' ? input.split(',').map(id => id.trim()) : [];
    if (!ids.length || ids.length > 5 || !ids.every(isSheetProtectionId)) {
      return res.status(400).json({ error: 'invalid_protection_ids', message: '请填写 1 到 5 个保护范围 ID，以英文逗号分隔' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, {
        version: 'v2', suffix: '/protected_range_batch_get', query: {
          protectIds: [...new Set(ids)].join(','), memberType: 'openId',
        },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 添加保护范围。POST /docs/sheets/:token/protected-ranges */
  router.post('/sheets/:token/protected-ranges', authed, sheetProtectionWrite(docs, 'create'));

  /** 修改保护范围。POST /docs/sheets/:token/protected-ranges/batch-update */
  router.post('/sheets/:token/protected-ranges/batch-update', authed, sheetProtectionWrite(docs, 'update'));

  /** 移除保护范围。POST /docs/sheets/:token/protected-ranges/batch-delete */
  router.post('/sheets/:token/protected-ranges/batch-delete', authed, sheetProtectionWrite(docs, 'remove'));

  /** 批量写入单元格。POST /docs/sheets/:token/values/batch-write { valueRanges } */
  router.post('/sheets/:token/values/batch-write', authed, async (req, res, next) => {
    const valueRanges = req.body?.valueRanges;
    if (!Array.isArray(valueRanges) || !valueRanges.length || valueRanges.length > 50 ||
        !valueRanges.every(isSheetValueRange)) {
      return res.status(400).json({ error: 'invalid_ranges', message: '请提供 1 到 50 个有效区域及对应数据' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2',
        suffix: '/values_batch_update',
        body: { valueRanges: valueRanges.map(({ range, values }) => ({ range: range.trim(), values })) },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 在数据末尾插入新行。POST /docs/sheets/:token/values/append { range, values } */
  router.post('/sheets/:token/values/append', authed, async (req, res, next) => {
    if (!isSheetValueRange(req.body)) {
      return res.status(400).json({ error: 'invalid_values', message: '请提供有效区域和要追加的数据行' });
    }
    const { range, values } = req.body;
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2',
        suffix: '/values_append',
        query: { insertDataOption: 'INSERT_ROWS' },
        body: { valueRange: { range: range.trim(), values } },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 筛选视图详情。GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId */
  router.get('/sheets/:token/sheets/:sheetId/filter-views/:viewId', authed, async (req, res, next) => {
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}/filter_views/${encodeURIComponent(req.params.viewId)}`;
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 更新筛选视图名称或范围。PATCH /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId */
  router.patch('/sheets/:token/sheets/:sheetId/filter-views/:viewId', authed, async (req, res, next) => {
    const { filter_view_name: name, range } = req.body ?? {};
    if ((name == null && range == null) ||
        (name != null && (typeof name !== 'string' || !name.trim())) ||
        (range != null && (typeof range !== 'string' || !range.trim()))) {
      return res.status(400).json({ error: 'invalid_filter_view', message: '请填写有效的视图名称或筛选范围' });
    }
    try {
      const suffix = `/sheets/${encodeURIComponent(req.params.sheetId)}/filter_views/${encodeURIComponent(req.params.viewId)}`;
      res.json(await docs.sheetResource(req.session, 'PATCH', req.params.token, {
        suffix,
        body: {
          ...(name != null ? { filter_view_name: name.trim() } : {}),
          ...(range != null ? { range: range.trim() } : {}),
        },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 创建电子表格。POST /docs/sheets { title, folder_token? } */
  router.post('/sheets', authed, async (req, res, next) => {
    const { title, folder_token: folderToken } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim() || (folderToken != null && typeof folderToken !== 'string')) {
      return res.status(400).json({ error: 'invalid_spreadsheet', message: '请输入有效的表格标题和文件夹' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', '', {
        body: { title: title.trim(), ...(folderToken?.trim() ? { folder_token: folderToken.trim() } : {}) },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 新增工作表。POST /docs/sheets/:token/sheets { title, index? } */
  router.post('/sheets/:token/sheets', authed, async (req, res, next) => {
    const { title, index } = req.body ?? {};
    const name = typeof title === 'string' ? title.trim() : '';
    if (!isValidWorksheetTitle(name) || (index !== undefined && (!Number.isInteger(index) || index < 0))) {
      return res.status(400).json({ error: 'invalid_sheet', message: '请输入有效的工作表标题和位置' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2',
        suffix: '/sheets_batch_update',
        body: { requests: [{ addSheet: { properties: { title: name, index } } }] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 复制工作表。POST /docs/sheets/:token/sheets/:sheetId/copy { title? } */
  router.post('/sheets/:token/sheets/:sheetId/copy', authed, async (req, res, next) => {
    const { title } = req.body ?? {};
    const name = typeof title === 'string' ? title.trim() : '';
    if (title !== undefined && !isValidWorksheetTitle(name)) {
      return res.status(400).json({ error: 'invalid_sheet', message: '请输入有效的副本标题' });
    }
    try {
      res.json(await docs.sheetResource(req.session, 'POST', req.params.token, {
        version: 'v2',
        suffix: '/sheets_batch_update',
        body: { requests: [{ copySheet: {
          source: { sheetId: req.params.sheetId },
          destination: name ? { title: name } : {},
        } }] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询工作表筛选。GET /docs/sheets/:token/sheets/:sheetId/filter */
  router.get('/sheets/:token/sheets/:sheetId/filter', authed, async (req, res, next) => {
    try {
      const suffix = '/sheets/' + encodeURIComponent(req.params.sheetId) + '/filter';
      res.json(await docs.sheetResource(req.session, 'GET', req.params.token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询筛选视图条件。GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions */
  router.get('/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions', authed, sheetFilterCondition(docs, 'GET'));

  /** 创建筛选视图条件。POST /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions */
  router.post('/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions', authed, sheetFilterCondition(docs, 'POST'));

  /** 获取筛选视图条件。GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId */
  router.get('/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId', authed, sheetFilterCondition(docs, 'GET'));

  /** 更新筛选视图条件。PUT /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId */
  router.put('/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId', authed, sheetFilterCondition(docs, 'PUT'));

  /** 删除筛选视图条件。DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId */
  router.delete('/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId', authed, sheetFilterCondition(docs, 'DELETE'));

  /** 删除工作表筛选视图。DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId */
  router.delete('/sheets/:token/sheets/:sheetId/filter-views/:viewId', authed, async (req, res, next) => {
    const { token, sheetId, viewId } = req.params;
    const suffix = `/sheets/${encodeURIComponent(sheetId)}/filter_views/${encodeURIComponent(viewId)}`;
    try {
      res.json(await docs.sheetResource(req.session, 'DELETE', token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除工作表普通筛选。DELETE /docs/sheets/:token/sheets/:sheetId/filter */
  router.delete('/sheets/:token/sheets/:sheetId/filter', authed, async (req, res, next) => {
    const { token, sheetId } = req.params;
    const suffix = `/sheets/${encodeURIComponent(sheetId)}/filter`;
    try {
      res.json(await docs.sheetResource(req.session, 'DELETE', token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 创建工作表筛选。POST /docs/sheets/:token/sheets/:sheetId/filter */
  router.post('/sheets/:token/sheets/:sheetId/filter', authed, sheetFilterWrite(docs, 'POST'));

  /** 更新工作表筛选。PUT /docs/sheets/:token/sheets/:sheetId/filter */
  router.put('/sheets/:token/sheets/:sheetId/filter', authed, sheetFilterWrite(docs, 'PUT'));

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

  /** 多维表格详情。GET /docs/bitable/:token */
  router.get('/bitable/:token', authed, async (req, res, next) => {
    try {
      res.json(await docs.bitableResource(req.session, 'GET', req.params.token));
    } catch (err) {
      next(err);
    }
  });

  /** 创建多维表格。POST /docs/bitable */
  router.post('/bitable', authed, writeBitableApp(docs, 'create'));

  /** 修改多维表格名称。PUT /docs/bitable/:token */
  router.put('/bitable/:token', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!isValidBitableAppName(name)) {
      return res.status(400).json({ error: 'invalid_bitable_name', message: '多维表格名称须符合飞书命名规则，最多 100 个字符' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'PUT', req.params.token, { body: { name } }));
    } catch (err) {
      next(err);
    }
  });

  /** 复制多维表格，可仅复制结构。POST /docs/bitable/:token/copy */
  router.post('/bitable/:token/copy', authed, writeBitableApp(docs, 'copy'));

  /** 批量创建多维表格数据表。POST /docs/bitable/:token/tables/batch-create */
  router.post('/bitable/:token/tables/batch-create', authed, async (req, res, next) => {
    const { tables } = req.body ?? {};
    if (!Array.isArray(tables) || !tables.length || tables.length > 100 ||
        !tables.every(item => typeof item?.name === 'string' && item.name.trim())) {
      return res.status(400).json({ error: 'invalid_bitable_tables', message: '请填写 1 到 100 个有效的数据表名称' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'POST', req.params.token, {
        suffix: '/tables/batch_create',
        body: { tables: tables.map(({ name }) => ({ name: name.trim() })) },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量删除多维表格数据表。POST /docs/bitable/:token/tables/batch-delete */
  router.post('/bitable/:token/tables/batch-delete', authed, async (req, res, next) => {
    const { table_ids: ids } = req.body ?? {};
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 ||
        !ids.every(id => typeof id === 'string' && /^tbl[A-Za-z0-9]+$/.test(id))) {
      return res.status(400).json({ error: 'invalid_bitable_table_ids', message: '请填写有效的数据表 ID 列表' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'POST', req.params.token, {
        suffix: '/tables/batch_delete', body: { table_ids: [...new Set(ids)] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 删除多维表格视图。DELETE /docs/bitable/:token/tables/:tableId/views/:viewId */
  router.delete('/bitable/:token/tables/:tableId/views/:viewId', authed,
    deleteBitableTableItem(docs, 'views', 'viewId', /^vew[A-Za-z0-9]+$/));

  /** 删除多维表格字段。DELETE /docs/bitable/:token/tables/:tableId/fields/:fieldId */
  router.delete('/bitable/:token/tables/:tableId/fields/:fieldId', authed,
    deleteBitableTableItem(docs, 'fields', 'fieldId', /^fld[A-Za-z0-9]+$/));

  /** 批量删除多维表格记录。POST /docs/bitable/:token/tables/:tableId/records/batch-delete */
  router.post('/bitable/:token/tables/:tableId/records/batch-delete', authed, async (req, res, next) => {
    const { token, tableId } = req.params;
    const { record_ids: ids } = req.body ?? {};
    if (!/^tbl[A-Za-z0-9]+$/.test(tableId) || !Array.isArray(ids) ||
        !ids.length || ids.length > 500 || !ids.every(isBitableRecordId)) {
      return res.status(400).json({ error: 'invalid_bitable_record_ids', message: '请填写有效的数据表和 1 到 500 个记录 ID' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'POST', token, {
        suffix: `/tables/${encodeURIComponent(tableId)}/records/batch_delete`,
        body: { records: [...new Set(ids)] },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 多维表格视图详情。GET /docs/bitable/:token/tables/:tableId/views/:viewId */
  router.get('/bitable/:token/tables/:tableId/views/:viewId', authed, async (req, res, next) => {
    const { token, tableId, viewId } = req.params;
    try {
      const suffix = `/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`;
      res.json(await docs.bitableResource(req.session, 'GET', token, { suffix }));
    } catch (err) {
      next(err);
    }
  });

  /** 多维表格记录详情。GET /docs/bitable/:token/tables/:tableId/records/:recordId */
  router.get('/bitable/:token/tables/:tableId/records/:recordId', authed, async (req, res, next) => {
    const { token, tableId, recordId } = req.params;
    if (!isBitableRecordId(recordId)) {
      return res.status(400).json({ error: 'invalid_record_id', message: '请提供有效的记录 ID' });
    }
    try {
      const result = await docs.bitableBatchGet(req.session, token, tableId, [recordId]);
      const record = result.records?.find(item => item.record_id === recordId) ?? null;
      if (!record && !result.mock) {
        return res.status(404).json({ error: 'record_not_found', message: '找不到可访问的记录' });
      }
      res.json({ record, mock: result.mock });
    } catch (err) {
      next(err);
    }
  });

  /** 批量获取多维表格记录。POST /docs/bitable/:token/tables/:tableId/records/batch-get */
  router.post('/bitable/:token/tables/:tableId/records/batch-get', authed, async (req, res, next) => {
    const ids = req.body?.record_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(isBitableRecordId)) {
      return res.status(400).json({ error: 'invalid_record_ids', message: '请提供 1 到 100 个有效记录 ID' });
    }
    try {
      const { token, tableId } = req.params;
      res.json(await docs.bitableBatchGet(req.session, token, tableId, [...new Set(ids)]));
    } catch (err) {
      next(err);
    }
  });

  /** 批量创建多维表格记录。POST /docs/bitable/:token/tables/:tableId/records/batch-create */
  router.post('/bitable/:token/tables/:tableId/records/batch-create', authed, bitableBatchWrite(docs, 'batch_create'));

  /** 批量更新多维表格记录。POST /docs/bitable/:token/tables/:tableId/records/batch-update */
  router.post('/bitable/:token/tables/:tableId/records/batch-update', authed, bitableBatchWrite(docs, 'batch_update'));

  /** 新建数据表。POST /docs/bitable/:token/tables { name } */
  router.post('/bitable/:token/tables', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || /[\\/?*\[\]:]/.test(name)) {
      return res.status(400).json({ error: 'invalid_name', message: '请输入符合飞书命名规则的数据表名称' });
    }
    try {
      res.json(await docs.bitableResource(req.session, 'POST', req.params.token, {
        suffix: '/tables',
        body: { table: { name } },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 数据表改名。PATCH /docs/bitable/:token/tables/:tableId { name } */
  router.patch('/bitable/:token/tables/:tableId', authed, async (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || /[\\/?*\[\]:]/.test(name)) {
      return res.status(400).json({ error: 'invalid_name', message: '请输入符合飞书命名规则的数据表名称' });
    }
    try {
      const suffix = `/tables/${encodeURIComponent(req.params.tableId)}`;
      res.json(await docs.bitableResource(req.session, 'PATCH', req.params.token, { suffix, body: { name } }));
    } catch (err) {
      next(err);
    }
  });

  /** 新建字段。POST /docs/bitable/:token/tables/:tableId/fields { field_name, type, property? } */
  router.post('/bitable/:token/tables/:tableId/fields', authed, bitableFieldWrite(docs));

  /** 更新字段。PUT /docs/bitable/:token/tables/:tableId/fields/:fieldId */
  router.put('/bitable/:token/tables/:tableId/fields/:fieldId', authed, bitableFieldWrite(docs));

  /** 新建视图。POST /docs/bitable/:token/tables/:tableId/views { view_name, view_type } */
  router.post('/bitable/:token/tables/:tableId/views', authed, async (req, res, next) => {
    const { view_name: name, view_type: type } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || typeof type !== 'string' || !type.trim()) {
      return res.status(400).json({ error: 'invalid_view', message: '请输入视图名称和类型' });
    }
    try {
      const suffix = `/tables/${encodeURIComponent(req.params.tableId)}/views`;
      res.json(await docs.bitableResource(req.session, 'POST', req.params.token, {
        suffix,
        body: { view_name: name.trim(), view_type: type.trim() },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 读取多维表格表单。GET /docs/bitable/:token/tables/:tableId/forms/:formId */
  router.get('/bitable/:token/tables/:tableId/forms/:formId', authed, bitableFormRequest(docs, 'GET'));

  /** 更新多维表格表单。PATCH /docs/bitable/:token/tables/:tableId/forms/:formId */
  router.patch('/bitable/:token/tables/:tableId/forms/:formId', authed, bitableFormRequest(docs, 'PATCH'));

  /** 列出多维表格表单问题。GET /docs/bitable/:token/tables/:tableId/forms/:formId/fields */
  router.get('/bitable/:token/tables/:tableId/forms/:formId/fields', authed, bitableFormRequest(docs, 'GET', { fields: true }));

  /** 更新多维表格表单问题。PATCH /docs/bitable/:token/tables/:tableId/forms/:formId/fields/:fieldId */
  router.patch('/bitable/:token/tables/:tableId/forms/:formId/fields/:fieldId', authed, bitableFormRequest(docs, 'PATCH', { fields: true }));

  /** 升级旧版多维表格表单。POST /docs/bitable/:token/tables/:tableId/forms/:formId/upgrade */
  router.post('/bitable/:token/tables/:tableId/forms/:formId/upgrade', authed, bitableFormRequest(docs, 'POST', { upgrade: true }));

  /** 更新视图。PATCH /docs/bitable/:token/tables/:tableId/views/:viewId */
  router.patch('/bitable/:token/tables/:tableId/views/:viewId', authed, async (req, res, next) => {
    const { view_name: name, property } = req.body ?? {};
    if ((name === undefined && property === undefined) ||
        (name !== undefined && (typeof name !== 'string' || !name.trim())) ||
        (property !== undefined && !isObject(property))) {
      return res.status(400).json({ error: 'invalid_view', message: '请输入有效的视图名称或属性' });
    }
    try {
      const { token, tableId, viewId } = req.params;
      const suffix = `/tables/${encodeURIComponent(tableId)}/views/${encodeURIComponent(viewId)}`;
      res.json(await docs.bitableResource(req.session, 'PATCH', token, {
        suffix,
        body: { view_name: name?.trim(), property },
        query: { user_id_type: 'open_id' },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 按条件查询记录。POST /docs/bitable/:token/tables/:tableId/records/search */
  router.post('/bitable/:token/tables/:tableId/records/search', authed, async (req, res, next) => {
    const { page_token: pageToken, page_size: size = '100' } = req.query;
    const pageSize = typeof size === 'string' ? Number(size) : NaN;
    const body = req.body ?? {};
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500 ||
        (pageToken !== undefined && typeof pageToken !== 'string') || !isObject(body)) {
      return res.status(400).json({ error: 'invalid_search', message: '请提供有效查询条件和 1 到 500 的分页大小' });
    }
    try {
      const { token, tableId } = req.params;
      const suffix = `/tables/${encodeURIComponent(tableId)}/records/search`;
      res.json(await docs.bitableResource(req.session, 'POST', token, {
        suffix,
        query: { page_token: pageToken, page_size: pageSize, user_id_type: 'open_id' },
        body,
      }));
    } catch (err) {
      next(err);
    }
  });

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

  /** 创建知识空间。POST /docs/wiki/spaces { name, description? } */
  router.post('/wiki/spaces', authed, async (req, res, next) => {
    const { name, description } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || (description != null && typeof description !== 'string')) {
      return res.status(400).json({ error: 'invalid_space', message: '请输入有效的空间名称和说明' });
    }
    try {
      res.json(await docs.wikiResource(req.session, 'POST', '/spaces', {
        name: name.trim(), description, open_sharing: 'closed',
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 知识空间详情。GET /docs/wiki/spaces/:spaceId */
  router.get('/wiki/spaces/:spaceId', authed, async (req, res, next) => {
    try {
      res.json(await docs.wikiResource(req.session, 'GET', `/spaces/${encodeURIComponent(req.params.spaceId)}`));
    } catch (err) {
      next(err);
    }
  });

  /** 更新知识空间设置。PUT /docs/wiki/spaces/:spaceId/settings */
  router.put('/wiki/spaces/:spaceId/settings', authed, async (req, res, next) => {
    const { create_setting, security_setting, comment_setting } = req.body ?? {};
    const fields = { create_setting, security_setting, comment_setting };
    if (Object.values(fields).every(value => value === undefined) ||
        (create_setting !== undefined && !['admin', 'admin_and_member'].includes(create_setting)) ||
        [security_setting, comment_setting].some(value => value !== undefined && !['allow', 'not_allow'].includes(value))) {
      return res.status(400).json({ error: 'invalid_wiki_settings', message: '请填写有效的一级页面创建、复制或评论设置' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(req.params.spaceId)}/setting`;
      res.json(await docs.wikiResource(req.session, 'PUT', path, fields));
    } catch (err) {
      next(err);
    }
  });

  /** 查询知识空间成员。GET /docs/wiki/spaces/:spaceId/members */
  router.get('/wiki/spaces/:spaceId/members', authed, async (req, res, next) => {
    const { page_token: pageToken } = req.query;
    if (pageToken !== undefined && typeof pageToken !== 'string') {
      return res.status(400).json({ error: 'invalid_wiki_member_page', message: '分页标记无效' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(req.params.spaceId)}/members`;
      res.json(await docs.wikiResource(req.session, 'GET', path, undefined, { page_size: 50, page_token: pageToken }));
    } catch (err) {
      next(err);
    }
  });

  /** 添加知识空间成员。POST /docs/wiki/spaces/:spaceId/members */
  router.post('/wiki/spaces/:spaceId/members', authed, async (req, res, next) => {
    const { member_id, member_type, member_role, member_perm, need_notification } = req.body ?? {};
    if (typeof member_id !== 'string' || !member_id.trim() ||
        !validWikiMember(member_type, member_role, member_perm) ||
        (need_notification !== undefined && typeof need_notification !== 'boolean')) {
      return res.status(400).json({ error: 'invalid_wiki_member', message: '请填写有效的成员 ID、类型和角色' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(req.params.spaceId)}/members`;
      res.json(await docs.wikiResource(req.session, 'POST', path,
        { member_id: member_id.trim(), member_type, member_role, member_perm }, { need_notification }));
    } catch (err) {
      next(err);
    }
  });

  /** 移除知识空间成员。DELETE /docs/wiki/spaces/:spaceId/members/:memberId */
  router.delete('/wiki/spaces/:spaceId/members/:memberId', authed, async (req, res, next) => {
    const { member_type, member_role, member_perm, type } = req.query;
    const { spaceId, memberId } = req.params;
    if (!memberId.trim() || !validWikiMember(member_type, member_role, member_perm) ||
        (type !== undefined && !['user', 'chat', 'department'].includes(type))) {
      return res.status(400).json({ error: 'invalid_wiki_member', message: '请填写有效的成员 ID、类型和角色' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(memberId)}`;
      res.json(await docs.wikiResource(req.session, 'DELETE', path, { member_type, member_role, member_perm, type }));
    } catch (err) {
      next(err);
    }
  });

  /** 移动云盘文档至知识空间。POST /docs/wiki/spaces/:spaceId/move-doc */
  router.post('/wiki/spaces/:spaceId/move-doc', authed, async (req, res, next) => {
    const { obj_token, obj_type, parent_wiki_token, apply = false } = req.body ?? {};
    if (typeof obj_token !== 'string' || !obj_token.trim() ||
        !['doc', 'docx', 'sheet', 'bitable', 'mindnote', 'file', 'slides'].includes(obj_type) ||
        (parent_wiki_token !== undefined && (typeof parent_wiki_token !== 'string' || !parent_wiki_token.trim())) ||
        typeof apply !== 'boolean') {
      return res.status(400).json({ error: 'invalid_wiki_move', message: '请填写有效的源文档类型、标识和目标节点' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(req.params.spaceId)}/nodes/move_docs_to_wiki`;
      res.json(await docs.wikiResource(req.session, 'POST', path, {
        obj_token: obj_token.trim(), obj_type, parent_wiki_token: parent_wiki_token?.trim(), apply,
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询知识库异步任务。GET /docs/wiki/tasks/:taskId */
  router.get('/wiki/tasks/:taskId', authed, async (req, res, next) => {
    const { task_type = 'move' } = req.query;
    if (!['move', 'delete_space', 'delete_node', 'move_wiki_to_docs'].includes(task_type)) {
      return res.status(400).json({ error: 'invalid_wiki_task_type', message: '请选择有效的知识库任务类型' });
    }
    try {
      const { taskId } = req.params;
      const path = `/tasks/${encodeURIComponent(taskId)}`;
      const result = await docs.wikiResource(req.session, 'GET', path, undefined, { task_type });
      if (result.task) result.task = { ...result.task, task_id: result.task.task_id ?? taskId };
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  /** 创建知识库节点。POST /docs/wiki/spaces/:spaceId/nodes */
  router.post('/wiki/spaces/:spaceId/nodes', authed, async (req, res, next) => {
    const { title, obj_type: objType = 'docx', parent_node_token: parent } = req.body ?? {};
    if (typeof title !== 'string' || !title.trim() ||
        !['doc', 'docx', 'sheet', 'mindnote', 'bitable', 'file', 'slides'].includes(objType) ||
        (parent != null && (typeof parent !== 'string' || !parent.trim()))) {
      return res.status(400).json({ error: 'invalid_node', message: '请输入有效的节点标题、类型和父节点' });
    }
    try {
      const path = `/spaces/${encodeURIComponent(req.params.spaceId)}/nodes`;
      res.json(await docs.wikiResource(req.session, 'POST', path, {
        title: title.trim(), obj_type: objType, node_type: 'origin',
        ...(parent ? { parent_node_token: parent.trim() } : {}),
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 知识库节点改名。PATCH /docs/wiki/spaces/:spaceId/nodes/:nodeToken { title } */
  router.patch('/wiki/spaces/:spaceId/nodes/:nodeToken', authed, async (req, res, next) => {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title) return res.status(400).json({ error: 'invalid_title', message: '请输入节点标题' });
    try {
      const { spaceId, nodeToken } = req.params;
      const path = `/spaces/${encodeURIComponent(spaceId)}/nodes/${encodeURIComponent(nodeToken)}/update_title`;
      res.json(await docs.wikiResource(req.session, 'POST', path, { title }));
    } catch (err) {
      next(err);
    }
  });

  /** 复制知识库节点。POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/copy */
  router.post('/wiki/spaces/:spaceId/nodes/:nodeToken/copy', authed, wikiNodeTransfer(docs, 'copy'));

  /** 移动知识库节点。POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/move */
  router.post('/wiki/spaces/:spaceId/nodes/:nodeToken/move', authed, wikiNodeTransfer(docs, 'move'));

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
          parentNodeToken: String(req.query.parent_node_token ?? ''),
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

  /** 创建云盘文件夹。POST /docs/drive/folders { name, folder_token? } */
  router.post('/drive/folders', authed, async (req, res, next) => {
    const { name, folder_token: folderToken = '' } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || typeof folderToken !== 'string') {
      return res.status(400).json({ error: 'invalid_folder', message: '请输入有效的文件夹名称和父目录' });
    }
    try {
      res.json(await docs.driveResource(req.session, 'POST', '/files/create_folder', {
        body: { name: name.trim(), folder_token: folderToken.trim() },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 复制云盘文件。POST /docs/drive/files/:token/copy */
  router.post('/drive/files/:token/copy', authed, driveFileTransfer(docs, 'copy'));

  /** 移动云盘文件或文件夹。POST /docs/drive/files/:token/move */
  router.post('/drive/files/:token/move', authed, driveFileTransfer(docs, 'move'));

  /** 创建云盘快捷方式。POST /docs/drive/shortcuts { parent_token, refer_entity } */
  router.post('/drive/shortcuts', authed, async (req, res, next) => {
    const { parent_token: parent = '', refer_entity: reference } = req.body ?? {};
    if (typeof parent !== 'string' || typeof reference?.refer_token !== 'string' ||
        !reference.refer_token.trim() || !DRIVE_TRANSFER_TYPES.includes(reference.refer_type)) {
      return res.status(400).json({ error: 'invalid_shortcut', message: '请选择有效的目标目录和源文件' });
    }
    try {
      res.json(await docs.driveResource(req.session, 'POST', '/files/create_shortcut', {
        body: {
          parent_token: parent.trim(),
          refer_entity: { refer_type: reference.refer_type, refer_token: reference.refer_token.trim() },
        },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 查询云盘异步任务状态。GET /docs/drive/tasks/:taskId */
  router.get('/drive/tasks/:taskId', authed, async (req, res, next) => {
    try {
      res.json(await docs.driveResource(req.session, 'GET', '/files/task_check', {
        query: { task_id: req.params.taskId },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 获取云盘根目录元数据。GET /docs/drive/root-folder/meta */
  router.get('/drive/root-folder/meta', authed, async (req, res, next) => {
    try {
      res.json(await docs.driveFolderMetadata(req.session));
    } catch (err) {
      next(err);
    }
  });

  /** 获取文件夹元数据。GET /docs/drive/folders/:token/meta */
  router.get('/drive/folders/:token/meta', authed, async (req, res, next) => {
    try {
      res.json(await docs.driveFolderMetadata(req.session, req.params.token));
    } catch (err) {
      next(err);
    }
  });

  /** 批量获取文件元数据。POST /docs/drive/metas/batch-query { request_docs, with_url? } */
  router.post('/drive/metas/batch-query', authed, async (req, res, next) => {
    const { request_docs: requestDocs, with_url: withUrl = false } = req.body ?? {};
    if (!Array.isArray(requestDocs) || !requestDocs.length || requestDocs.length > 50 ||
        !requestDocs.every(doc => typeof doc?.doc_token === 'string' && doc.doc_token.trim() &&
          typeof doc?.doc_type === 'string' && doc.doc_type.trim()) || typeof withUrl !== 'boolean') {
      return res.status(400).json({ error: 'invalid_file_metadata_request', message: '请提供 1 到 50 项文件 token 和类型' });
    }
    try {
      res.json(await docs.driveFileMetadata(req.session, { requestDocs, withUrl }));
    } catch (err) {
      next(err);
    }
  });

  /** 获取云文档公开权限设置。GET /docs/drive/files/:token/public-permissions?type= */
  router.get('/drive/files/:token/public-permissions', authed, async (req, res, next) => {
    const type = String(req.query.type ?? '').trim();
    if (!type) return res.status(400).json({ error: 'missing_file_type', message: '请选择文件类型' });
    try {
      res.json(await docs.drivePublicPermissions(req.session, req.params.token, type));
    } catch (err) {
      next(err);
    }
  });

  /** 创建云文档版本。POST /docs/drive/files/:token/versions { obj_type, name? } */
  router.post('/drive/files/:token/versions', authed, async (req, res, next) => {
    const { obj_type: type, name } = req.body ?? {};
    if (!['docx', 'sheet'].includes(type) || (name !== undefined && typeof name !== 'string')) {
      return res.status(400).json({ error: 'invalid_version', message: '请选择新版云文档或电子表格，并填写有效的版本名称' });
    }
    try {
      const path = `/files/${encodeURIComponent(req.params.token)}/versions`;
      res.json(await docs.driveResource(req.session, 'POST', path, {
        body: { obj_type: type, name: name?.trim() || undefined },
        query: { user_id_type: 'open_id' },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 列出云文档版本。GET /docs/drive/files/:token/versions */
  router.get('/drive/files/:token/versions', authed, async (req, res, next) => {
    const { obj_type: type, page_size: size = '20', page_token: pageToken } = req.query;
    const pageSize = typeof size === 'string' ? Number(size) : NaN;
    if (!['docx', 'sheet'].includes(type) || !Number.isInteger(pageSize) || pageSize < 1 ||
        (pageToken !== undefined && typeof pageToken !== 'string')) {
      return res.status(400).json({ error: 'invalid_version_query', message: '请选择文档类型并提供有效的分页参数' });
    }
    try {
      const path = `/files/${encodeURIComponent(req.params.token)}/versions`;
      res.json(await docs.driveResource(req.session, 'GET', path, {
        query: { obj_type: type, page_size: pageSize, page_token: pageToken, user_id_type: 'open_id' },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 云文档版本详情。GET /docs/drive/files/:token/versions/:versionId */
  router.get('/drive/files/:token/versions/:versionId', authed, async (req, res, next) => {
    const { obj_type: type } = req.query;
    if (!['docx', 'sheet'].includes(type)) {
      return res.status(400).json({ error: 'invalid_version_query', message: '请选择新版云文档或电子表格' });
    }
    try {
      const { token, versionId } = req.params;
      const path = `/files/${encodeURIComponent(token)}/versions/${encodeURIComponent(versionId)}`;
      res.json(await docs.driveResource(req.session, 'GET', path, {
        query: { obj_type: type, user_id_type: 'open_id' },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 获取文件访问和点赞统计。GET /docs/drive/files/:token/statistics?type= */
  router.get('/drive/files/:token/statistics', authed, async (req, res, next) => {
    const type = String(req.query.type ?? '').trim();
    if (!type) return res.status(400).json({ error: 'missing_file_type', message: '请选择文件类型' });
    try {
      res.json(await docs.driveFileStatistics(req.session, req.params.token, type));
    } catch (err) {
      next(err);
    }
  });

  /** 整文件上传，文件以 Base64 传入。POST /docs/drive/upload */
  router.post('/drive/upload', authed, driveUpload(docs, 'files'));

  /** 准备云盘分片上传。POST /docs/drive/upload-prepare */
  router.post('/drive/upload-prepare', authed, prepareDriveUpload(docs, 'files'));

  /** 完成云盘分片上传。POST /docs/drive/upload-finish */
  router.post('/drive/upload-finish', authed, finishDriveUpload(docs, 'files'));

  /** 上传文档素材，文件以 Base64 传入。POST /docs/drive/media/upload */
  router.post('/drive/media/upload', authed, driveUpload(docs, 'medias'));

  /** 准备素材分片上传。POST /docs/drive/media/upload-prepare */
  router.post('/drive/media/upload-prepare', authed, prepareDriveUpload(docs, 'medias'));

  /** 上传素材分片。POST /docs/drive/media/upload-part */
  router.post('/drive/media/upload-part', authed, async (req, res, next) => {
    const { uploadId, seq, content } = req.body ?? {};
    const maxBytes = 4 * 1024 * 1024;
    if (typeof uploadId !== 'string' || !uploadId.trim() || !Number.isSafeInteger(seq) || seq < 0 ||
        typeof content !== 'string' || content.length > 4 * Math.ceil(maxBytes / 3) ||
        content.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) {
      return res.status(400).json({ error: 'invalid_upload_part', message: '请输入有效的上传 ID、分片序号和 Base64 内容' });
    }
    const bytes = Buffer.from(content, 'base64');
    if (!bytes.length || bytes.length > maxBytes) {
      return res.status(400).json({ error: 'invalid_upload_part', message: '素材分片大小须在 1 字节到 4 MiB 之间' });
    }
    try {
      await docs.uploadPart(req.session, uploadId.trim(), seq, bytes, 'medias');
      res.json({ ok: true, mock: false });
    } catch (err) {
      next(err);
    }
  });

  /** 完成素材分片上传。POST /docs/drive/media/upload-finish */
  router.post('/drive/media/upload-finish', authed, finishDriveUpload(docs, 'medias'));

  /** 批量获取素材临时下载链接。POST /docs/drive/media/temporary-urls */
  router.post('/drive/media/temporary-urls', authed, async (req, res, next) => {
    const { file_tokens: tokens, extra } = req.body ?? {};
    if (!Array.isArray(tokens) || !tokens.length || tokens.length > 50 ||
        !tokens.every(token => typeof token === 'string' && token.trim()) ||
        (extra !== undefined && typeof extra !== 'string' && !isObject(extra))) {
      return res.status(400).json({ error: 'invalid_media_tokens', message: '请输入 1 到 50 个有效素材 token' });
    }
    try {
      const query = new URLSearchParams();
      for (const token of new Set(tokens.map(token => token.trim()))) query.append('file_tokens', token);
      if (extra !== undefined) query.set('extra', typeof extra === 'string' ? extra : JSON.stringify(extra));
      const path = '/medias/batch_get_tmp_download_url?' + query;
      res.set('Cache-Control', 'private, no-store');
      res.json(await docs.driveResource(req.session, 'GET', path));
    } catch (err) {
      next(err);
    }
  });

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

  /** 查询文件访问记录。GET /docs/drive/files/:token/view-records */
  router.get('/drive/files/:token/view-records', authed, async (req, res, next) => {
    const { type = 'docx', page_token: pageToken } = req.query;
    const size = Number(req.query.page_size ?? 20);
    if (!['doc', 'docx', 'sheet', 'bitable', 'mindnote', 'wiki', 'file'].includes(type) ||
        !Number.isInteger(size) || size < 1 || size > 50 ||
        (pageToken !== undefined && typeof pageToken !== 'string')) {
      return res.status(400).json({ error: 'invalid_view_query', message: '请选择有效的文件类型和分页大小（1 到 50）' });
    }
    try {
      const path = `/files/${encodeURIComponent(req.params.token)}/view_records`;
      res.set('Cache-Control', 'private, no-store');
      res.json(await docs.driveResource(req.session, 'GET', path, {
        query: { file_type: type, viewer_id_type: 'open_id', page_size: size, page_token: pageToken },
      }));
    } catch (err) {
      next(err);
    }
  });

  /** 批量查询文件评论。POST /docs/drive/files/:token/comments/batch-query */
  router.post('/drive/files/:token/comments/batch-query', authed, async (req, res, next) => {
    const { type = 'docx' } = req.query;
    const { comment_ids: ids, need_reaction, need_relation } = req.body ?? {};
    if (!['doc', 'docx', 'sheet', 'file', 'slides', 'bitable', 'apps'].includes(type) ||
        !Array.isArray(ids) || !ids.length || ids.length > 50 ||
        !ids.every(id => typeof id === 'string' && id.trim()) ||
        [need_reaction, need_relation].some(value => value !== undefined && typeof value !== 'boolean')) {
      return res.status(400).json({ error: 'invalid_comment_query', message: '请填写有效的文件类型、评论编号和查询选项' });
    }
    try {
      const path = `/files/${encodeURIComponent(req.params.token)}/comments/batch_query`;
      res.json(await docs.driveResource(req.session, 'POST', path, {
        query: { file_type: type, user_id_type: 'open_id' },
        body: { comment_ids: [...new Set(ids.map(id => id.trim()))], need_reaction, need_relation },
      }));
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
      'POST /docs/drive/folders',
      'POST /docs/drive/files/:token/copy',
      'POST /docs/drive/files/:token/move',
      'POST /docs/drive/shortcuts',
      'GET /docs/drive/tasks/:taskId',
      'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/copy',
      'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/move',
      'POST /docs/drive/upload',
      'POST /docs/drive/upload-prepare',
      'POST /docs/drive/upload-finish',
      'POST /docs/drive/media/upload-prepare',
      'POST /docs/drive/media/upload-part',
      'POST /docs/drive/media/upload-finish',
      'POST /docs/drive/files/:token/comments/batch-query',
      'GET /docs/drive/files/:token/view-records',
      'POST /docs/drive/media/upload',
      'POST /docs/drive/media/temporary-urls',
      'GET /docs/drive/root-folder/meta',
      'GET /docs/drive/folders/:token/meta',
      'POST /docs/drive/metas/batch-query',
      'GET /docs/drive/files/:token/public-permissions',
      'GET /docs/drive/files/:token/statistics',
      'GET /docs/files',
      'GET /docs/content',
      'GET /docs/pins',
      'POST /docs/pins',
      'POST /docs/docx/blocks/convert',
      'POST /docs/:token/blocks/:blockId/descendants',
      'PATCH /docs/:token/blocks/batch-update',
      'POST /docs/drive/files/:token/versions',
      'GET /docs/drive/files/:token/versions',
      'GET /docs/drive/files/:token/versions/:versionId',
      'GET /docs/:token/blocks',
      'GET /docs/media/:fileToken',
      'POST /docs/:token/blocks',
      'PATCH /docs/:token/blocks/:blockId',
      'DELETE /docs/:token/blocks/:blockId',
      'GET /docs/sheets/:token/values',
      'GET /docs/sheets/:token',
      'POST /docs/sheets/:token/sheets/:sheetId/dimensions/append',
      'POST /docs/sheets/:token/sheets/:sheetId/dimensions/insert',
      'PATCH /docs/sheets/:token/sheets/:sheetId/dimensions',
      'DELETE /docs/sheets/:token/sheets/:sheetId/dimensions',
      'POST /docs/sheets/:token/sheets/:sheetId/dimensions/move',
      'PATCH /docs/sheets/:token/sheets/:sheetId/freeze',
      'GET /docs/sheets/:token/conditional-formats',
      'POST /docs/sheets/:token/conditional-formats/batch-create',
      'POST /docs/sheets/:token/conditional-formats/batch-update',
      'POST /docs/sheets/:token/conditional-formats/batch-delete',
      'GET /docs/sheets/:token/protected-ranges',
      'GET /docs/sheets/:token/protected-ranges/details',
      'POST /docs/sheets/:token/protected-ranges',
      'POST /docs/sheets/:token/protected-ranges/batch-update',
      'POST /docs/sheets/:token/protected-ranges/batch-delete',
      'GET /docs/sheets/:token/sheets/:sheetId',
      'POST /docs/sheets/:token/values/batch-read',
      'POST /docs/sheets/:token/sheets/:sheetId/replace',
      'POST /docs/sheets/:token/sheets/:sheetId/merge',
      'POST /docs/sheets/:token/sheets/:sheetId/unmerge',
      'GET /docs/sheets/:token/sheets/:sheetId/dropdowns',
      'POST /docs/sheets/:token/sheets/:sheetId/dropdowns',
      'PUT /docs/sheets/:token/sheets/:sheetId/dropdowns',
      'DELETE /docs/sheets/:token/sheets/:sheetId/dropdowns',
      'PUT /docs/sheets/:token/sheets/:sheetId/style',
      'PUT /docs/sheets/:token/sheets/:sheetId/styles/batch-update',
      'GET /docs/sheets/:token/sheets/:sheetId/float-images',
      'POST /docs/sheets/:token/sheets/:sheetId/float-images',
      'GET /docs/sheets/:token/sheets/:sheetId/float-images/:imageId',
      'PATCH /docs/sheets/:token/sheets/:sheetId/float-images/:imageId',
      'DELETE /docs/sheets/:token/sheets/:sheetId/float-images/:imageId',
      'POST /docs/sheets/:token/sheets/:sheetId/find',
      'GET /docs/sheets/:token/sheets/:sheetId/filter-views',
      'POST /docs/sheets/:token/sheets/:sheetId/filter-views',
      'PATCH /docs/sheets/:token',
      'PATCH /docs/sheets/:token/sheets/:sheetId',
      'POST /docs/sheets/:token/values/batch-write',
      'POST /docs/sheets/:token/values/append',
      'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId',
      'PATCH /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId',
      'POST /docs/sheets',
      'POST /docs/sheets/:token/sheets',
      'POST /docs/sheets/:token/sheets/:sheetId/copy',
      'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions',
      'POST /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions',
      'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId',
      'PUT /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId',
      'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId',
      'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId',
      'DELETE /docs/sheets/:token/sheets/:sheetId/filter',
      'GET /docs/sheets/:token/sheets/:sheetId/filter',
      'POST /docs/sheets/:token/sheets/:sheetId/filter',
      'PUT /docs/sheets/:token/sheets/:sheetId/filter',
      'GET /docs/sheets/:token/sheets',
      'POST /docs/sheets/:token/values',
      'POST /docs/bitable',
      'PUT /docs/bitable/:token',
      'POST /docs/bitable/:token/copy',
      'POST /docs/bitable/:token/tables/batch-create',
      'POST /docs/bitable/:token/tables/batch-delete',
      'DELETE /docs/bitable/:token/tables/:tableId/views/:viewId',
      'DELETE /docs/bitable/:token/tables/:tableId/fields/:fieldId',
      'POST /docs/bitable/:token/tables/:tableId/records/batch-delete',
      'GET /docs/bitable/:token',
      'GET /docs/bitable/:token/tables/:tableId/views/:viewId',
      'GET /docs/bitable/:token/tables/:tableId/records/:recordId',
      'POST /docs/bitable/:token/tables/:tableId/records/batch-get',
      'POST /docs/bitable/:token/tables/:tableId/records/batch-create',
      'POST /docs/bitable/:token/tables/:tableId/records/batch-update',
      'POST /docs/bitable/:token/tables',
      'PATCH /docs/bitable/:token/tables/:tableId',
      'POST /docs/bitable/:token/tables/:tableId/fields',
      'PUT /docs/bitable/:token/tables/:tableId/fields/:fieldId',
      'POST /docs/bitable/:token/tables/:tableId/views',
      'GET /docs/bitable/:token/tables/:tableId/forms/:formId',
      'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId',
      'GET /docs/bitable/:token/tables/:tableId/forms/:formId/fields',
      'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId/fields/:fieldId',
      'POST /docs/bitable/:token/tables/:tableId/forms/:formId/upgrade',
      'PATCH /docs/bitable/:token/tables/:tableId/views/:viewId',
      'POST /docs/bitable/:token/tables/:tableId/records/search',
      'GET /docs/bitable/:token/tables',
      'GET /docs/bitable/:token/tables/:tableId/records',
      'POST /docs/bitable/:token/tables/:tableId/records',
      'PATCH /docs/bitable/:token/tables/:tableId/records/:recordId',
      'DELETE /docs/bitable/:token/tables/:tableId/records/:recordId',
      'GET /docs/bitable/:token/tables/:tableId/views',
      'GET /docs/bitable/:token/tables/:tableId/fields',
      'PUT /docs/wiki/spaces/:spaceId/settings',
      'GET /docs/wiki/spaces/:spaceId/members',
      'POST /docs/wiki/spaces/:spaceId/members',
      'DELETE /docs/wiki/spaces/:spaceId/members/:memberId',
      'POST /docs/wiki/spaces/:spaceId/move-doc',
      'GET /docs/wiki/tasks/:taskId',
      'POST /docs/wiki/spaces',
      'GET /docs/wiki/spaces/:spaceId',
      'POST /docs/wiki/spaces/:spaceId/nodes',
      'PATCH /docs/wiki/spaces/:spaceId/nodes/:nodeToken',
      'POST /docs/docx',
      'GET /docs/docx/:token',
      'GET /docs/:token/blocks/:blockId',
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
