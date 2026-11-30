/**
 * 从各模块 router.js 生成能力清单（server/src/capabilities.json）。
 *
 * 端侧的「全部功能」面板直接消费这份清单，所以服务端新增/删除路由后
 * 只需重跑本脚本，端侧自动同步，不会出现「服务端有、端上没有」的死角。
 *
 *   node scripts/gen-capabilities.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const modulesDir = path.join(root, 'src/modules');

const MODULE_LABELS = {
  auth: '登录与账号',
  im: '消息',
  calendar: '日历',
  task: '待办',
  approval: '审批',
  docs: '云文档',
  contacts: '通讯录',
  meeting: '视频会议',
  search: '搜索',
  events: '事件订阅',
  proxy: '通用代理',
};

/**
 * 少数能力的入参无法从 service 方法体可靠反推：构造请求 body 的对象会被误当成入参，
 * 或新旧两套命名同时出现（dedupeBodyKeys 还会优先留下划线形式）。
 * 这里给出精确清单，让「全部功能」面板能生成和真实契约一致的表单。
 */
const PARAM_OVERRIDES = {
  'DELETE /calendar/calendars/:calendarId': [
    { key: 'calendarId', where: 'path', kind: 'text' },
  ],
  'POST /calendar/calendars/:calendarId/acls': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'user_id', where: 'body', kind: 'text' },
    { key: 'role', where: 'body', kind: 'text' },
  ],
  'DELETE /calendar/calendars/:calendarId/acls/:aclId': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'aclId', where: 'path', kind: 'text' },
  ],
  'POST /calendar/calendars/:calendarId/acls/subscription': [
    { key: 'calendarId', where: 'path', kind: 'text' },
  ],
  'POST /calendar/calendars/:calendarId/acls/unsubscription': [
    { key: 'calendarId', where: 'path', kind: 'text' },
  ],
  'GET /task/tasklists/:guid/activity-subscriptions': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'limit', where: 'query', kind: 'number' },
  ],
  'GET /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'subscriptionGuid', where: 'path', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/activity-subscriptions': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'subscribers', where: 'body', kind: 'text' },
    { key: 'include_keys', where: 'body', kind: 'text' },
    { key: 'disabled', where: 'body', kind: 'text' },
  ],
  'PATCH /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'subscriptionGuid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'subscribers', where: 'body', kind: 'text' },
    { key: 'include_keys', where: 'body', kind: 'text' },
    { key: 'disabled', where: 'body', kind: 'text' },
  ],
  'DELETE /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'subscriptionGuid', where: 'path', kind: 'text' },
  ],
  'POST /task/search': [
    { key: 'query', where: 'body', kind: 'text' },
    { key: 'filter', where: 'body', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /task/tasklists/search': [
    { key: 'query', where: 'body', kind: 'text' },
    { key: 'filter', where: 'body', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /task/related': [
    { key: 'completed', where: 'query', kind: 'text' },
    { key: 'task_updated_time', where: 'query', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /task/:guid/ancestor': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'ancestor_guid', where: 'body', kind: 'text' },
    { key: 'detach', where: 'body', kind: 'text' },
  ],
  'DELETE /task/tasklists/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
  ],
  'POST /calendar/calendars/search': [
    { key: 'page_token', where: 'query', kind: 'text' },
    { key: 'query', where: 'body', kind: 'text' },
  ],
  'POST /calendar/calendars/:calendarId/events/search': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
    { key: 'query', where: 'body', kind: 'text' },
    { key: 'start_ms', where: 'body', kind: 'number' },
    { key: 'end_ms', where: 'body', kind: 'number' },
  ],
  'GET /calendar/calendars/:calendarId/events/instance-view': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'start_ms', where: 'query', kind: 'number' },
    { key: 'end_ms', where: 'query', kind: 'number' },
  ],
  'POST /calendar/calendars/:calendarId/events/subscription': [
    { key: 'calendarId', where: 'path', kind: 'text' },
  ],
  'POST /calendar/calendars/:calendarId/events/unsubscription': [
    { key: 'calendarId', where: 'path', kind: 'text' },
  ],
  'POST /calendar/events/:eventId/attendees/batch-remove': [
    { key: 'eventId', where: 'path', kind: 'text' },
    { key: 'calendar_id', where: 'query', kind: 'text' },
    { key: 'attendee_ids', where: 'body', kind: 'text' },
    { key: 'notify', where: 'body', kind: 'text' },
  ],
  'PUT /docs/wiki/spaces/:spaceId/settings': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'create_setting', where: 'body', kind: 'text' },
    { key: 'security_setting', where: 'body', kind: 'text' },
    { key: 'comment_setting', where: 'body', kind: 'text' },
  ],
  'GET /docs/wiki/spaces/:spaceId/members': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /docs/wiki/spaces/:spaceId/members': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'member_id', where: 'body', kind: 'text' },
    { key: 'member_type', where: 'body', kind: 'text' },
    { key: 'member_role', where: 'body', kind: 'text' },
    { key: 'member_perm', where: 'body', kind: 'text' },
    { key: 'need_notification', where: 'body', kind: 'text' },
  ],
  'DELETE /docs/wiki/spaces/:spaceId/members/:memberId': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'memberId', where: 'path', kind: 'text' },
    { key: 'member_type', where: 'query', kind: 'text' },
    { key: 'member_role', where: 'query', kind: 'text' },
    { key: 'member_perm', where: 'query', kind: 'text' },
    { key: 'type', where: 'query', kind: 'text' },
  ],
  'POST /docs/wiki/spaces/:spaceId/move-doc': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'obj_token', where: 'body', kind: 'text' },
    { key: 'obj_type', where: 'body', kind: 'text' },
    { key: 'parent_wiki_token', where: 'body', kind: 'text' },
    { key: 'apply', where: 'body', kind: 'text' },
  ],
  'GET /docs/wiki/tasks/:taskId': [
    { key: 'taskId', where: 'path', kind: 'text' },
    { key: 'task_type', where: 'query', kind: 'text' },
  ],
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'condition_id', where: 'body', kind: 'text' },
    { key: 'filter_type', where: 'body', kind: 'text' },
    { key: 'compare_type', where: 'body', kind: 'text' },
    { key: 'expected', where: 'body', kind: 'text' },
  ],
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'conditionId', where: 'path', kind: 'text' },
  ],
  'PUT /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'conditionId', where: 'path', kind: 'text' },
    { key: 'filter_type', where: 'body', kind: 'text' },
    { key: 'compare_type', where: 'body', kind: 'text' },
    { key: 'expected', where: 'body', kind: 'text' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'conditionId', where: 'path', kind: 'text' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
  ],
  'GET /docs/sheets/:token/conditional-formats': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheet_ids', where: 'query', kind: 'text' },
  ],
  'POST /docs/sheets/:token/conditional-formats/batch-create': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheet_condition_formats', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/conditional-formats/batch-update': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheet_condition_formats', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/conditional-formats/batch-delete': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheet_cf_ids', where: 'body', kind: 'text' },
  ],
  'GET /docs/sheets/:token/protected-ranges': [
    { key: 'token', where: 'path', kind: 'text' },
  ],
  'GET /docs/sheets/:token/protected-ranges/details': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'protectIds', where: 'query', kind: 'text' },
  ],
  'POST /docs/sheets/:token/protected-ranges': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'addProtectedDimension', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/protected-ranges/batch-update': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'requests', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/protected-ranges/batch-delete': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'protectIds', where: 'body', kind: 'text' },
  ],
  'POST /task/:guid/attachments': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'files', where: 'body', kind: 'text' },
  ],
  'DELETE /task/attachments/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
  ],
  'POST /task/:guid/dependencies/remove': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'dependencies', where: 'body', kind: 'text' },
  ],
  'PATCH /task/sections/:guid/position': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'insert_before', where: 'body', kind: 'text' },
    { key: 'insert_after', where: 'body', kind: 'text' },
  ],
  'DELETE /task/sections/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
  ],
  'POST /docs/drive/upload': [
    { key: 'file_name', where: 'body', kind: 'text' },
    { key: 'parent_node', where: 'body', kind: 'text' },
    { key: 'parent_type', where: 'body', kind: 'text' },
    { key: 'mime', where: 'body', kind: 'text' },
    { key: 'file_base64', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/upload-prepare': [
    { key: 'file_name', where: 'body', kind: 'text' },
    { key: 'parent_node', where: 'body', kind: 'text' },
    { key: 'parent_type', where: 'body', kind: 'text' },
    { key: 'size', where: 'body', kind: 'number' },
  ],
  'POST /docs/drive/upload-finish': [
    { key: 'upload_id', where: 'body', kind: 'text' },
    { key: 'block_num', where: 'body', kind: 'number' },
  ],
  'POST /docs/drive/media/upload-prepare': [
    { key: 'file_name', where: 'body', kind: 'text' },
    { key: 'parent_node', where: 'body', kind: 'text' },
    { key: 'parent_type', where: 'body', kind: 'text' },
    { key: 'size', where: 'body', kind: 'number' },
    { key: 'extra', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/media/upload-part': [
    { key: 'uploadId', where: 'body', kind: 'text' },
    { key: 'seq', where: 'body', kind: 'number' },
    { key: 'content', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/media/upload-finish': [
    { key: 'upload_id', where: 'body', kind: 'text' },
    { key: 'block_num', where: 'body', kind: 'number' },
  ],
  'POST /docs/drive/files/:token/comments/batch-query': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'type', where: 'query', kind: 'text' },
    { key: 'comment_ids', where: 'body', kind: 'text' },
    { key: 'need_reaction', where: 'body', kind: 'text' },
    { key: 'need_relation', where: 'body', kind: 'text' },
  ],
  'GET /docs/drive/files/:token/view-records': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'type', where: 'query', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/append': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'dimension', where: 'body', kind: 'text' },
    { key: 'count', where: 'body', kind: 'number' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/insert': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'dimension', where: 'body', kind: 'text' },
    { key: 'start', where: 'body', kind: 'number' },
    { key: 'end', where: 'body', kind: 'number' },
    { key: 'inherit_style', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/sheets/:token/sheets/:sheetId/dimensions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'dimension', where: 'body', kind: 'text' },
    { key: 'start', where: 'body', kind: 'number' },
    { key: 'end', where: 'body', kind: 'number' },
    { key: 'visible', where: 'body', kind: 'text' },
    { key: 'size_px', where: 'body', kind: 'number' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/dimensions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'dimension', where: 'query', kind: 'text' },
    { key: 'start', where: 'query', kind: 'number' },
    { key: 'end', where: 'query', kind: 'number' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/move': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'dimension', where: 'body', kind: 'text' },
    { key: 'start', where: 'body', kind: 'number' },
    { key: 'end', where: 'body', kind: 'number' },
    { key: 'destination', where: 'body', kind: 'number' },
  ],
  'PATCH /docs/sheets/:token/sheets/:sheetId/freeze': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'rows', where: 'body', kind: 'number' },
    { key: 'columns', where: 'body', kind: 'number' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/replace': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'find', where: 'body', kind: 'text' },
    { key: 'replacement', where: 'body', kind: 'text' },
    { key: 'find_condition', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/merge': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'merge_type', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/unmerge': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
  ],
  'GET /docs/sheets/:token/sheets/:sheetId/dropdowns': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'query', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/dropdowns': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'values', where: 'body', kind: 'text' },
    { key: 'multiple', where: 'body', kind: 'text' },
    { key: 'colors', where: 'body', kind: 'text' },
  ],
  'PUT /docs/sheets/:token/sheets/:sheetId/dropdowns': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'ranges', where: 'body', kind: 'text' },
    { key: 'values', where: 'body', kind: 'text' },
    { key: 'multiple', where: 'body', kind: 'text' },
    { key: 'colors', where: 'body', kind: 'text' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/dropdowns': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'query', kind: 'text' },
  ],
  'PUT /docs/sheets/:token/sheets/:sheetId/style': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'style', where: 'body', kind: 'text' },
  ],
  'PUT /docs/sheets/:token/sheets/:sheetId/styles/batch-update': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'data', where: 'body', kind: 'text' },
  ],
  'GET /docs/sheets/:token/sheets/:sheetId/float-images': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/float-images': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'float_image_id', where: 'body', kind: 'text' },
    { key: 'float_image_token', where: 'body', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'width', where: 'body', kind: 'number' },
    { key: 'height', where: 'body', kind: 'number' },
    { key: 'offset_x', where: 'body', kind: 'number' },
    { key: 'offset_y', where: 'body', kind: 'number' },
  ],
  'GET /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'imageId', where: 'path', kind: 'text' },
  ],
  'PATCH /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'imageId', where: 'path', kind: 'text' },
    { key: 'float_image_token', where: 'body', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'width', where: 'body', kind: 'number' },
    { key: 'height', where: 'body', kind: 'number' },
    { key: 'offset_x', where: 'body', kind: 'number' },
    { key: 'offset_y', where: 'body', kind: 'number' },
  ],
  'DELETE /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'imageId', where: 'path', kind: 'text' },
  ],
  'POST /docs/bitable': [
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
    { key: 'time_zone', where: 'body', kind: 'text' },
  ],
  'PUT /docs/bitable/:token': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/copy': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
    { key: 'time_zone', where: 'body', kind: 'text' },
    { key: 'without_content', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/batch-create': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tables', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/batch-delete': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'table_ids', where: 'body', kind: 'text' },
  ],
  'DELETE /docs/bitable/:token/tables/:tableId/views/:viewId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
  ],
  'DELETE /docs/bitable/:token/tables/:tableId/fields/:fieldId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'fieldId', where: 'path', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/records/batch-delete': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'record_ids', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/media/upload': [
    { key: 'file_name', where: 'body', kind: 'text' },
    { key: 'parent_node', where: 'body', kind: 'text' },
    { key: 'parent_type', where: 'body', kind: 'text' },
    { key: 'mime', where: 'body', kind: 'text' },
    { key: 'extra', where: 'body', kind: 'text' },
    { key: 'file_base64', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/media/temporary-urls': [
    { key: 'file_tokens', where: 'body', kind: 'text' },
    { key: 'extra', where: 'body', kind: 'text' },
  ],
  'POST /docs/docx/blocks/convert': [
    { key: 'content_type', where: 'body', kind: 'text' },
    { key: 'content', where: 'body', kind: 'text' },
  ],
  'POST /docs/:token/blocks/:blockId/descendants': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'blockId', where: 'path', kind: 'text' },
    { key: 'children_id', where: 'body', kind: 'text' },
    { key: 'descendants', where: 'body', kind: 'text' },
    { key: 'index', where: 'body', kind: 'number' },
    { key: 'document_revision_id', where: 'query', kind: 'number' },
    { key: 'client_token', where: 'query', kind: 'text' },
  ],
  'PATCH /docs/:token/blocks/batch-update': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'requests', where: 'body', kind: 'text' },
    { key: 'document_revision_id', where: 'query', kind: 'number' },
  ],
  'POST /docs/drive/files/:token/versions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'obj_type', where: 'body', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'GET /docs/drive/files/:token/versions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'obj_type', where: 'query', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /docs/drive/files/:token/versions/:versionId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'versionId', where: 'path', kind: 'text' },
    { key: 'obj_type', where: 'query', kind: 'text' },
  ],
  'POST /docs/sheets': [
    { key: 'title', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
    { key: 'index', where: 'body', kind: 'number' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/copy': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/filter': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'col', where: 'body', kind: 'text' },
    { key: 'condition', where: 'body', kind: 'text' },
  ],
  'PUT /docs/sheets/:token/sheets/:sheetId/filter': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'col', where: 'body', kind: 'text' },
    { key: 'condition', where: 'body', kind: 'text' },
  ],
  'POST /calendar/calendars': [
    { key: 'summary', where: 'body', kind: 'text' },
    { key: 'description', where: 'body', kind: 'text' },
  ],
  'PATCH /calendar/calendars/:calendarId': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'summary', where: 'body', kind: 'text' },
    { key: 'description', where: 'body', kind: 'text' },
    { key: 'summary_alias', where: 'body', kind: 'text' },
    { key: 'color', where: 'body', kind: 'number' },
  ],
  'GET /calendar/calendars/:calendarId/acls': [
    { key: 'calendarId', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /calendar/calendars/batch-get': [
    { key: 'calendar_ids', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/folders': [
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/files/:token/copy': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'type', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/files/:token/move': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'type', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/drive/shortcuts': [
    { key: 'parent_token', where: 'body', kind: 'text' },
    { key: 'refer_entity', where: 'body', kind: 'text' },
  ],
  'GET /docs/drive/tasks/:taskId': [
    { key: 'taskId', where: 'path', kind: 'text' },
  ],
  'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/copy': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'nodeToken', where: 'path', kind: 'text' },
    { key: 'target_space_id', where: 'body', kind: 'text' },
    { key: 'target_parent_token', where: 'body', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
  ],
  'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/move': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'nodeToken', where: 'path', kind: 'text' },
    { key: 'target_space_id', where: 'body', kind: 'text' },
    { key: 'target_parent_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/wiki/spaces': [
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'description', where: 'body', kind: 'text' },
  ],
  'POST /docs/wiki/spaces/:spaceId/nodes': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
    { key: 'obj_type', where: 'body', kind: 'text' },
    { key: 'parent_node_token', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/wiki/spaces/:spaceId/nodes/:nodeToken': [
    { key: 'spaceId', where: 'path', kind: 'text' },
    { key: 'nodeToken', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
  ],
  'POST /docs/docx': [
    { key: 'title', where: 'body', kind: 'text' },
    { key: 'folder_token', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/bitable/:token/tables/:tableId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/fields': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'field_name', where: 'body', kind: 'text' },
    { key: 'type', where: 'body', kind: 'number' },
    { key: 'property', where: 'body', kind: 'text' },
  ],
  'PUT /docs/bitable/:token/tables/:tableId/fields/:fieldId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'fieldId', where: 'path', kind: 'text' },
    { key: 'field_name', where: 'body', kind: 'text' },
    { key: 'type', where: 'body', kind: 'number' },
    { key: 'property', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/views': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'view_name', where: 'body', kind: 'text' },
    { key: 'view_type', where: 'body', kind: 'text' },
  ],
  'GET /docs/bitable/:token/tables/:tableId/forms/:formId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'formId', where: 'path', kind: 'text' },
  ],
  'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'formId', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'description', where: 'body', kind: 'text' },
    { key: 'shared', where: 'body', kind: 'text' },
    { key: 'shared_limit', where: 'body', kind: 'text' },
    { key: 'submit_limit_once', where: 'body', kind: 'text' },
  ],
  'GET /docs/bitable/:token/tables/:tableId/forms/:formId/fields': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'formId', where: 'path', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId/fields/:fieldId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'formId', where: 'path', kind: 'text' },
    { key: 'fieldId', where: 'path', kind: 'text' },
    { key: 'pre_field_id', where: 'body', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
    { key: 'description', where: 'body', kind: 'text' },
    { key: 'required', where: 'body', kind: 'text' },
    { key: 'visible', where: 'body', kind: 'text' },
    { key: 'rich_description', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/forms/:formId/upgrade': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'formId', where: 'path', kind: 'text' },
    { key: 'form_name', where: 'body', kind: 'text' },
    { key: 'display_mode', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/bitable/:token/tables/:tableId/views/:viewId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'view_name', where: 'body', kind: 'text' },
    { key: 'property', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/records/search': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'view_id', where: 'body', kind: 'text' },
    { key: 'field_names', where: 'body', kind: 'text' },
    { key: 'sort', where: 'body', kind: 'text' },
    { key: 'filter', where: 'body', kind: 'text' },
    { key: 'automatic_fields', where: 'body', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
    { key: 'page_size', where: 'query', kind: 'number' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/records/batch-get': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'record_ids', where: 'body', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/records/batch-create': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'records', where: 'body', kind: 'text' },
    { key: 'client_token', where: 'query', kind: 'text' },
  ],
  'POST /docs/bitable/:token/tables/:tableId/records/batch-update': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'tableId', where: 'path', kind: 'text' },
    { key: 'records', where: 'body', kind: 'text' },
    { key: 'client_token', where: 'query', kind: 'text' },
  ],
  'PATCH /docs/sheets/:token': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/sheets/:token/sheets/:sheetId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'title', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/values/batch-write': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'valueRanges', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/values/append': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
    { key: 'values', where: 'body', kind: 'text' },
  ],
  'PATCH /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'viewId', where: 'path', kind: 'text' },
    { key: 'filter_view_name', where: 'body', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/values/batch-read': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'ranges', where: 'body', kind: 'text' },
    { key: 'valueRenderOption', where: 'body', kind: 'text' },
    { key: 'dateTimeRenderOption', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/find': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'find', where: 'body', kind: 'text' },
    { key: 'find_condition', where: 'body', kind: 'text' },
  ],
  'POST /docs/sheets/:token/sheets/:sheetId/filter-views': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'sheetId', where: 'path', kind: 'text' },
    { key: 'filter_view_name', where: 'body', kind: 'text' },
    { key: 'range', where: 'body', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/members': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'members', where: 'body', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/members/remove': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'members', where: 'body', kind: 'text' },
  ],
  'DELETE /task/:guid/tasklists/:listGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'listGuid', where: 'path', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/custom-fields/:fieldGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'fieldGuid', where: 'path', kind: 'text' },
  ],
  'DELETE /task/tasklists/:guid/custom-fields/:fieldGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'fieldGuid', where: 'path', kind: 'text' },
  ],
  'POST /task/custom-fields/:guid/options': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'color_index', where: 'body', kind: 'number' },
    { key: 'is_hidden', where: 'body', kind: 'text' },
    { key: 'insert_before', where: 'body', kind: 'text' },
    { key: 'insert_after', where: 'body', kind: 'text' },
  ],
  'PATCH /task/custom-fields/:guid/options/:optionGuid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'optionGuid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'color_index', where: 'body', kind: 'number' },
    { key: 'is_hidden', where: 'body', kind: 'text' },
    { key: 'insert_before', where: 'body', kind: 'text' },
    { key: 'insert_after', where: 'body', kind: 'text' },
  ],
  'POST /task/:guid/tasklists': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'tasklist_guid', where: 'body', kind: 'text' },
    { key: 'section_guid', where: 'body', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/custom-fields': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
    { key: 'type', where: 'body', kind: 'text' },
    { key: 'settings', where: 'body', kind: 'text' },
  ],
  'PATCH /task/custom-fields/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'PATCH /task/tasklists/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'POST /task/tasklists/:guid/sections': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'PATCH /task/sections/:guid': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'name', where: 'body', kind: 'text' },
  ],
  'POST /task/:guid/dependencies': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'dependencies', where: 'body', kind: 'text' },
  ],
  'GET /task/tasklists/:guid/sections': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /task/tasklists/:guid/custom-fields': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /task/sections/:guid/tasks': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /task/:guid/attachments': [
    { key: 'guid', where: 'path', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'POST /docs/drive/metas/batch-query': [
    { key: 'request_docs', where: 'body', kind: 'text' },
    { key: 'with_url', where: 'body', kind: 'text' },
  ],
  'POST /im/chats/:chatId/link': [
    { key: 'chatId', where: 'path', kind: 'text' },
    { key: 'validity_period', where: 'body', kind: 'text' },
  ],
  'POST /im/messages/batch': [{ key: 'message_ids', where: 'body', kind: 'text' }],
  'POST /im/messages/read-status': [{ key: 'message_ids', where: 'body', kind: 'text' }],
  'POST /docs/drive/files/:token/permissions': [
    { key: 'token', where: 'path', kind: 'text' },
    { key: 'docType', where: 'body', kind: 'text' },
    { key: 'memberType', where: 'body', kind: 'text' },
    { key: 'memberId', where: 'body', kind: 'text' },
    { key: 'perm', where: 'body', kind: 'text' },
    { key: 'memberRole', where: 'body', kind: 'text' },
    { key: 'permType', where: 'body', kind: 'text' },
    { key: 'needNotification', where: 'body', kind: 'text' },
  ],
  'GET /meeting/instances/by-no': [
    { key: 'meeting_no', where: 'query', kind: 'text' },
    { key: 'start_ms', where: 'query', kind: 'number' },
    { key: 'end_ms', where: 'query', kind: 'number' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'PATCH /meeting/instances/:meetingId/host': [
    { key: 'meetingId', where: 'path', kind: 'text' },
    { key: 'host_user_id', where: 'body', kind: 'text' },
    { key: 'old_host_user_id', where: 'body', kind: 'text' },
    { key: 'user_type', where: 'body', kind: 'number' },
  ],
  'DELETE /meeting/instances/:meetingId/participants/:participantId': [
    { key: 'meetingId', where: 'path', kind: 'text' },
    { key: 'participantId', where: 'path', kind: 'text' },
    { key: 'user_type', where: 'query', kind: 'number' },
  ],
  'POST /im/messages/:messageId/forward': [
    { key: 'messageId', where: 'path', kind: 'text' },
    { key: 'receive_id', where: 'body', kind: 'text' },
    { key: 'receive_id_type', where: 'body', kind: 'text' },
    { key: 'uuid', where: 'body', kind: 'text' },
  ],
  'POST /im/messages/merge-forward': [
    { key: 'receive_id', where: 'body', kind: 'text' },
    { key: 'message_id_list', where: 'body', kind: 'text' },
    { key: 'receive_id_type', where: 'body', kind: 'text' },
  ],
  'PUT /im/messages/:messageId': [
    { key: 'messageId', where: 'path', kind: 'text' },
    { key: 'msg_type', where: 'body', kind: 'text' },
    { key: 'content', where: 'body', kind: 'text' },
  ],
  'POST /im/pins': [
    { key: 'message_id', where: 'body', kind: 'text' },
  ],
  'GET /im/pins': [
    { key: 'chat_id', where: 'query', kind: 'text' },
    { key: 'start_time', where: 'query', kind: 'text' },
    { key: 'end_time', where: 'query', kind: 'text' },
    { key: 'page_token', where: 'query', kind: 'text' },
  ],
  'GET /approval/comments': [
    { key: 'instance_code', where: 'query', kind: 'text' },
  ],
  'POST /approval/comments': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'content', where: 'body', kind: 'text' },
    { key: 'parent_comment_id', where: 'body', kind: 'text' },
  ],
  'DELETE /approval/comments/:commentId': [
    { key: 'commentId', where: 'path', kind: 'text' },
    { key: 'instance_code', where: 'query', kind: 'text' },
  ],
  'POST /approval/remind': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/add-sign': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'user_ids', where: 'body', kind: 'text' },
    { key: 'add_sign_type', where: 'body', kind: 'number' },
    { key: 'approval_method', where: 'body', kind: 'number' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/rollback': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
    { key: 'node_ids', where: 'body', kind: 'text' },
  ],
  'POST /approval/cc': [
    { key: 'instance_code', where: 'body', kind: 'text' },
    { key: 'user_ids', where: 'body', kind: 'text' },
    { key: 'comment', where: 'body', kind: 'text' },
  ],
  'POST /approval/recall': [
    { key: 'instance_code', where: 'body', kind: 'text' },
  ],
  'GET /approval/cc-list': [
    { key: 'read_status', where: 'query', kind: 'text' },
  ],
};

