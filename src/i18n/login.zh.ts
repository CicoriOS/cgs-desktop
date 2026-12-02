// Strings of the signed-out page (src/desktop/gate.tsx). Same pattern as host.zh.ts: the English file is typed against
// this one.
export const loginZh = {
  "login.title": "登录 CGS",
  "login.lead": "登录后即可使用 Cicori Good Service 提供的全部模型。",
  "login.signIn": "使用浏览器登录",

  "login.progress.title": "正在创建登录会话",
  "login.step.creating": "创建会话",

  "login.waiting.title": "请在浏览器中完成授权",
  "login.waiting.body": "已打开登录页面。请在浏览器中使用 CGS 账户登录并确认授权此设备。",
  "login.waiting.code": "设备确认码",
  "login.waiting.link": "验证链接",
  "login.waiting.open": "打开浏览器",
  "login.waiting.status": "等待授权中…",
  "login.waiting.remaining": "剩余 {time}",

  "login.done.title": "登录成功",
  "login.done.account": "已登录为 {name}",
  "login.done.body": "正在进入 CGS Desktop…",

  "login.error.title": "登录未完成",
  "login.retry": "重试",
  "login.back": "返回",

  "login.err.network": "无法连接到服务器，请检查网络后重试。",
  "login.err.timeout": "连接服务器超时，请稍后重试。",
  "login.err.rate_limited": "请求过于频繁，请稍后再试。",
  "login.err.server": "服务器暂时不可用，请稍后重试。",
  "login.err.bad_response": "服务器返回了无法识别的响应。",
  "login.err.rejected": "服务器拒绝了这次请求。",
  "login.err.denied": "登录请求已被拒绝。",
  "login.err.expired": "登录链接已过期，请重新登录。",
  "login.err.cancelled": "已取消。",
  "login.err.models": "无法获取可用模型列表，请检查网络后重试。",
  "login.err.device_limit": "已达到账户的设备数量上限，请在网页端移除旧设备后重试。",
  "login.err.inactive_account": "当前账号未激活或已被停用。",
  "login.err.internal": "登录时出错，请重试。",
  "login.err.invalid_request": "请求无效，请重试。",
  "login.err.configure_failed": "已登录，但本地服务未能启动。请重启 CGS Desktop。",
  "login.err.link_down": "与本地服务的连接已断开，请稍后重试。",
  "login.err.link_not_ready": "本地服务尚未就绪，请稍后重试。",
  "login.err.call_failed": "本地服务调用失败。",
  "login.err.unknown_method": "本地服务版本不匹配，请更新 CGS CLI。",
  "login.err.unknown": "登录失败（{code}）。",
} as const;
