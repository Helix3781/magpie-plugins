# magpie-plugins

自用的 [Magpie](https://github.com/yetone/magpie) 插件集合。每个插件放在独立子目录，用 `github:<owner>/<repo>/<folder>` 形式安装。

## 插件列表

| 目录 | 插件 | 说明 |
| --- | --- | --- |
| [`random-checkin/`](random-checkin/) | 随机签到 | 按渠道/账号在每天的时间区间内随机时刻自动签到，替代 magpie 内置的统一签到 |

## 安装

在 Magpie 的插件管理里添加以下来源，或直接编辑 `~/.config/magpie/plugins.json`：

```json
{ "spec": "github:Helix3781/magpie-plugins/random-checkin" }
```

本地开发时也可以直接指向本地目录：

```json
{ "spec": "/绝对路径/random-checkin" }
```

---

## random-checkin（随机签到）

### 做什么

- **分账号随机区间签到**：每个渠道、每个账号都可以单独设定签到时间区间；当天在区间内随机取一刻签到。区间继承顺序：账号 > 渠道 > 全局默认。错过区间记「错过」，不会在区间外补签。
- **隐藏无法签到的账号**：顶部「隐藏无法签到账号」一键折叠所有 magpie 不支持签到的账号；每行还有单独的「隐藏」按钮。
- **临时增加签到**：活动期间给某个原本不支持签到的账号临时开启签到，可设区间、截止日、备注；到期自动失效。
- **动态签到状态**：今天真的签到过才显示「已签到」（带具体时刻），跨过零点自动回到「未签到」；服务端说没有可领的显示「无可领取」，没有签到插件显示「无签到插件」。
- **签到记录归档**：按天归档最近 30 天的签到记录（时间 / 账号 / 方式 / 结果 / 积分），页面上有「最近签到记录」表。

### 安装后的配置

- 配置文件：`~/.config/magpie/magpie-random-checkin/config.json`
- 状态与签到记录：`~/.config/magpie/magpie-random-checkin/state.json`
- 本地服务端口：3495（可在插件 option 里改）

### 建议

Magpie 自带的统一签到（`checkinAt`，默认 09:04）建议保持关闭，避免两个时间点重复请求。

### 许可

MIT