/** 重点能力的中文名；没命中的用注释第一句兜底 */
const LABELS = {
  'GET /auth/me': '当前登录用户',
  'POST /auth/logout': '退出登录',
  'GET /im/chats': '我所在的群列表',
  'GET /im/messages': '群消息（可翻页）',
  'POST /im/send': '发送文本消息',
  'POST /im/reply': '回复消息（可话题回复）',
  'GET /im/messages/:messageId': '单条消息详情',
  'POST /im/messages/:messageId/forward': '真·转发消息',
  'POST /im/messages/merge-forward': '合并转发（多选）',
  'PUT /im/messages/:messageId': '编辑消息',
  'POST /im/pins': 'Pin 消息',
  'DELETE /im/pins/:messageId': '取消 Pin',
  'GET /im/pins': '群内 Pin 列表',
  'DELETE /im/messages/:messageId/reactions/:reactionId': '取消表情回应',
  'POST /im/upload': '上传文件/图片',
  'GET /im/resources': '下载消息资源',
  'POST /im/cards': '发送卡片消息',
  'GET /im/chats/:chatId': '群详情',
  'GET /im/chats/:chatId/members': '群成员列表',
  'POST /im/chats/:chatId/members': '添加群成员',
  'PUT /im/chats/:chatId/announcement': '更新群公告',
  'POST /im/chats/:chatId/read': '标记群已读',
  'GET /im/messages/:messageId/read-users': '消息已读成员',
  'PATCH /docs/sheets/:token': '电子表格改名',
  'PATCH /docs/sheets/:token/sheets/:sheetId': '工作表改名',
  'POST /docs/sheets/:token/values/batch-write': '批量写入单元格',
  'POST /docs/sheets/:token/values/append': '追加表格数据',
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId': '筛选视图详情',
  'PATCH /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId': '更新筛选视图',
  'POST /docs/bitable/:token/tables': '新建多维表格数据表',
  'PATCH /docs/bitable/:token/tables/:tableId': '多维表格数据表改名',
  'POST /docs/bitable/:token/tables/:tableId/fields': '新建多维表格字段',
  'PUT /docs/bitable/:token/tables/:tableId/fields/:fieldId': '更新多维表格字段',
  'POST /docs/bitable/:token/tables/:tableId/views': '新建多维表格视图',
  'GET /docs/bitable/:token/tables/:tableId/forms/:formId': '读取多维表格表单',
  'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId': '更新多维表格表单',
  'GET /docs/bitable/:token/tables/:tableId/forms/:formId/fields': '列出多维表格表单问题',
  'PATCH /docs/bitable/:token/tables/:tableId/forms/:formId/fields/:fieldId': '更新多维表格表单问题',
  'POST /docs/bitable/:token/tables/:tableId/forms/:formId/upgrade': '升级旧版多维表格表单',
  'PATCH /docs/bitable/:token/tables/:tableId/views/:viewId': '更新多维表格视图',
  'POST /docs/bitable/:token/tables/:tableId/records/search': '按条件查询多维表格记录',
  'POST /docs/wiki/spaces': '创建知识空间',
  'GET /docs/wiki/spaces/:spaceId': '知识空间详情',
  'POST /docs/wiki/spaces/:spaceId/nodes': '创建知识库节点',
  'PATCH /docs/wiki/spaces/:spaceId/nodes/:nodeToken': '知识库节点改名',
  'POST /docs/docx': '创建新版云文档',
  'POST /docs/docx/blocks/convert': '转换 Markdown 或 HTML 为文档块',
  'POST /docs/:token/blocks/:blockId/descendants': '创建云文档嵌套块',
  'PATCH /docs/:token/blocks/batch-update': '批量更新云文档块',
  'POST /docs/drive/files/:token/versions': '创建云文档版本',
  'GET /docs/drive/files/:token/versions': '列出云文档版本',
  'GET /docs/drive/files/:token/versions/:versionId': '云文档版本详情',
  'GET /docs/docx/:token': '新版云文档详情',
  'GET /docs/:token/blocks/:blockId': '云文档内容块详情',
  'GET /docs/bitable/:token': '多维表格详情',
  'GET /docs/bitable/:token/tables/:tableId/views/:viewId': '多维表格视图详情',
  'GET /docs/bitable/:token/tables/:tableId/records/:recordId': '多维表格记录详情',
  'POST /docs/bitable/:token/tables/:tableId/records/batch-get': '批量获取多维表格记录',
  'POST /docs/bitable/:token/tables/:tableId/records/batch-create': '批量创建多维表格记录',
  'POST /docs/bitable/:token/tables/:tableId/records/batch-update': '批量更新多维表格记录',
  'POST /docs/sheets': '创建电子表格',
  'POST /docs/sheets/:token/sheets': '新增工作表',
  'POST /docs/sheets/:token/sheets/:sheetId/copy': '复制工作表',
  'GET /docs/sheets/:token/sheets/:sheetId/filter': '查询工作表筛选',
  'POST /docs/sheets/:token/sheets/:sheetId/filter': '创建工作表筛选',
  'PUT /docs/sheets/:token/sheets/:sheetId/filter': '更新工作表筛选',
  'GET /docs/sheets/:token': '电子表格详情',
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/append': '追加工作表行列',
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/insert': '插入工作表行列',
  'PATCH /docs/sheets/:token/sheets/:sheetId/dimensions': '设置工作表行高列宽与可见性',
  'DELETE /docs/sheets/:token/sheets/:sheetId/dimensions': '删除工作表行列',
  'POST /docs/sheets/:token/sheets/:sheetId/dimensions/move': '移动工作表行列',
  'PATCH /docs/sheets/:token/sheets/:sheetId/freeze': '设置工作表冻结行列',
  'POST /docs/sheets/:token/sheets/:sheetId/replace': '替换工作表单元格内容',
  'POST /docs/sheets/:token/sheets/:sheetId/merge': '合并工作表单元格',
  'POST /docs/sheets/:token/sheets/:sheetId/unmerge': '取消合并工作表单元格',
  'GET /docs/sheets/:token/sheets/:sheetId/dropdowns': '查询工作表下拉选项',
  'POST /docs/sheets/:token/sheets/:sheetId/dropdowns': '创建工作表下拉选项',
  'PUT /docs/sheets/:token/sheets/:sheetId/dropdowns': '更新工作表下拉选项',
  'DELETE /docs/sheets/:token/sheets/:sheetId/dropdowns': '移除工作表下拉选项',
  'PUT /docs/sheets/:token/sheets/:sheetId/style': '设置单元格样式',
  'PUT /docs/sheets/:token/sheets/:sheetId/styles/batch-update': '批量设置单元格样式',
  'GET /docs/sheets/:token/sheets/:sheetId/float-images': '查询工作表浮动图片',
  'POST /docs/sheets/:token/sheets/:sheetId/float-images': '创建工作表浮动图片',
  'GET /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': '获取工作表浮动图片',
  'PATCH /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': '更新工作表浮动图片',
  'DELETE /docs/sheets/:token/sheets/:sheetId/float-images/:imageId': '删除工作表浮动图片',
  'POST /docs/bitable': '创建多维表格',
  'PUT /docs/bitable/:token': '修改多维表格名称',
  'POST /docs/bitable/:token/copy': '复制多维表格',
  'POST /docs/bitable/:token/tables/batch-create': '批量创建多维表格数据表',
  'POST /docs/bitable/:token/tables/batch-delete': '批量删除多维表格数据表',
  'DELETE /docs/bitable/:token/tables/:tableId/views/:viewId': '删除多维表格视图',
  'DELETE /docs/bitable/:token/tables/:tableId/fields/:fieldId': '删除多维表格字段',
  'POST /docs/bitable/:token/tables/:tableId/records/batch-delete': '批量删除多维表格记录',
  'POST /calendar/calendars/search': '搜索日历',
  'POST /calendar/calendars/:calendarId/events/search': '搜索指定日历的日程',
  'GET /calendar/calendars/:calendarId/events/instance-view': '查询日历的日程实例视图',
  'POST /calendar/calendars/:calendarId/events/subscription': '订阅日程变更事件',
  'POST /calendar/calendars/:calendarId/events/unsubscription': '取消订阅日程变更事件',
  'POST /calendar/events/:eventId/attendees/batch-remove': '批量移除日程参与人',
  'PUT /docs/wiki/spaces/:spaceId/settings': '更新知识空间设置',
  'GET /docs/wiki/spaces/:spaceId/members': '查询知识空间成员',
  'POST /docs/wiki/spaces/:spaceId/members': '添加知识空间成员',
  'DELETE /docs/wiki/spaces/:spaceId/members/:memberId': '移除知识空间成员',
  'POST /docs/wiki/spaces/:spaceId/move-doc': '移动云盘文档至知识空间',
  'GET /docs/wiki/tasks/:taskId': '查询知识库异步任务',
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions': '查询筛选视图条件',
  'POST /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions': '创建筛选视图条件',
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': '获取筛选视图条件',
  'PUT /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': '更新筛选视图条件',
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId/conditions/:conditionId': '删除筛选视图条件',
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter-views/:viewId': '删除工作表筛选视图',
  'DELETE /docs/sheets/:token/sheets/:sheetId/filter': '删除工作表普通筛选',
  'GET /docs/sheets/:token/conditional-formats': '批量查询条件格式',
  'POST /docs/sheets/:token/conditional-formats/batch-create': '批量创建条件格式',
  'POST /docs/sheets/:token/conditional-formats/batch-update': '批量更新条件格式',
  'POST /docs/sheets/:token/conditional-formats/batch-delete': '批量删除条件格式',
  'GET /docs/sheets/:token/protected-ranges': '列出工作簿保护范围',
  'GET /docs/sheets/:token/protected-ranges/details': '批量查询保护范围详情',
  'POST /docs/sheets/:token/protected-ranges': '添加保护范围',
  'POST /docs/sheets/:token/protected-ranges/batch-update': '修改保护范围',
  'POST /docs/sheets/:token/protected-ranges/batch-delete': '移除保护范围',
  'POST /task/:guid/attachments': '上传任务附件',
  'DELETE /task/attachments/:guid': '移除任务附件',
  'POST /task/:guid/dependencies/remove': '移除任务依赖',
  'PATCH /task/sections/:guid/position': '调整任务分组顺序',
  'DELETE /task/sections/:guid': '删除任务分组',
  'GET /docs/sheets/:token/sheets/:sheetId': '工作表详情',
  'POST /docs/sheets/:token/values/batch-read': '批量读取单元格区域',
  'POST /docs/sheets/:token/sheets/:sheetId/find': '查找单元格',
  'GET /docs/sheets/:token/sheets/:sheetId/filter-views': '筛选视图列表',
  'POST /docs/sheets/:token/sheets/:sheetId/filter-views': '创建筛选视图',
  'POST /docs/drive/folders': '创建云盘文件夹',
  'POST /docs/drive/files/:token/copy': '复制云盘文件',
  'POST /docs/drive/files/:token/move': '移动云盘文件或文件夹',
  'POST /docs/drive/shortcuts': '创建云盘快捷方式',
  'GET /docs/drive/tasks/:taskId': '查询云盘异步任务状态',
  'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/copy': '复制知识库节点',
  'POST /docs/wiki/spaces/:spaceId/nodes/:nodeToken/move': '移动知识库节点',
  'POST /docs/drive/upload': '整文件上传',
  'POST /docs/drive/upload-prepare': '准备云盘分片上传',
  'POST /docs/drive/upload-finish': '完成云盘分片上传',
  'POST /docs/drive/media/upload-prepare': '准备素材分片上传',
  'POST /docs/drive/media/upload-part': '上传素材分片',
  'POST /docs/drive/media/upload-finish': '完成素材分片上传',
  'POST /docs/drive/files/:token/comments/batch-query': '批量查询文件评论',
  'GET /docs/drive/files/:token/view-records': '查询文件访问记录',
  'POST /docs/drive/media/upload': '上传文档素材',
  'POST /docs/drive/media/temporary-urls': '批量获取素材临时下载链接',
  'GET /docs/drive/root-folder/meta': '云盘根目录元数据',
  'GET /docs/drive/folders/:token/meta': '文件夹元数据',
  'POST /docs/drive/metas/batch-query': '批量查询文件元数据',
  'GET /docs/drive/files/:token/public-permissions': '文档公开权限设置',
  'GET /docs/drive/files/:token/statistics': '文件访问统计',
  'PATCH /task/tasklists/:guid': '清单改名',
  'POST /task/tasklists/:guid/sections': '新建清单分组',
  'GET /task/sections/:guid': '分组详情',
  'PATCH /task/sections/:guid': '分组改名',
  'POST /task/:guid/dependencies': '添加任务依赖',
  'POST /task/:guid/tasklists': '将任务加入清单或分组',
  'GET /task/attachments/:guid': '任务附件详情',
  'POST /task/tasklists/:guid/custom-fields': '新建清单自定义字段',
  'GET /task/custom-fields/:guid': '任务自定义字段详情',
  'PATCH /task/custom-fields/:guid': '任务自定义字段改名',
  'POST /task/tasklists/:guid/members': '添加或更新清单成员',
  'POST /task/tasklists/:guid/members/remove': '移除清单成员',
  'DELETE /task/:guid/tasklists/:listGuid': '从清单移出任务',
  'POST /task/tasklists/:guid/custom-fields/:fieldGuid': '将自定义字段加入清单',
  'DELETE /task/tasklists/:guid/custom-fields/:fieldGuid': '从清单移出自定义字段',
  'POST /task/custom-fields/:guid/options': '新增自定义字段选项',
  'PATCH /task/custom-fields/:guid/options/:optionGuid': '更新自定义字段选项',
  'GET /task/tasklists/:guid': '清单详情',
  'GET /task/tasklists/:guid/sections': '清单分组',
  'GET /task/tasklists/:guid/custom-fields': '清单自定义字段',
  'GET /task/sections/:guid/tasks': '分组内任务',
  'GET /task/:guid/tasklists': '任务所属清单',
  'GET /task/:guid/attachments': '任务附件列表',
  'POST /im/messages/batch': '批量获取消息详情',
  'GET /im/chats/:chatId/moderation': '群发言权限明细',
  'POST /im/chats/:chatId/link': '获取群分享链接',
  'POST /im/messages/read-status': '查询我的消息已读状态',
  'GET /im/messages/:messageId/reactions': '消息表情回应',
  'POST /im/messages/:messageId/reactions': '添加表情回应',
  'DELETE /im/messages/:messageId': '撤回消息',
  'PATCH /im/messages/:messageId/urgent': '加急消息',
  'GET /calendar/day': '某天日程',
  'GET /calendar/calendars/primary': '查询主日历',
  'POST /calendar/calendars': '创建自定义日历',
  'GET /calendar/calendars/:calendarId': '日历详情',
  'PATCH /calendar/calendars/:calendarId': '编辑日历信息',
  'GET /calendar/calendars/:calendarId/acls': '读取日历访问权限',
  'DELETE /calendar/calendars/:calendarId': '删除共享日历',
  'POST /calendar/calendars/:calendarId/acls': '添加日历成员',
  'DELETE /calendar/calendars/:calendarId/acls/:aclId': '移除日历成员',
  'POST /calendar/calendars/:calendarId/acls/subscription': '订阅日历成员变更事件',
  'POST /calendar/calendars/:calendarId/acls/unsubscription': '取消订阅日历成员变更事件',
  'GET /task/tasklists/:guid/activity-subscriptions': '列取任务清单动态订阅',
  'GET /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': '获取任务清单动态订阅',
  'POST /task/tasklists/:guid/activity-subscriptions': '创建任务清单动态订阅',
  'PATCH /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': '更新任务清单动态订阅',
  'DELETE /task/tasklists/:guid/activity-subscriptions/:subscriptionGuid': '删除任务清单动态订阅',
  'POST /task/search': '搜索任务',
  'POST /task/tasklists/search': '搜索任务清单',
  'GET /task/related': '列取与我相关的任务',
  'POST /task/:guid/ancestor': '设置或解除任务父级',
  'DELETE /task/tasklists/:guid': '删除任务清单',
  'POST /calendar/calendars/batch-get': '批量获取日历详情',
  'GET /calendar/calendars': '日历列表',
  'GET /calendar/events': '日程列表',
  'GET /calendar/events/:eventId': '日程详情',
  'POST /calendar/events/:eventId/reply': '回复日程邀请',
  'GET /calendar/events/:eventId/attendees': '日程参与人列表',
  'POST /calendar/events/:eventId/attendees': '邀请日程参与人',
  'DELETE /calendar/events/:eventId/attendees/:attendeeId': '移除日程参与人',
  'GET /calendar/events/:eventId/instances': '重复日程实例',
  'GET /calendar/freebusy': '忙闲查询',
  'GET /calendar/rooms': '会议室列表',
  'GET /calendar/rooms/:roomId/freebusy': '会议室占用时段',
  'POST /calendar/rooms/book': '预订会议室',
  'POST /calendar/events': '创建日程',
  'PATCH /calendar/events/:eventId': '更新日程',
  'DELETE /calendar/events/:eventId': '删除日程',
  'GET /task/my': '我负责的任务',
  'GET /task/tasklists': '任务清单列表',
  'POST /task/tasklists': '新建任务清单',
  'GET /task/by-list': '按清单查看任务',
  'POST /task/complete': '完成 / 恢复任务',
  'POST /task/create': '新建任务',
  'GET /task/:guid': '任务详情',
  'PATCH /task/:guid': '更新任务',
  'DELETE /task/:guid': '删除任务',
  'GET /task/:guid/subtasks': '子任务列表',
  'POST /task/:guid/subtasks': '新建子任务',
  'GET /approval/tasks': '审批任务列表',
  'POST /approval/decide': '同意 / 拒绝审批',
  'POST /approval/transfer': '转交审批',
  'POST /approval/cancel': '撤销审批',
  'POST /approval/instances': '发起审批实例',
  'GET /approval/definitions': '审批定义（按 code）',
  'GET /approval/comments': '审批评论列表',
  'POST /approval/comments': '发表审批评论',
  'DELETE /approval/comments/:commentId': '删除审批评论',
  'POST /approval/remind': '催办审批',
  'POST /approval/add-sign': '加签 / 减签',
  'POST /approval/rollback': '退回审批',
  'POST /approval/cc': '抄送他人',
  'POST /approval/recall': '撤回（我提交的）',
  'GET /approval/cc-list': '抄送我的',
  'GET /approval/instances/:instanceCode': '审批实例详情',
  'GET /docs/files': '我的空间文件',
  'GET /docs/content': '文档纯文本正文',
  'GET /docs/pins': '置顶文档列表',
  'POST /docs/pins': '置顶 / 取消置顶',
  'GET /docs/:token/blocks': '文档块列表',
  'POST /docs/:token/blocks': '新增文档块',
  'PATCH /docs/:token/blocks/:blockId': '更新文档块',
  'DELETE /docs/:token/blocks/:blockId': '删除文档块',
  'GET /docs/sheets/:token/values': '读取表格区域',
  'POST /docs/sheets/:token/values': '写入表格区域',
  'GET /docs/bitable/:token/tables': '多维表格数据表',
  'GET /docs/bitable/:token/tables/:tableId/records': '多维表格记录',
  'POST /docs/bitable/:token/tables/:tableId/records': '新增记录',
  'PATCH /docs/bitable/:token/tables/:tableId/records/:recordId': '更新记录',
  'DELETE /docs/bitable/:token/tables/:tableId/records/:recordId': '删除记录',
  'GET /docs/bitable/:token/tables/:tableId/views': '多维表格视图',
  'GET /docs/wiki/spaces': '知识空间列表',
  'GET /docs/wiki/spaces/:spaceId/nodes': '知识空间节点',
  'GET /docs/wiki/nodes/:nodeToken': '知识库节点详情',
  'GET /docs/drive/files/:token/permissions': '读取协作者列表',
  'POST /docs/drive/files/:token/permissions': '添加协作者',
  'POST /docs/drive/import-tasks': '创建导入任务',
  'GET /docs/drive/import-tasks/:ticket': '查询导入任务',
  'POST /docs/drive/export-tasks': '创建导出任务',
  'GET /docs/drive/export-tasks/:ticket': '查询导出任务',
  'GET /contacts/members': '组织成员列表',
  'GET /contacts/org': '组织架构',
  'GET /contacts/groups': '用户组列表',
  'GET /contacts/groups/:groupId/users': '用户组成员',
  'GET /contacts/departments': '部门列表',
  'GET /contacts/departments/:departmentId/users': '部门成员',
  'GET /contacts/users/:openId': '用户详情',
  'GET /contacts/roles': '角色列表',
  'POST /contacts/users/batch': '批量查询用户',
  'GET /meeting/rooms': '会议室列表',
  'POST /meeting/reserve': '预约会议',
  'GET /meeting/instances/by-no': '会议号换取会议ID',
  'GET /meeting/instances/:meetingId': '会议详情',
  'GET /meeting/instances/:meetingId/participants': '参会人列表',
  'PATCH /meeting/instances/:meetingId/host': '修改主持人',
  'DELETE /meeting/instances/:meetingId/participants/:participantId': '移除参会人',
  'GET /meeting/instances/:meetingId/recording': '录制文件',
  'GET /meeting/instances/:meetingId/minutes': '会议纪要',
  'POST /meeting/instances/:meetingId/live': '设置直播',
  'POST /meeting/events/subscribe': '订阅会议事件',
  'POST /meeting/events/unsubscribe': '取消订阅会议事件',
  'GET /meeting/events': '可订阅事件清单',
  'GET /search': '全局搜索（全文检索）',
  'POST /proxy/call': '通用飞书接口代理',
  'GET /events/stats': '事件订阅统计',
  'POST /events/webhook': '事件回调（内部）',
  'GET /events/ws': '事件长连接（内部）',
};

