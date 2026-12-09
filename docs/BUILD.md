# 定制版 New API 构建说明

当前 `new-api.exe` 是基于官方 **v1.0.0-rc.52** 源码编译的定制版，在原始功能上新增了
「渠道状态」与「19 针探测」两个控制台页面，以及一个同源反代接口。

- 官方原始二进制已备份为 `../new-api-official.exe`（需要回滚时改名即可）
- 版本号标记为 `v1.0.0-rc.52-gateway`（左上角可见）

## 一、改了哪些文件

### 后端（Go）

| 文件 | 改动 |
|---|---|
| `controller/gateway_portal.go` | **新增**。把 `/api/gateway/*` 反向代理到本地聚合门户（默认 `http://127.0.0.1:3001`），`FlushInterval=-1` 保证 NDJSON 流式直发。可用环境变量 `PORTAL_BASE_URL` 覆盖地址。 |
| `router/api-router.go` | 新增 `/api/gateway` 路由组，整组走 `UserAuth`（所有登录用户可用）；仅 `/config` 读写额外叠加 `AdminAuth`。 |

### 密钥分组自动降级（第二期定制）

| 文件 | 改动 |
|---|---|
| `model/token.go` | 新增 `DegradedGroups` 字段（AutoMigrate 自动加列）与 `Get/SetDegradedGroups`、`SetTokenDegradedGroups`。 |
| `constant/context_key.go` | 新增 `ContextKeyTokenDegradedGroups`。 |
| `middleware/auth.go` | 令牌鉴权时把降级列表写入上下文。 |
| `service/group.go` | `GetUserAutoGroup` 改为返回用户全部可用分组并按倍率升序；新增 `SortGroupsByRatio`、`FilterDegradedAutoGroups`、`GetRequestAutoGroupsForRouting`。 |
| `service/channel_select.go` | 选渠道改用 `GetRequestAutoGroupsForRouting`（跳过降级分组，含亲和分支）。 |
| `service/group_health.go` | **新增**。连续失败计数（内存，10 分钟 TTL）、`RecordGroupFailure` / `ResetGroupFailure` / `ClearTokenDegradedGroups`，达阈值写入 `degraded_groups`。 |
| `controller/relay.go` | 每次尝试成功后清零计数、失败后计数（仅 auto 令牌且为 upstream 故障）。 |
| `controller/token.go` | 响应新增 `degraded_groups` / `group_fail_counts`；新增 `ResetTokenDegradedGroups`；保存令牌时清空降级。 |
| `router/api-router.go` | 新增 `POST /api/token/:id/reset-degraded`。 |
| `model/token.go` | 追加 `AutoFallback` 字段（候选分组全降级时是否允许回落其它分组）。 |
| `constant/context_key.go` / `middleware/auth.go` | 新增并注入 `ContextKeyTokenAutoFallback`。 |
| `service/group.go` | `FilterDegradedAutoGroups` 在全部降级时按 `AutoFallback` 决定是否回落到该用户全部可用分组。 |

前端：

| 文件 | 改动 |
|---|---|
| `web/src/features/keys/types.ts` | schema 增加 `degraded_groups`、`group_fail_counts`。 |
| `web/src/features/keys/api.ts` | 新增 `resetTokenDegradedGroups`。 |
| `web/src/features/keys/components/api-keys-mutate-drawer.tsx` | 文案改为「倍率最低优先 / 连续失败自动降级」；新增降级提示块与「恢复」按钮。 |
| `web/src/features/keys/components/api-key-group-cell.tsx` | 分组列在 auto 下渲染黄色「已降级」徽标 + Tooltip。 |
| `web/src/features/keys/components/api-keys-columns.tsx` | 传入 `degradedGroups` / `autoGroups`。 |
| `web/src/features/keys/components/group-strategy-picker.tsx` | **新增**。单一分组 / 智能分组（多选）切换、倍率上限筛选、候选勾选、流量顺序预览、自动兜底开关。取代原先藏在 combobox 里的 `auto` 选项。 |
| `web/src/features/keys/lib/api-key-form.ts` | 表单新增 `auto_fallback`；新建时若可用分组 ≥2 个则默认进入智能分组并预选。 |
| i18n | 补 7 个词条。 |

