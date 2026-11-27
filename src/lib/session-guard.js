/**
 * Bearer 鉴权中间件。
 *
 * 放在 lib 而不是 auth 模块里，是因为它属于「认证基础设施」而不是「登录业务」：
 * 每个业务模块（calendar / task / approval …）都要用，不该反向依赖 auth 的路由层。
 */
export function requireSession(auth) {
  return (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const session = auth.getSessionByToken(token);
    if (!session) {
      return res.status(401).json({ error: 'unauthorized', message: '登录态无效或已过期' });
    }
    req.session = session;
    next();
  };
}
