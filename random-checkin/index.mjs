// magpie 随机签到插件入口
//
// 契约：default export 的 server() 是 page 插件的常驻服务。
// host 只给有限的加载预算，且重载时旧实例可能还占着端口——
// 所以「立即返回、后台启动」，端口重试交给 startServer。
import { startServer } from "./lib/server.mjs"

const INSTANCE_KEY = Symbol.for("magpie-random-checkin.instance")

function portOf(options) {
  const port = Number(options?.port ?? 3495)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3495
}

export default {
  id: "magpie-random-checkin",
  server: async (input = {}, options = {}) => {
    const previous = globalThis[INSTANCE_KEY]
    if (previous?.close) {
      try {
        await previous.close()
      } catch {
        /* 旧实例关闭失败不阻塞新实例 */
      }
    }

    const record = { close: null, cancelled: false }
    globalThis[INSTANCE_KEY] = record

    record.starting = startServer({ port: portOf(options) })
      .then((svc) => {
        record.close = svc.close
        if (globalThis[INSTANCE_KEY] === record) globalThis[INSTANCE_KEY] = svc
        console.error(`[random-checkin] listening on http://127.0.0.1:${svc.port}`)
        return svc
      })
      .catch((e) => {
        console.error("[random-checkin] start failed:", e?.message ?? e)
        return null
      })

    return {}
  },
}
