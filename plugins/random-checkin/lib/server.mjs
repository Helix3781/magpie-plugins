// 常驻 HTTP 服务：页面 + 配置/状态 API + 启动调度器。
//
// 端口被旧宿主占用是 magpie 升级/重载时的常态：退避重试到 5 分钟，
// 不放弃、不换端口（页面启动器按 manifest 的端口导航）。
import { createServer } from "node:http"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { loadConfig, saveConfig } from "./store.mjs"
import {
  start as startScheduler,
  stop as stopScheduler,
  getSnapshot,
  refreshNow,
  runNow,
  reloadConfig,
  addExtra,
  removeExtra,
  setHidden,
  clearRecords,
} from "./scheduler.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, "..")
const APP = path.join(ROOT, "page", "app.html")

const log = (...a) => console.error("[random-checkin]", ...a)

function json(res, code, value) {
  const body = JSON.stringify(value)
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
  })
  res.end(body)
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on("data", (c) => {
      size += c.length
      if (size > limit) {
        reject(new Error("body too large"))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

/** 一直重试绑定同一个端口，直到成功或超时（默认 5 分钟） */
function listen(server, port, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tryBind = () => {
      const onError = (err) => {
        server.removeListener("listening", onListening)
        if (err?.code === "EADDRINUSE" && Date.now() < deadline) {
          setTimeout(tryBind, 1000)
          return
        }
        reject(err)
      }
      const onListening = () => {
        server.removeListener("error", onError)
        resolve(port)
      }
      server.once("error", onError)
      server.once("listening", onListening)
      try {
        server.listen(port, "127.0.0.1")
      } catch (e) {
        onError(e)
      }
    }
    tryBind()
  })
}

export async function startServer({ port = 3495 } = {}) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`)
    const p = url.pathname

    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": "content-type",
        })
        res.end()
        return
      }

      if (p === "/healthz") return json(res, 200, { ok: true, port, pid: process.pid })

      if (p === "/" || p === "/index.html" || p === "/app.html") {
        const html = existsSync(APP) ? readFileSync(APP) : "<h1>random-checkin: page/app.html 缺失</h1>"
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        res.end(html)
        return
      }

      if (p === "/api/snapshot") {
        await refreshNow(false)
        return json(res, 200, getSnapshot())
      }

      if (p === "/api/config" && req.method === "GET") return json(res, 200, loadConfig())

      if (p === "/api/config" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        const cfg = saveConfig(body?.config ?? body)
        reloadConfig()
        await refreshNow(true).catch(() => {})
        log("config saved")
        return json(res, 200, { ok: true, config: cfg, snapshot: getSnapshot() })
      }

      // 切换执行方式（delegate / monitor / local）：只动这几个字段，不碰区间配置
      if (p === "/api/mode" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        const cfg = loadConfig()
        if (["delegate", "monitor", "local"].includes(body?.mode)) cfg.mode = body.mode
        if (typeof body?.fallback === "boolean") cfg.fallback = body.fallback
        const grace = Number(body?.fallbackAfterMin)
        if (Number.isFinite(grace) && grace >= 1 && grace <= 240) cfg.fallbackAfterMin = Math.round(grace)
        const saved = saveConfig(cfg)
        reloadConfig()
        await refreshNow(true).catch(() => {})
        log(`mode=${saved.mode} fallback=${saved.fallback} after=${saved.fallbackAfterMin}`)
        return json(res, 200, { ok: true, config: saved, snapshot: getSnapshot() })
      }

      if (p === "/api/refresh" && (req.method === "POST" || req.method === "GET")) {
        await refreshNow(true)
        return json(res, 200, getSnapshot())
      }

      if (p === "/api/run" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        if (!body?.key) return json(res, 400, { ok: false, error: "缺少 key" })
        const result = await runNow(String(body.key))
        return json(res, 200, result)
      }

      // 临时增加签到（活动期间临时开启）
      if (p === "/api/extra" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        if (!body?.key) return json(res, 400, { ok: false, error: "缺少 key" })
        // action=remove 或 _method=DELETE 都表示取消
        if (body.action === "remove" || body._method === "DELETE") {
          const removed = removeExtra(String(body.key))
          return json(res, 200, { ok: true, removed, snapshot: getSnapshot() })
        }
        const extra = addExtra(String(body.key), {
          start: body.start,
          end: body.end,
          until: body.until,
          note: body.note,
        })
        return json(res, 200, { ok: true, extra, snapshot: getSnapshot() })
      }

      if (p === "/api/extra" && req.method === "DELETE") {
        const body = JSON.parse(await readBody(req))
        if (!body?.key) return json(res, 400, { ok: false, error: "缺少 key" })
        const removed = removeExtra(String(body.key))
        return json(res, 200, { ok: true, removed, snapshot: getSnapshot() })
      }

      // 清理签到记录
      if (p === "/api/records" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        const n = clearRecords({ key: body.key, day: body.day })
        return json(res, 200, { ok: true, cleared: n, snapshot: getSnapshot() })
      }

      // 隐藏 / 显示账号行
      if (p === "/api/hide" && req.method === "POST") {
        const body = JSON.parse(await readBody(req))
        if (!body?.key) return json(res, 400, { ok: false, error: "缺少 key" })
        const hidden = setHidden(String(body.key), body.hidden !== false)
        return json(res, 200, { ok: true, hidden, snapshot: getSnapshot() })
      }

      return json(res, 404, { ok: false, error: `not found: ${p}` })
    } catch (e) {
      log("request failed:", p, e?.message ?? e)
      return json(res, 500, { ok: false, error: String(e?.message ?? e) })
    }
  })

  server.keepAliveTimeout = 5000
  const actual = await listen(server, port)
  startScheduler()
  log(`listening on http://127.0.0.1:${actual}`)

  return {
    port: actual,
    close: async () => {
      stopScheduler()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