/** 参数类型：path 占位符 / query / json body / 二进制 */
function extractParams(handler, routePath) {
  const params = [];
  const seen = new Set();

  const add = (key, where, kind = 'text') => {
    if (!key || seen.has(`${where}:${key}`)) return;
    seen.add(`${where}:${key}`);
    params.push({ key, where, kind });
  };

  // 路径占位符
  for (const m of routePath.matchAll(/:([A-Za-z][A-Za-z0-9_]*)/g)) {
    add(m[1], 'path');
  }

  // query：req.query.X、q(req,'X')、ms(req,'X')
  for (const m of handler.matchAll(/req\.query\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'query');
  for (const m of handler.matchAll(/\b(?:q|ms|num|flag)\(req,\s*['"]([^'"]+)['"]\)/g)) {
    add(m[1], 'query', m[0].startsWith('ms') ? 'number' : 'text');
  }

  // body：req.body?.X、req.body.X、body.X、const body = req.body
  for (const m of handler.matchAll(/req\.body\?\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');
  for (const m of handler.matchAll(/req\.body\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');
  for (const m of handler.matchAll(/\bbody\.([A-Za-z][A-Za-z0-9_]*)/g)) add(m[1], 'body');

  // 解构：const { token = '', pinned: p } = req.body ?? {} —— 字段名是左边那个
  for (const m of handler.matchAll(/const\s*\{([^}]*)\}\s*=\s*req\.body/g)) {
    m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => {
        if (s.startsWith('...')) return;
        const key = s.split(':')[0].replace(/\s*=.*$/, '').trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) add(key, 'body');
      });
  }

  return params;
}

/**
 * 找 service.js 里同名方法的方法体（大括号配对）。
 * 很多 router 直接把 req.body 整个透传给 service，路由层看不出字段名，
 * 只能顺着调用进到 service 里看它真正读了哪些 key。
 */
function serviceMethod(src, name) {
  const patterns = [
    // 对象方法：async send(session, input) {
    `(?:^|\\n)[ \\t]*(?:async[ \\t]+)?#?${name}[ \\t]*\\(([^)]*)\\)[ \\t]*\\{`,
    // 普通函数：function buildUpdateBody(input) {
    `(?:^|\\n)[ \\t]*(?:export[ \\t]+)?(?:async[ \\t]+)?function[ \\t]+${name}[ \\t]*\\(([^)]*)\\)[ \\t]*\\{`,
  ];
  let m = null;
  for (const p of patterns) {
    m = new RegExp(p).exec(src);
    if (m) break;
  }
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { args: m[1], body: src.slice(open + 1, i) };
    }
  }
  return null;
}

