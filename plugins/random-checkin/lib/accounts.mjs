// 读取「所有已登录账号」。
//
// 权威来源是本机文件（不依赖某个 API 恰好返回什么）：
//   ~/.config/magpie/plugin-auth.json      → 已登录账号键（provider / provider#slot）
//   ~/.config/magpie/settings.json        → pluginCheckins（哪些渠道支持签到）
//   ~/.config/magpie/plugin-checkin.json  → 今日/历史签到记录（含用户名与结果）
// 线上 API 只用来补名字/用户名，拿不到也不影响列表完整性。
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { beijingDay } from "./store.mjs"

const MAGPIE_DIR = path.join(os.homedir(), ".config", "magpie")

const log = (...a) => console.error("[random-checkin]", ...a)

export function readMagpieJson(name) {
  try {
    const f = path.join(MAGPIE_DIR, name)
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null
  } catch {
    return null
  }
}

// provider id → 显示名（magpie 的插件清单里没有机器可读的映射，这里维护常用项）
const PROVIDER_NAMES = {
  zcode: "ZCode",
  "zcode-start": "ZCode Start Plan",
  joycode: "JoyCode",
  "opencode-zen-free": "OpenCode Zen Free",
  "github-copilot": "GitHub Copilot",
  autoclaw: "AutoClaw（智谱）",
  "autoclaw-cn": "AutoClaw 国内（智谱）",
  raccoon: "商汤小浣熊",
  loomy: "Loomy（讯飞）",
  workbuddy: "WorkBuddy",
  "workbuddy-ai": "WorkBuddy AI",
  trustoken: "爱派 AiPy",
  agnes: "Agnes",
  "agnes-cn": "Agnes 中国站",
  catpaw: "妙手 CatPaw",
  "intern-inkstone": "书生·端砚",
  "minimax-code": "MiniMax Code",
  "minimax-cn": "MiniMax",
  astudio: "AStudio",
  qiniu: "七牛云",
  "qoder-cn": "Qoder 国内",
  qoder: "Qoder",
  kiro: "Kiro",
  duanyan: "端砚",
  sensenova: "SenseNova",
  "sensenova-token-plan": "SenseNova Token Plan",
  "opencode-zen": "OpenCode Zen",
}

export function providerName(provider, extra) {
  return extra?.[provider] || PROVIDER_NAMES[provider] || provider
}

/** plugin-auth.json 的键 → { provider, account } */
function splitAuthKey(key) {
  const i = key.indexOf("#")
  if (i > 0) return { provider: key.slice(0, i), account: key.slice(i + 1) }
  return { provider: key, account: key }
}

// 一些渠道用 API key 当账号名（"API key …LtMo"），不适合展示
function cleanUser(value) {
  const s = String(value || "").trim()
  if (!s) return ""
  if (/^api\s*key/i.test(s)) return ""
  if (/^signed in$/i.test(s)) return ""
  return s
}

/**
 * 所有已登录账号。
 * @param {{checkins?: any[], usageAccounts?: any[]}} live 线上补充信息（可为空）
 */
export function readAccounts(live = {}) {
  const auth = readMagpieJson("plugin-auth.json") || {}
  const settings = readMagpieJson("settings.json") || {}
  const checkinCfg = settings.pluginCheckins && typeof settings.pluginCheckins === "object" ? settings.pluginCheckins : {}
  const records = readMagpieJson("plugin-checkin.json") || {}
  const day = beijingDay()

  const nameHints = {}
  const userHints = {}
  for (const row of live.checkins || []) {
    if (!row?.provider) continue
    if (row.name) nameHints[row.provider] = row.name
  }
  // 用量账户 id 形如 "provider@用户名"，只在渠道只有一个账号时作为用户名提示
  const usageUsers = {}
  for (const a of live.usageAccounts || []) {
    if (!a?.provider) continue
    const id = String(a.id || "")
    const at = id.indexOf("@")
    const user = cleanUser(at >= 0 ? id.slice(at + 1) : "")
    if (!user) continue
    ;(usageUsers[a.provider] ||= []).push(user)
  }

  const out = []
  for (const authKey of Object.keys(auth)) {
    const { provider, account } = splitAuthKey(authKey)
    if (!provider) continue
    const key = `${provider}|${account}`
    const entry = auth[authKey] || {}
    // Magpie 自己的签到记录以「渠道|plugin-auth 原始键」为键（含 #槽位），
    // 而插件展示用「渠道|账号名」，两种都要试，否则带 # 的账号永远读不到当天记录。
    const rec = records[`${provider}|${authKey}`] || records[key] || null
    out.push({
      key,
      authKey,
      provider,
      providerName: providerName(provider, nameHints),
      account,
      user: cleanUser(entry.accountId || (rec && rec.user) || ""),
      supported: checkinCfg[provider] === true,
      magpieEnabled: checkinCfg[provider] !== false,
      checkinKey: `${provider}|${authKey}`,
      today: rec && rec.day === day ? rec : null,
    })
  }

  // 同一渠道只有一个账号时，用用量里的用户名补显示
  const perProvider = {}
  for (const a of out) (perProvider[a.provider] ||= []).push(a)
  for (const [provider, list] of Object.entries(perProvider)) {
    if (list.length !== 1) continue
    const candidates = usageUsers[provider] || []
    if (!list[0].user && candidates.length) list[0].user = candidates[0]
  }

  out.sort((a, b) => a.providerName.localeCompare(b.providerName, "zh-Hans-CN") || a.account.localeCompare(b.account))
  log(`accounts: ${out.length} signed in (${out.filter((a) => a.supported).length} support check-in)`)
  return { day, accounts: out, nameHints }
}
