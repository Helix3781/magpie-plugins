// 调度器：每天为每个「渠道|账号」在生效的时间区间内随机选一个时刻签到。
//
// 区间继承：账号 > 渠道 > 全局默认。账号不在区间内不签，过了区间记 missed。
// 服务常驻，每 20 秒 tick；状态持久化到 state.json，重启不重复签到、跨天自动重排。
import { beijingDay, beijingMinute, hhmmToMin, loadConfig, loadState, saveConfig, saveState, minToHhmm, recordCheckin } from "./store.mjs"
import { readAccounts } from "./accounts.mjs"
import { listCheckinProviders, listUsageAccounts, setCheckinAt, triggerCheckin, triggerCheckinAccount, summarizeCheckin } from "./magpie-api.mjs"

const TICK_MS = 20_000
/** 服务端说「要人去做点什么」的结果：不是失败，是待人工 */
const MANUAL_OUTCOMES = ["captcha", "action_required", "action"]

const ACCOUNTS_TTL = 30_000

/** 当前执行方式：delegate（委托原生）/ monitor（只观察）/ local（插件自己签） */
function mode() {
  return ["delegate", "monitor", "local"].includes(config.mode) ? config.mode : "delegate"
}

const log = (...a) => console.error("[random-checkin]", ...a)

let config = loadConfig()
let state = loadState()
let cache = { at: 0, accounts: [], names: {}, checkins: [], usageAccounts: [] }
let timer = null
let ticking = false

export function getConfig() {
  return config
}

export function reloadConfig() {
  config = loadConfig()
  replan()
  // 切出 delegate 时立刻把自己写过的时刻删掉，不等下一个 tick
  if (mode() !== "delegate") {
    cleanupDelegated(new Set()).catch((e) => log("cleanupDelegated failed:", e?.message ?? e))
  }
}

function effective(account) {
  const channel = config.channels?.[account.provider] || {}
  const own = config.accounts?.[account.key] || {}
  const extra = config.extra?.[account.key] || null
  const start = extra?.start || own.start || channel.start || config.defaults.start
  const end = extra?.end || own.end || channel.end || config.defaults.end
  // 临时增加的签到用自己的开关；其余沿用「全局 > 账号 > 渠道」
  const enabled =
    config.enabled !== false &&
    (extra ? extra.enabled !== false : own.enabled !== false && channel.enabled !== false)
  const sMin = hhmmToMin(start)
  const eMin = hhmmToMin(end)
  const valid = sMin != null && eMin != null && eMin > sMin
  return {
    start,
    end,
    enabled,
    valid,
    extra: !!extra,
    source: extra ? "extra" : own.start || own.end ? "account" : channel.start || channel.end ? "channel" : "default",
  }
}

/** 临时签到是否已过期（until 早于今天就不再排程） */
function extraExpired(account, day) {
  const extra = config.extra?.[account.key]
  if (!extra) return false
  const until = extra.until || ""
  if (!until) return false
  return until < day
}

/** 该账号是否参与排程：magpie 支持签到，或被临时启用（且未过期） */
function schedulable(account, day = beijingDay()) {
  if (account.supported) return true
  const extra = config.extra?.[account.key]
  if (!extra || extra.enabled === false) return false
  return !extraExpired(account, day)
}

function randomMinute(start, end) {
  const s = hhmmToMin(start)
  const e = hhmmToMin(end)
  if (s == null || e == null || e <= s) return s ?? 9 * 60
  return s + Math.floor(Math.random() * (e - s))
}

function planOf(account, day) {
  const win = effective(account)
  if (!win.valid) return { status: "invalid", at: "", window: [win.start, win.end], msg: "区间无效（结束需晚于开始）" }
  const existing = state.plans[account.key]
  if (existing && existing.day === day && Array.isArray(existing.window) && existing.window[0] === win.start && existing.window[1] === win.end) {
    return existing
  }
  const plan = {
    day,
    at: minToHhmm(randomMinute(win.start, win.end)),
    window: [win.start, win.end],
    status: "pending",
    outcome: "",
    msg: "",
    ranAt: "",
  }
  state.plans[account.key] = plan
  return plan
}

