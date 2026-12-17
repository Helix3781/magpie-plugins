// 配置与状态持久化：~/.config/magpie/magpie-random-checkin/
// 原子写：先写临时文件再 rename，避免 magpie 重启时读到半截 JSON。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const DATA_DIR = path.join(os.homedir(), ".config", "magpie", "magpie-random-checkin")
const CONFIG_FILE = path.join(DATA_DIR, "config.json")
const STATE_FILE = path.join(DATA_DIR, "state.json")

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  ensureDir()
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  renameSync(tmp, file)
}

export function sanitizeTime(v, fallback = "") {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v ?? "").trim())
  return m ? `${m[1]}:${m[2]}` : fallback
}

export function hhmmToMin(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v ?? "").trim())
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

export function minToHhmm(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`
}

/** 北京时间的自然日 YYYY-MM-DD */
export function beijingDay(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000)
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`
}

/** 北京时间的分钟数 0..1439 */
export function beijingMinute(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000)
  return t.getUTCHours() * 60 + t.getUTCMinutes()
}

export function defaultConfig() {
  return {
    enabled: true,
    // 执行方式：delegate=把随机时刻交给 Magpie 原生自动签到执行（默认，融合）
    //          monitor=只观察原生签到结果，插件既不写时刻也不签到
    //          local=插件自己到点直接调「立即签到」
    mode: "delegate",
    // delegate 模式下原生没按时签成，插件是否补签一次
    fallback: true,
    // 计划时刻过后多少分钟仍未签成，才由插件补签
    fallbackAfterMin: 40,
    defaults: { start: "09:00", end: "11:00" },
    // channels[provider] = { start, end, enabled }
    channels: {},
    // accounts["provider|account"] = { start, end, enabled }
    accounts: {},
    // 隐藏「不支持签到」的账号行
    hideUnsupported: false,
    // 隐藏的账号 key 集合（手动点名隐藏）
    hidden: [],
    // extra["provider|account"] = { start, end, day, addedAt } 临时增加的签到
    extra: {},
  }
}

function cleanWindow(raw) {
  if (!raw || typeof raw !== "object") return null
  const start = sanitizeTime(raw.start)
  const end = sanitizeTime(raw.end)
  const enabled = raw.enabled !== false
  if (!start && !end) return enabled ? null : { enabled }
  return { ...(start ? { start } : {}), ...(end ? { end } : {}), enabled }
}

export function normalizeConfig(raw) {
  const base = defaultConfig()
  if (!raw || typeof raw !== "object") return { ...base, _: "empty" }

  const cfg = {
    enabled: raw.enabled !== false,
    mode: ["delegate", "monitor", "local"].includes(raw.mode) ? raw.mode : base.mode,
    fallback: raw.fallback !== false,
    fallbackAfterMin: (() => {
      const n = Number(raw.fallbackAfterMin)
      return Number.isFinite(n) && n >= 1 && n <= 240 ? Math.round(n) : base.fallbackAfterMin
    })(),
    defaults: {
      start: sanitizeTime(raw.defaults?.start, base.defaults.start),
      end: sanitizeTime(raw.defaults?.end, base.defaults.end),
    },
    channels: {},
    accounts: {},
    hideUnsupported: raw.hideUnsupported === true,
    hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((k) => typeof k === "string" && k.includes("|")) : [],
    extra: {},
  }

  for (const [provider, w] of Object.entries(raw.channels || {})) {
    if (!provider) continue
    const cleaned = cleanWindow(w)
    if (cleaned) cfg.channels[provider] = cleaned
  }
  for (const [key, w] of Object.entries(raw.accounts || {})) {
    if (!key.includes("|")) continue
    const cleaned = cleanWindow(w)
    if (cleaned) cfg.accounts[key] = cleaned
  }
  // 临时增加的签到：{ start, end, day, addedAt, note }
  for (const [key, w] of Object.entries(raw.extra || {})) {
    if (!key.includes("|") || !w || typeof w !== "object") continue
    const start = sanitizeTime(w.start)
    const end = sanitizeTime(w.end)
    cfg.extra[key] = {
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
      day: typeof w.day === "string" ? w.day : "",
      addedAt: typeof w.addedAt === "string" ? w.addedAt : "",
      note: typeof w.note === "string" ? w.note.slice(0, 200) : "",
      until: typeof w.until === "string" ? w.until : "",
      enabled: w.enabled !== false,
    }
  }
  return cfg
}

export function loadConfig() {
  let cfg = readJson(CONFIG_FILE, null)
  if (!cfg) {
    const fresh = defaultConfig()
    writeJsonAtomic(CONFIG_FILE, fresh)
    return fresh
  }
  // 兼容旧版：entries → accounts，旧版没有 channels
  if (cfg.entries && !cfg.accounts) {
    cfg.accounts = cfg.entries
    delete cfg.entries
  }
  const normalized = normalizeConfig(cfg)
  // 每次加载都回写，保证磁盘格式与内存一致
  writeJsonAtomic(CONFIG_FILE, normalized)
  return normalized
}

export function saveConfig(raw) {
  const cfg = normalizeConfig(raw)
  writeJsonAtomic(CONFIG_FILE, cfg)
  return cfg
}

export function loadState() {
  const s = readJson(STATE_FILE, null)
  const fresh = { day: "", plans: {}, history: [], records: {} }
  if (!s || typeof s !== "object") return fresh
  return {
    day: typeof s.day === "string" ? s.day : "",
    plans: s.plans && typeof s.plans === "object" ? s.plans : {},
    history: Array.isArray(s.history) ? s.history.slice(-200) : [],
    // records[day][key] = { at, outcome, msg, credit }：按天归档的签到记录
    records: s.records && typeof s.records === "object" ? s.records : {},
  }
}

export function saveState(state) {
  writeJsonAtomic(STATE_FILE, {
    day: state.day,
    plans: state.plans,
    history: Array.isArray(state.history) ? state.history.slice(-200) : [],
    records: state.records && typeof state.records === "object" ? state.records : {},
  })
}

/** 记录一次签到结果（按北京时间自然日归档） */
export function recordCheckin(state, key, entry) {
  const day = entry?.day || beijingDay()
  if (!state.records || typeof state.records !== "object") state.records = {}
  if (!state.records[day] || typeof state.records[day] !== "object") state.records[day] = {}
  state.records[day][key] = {
    at: entry?.at || new Date().toISOString(),
    outcome: entry?.outcome || "",
    msg: entry?.msg || "",
    credit: Number(entry?.credit) || 0,
    reason: entry?.reason || "",
    // success：是否真的拿到了签到奖励（false = 试过了但没东西可领）
    success: entry?.success !== false,
  }
  // 只保留最近 30 天
  const days = Object.keys(state.records).sort()
  while (days.length > 30) delete state.records[days.shift()]
  return state.records[day][key]
}