### 前端（React + TanStack Router + Tailwind）

| 文件 | 改动 |
|---|---|
| `web/src/features/gateway-status/{index.tsx,api.ts}` | **新增**。渠道状态页：统计卡、渠道表、24h 可用率、延迟火花线、单测按钮。 |
| `web/src/features/probe-console/{index.tsx,api.ts}` | **新增**。19 针探测页：连接参数、模式切换、流式进度、评分卡、逐针回执；含「峰值压测」页签。 |
| （同上，后续迭代） | 新增「密钥来源」切换：手动填写 / 用我的密钥（`GET /api/token/` 列表 + `POST /api/token/:id/key` 取明文，均为 New API 原生接口）；新增秒级等待计时与慢网关提示。 |
| （同上，后续迭代） | 新增「密钥来源」切换：手动填写 / 用我的密钥（`GET /api/token/` 列表 + `POST /api/token/:id/key` 取明文，均为 New API 原生接口）；新增秒级等待计时与慢网关提示。 |
| `web/src/routes/_authenticated/gateway-status/index.tsx` | **新增**路由 `/gateway-status`（USER 及以上）。 |
| `web/src/routes/_authenticated/probe/index.tsx` | **新增**路由 `/probe`（USER 及以上，不要求管理员）。 |
| `web/src/hooks/use-sidebar-data.ts` | 新增「聚合监控」分组，含两个菜单项（均无 `requiredRole`，登录即可见）；补充 `HeartPulse` 图标导入。 |
| `web/src/i18n/locales/zh.json`、`en.json` | 新增 `Gateway Monitoring` / `Channel Status` / `Protocol Probe` 词条。 |
| `web/package.json` | 移除 `overrides.katex`（与直接依赖 `katex@^0.18.2` 冲突，npm 报 `EOVERRIDE`）。仅影响本地构建，不改变运行时。 |

## 二、如何重新编译

前置：Node.js 22+、Go 1.26+。

```bash
# 1. 前端依赖（国内建议用镜像，约 6 分钟）
cd web
npm install --no-audit --no-fund --registry=https://registry.npmmirror.com

# 2. 构建前端（会同时重新生成 routeTree.gen.ts）
npm run build

# 3. 编译二进制（Go 工具链在 ../go/go/bin）
cd ..
export PATH="$PWD/../go/go/bin:$PATH"
export GOPROXY=https://goproxy.cn,direct
export CGO_ENABLED=0
go build -trimpath -ldflags "-s -w -X github.com/QuantumNous/new-api/common.Version=v1.0.0-rc.52-gateway" -o new-api-custom.exe .
```

产物 `new-api-custom.exe` 复制到项目根目录覆盖 `new-api.exe` 即可。

> `web/dist` 已被删除依赖后的源码保留，若只改后端可直接跳到第 3 步。

## 三、升级官方新版本怎么办

1. 下载新版本 tag 的源码包，解压到新目录；
2. 按上表把 8 处改动照搬过去（新增文件可直接拷贝，`use-sidebar-data.ts` / `api-router.go` / i18n 按同样位置插入）；
3. 走一遍上面的编译流程。

## 四、架构关系

```
浏览器
  └─ New API :3000  (定制版，含两个新页面)
        ├─ /api/gateway/*  ──反向代理──>  聚合门户 :3001 (Node，探测引擎)
        └─ 其余路由照旧
```

探测与监控的真实逻辑仍在 `../portal/`（Node 服务），New API 只提供界面与鉴权。
好处是不用把 19 针的 SSE 逐帧分析、PNG 题面生成、tiktoken 对账用 Go 重写一遍；
代价是 `portal` 必须一起运行（`start.bat` 已自动拉起）。