function replan() {
  const day = beijingDay()
  if (state.day !== day) {
    state.day = day
    state.plans = {}
  }
  for (const account of cache.accounts) {
    // 被停用的账号不排程，残留的计划也一并清掉
    if (!schedulable(account, day) || !effective(account).enabled) continue
    const win = effective(account)
    if (!win.valid) {
      state.plans[account.key] = { day, at: "", window: [win.start, win.end], status: "invalid", msg: "区间无效（结束需晚于开始）", outcome: "", ranAt: "" }
      continue
    }
    const plan = state.plans[account.key]
    const sameWindow =
      plan && plan.day === day && Array.isArray(plan.window) && plan.window[0] === win.start && plan.window[1] === win.end
    if (sameWindow && plan.status !== "invalid") continue
    // 区间变了才重排；已完成/已错过的同区间计划保持原状
    state.plans[account.key] = {
      day,
      at: minToHhmm(randomMinute(win.start, win.end)),
      window: [win.start, win.end],
      status: "pending",
      outcome: "",
      msg: "",
      ranAt: "",
    }
  }
  for (const key of Object.keys(state.plans)) {
    const acct = cache.accounts.find((a) => a.key === key)
    if (!acct || !schedulable(acct, day) || !effective(acct).enabled) delete state.plans[key]
  }
  saveState(state)
}

/**
 * 把「计划时刻」写进 Magpie 原生自动签到（settings.checkinAtOf）。
 * 原生到点用自己的签到实现去签；插件不再自己发起。
 * 同样的 (day, at) 只写一次，避免每 20 秒刷一遍设置。
 */
async function pushDelegated(account, plan, day) {
  const by = account.checkinKey || account.key // checkinAtOf 的键必须是「provider|authKey」（含 # 槽位）
  state.delegated = state.delegated || {}
  const prev = state.delegated[account.key]
  if (prev && prev.day === day && prev.at === plan.at && prev.by === by) return false
  try {
    await setCheckinAt(by, plan.at)
  } catch (e) {
    log("写入原生签到时刻失败:", account.key, e?.message ?? e)
    return false
  }
  state.delegated[account.key] = { day, at: plan.at, by }
  saveState(state)
  log(`delegate ${account.key} → 原生 ${plan.at}`)
  return true
}

/**
 * 不再由插件掌管的账号（换模式 / 停用 / 计划消失）→ 把自己写过的时刻删掉，交还原生默认。
 * 失败时保留记录，10 分钟后再试，避免每 tick 刷日志。
 */
async function cleanupDelegated(live) {
  const all = state.delegated || {}
  let changed = false
  for (const [key, rec] of Object.entries(all)) {
    if (mode() === "delegate" && live.has(key)) continue
    if (rec.lastTry && Date.now() - rec.lastTry < 10 * 60_000) continue
    try {
      await setCheckinAt(rec.by || key, "")
      delete all[key]
      changed = true
      log(`交还原生时刻 ${key}`)
    } catch (e) {
      rec.lastTry = Date.now()
      changed = true
      log("删除原生签到时刻失败:", key, e?.message ?? e)
    }
  }
  if (changed) saveState(state)
  return changed
}

export async function ensureAccounts(force = false) {
  if (!force && Date.now() - cache.at < ACCOUNTS_TTL && cache.accounts.length) return cache
  let checkins = cache.checkins
  let usageAccounts = cache.usageAccounts
  try {
    checkins = await listCheckinProviders()
  } catch (e) {
    log("checkins API unavailable:", e?.message ?? e)
  }
  try {
    usageAccounts = await listUsageAccounts()
  } catch {
    /* 只是名字提示，失败不影响列表 */
  }
  const { accounts, names } = readAccounts({ checkins, usageAccounts })
  cache = { at: Date.now(), accounts, names, checkins, usageAccounts }
  return cache
}

