import { config } from '../config.js';
import { AuthService } from './auth/service.js';
import { createAuthModule } from './auth/router.js';
import { CalendarService } from './calendar/service.js';
import { createCalendarModule } from './calendar/router.js';
import { TaskService } from './task/service.js';
import { createTaskModule } from './task/router.js';
import { ApprovalService } from './approval/service.js';
import { createApprovalModule } from './approval/router.js';
import { DocsService } from './docs/service.js';
import { createDocsModule } from './docs/router.js';
import { ContactsService } from './contacts/service.js';
import { createContactsModule } from './contacts/router.js';
import { ImService } from './im/service.js';
import { createImModule } from './im/router.js';
import { EventsService } from './events/service.js';
import { createEventsModule } from './events/router.js';
import { MeetingService } from './meeting/service.js';
import { createMeetingModule } from './meeting/router.js';
import { SearchService } from './search/service.js';
import { createSearchModule } from './search/router.js';
import { ProxyService } from './proxy/service.js';
import { DoubaoService } from '../doubao/index.js';
import { createDoubaoModule } from '../doubao/router.js';
import { createProxyModule } from './proxy/router.js';

/**
 * 飞书子系统注册表。
 * 每个子系统都是同一个形状：一个 Service（管 token、管缓存、调开放接口）+ 一个 router。
 * 新增子系统只改这里和 modules/<name>/，端侧照抄对应的 feature 模块。
 */
export function createModules() {
  const auth = new AuthService({ cfg: config });

  const calendar = new CalendarService({ auth, cfg: config });
  const task = new TaskService({ auth, cfg: config });
  const approval = new ApprovalService({ auth, cfg: config });
  const docs = new DocsService({ auth, cfg: config });
  const contacts = new ContactsService({ auth, cfg: config });
  const im = new ImService({ auth, cfg: config });
  const events = new EventsService({ auth, cfg: config });
  const meeting = new MeetingService({ auth, cfg: config });
  const search = new SearchService({ auth, cfg: config });
  const proxy = new ProxyService({ auth, cfg: config });
  // 第二块 SDK：豆包（和上面的飞书子系统并列，共用同一份登录态）
  const doubao = new DoubaoService({ auth, cfg: config });

  const eventsModule = createEventsModule(events, auth);

  return {
    auth,
    doubao,
    /** 事件模块需要挂 HTTP upgrade（端侧 WS）与飞书长连接，单独暴露给 index.js */
    events,
    eventsModule,
    /** 进程退出时统一 close：SQLite 要回收句柄，JSON 要把缓冲刷盘 */
    stores: [auth.store, docs.pins, im.read, im.scheduled],
    modules: [
      createAuthModule(auth),
      createImModule(im, auth),
      createCalendarModule(calendar, auth),
      createTaskModule(task, auth),
      createApprovalModule(approval, auth),
      createDocsModule(docs, auth),
      createContactsModule(contacts, auth),
      createMeetingModule(meeting, auth),
      createSearchModule(search, auth),
      createDoubaoModule(doubao, auth),
      createProxyModule(proxy, auth),
      eventsModule,
    ],
  };
}
