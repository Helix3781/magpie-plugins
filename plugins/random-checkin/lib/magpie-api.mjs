// magpie 管理 API 客户端：http://127.0.0.1:3430
//
// 鉴权：Settings › Network and sharing › Browser access 的 k= 参数
// （存在 ~/.config/magpie/web-page.json 的 key 字段）。
// 流程：GET /api/usage/checkins/off?k=<key> 拿 Set-Cookie → 之后带 cookie 请求。
// 签到：POST /api/usage/plugin-checkin  {provider, account?}
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// 测试用：MAGPIE_BASE 指向假的 magpie（默认本机 3430）
const BASE = process.env.MAGPIE_BASE || "http://127.0.0.1:3430"
const WEB_PAGE = path.join(os.homedir(), ".config", "magpie", "web-page.json")

export function webKey() {
  try {
    const d = JSON.parse(readFileSync(WEB_PAGE, "utf8"))
    return typeof d?.key === "string" ? d.key.trim() : ""
  } catch {
    return ""
  }
}

let cookie = ""

export function hasCookie() {
  return !!cookie
}

export async function login() {
  const k = webKey()
  if (!k) throw new Error("web-page.json 里没有 Browser access key")
  const res = await fetch(`${BASE}/api/usage/checkins/off?k=${encodeURIComponent(k)}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  })
  const raw = res.headers.getSetCookie?.() ?? []
  const single = res.headers.get("set-cookie")
  const all = raw.length ? raw : single ? [single] : []
  if (all.length) cookie = all.map((c) => c.split(";")[0]).join("; ")
  if (!cookie) {
    const probe = await fetch(`${BASE}/api/usage/checkins/off`, { signal: AbortSignal.timeout(10_000) })
    const text = await probe.text()
    if (probe.ok && /^\[/.test(text.trim())) return cookie
    throw new Error(`login failed: HTTP ${res.status}`)
  }
  return cookie
}

async function getJson(pathname, timeout = 15_000) {
  if (!cookie) await login()
  const url = `${BASE}${pathname}`
  let res = await fetch(url, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(timeout) })
  if (res.status === 401 || res.status === 403) {
    cookie = ""
    await login()
    res = await fetch(url, { headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(timeout) })
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status} ${text.slice(0, 160)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${pathname} 返回的不是 JSON：${text.slice(0, 160)}`)
  }
}

/** 待签到/签到状态列表（GET /api/usage/checkins/off） */
export function listCheckinProviders() {
  return getJson("/api/usage/checkins/off")
}

/** 近 30 天用量（取其中的 accounts 作为用户名提示） */
export async function listUsageAccounts() {
  try {
    const d = await getJson("/api/usage", 20_000)
    return Array.isArray(d?.accounts) ? d.accounts : []
  } catch {
    return []
  }
}

/**
 * 触发「单个账号」签到 —— Magpie 设置页「立即签到」走的就是这条路由。
 * body: { by: "plugin:<provider>", key: "<provider>|<plugin-auth 原始键>" }
 * key 的第二段必须是 plugin-auth.json 的原始键（含 #slot），例如 "raccoon|raccoon#3zx3w8"。
 * 该路由按 key 精确命中（checkiner.only = key），因此不受 settings.checkinOff 影响，
 * 也不会改动 Magpie 的任何签到开关。
 */
export async function triggerCheckinAccount({ provider, authKey }) {
  if (!provider || !authKey) throw new Error("triggerCheckinAccount 需要 provider 与 authKey")
  if (!cookie) await login()
  const url = `${BASE}/api/usage/checkin-account`
  const body = { by: `plugin:${provider}`, key: `${provider}|${authKey}` }

  const doPost = () =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    })

  let res = await doPost()
  if (res.status === 401 || res.status === 403) {
    cookie = ""
    await login()
    res = await doPost()
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

/** 通用 POST（带一次 401/403 重登） */
async function postJson(pathname, body, timeout = 30_000) {
  if (!cookie) await login()
  const url = `${BASE}${pathname}`
  const doPost = () =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeout),
    })
  let res = await doPost()
  if (res.status === 401 || res.status === 403) {
    cookie = ""
    await login()
    res = await doPost()
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`${pathname}: HTTP ${res.status} ${text.slice(0, 200)}`)
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return text
  }
}

/**
 * 把「该账号的每日签到时刻」写进 Magpie 原生自动签到（settings.checkinAtOf）。
 *
 * 这是融合的关键：原生到点会用**账号原有的签到实现**去签（内置渠道走 provider 实现，
 * 插件渠道走 plugin.Checkin），插件只负责决定几点签。`at: ""` 表示删除这条设置。
 * body 字段是 `by`（不是 key/name，传 key 会被忽略并写到 workbuddy 上）。
 */
export async function setCheckinAt(by, at) {
  if (!by) throw new Error("setCheckinAt 需要 by（provider|authKey）")
  return postJson("/api/settings/checkin-at", { by, at: at || "" })
}

/** 读 Magpie 的 settings（用来确认某条 checkinAtOf 是否还在） */
export function getSettings() {
  return getJson("/api/settings", 10_000)
}

/** 触发签到：provider 必填，account 可选（多账号渠道的 slot） */
export async function triggerCheckin({ provider, account }) {
  if (!cookie) await login()
  const url = `${BASE}/api/usage/plugin-checkin`
  const body = { provider }
  if (account && account !== provider) body.account = account

  const doPost = () =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    })

  let res = await doPost()
  if (res.status === 401 || res.status === 403) {
    cookie = ""
    await login()
    res = await doPost()
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : []
}

// 拿到签到积分 = 真的签到了
export const SUCCESS_OUTCOMES = ["claimed", "done"]
// 服务端明确说「今天没有可领的」——不算失败，只是没东西可领
export const NO_REWARD_OUTCOMES = ["ineligible", "inactive", "already", "skipped", "expired"]

/** 汇总签到响应，给计划里存一句人话 */
export function summarizeCheckin(result) {
  const rows = Array.isArray(result) ? result : result ? [result] : []
  // 空结果：接口没返回任何账号。最常见的原因是账号被排除在 Magpie 每日签到之外
  // （settings.checkinOff），而不是「渠道没有签到插件」——后者会误导排查方向。
  if (!rows.length)
    return {
      outcome: "empty",
      msg: "接口没有返回任何账号：多为这个登录键在 Magpie 里对不上（重复登录项、缺 #槽位），或该账号被排除在每日签到之外",
      success: false,
      noReward: false,
      unsupported: false,
    }
  const ok = rows.filter((r) => SUCCESS_OUTCOMES.includes(String(r.outcome || "")))
  const noReward = rows.filter((r) => NO_REWARD_OUTCOMES.includes(String(r.outcome || "")))
  const bad = rows.filter(
    (r) => !SUCCESS_OUTCOMES.includes(String(r.outcome || "")) && !NO_REWARD_OUTCOMES.includes(String(r.outcome || "")),
  )
  const msg = rows
    .map((r) => `${r.user ? r.user + "：" : ""}${r.msg || r.outcome || "未知"}`)
    .join(" · ")
  const outcome = ok.length
    ? String(ok[0].outcome)
    : noReward.length
      ? String(noReward[0].outcome)
      : bad.length
        ? String(bad[0]?.outcome || "failed")
        : String(rows[0]?.outcome || "")
  return {
    outcome,
    msg,
    credit: rows.reduce((n, r) => n + (Number(r.credit) || 0), 0),
    success: ok.length > 0,
    noReward: !ok.length && noReward.length > 0,
    unsupported: false,
  }
}