async function runAccount(account, reason = "scheduled") {
  const day = beijingDay()
  const plan = state.plans[account.key] || planOf(account, day)
  plan.status = "running"
  plan.reason = reason
  saveState(state)
  try {
    // 优先走「按账号精确签到」：能命中 checkinOff 之外的账号，也是 Magpie 设置页「立即签到」的路径。
    // 旧版 Magpie 没有这条路由（404/400），回退到渠道级 plugin-checkin。
    let result
    try {
      result = await triggerCheckinAccount({ provider: account.provider, authKey: account.authKey })
    } catch (e) {
      log(`checkin-account 不可用（${account.checkinKey}）：`, e?.message ?? e)
      result = await triggerCheckin({ provider: account.provider, account: account.account })
    }
    const summary = summarizeCheckin(result)
    // 拿到积分才算「已签到」；服务端说没有可领的，记为「无可领取」；
    // 需要人去网页点一下的（captcha / action_required），记为「待人工」而不是「失败」。
    const needsManual = MANUAL_OUTCOMES.includes(String(summary.outcome || ""))
    plan.status = summary.success
      ? "done"
      : summary.noReward
        ? "noReward"
        : summary.unsupported
          ? "unsupported"
          : needsManual
            ? "manual"
            : "failed"
    plan.outcome = summary.outcome
    plan.msg = summary.msg
    plan.credit = summary.credit || 0
    plan.ranAt = new Date().toISOString()
    recordCheckin(state, account.key, {
      day,
      at: plan.ranAt,
      outcome: summary.outcome,
      msg: summary.msg,
      credit: summary.credit || 0,
      reason,
      success: summary.success,
    })
    state.history.push({ at: plan.ranAt, key: account.key, provider: account.provider, account: account.account, reason, outcome: summary.outcome, msg: summary.msg })
    log(`checked in ${account.key} (${reason}) → ${summary.outcome || "?"} ${summary.msg}`)
    return { ok: true, ...summary }
  } catch (e) {
    plan.status = "failed"
    plan.msg = String(e?.message ?? e)
    plan.ranAt = new Date().toISOString()
    state.history.push({ at: plan.ranAt, key: account.key, provider: account.provider, account: account.account, reason, outcome: "failed", msg: plan.msg })
    log(`check-in failed ${account.key}:`, plan.msg)
    return { ok: false, msg: plan.msg }
  } finally {
    saveState(state)
    try {
      await ensureAccounts(true)
    } catch {
      /* ignore */
    }
  }
}

async function tick() {
  if (ticking) return
  ticking = true
  try {
    await ensureAccounts()
    const day = beijingDay()
    const now = beijingMinute()
    let dirty = false

    if (state.day !== day) {
      state.day = day
      state.plans = {}
      dirty = true
    }

    const live = new Set(
      cache.accounts.filter((a) => schedulable(a, day) && effective(a).enabled).map((a) => a.key),
    )
    for (const key of Object.keys(state.plans)) {
      if (!live.has(key)) {
        delete state.plans[key]
        dirty = true
      }
    }
    if (await cleanupDelegated(live)) dirty = true

    for (const account of cache.accounts) {
      if (!schedulable(account, day)) continue
      const win = effective(account)
      if (!win.enabled) continue
      if (!win.valid) {
        if (!state.plans[account.key] || state.plans[account.key].status !== "invalid") {
          state.plans[account.key] = { day, at: "", window: [win.start, win.end], status: "invalid", msg: "区间无效", outcome: "", ranAt: "" }
          dirty = true
        }
        continue
      }
      const before = state.plans[account.key]
      const plan = planOf(account, day)
      if (state.plans[account.key] !== before) dirty = true
      if (plan.status === "pending" && account.today && ["claimed", "done"].includes(String(account.today.outcome))) {
        plan.status = "done"
        plan.outcome = String(account.today.outcome)
        plan.msg = `magpie 今日已签到${account.today.msg ? "：" + account.today.msg : ""}`
        plan.ranAt = account.today.at || ""
        recordCheckin(state, account.key, {
          day,
          at: plan.ranAt || new Date().toISOString(),
          outcome: plan.outcome,
          msg: account.today.msg || "",
          credit: account.today.credit || 0,
          reason: "magpie",
        })
        dirty = true
        continue
      }
      // 已拿到奖励 / 服务端明确没有可领的 → 不用再试
      if (plan.status !== "pending") continue
      const at = hhmmToMin(plan.at)
      const end = hhmmToMin(win.end)
      if (now > end) {
        plan.status = "missed"
        plan.msg = `错过区间（计划 ${plan.at}，区间 ${win.start}–${win.end}）`
        continue
      }
      if (mode() === "delegate") {
        // 融合：插件只把时刻交给原生，签到由原生用账号原有实现完成
        await pushDelegated(account, plan, day)
        if (config.fallback !== false && at != null) {
          const grace = Number(config.fallbackAfterMin ?? 20)
          if (now >= at + grace && plan.fallbackTried !== day) {
            plan.fallbackTried = day
            plan.msg = `原生未在 ${plan.at} + ${grace} 分内签成，插件补签`
            dirty = true
            log(`fallback ${account.key}（计划 ${plan.at}，已过 ${now - at} 分）`)
            await runAccount(account, "fallback")
          }
        }
        continue
      }
      if (mode() === "monitor") continue
      if (now >= at) {
        log(`running ${account.key} at ${minToHhmm(now)} (plan ${plan.at})`)
        await runAccount(account, "scheduled")
      }
    }
    if (dirty) saveState(state)
  } catch (e) {
    log("tick failed:", e?.message ?? e)
  } finally {
    ticking = false
  }
}