/**
 * 从一个方法体里挖出入参对象被读到的字段。
 * 会顺着 this.helper(base) 再进一层（如 createEvent → #buildEventPayload(body)）。
 */
function collectFromMethod(src, name, seedBases, push, depth = 0, visited = new Set()) {
  if (depth > 2 || visited.has(name)) return;
  visited.add(name);

  const hit = serviceMethod(src, name);
  if (!hit) return;

  const bases = new Set(seedBases);

  // 形参名（去掉默认值/解构），第二个及之后通常是入参对象
  if (!bases.size) {
    hit.args
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(1)
      .forEach((s) => {
        // 形参直接解构：async createImportTask(session, { file_token, type }) {
        const inner = s.replace(/\s*=.*$/, '').trim();
        if (inner.startsWith('{') && inner.endsWith('}')) {
          inner.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).forEach((x) => {
            if (x.startsWith('...')) return;
            const key = x.split(':')[0].replace(/\s*=.*$/, '').trim();
            if (/^[A-Za-z_$][\w$]*$/.test(key)) push(key);
          });
          return;
        }
        const ident = inner;
        if (/^[A-Za-z_$][\w$]*$/.test(ident)) bases.add(ident);
      });
  }

  // 别名：const opts = … input … / const { a, b } = input ?? {}
  for (const base of [...bases]) {
    const aliasRe = new RegExp(`const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*[^;\\n]*\\b${base}\\b`, 'g');
    for (const m of hit.body.matchAll(aliasRe)) bases.add(m[1]);
    const destructureRe = new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*${base}\\b`, 'g');
    for (const m of hit.body.matchAll(destructureRe)) {
      m[1].split(',').map((s) => s.trim()).filter(Boolean).forEach((s) => {
        // ...rest 这种聚合变量不是真正的字段
        if (s.startsWith('...')) return;
        const key = s.split(':')[0].replace(/\s*=.*$/, '').trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) push(key);
      });
    }
  }

  for (const base of bases) {
    const useRe = new RegExp(`\\b${base}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    for (const m of hit.body.matchAll(useRe)) {
      const key = m[1];
      // Number(x.key) 之类当数字
      const kind = new RegExp(`Number\\(\\s*${base}\\s*\\.\\s*${key}`).test(hit.body) ? 'number' : 'text';
      push(key, kind);
    }
  }

  // 私有/内部 helper 再转一手：this.#buildEventPayload(body)
  for (const base of bases) {
    const helperRe = new RegExp(`this\\.#?([A-Za-z_$][\\w$]*)\\(\\s*${base}\\s*[,)]`, 'g');
    for (const m of hit.body.matchAll(helperRe)) {
      collectFromMethod(src, m[1], bases, push, depth + 1, visited);
    }
    // 同文件里的普通函数：buildUpdateBody(input)
    const fnRe = new RegExp(`(?:^|[^.\\w$])([A-Za-z_$][\\w$]*)\\(\\s*${base}\\s*[,)]`, 'g');
    for (const m of hit.body.matchAll(fnRe)) {
      if (['String', 'Number', 'Boolean', 'Array', 'Object', 'JSON', 'if', 'for', 'while', 'switch', 'catch'].includes(m[1])) continue;
      collectFromMethod(src, m[1], bases, push, depth + 1, visited);
    }
  }
}

