const LEVELS = { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 };
const threshold = LEVELS[process.env.LOG_LEVEL ?? 'info'] ?? LEVELS.info;

function emit(level, scope, msg, extra) {
  if (LEVELS[level] > threshold) return;
  const ts = new Date().toISOString().slice(11, 23);
  const line = `${ts} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
  const out = level === 'fatal' || level === 'error' ? console.error : console.log;
  if (extra !== undefined) out(line, extra);
  else out(line);
}

/** 每个模块拿自己的 scope，日志里能直接看出是哪个飞书子系统在干活 */
export function createLogger(scope) {
  return {
    fatal: (m, e) => emit('fatal', scope, m, e),
    error: (m, e) => emit('error', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    debug: (m, e) => emit('debug', scope, m, e),
    trace: (m, e) => emit('trace', scope, m, e),
  };
}