export function getSnapshot() {
  const day = beijingDay()
  const now = beijingMinute()
  const records = state.records || {}
  const todayRecords = records[day] || {}
  const days = Object.keys(records).sort()
  const accounts = cache.accounts.map((a) => {
    const win = effective(a)
    const plan = state.plans[a.key] || null
    // 今日签到记录（插件自己跑的）
    const rec = todayRecords[a.key] || null
    // 今天真的拿到奖励了吗
    const recSuccess = rec ? rec.success !== false : null
    // 最近一次签到（含往期），带时间
    let last = null
    for (const d of days) {
      const r = records[d]?.[a.key]
      if (r) last = { ...r, day: d }
    }
    return {
      key: a.key,
      provider: a.provider,
      providerName: a.providerName,
      account: a.account,
      user: a.user,
      supported: a.supported,
      magpieEnabled: a.magpieEnabled,
      own: config.accounts?.[a.key] || null,
      channel: config.channels?.[a.provider] || null,
      extra: config.extra?.[a.key] || null,
      hidden: Array.isArray(config.hidden) && config.hidden.includes(a.key),
      effective: win,
      schedulable: schedulable(a, day),
      plan: plan ? { at: plan.at, status: plan.status, outcome: plan.outcome || "", msg: plan.msg || "", ranAt: plan.ranAt || "" } : null,
      delegated: state.delegated?.[a.key] || null,
      today: a.today || null,
      record: rec,
      recordSuccess: recSuccess,
      lastRecord: last,
    }
  })

  const byProvider = new Map()
  for (const a of accounts) {
    if (!byProvider.has(a.provider)) {
      byProvider.set(a.provider, {
        provider: a.provider,
        name: a.providerName,
        supported: a.supported,
        accounts: [],
        own: config.channels?.[a.provider] || null,
        effective: null,
      })
    }
    byProvider.get(a.provider).accounts.push(a)
  }
  const channels = [...byProvider.values()].map((c) => {
    const first = c.accounts[0]
    return { ...c, count: c.accounts.length, effective: first ? first.effective : null }
  })

  return {
    ok: true,
    mode: mode(),
    now: minToHhmm(now),
    nowMin: now,
    day,
    config,
    accounts,
    channels,
    summary: {
      signedIn: accounts.length,
      supported: accounts.filter((a) => a.supported).length,
      enabled: accounts.filter((a) => a.schedulable && a.effective.enabled && a.effective.valid).length,
      // 今日已签：以「今天真的签过」为准，跨零点自动归零
      done: accounts.filter(
        (a) =>
          (todayRecords[a.key] && todayRecords[a.key].success !== false) ||
          (a.today && ["claimed", "done"].includes(String(a.today.outcome))),
      ).length,
      extra: accounts.filter((a) => a.extra).length,
    },
    recent: state.history.slice(-20).reverse(),
    // 按天归档的签到记录（最近 7 天，倒序）
    records: (() => {
      const days = Object.keys(records).sort().reverse().slice(0, 7)
      const out = []
      for (const d of days) {
        for (const [key, r] of Object.entries(records[d] || {})) {
          const acct = accounts.find((a) => a.key === key)
          out.push({
            day: d,
            key,
            provider: acct?.provider || key.split("|")[0],
            providerName: acct?.providerName || key.split("|")[0],
            user: acct?.user || "",
            at: r.at || "",
            outcome: r.outcome || "",
            msg: r.msg || "",
            credit: r.credit || 0,
            reason: r.reason || "",
            success: r.success !== false,
          })
        }
      }
      return out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    })(),
    fetchedAt: new Date(cache.at).toISOString(),
  }
}

export async function refreshNow(force = true) {
  await ensureAccounts(force)
  replan()
  reconcileSignedPlans(cache.accounts)
  return getSnapshot()
}

