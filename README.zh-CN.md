# 面向 Magpie 的 ZenMux Builder Plan 与 PAYG

[![CI](https://github.com/niheaven/magpie-zenmux/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/niheaven/magpie-zenmux/actions/workflows/ci.yml)
[![版本](https://img.shields.io/github/package-json/v/niheaven/magpie-zenmux/main?label=version)](CHANGELOG.md)

[English](README.md) | 中文

适用于 [Magpie](https://usemagpie.ai) 的 ZenMux Builder Plan 与 Pay As You Go 插件。一个 provider（`zenmux`），支持原生协议路由、按套餐筛选模型、额度与余额卡片、可选自动预热，以及可配置的 API 源站。

包名：`magpie-zenmux` · 在 Magpie 中的插件名称：`ZenMux` · [变更日志](CHANGELOG.md)

## 目录

- [安装](#安装)
- [选项](#选项)
- [模型与协议](#模型与协议)
- [使用量与自动预热](#使用量与自动预热)
- [请求处理](#请求处理)
- [开发](#开发)
- [许可](#许可)

## 安装

在 Magpie → Plugins → Discover 中从仓库安装，或运行：

```sh
magpie plugin add github:niheaven/magpie-zenmux
```

Provider 卡片会链接到 https://zenmux.ai；Add 面板的 API Key 输入框会以 **Get a key** 链接到 https://zenmux.ai/platform/api-keys。

使用 Builder 订阅密钥（`sk-subs-…` 或 `sk-ss-v1-…`）或 PAYG 密钥（`sk-payg-…` 或 `sk-ai-v1-…`）登录。密钥前缀决定套餐：Builder 获得按套餐筛选的模型以及 5 小时 / 7 天额度窗口；PAYG 列出全部模型并显示美元钱包余额。

登录流程还会询问可选的 **Management API Key**。不填时额度与余额保持隐藏，但推理仍可使用。可在 **ZenMux Console → Management** 创建（`sk-mg-v1-*`），或通过环境变量 `ZENMUX_MANAGEMENT_API_KEY` 提供。所选套餐会写入 `metadata.plan` 用于账号行显示。**重新登录**（Sign in again，Magpie ≥ v0.1.6831）时 Management 密钥留空即沿用该账号已保存的密钥；填写新值则替换。

## 选项

**设置 → 插件** 中的 **ZenMux 选项** 面板以表单编辑这些插件选项（origin、models.dev 源站、passthrough、routing、fallback 与每日预热时间），读写的是 **Plugins → Installed → Options** 中的同一份 JSON（也可使用 `magpie plugin options <name> '{…}'`）。`package.json` 的 `magpie.options` 建议选项中带有 `_note` 指引到该面板。供应商页面上的 Extra Usage 与自动预热开关属于供应商选项，仍在该页面设置。未知键会直接报错。

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `origin` | `https://zenmux.ai` | ZenMux API 源站；所有端点都由它派生。 |
| `modelsDevOrigin` | `https://models.dev` | 可选 models.dev 元数据（`api.json`）的源站。 |
| `dailyWarmupTimes` | `[]` | 以本地 `HH:MM` 时间启动空闲 Builder 5 小时窗口。 |
| `routing` | 无 | 注入 Chat Completions / Responses 的 ZenMux `provider.routing`（priority、order、round_robin、least_latency）。Messages 与 Gemini 不修改。 |
| `fallback` | 无 | Chat Completions / Responses 使用的 ZenMux `provider.fallback`。 |
| `passthrough` | `false` | 把 Claude Code Messages 与 Codex Responses 请求按原始字节与头部转发给匹配原协议的模型；已配置的 `routing` 或 `fallback` 仍会改写 JSON 请求体。 |

### 使用其他源站

把 `origin` 指向另一个 ZenMux 兼容镜像、网关或代理：

```json
{ "origin": "https://your-zenmux-endpoint.example" }
```

`origin` 必须是不带路径、查询串、片段或凭据的绝对 HTTPS 源站；HTTP 仅允许用于回环测试主机（`127.0.0.1`、`localhost`、`[::1]`）。该主机必须在该源站下提供 ZenMux 推理路径、模型列表、前端目录、套餐目录与 Management API。其他源站、未允许路径与重定向都会在附加密钥前被拒绝。

`modelsDevOrigin` 遵循相同规则，可把元数据读取指向其他主机：

```json
{
  "origin": "https://your-zenmux-endpoint.example",
  "modelsDevOrigin": "https://your-metadata-mirror.example"
}
```

只使用你信任的源站：带密钥的推理与 Management API 请求都会发往那里。元数据读取是匿名的，不发送密钥。

## 模型与协议

模型来自 ZenMux 前端模型目录，并由其 OpenAI 兼容与 Vertex 模型列表补充；可选的 models.dev 元数据补充变体与能力标记。在 ZenMux 支持时，模型使用原生协议：

| 模型 | 协议 | 路径 |
| --- | --- | --- |
| `anthropic/*`、`minimax/minimax-m3+` | Anthropic Messages | `/api/anthropic/v1/messages` |
| `openai/*` | OpenAI Responses | `/api/v1/responses` |
| `google/*` | Gemini | `/api/vertex-ai/v1` |
| 其他对话模型 | OpenAI Responses | `/api/v1/responses` |

当 ZenMux 提供多种协议时，对话模型也支持协议中继。图片、视频、决策、语音、转写、embedding 与 rerank 模型会以相应能力列出。支持 ZenMux 托管网页搜索的模型在 Responses 或 Messages 上带有 `searchTool`；对话模型提供 ZenMux 的 `service_tiers` 值。请求还会通过 Magpie 的 `chat.headers` 钩子发送 `X-ZenMux-Prompt-Cache: on`，为 Chat Completions 与 Responses 上的 Claude 模型启用 ZenMux 自动提示缓存。

点击 **Fetch models** 可立即重新读取 ZenMux 模型目录。Builder 还会重新读取套餐目录，有 Management 密钥时同时核对当前档位。这些请求并行执行，仍遵守限流规则。部分来源不可用时，日志和用量卡片的 **Model list** 会标明原因。档位查询临时失败时，插件最多沿用同一组密钥最近 30 分钟内的档位，且不超过已知套餐到期时间。401 或 403 会清除该档位。

某个模型目录刷新失败时，插件会沿用该来源上次成功返回的数据，直到刷新成功或插件重新加载。有 Management 密钥时，Builder 账号使用其档位的模型列表；没有时使用付费档位的交集。无法从套餐目录确定可用模型时，插件仅上报聊天模型，包含支持文本输出的多模态模型。Magpie 可能保留上次的列表并显示降级原因。视频模型会从 ZenMux 实时视频定价生成扁平价格标签；免费与折扣模型会在选择器中显示标签。

## 使用量与自动预热

插件将额度和余额缓存 5 分钟。未填写 Management 密钥时，卡片无法显示用量，推理仍可正常使用。

- **Builder** 显示 5 小时和 7 天额度。ZenMux 提供明细时，展开账号即可查看 **5h details** 和 **7d details**。例如，`742.8 Flows left · $1.88 equivalent used` 表示还剩 742.8 Flow，已用 Flow 折合 1.88 美元。该金额不代表额外扣费。
- **PAYG** 显示美元余额。支持卡片操作的 Magpie 版本还为 PAYG 提供 **Top up**，为 Builder 提供 **Manage subscription**。

**Today** 和 **This month** 汇总费用、请求数和 token 数。费用接口不可用时，可能只显示请求数和 token 数。汇总响应较慢时，卡片会先显示额度或余额，暂时省略汇总。

从 Magpie v0.1.7188 起，使用 API Key 登录的 Builder 账号可能被标为 PAYG。若只使用 Builder，可在供应商高级设置中将 **Billing** 设为 **Plan**。此设置对整个供应商生效，不会改变 ZenMux 的套餐或额度。

仅适用于 Builder 的选项：

- **Extra Usage via ZenMux** —— **Plugin options** 中的供应商开关；与 ZenMux 控制台开关一致，把账号按 credits/aside 路由并允许超额。
- **立即预热** 位于 Builder 用量卡片。需要 Management 密钥和支持卡片操作的 Magpie。请先在插件和 ZenMux 控制台关闭 Extra Usage，并确认两把密钥属于同一账号。确认后仅在窗口空闲且符合条件时发送一次短请求，可能消耗额度。无需开启自动预热。
- **Auto warm-up 7-day window** / **Auto warm-up 5-hour window** —— **Plugin options** 中的供应商开关；空闲窗口重置时发送一个短请求。状态保存在 `zenmux-warmup.json`，使用哈希后的账号引用，Extra Usage 开启时绝不发送。每个开关最多重试 3 次并使用指数退避。
- **`dailyWarmupTimes`** —— **ZenMux 选项** 面板中的插件选项；在本地时间启动空闲的 5 小时窗口（1 小时余量）。

## 请求处理

- Gemini 请求使用 ZenMux 的 Vertex 路径；图片模型在 Gemini、Imagen 与 OpenAI Images 形状之间转换。
- 视频任务、System One 决策问题与 Bytedance 音频生成模型通过专用路由支持。
- Embedding、rerank、语音、转写与 Anthropic `count_tokens` 请求会按 ZenMux 的形状转发或转换。
- Magpie 无法回退的上游字段拒绝会转换为 `unknown_parameter`；额度、上下文、点数与校验错误原样透传。仅含错误的流式事件会转换为 JSON 400 响应。

## 开发

本地开发时，选择包含此 `package.json` 的文件夹，或把其路径传给 `magpie plugin add`。维护者说明：[docs/architecture.md](docs/architecture.md)。

无运行时或开发依赖；Node.js 22.12+（或 Bun）。

```sh
node scripts/check.mjs       # syntax check
node --test tests/*.test.mjs # unit tests, nothing reaches the network
```

## 许可

[MIT License](LICENSE) · Copyright © 2026 Hsiao-nan Cheung