/** 从 service 方法体里挖出入参字段（入口） */
function extractServiceBodyParams(mod, handler) {
  const svcPath = path.join(modulesDir, mod, 'service.js');
  if (!fs.existsSync(svcPath)) return [];
  const src = fs.readFileSync(svcPath, 'utf8');

  // handler 里对 req.session 的调用：xxx.method(req.session, …)
  const methods = [...new Set(
    [...handler.matchAll(/\b[A-Za-z_$][\w$]*\.([A-Za-z_$][\w$]*)\(\s*req\.session/g)].map((m) => m[1]),
  )];

  const found = [];
  const seen = new Set();
  const push = (key, kind = 'text') => {
    if (!key || seen.has(key)) return;
    // 明显是 JS 内建/内部字段的跳过
    if (/^(length|constructor|prototype|then|toJSON)$/.test(key)) return;
    seen.add(key);
    found.push({ key, kind });
  };

  for (const name of methods) {
    collectFromMethod(src, name, new Set(), push);
  }

  return found;
}

/** 同一个字段常出现 snake_case 与 camelCase 两种读法，只保留带下划线的那个 */
function dedupeBodyKeys(params) {
  const norm = (k) => k.replace(/_/g, '').toLowerCase();
  const best = new Map();
  for (const p of params) {
    if (p.where !== 'body') continue;
    const n = norm(p.key);
    const prev = best.get(n);
    if (!prev) {
      best.set(n, p);
      continue;
    }
    const prefersUnderscore = p.key.includes('_') && !prev.key.includes('_');
    const prefersNumber = p.kind === 'number' && prev.kind !== 'number';
    if (prefersUnderscore || prefersNumber) best.set(n, p);
  }
  const kept = new Set([...best.values()]);
  return params.filter((p) => p.where !== 'body' || kept.has(p));
}

/** 取路由上方最近的 JSDoc 注释第一句，作为说明 */
function extractComment(src, routeIndex) {
  const before = src.slice(0, routeIndex);
  const blocks = [...before.matchAll(/\/\*\*([\s\S]*?)\*\//g)];
  if (!blocks.length) return '';
  const last = blocks[blocks.length - 1];
  // 只认紧邻当前路由的注释（中间不能隔另一个 router.）
  const tail = before.slice(last.index + last[0].length);
  if (/router\.(get|post|patch|delete|put)\(/.test(tail)) return '';
  return last[1]
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const capabilities = [];
const dirs = fs.readdirSync(modulesDir)
  .filter((d) => fs.existsSync(path.join(modulesDir, d, 'router.js')))
  .sort();

for (const mod of dirs) {
  const src = fs.readFileSync(path.join(modulesDir, mod, 'router.js'), 'utf8');
  const re = /router\.(get|post|patch|delete|put)\(\s*'([^']+)'/g;
  const matches = [...src.matchAll(re)];

  matches.forEach((m, i) => {
    const method = m[1].toUpperCase();
    const sub = m[2] === '/' ? '' : m[2];
    const fullPath = `/${mod}${sub}`;
    const handlerEnd = i + 1 < matches.length ? matches[i + 1].index : src.indexOf('return {', m.index);
    const handler = src.slice(m.index, handlerEnd > m.index ? handlerEnd : src.length);
    const id = `${method} ${fullPath}`;
    const comment = extractComment(src, m.index);

    // 路由层能看到的参数 + 顺着 service 挖出来的 body 字段
    const params = extractParams(handler, fullPath);
    if (method !== 'GET' && method !== 'DELETE') {
      const have = new Set(params.filter((p) => p.where === 'body').map((p) => p.key));
      for (const extra of extractServiceBodyParams(mod, handler)) {
        if (!have.has(extra.key)) {
          have.add(extra.key);
          params.push({ key: extra.key, where: 'body', kind: extra.kind });
        }
      }
    }

    capabilities.push({
      id,
      module: mod,
      moduleLabel: MODULE_LABELS[mod] ?? mod,
      label: LABELS[id] ?? comment.split(/[。；;]/)[0] ?? id,
      description: comment || LABELS[id] || id,
      method,
      path: fullPath,
      params: PARAM_OVERRIDES[id] ?? dedupeBodyKeys(params),
      // 写操作允许补一段 JSON 原文，覆盖复杂/嵌套参数
      allowJsonBody: method !== 'GET' && method !== 'DELETE',
      internal: mod === 'events' || mod === 'proxy',
    });
  });
}

const out = {
  generatedAt: new Date().toISOString(),
  total: capabilities.length,
  modules: [...new Set(capabilities.map((c) => c.module))].map((m) => ({
    id: m,
    label: MODULE_LABELS[m] ?? m,
    count: capabilities.filter((c) => c.module === m).length,
  })),
  capabilities,
};

fs.writeFileSync(
  path.join(root, 'src/capabilities.json'),
  JSON.stringify(out, null, 2) + '\n',
  'utf8',
);

console.log(`生成 ${out.total} 个能力，模块：${out.modules.map((m) => `${m.label}(${m.count})`).join(' ')}`);