/** 手动立即签到某个账号（不受区间限制） */
export async function runNow(key) {
  await ensureAccounts()
  const account = cache.accounts.find((a) => a.key === key)
  if (!account) throw new Error(`找不到账号 ${key}`)
  if (!schedulable(account)) throw new Error(`${account.providerName} 不支持签到`)
  const day = beijingDay()
  const plan = planOf(account, day)
  plan.day = day
  const res = await runAccount(account, "manual")
  return { ...res, snapshot: getSnapshot() }
}

/**
 * 临时增加一个签到：把账号纳入排程，并给它一个区间。
 * 可选 until（YYYY-MM-DD）：到期后自动失效。
 */
export function addExtra(key, { start, end, until, note } = {}) {
  const account = cache.accounts.find((a) => a.key === key)
  if (!account) throw new Error(`找不到账号 ${key}`)
  const today = beijingDay()
  const extra = {
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    day: today,
    addedAt: new Date().toISOString(),
    note: note ? String(note).slice(0, 200) : "",
    until: until ? String(until) : "",
    enabled: true,
  }
  config.extra = { ...(config.extra || {}), [key]: extra }
  saveConfig(config)
  replan()
  log(`extra check-in enabled for ${key} (${extra.start || "-"}–${extra.end || "-"})`)
  return extra
}

/** 取消临时增加的签到 */
export function removeExtra(key) {
  if (!config.extra?.[key]) return false
  const next = { ...config.extra }
  delete next[key]
  config.extra = next
  saveConfig(config)
  replan()
  log(`extra check-in removed for ${key}`)
  return true
}

/**
 * 清理签到记录。
 * 不传 key = 清空当天；传 key = 只清该账号当天；传 day = 清整天。
 */
export function clearRecords({ key, day } = {}) {
  const targetDay = day || beijingDay()
  const bucket = state.records?.[targetDay]
  if (!bucket) return 0
  let n = 0
  if (key) {
    if (bucket[key]) {
      delete bucket[key]
      n = 1
    }
  } else {
    n = Object.keys(bucket).length
  }
  if (!Object.keys(bucket).length) delete state.records[targetDay]
  saveState(state)
  log(`cleared ${n} record(s) for ${targetDay}${key ? " " + key : ""}`)
  return n
}

/** 隐藏/显示一个账号行 */
export function setHidden(key, hidden) {
  const set = new Set(Array.isArray(config.hidden) ? config.hidden : [])
  if (hidden) set.add(key)
  else set.delete(key)
  config.hidden = [...set]
  saveConfig(config)
  return config.hidden
}

export function start() {
  if (timer) return
  log("scheduler start")
  // 启动后先跑一次（补签），再按 tick 轮询
  setTimeout(() => tick(), 1500)
  timer = setInterval(() => tick(), TICK_MS)
  if (timer.unref) timer.unref()
}

export function stop() {
  if (timer) clearInterval(timer)
  timer = null
}

/**
 * 用 Magpie 自己的签到记录回填计划状态。
 * 场景：账号在插件之外被签成（设置页「立即签到」、别的工具直接调 API），
 * 插件的 plan 还停在 pending/unsupported，看板就会显示与实际积分不符的状态。
 */
export function reconcileSignedPlans(accounts = []) {
  const day = beijingDay()
  let changed = false
  for (const account of accounts) {
    const plan = state.plans?.[account.key]
    if (!plan || plan.day !== day) continue
    // 用 Magpie 侧的当天记录（account.today）为准；插件自己的 record 是历史缓存，可能更旧。
    const rec = account.today || account.record
    if (!rec || rec.day !== day) continue
    const outcome = String(rec.outcome || "")
    if (["claimed", "done"].includes(outcome)) {
      if (plan.status === "done") continue
      plan.status = "done"
    } else if (MANUAL_OUTCOMES.includes(outcome)) {
      if (plan.status === "manual") continue
      plan.status = "manual"
    } else {
      continue
    }
    plan.outcome = outcome
    plan.credit = rec.credit || plan.credit || 0
    plan.ranAt = rec.at || plan.ranAt || ""
    // 签成了就别再挂着上一轮的报错文案（例如旧的「无签到插件」）
    plan.msg = rec.msg || (["claimed", "done"].includes(outcome) ? "" : plan.msg)
    changed = true
  }
  if (changed) saveState(state)
  return changed
}
