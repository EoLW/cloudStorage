# 02: 创始人 AI 模型配置、加密存储与连通探活

**What to build:** 为**创始人管理员**打通 AI 模型配置、加密存储与实时连通探活的完整垂直闭环，并建立本次唯一的外部测试接缝（原生 OpenAI 兼容模型客户端支持注入可替换 `fetch`）。**创始人管理员**进入后台治理页后，可独立配置对话模型与向量化模型的接口地址（支持公网中转与本机/内网 OpenAI 兼容服务）、密钥、模型标识与超时参数，开启总开关前看到明确的数据外发隐私提示；点击“测试连接”即可使用表单当前未保存参数实时验证连通性、延迟与向量化实测维度（`detectedDim`）；保存后密钥以 AES-256-GCM 加密持久化、界面脱敏回显、留空保留旧密文，并写入**审计日志**。**普通管理员**无法访问该页面或调用相关接口。

Blocked by: None

Status: resolved

- [x] 在 API 包 AI 深模块内实现框架无关的对话与向量化模型客户端（原生 `fetch` 对接 OpenAI 兼容协议，支持 `AbortSignal`、超时控制、指数退避重试与上游 Token 用量提取），对外暴露单一可注入 `fetch` 测试接缝，不引入第三方 LLM SDK。
- [x] 全局 AI 配置复用系统设置表（键 `ai.config`）与既有加密机制落库；读取接口仅返回脱敏态不回传明文密钥；更新接口在密钥留空时保留既有密文，并写入**审计日志**（密钥字段脱敏）。
- [x] 控制面提供配置读取、配置更新与连通探活入口，均仅限**创始人管理员**访问，**普通管理员**调用返回 403；探活支持未保存表单参数覆盖，向量化探活返回响应延迟与实测维度 `detectedDim`，且允许连接本机或内网地址。
- [x] 治理导航新增仅**创始人管理员**可见的 AI 配置页（非创始人被门禁拦截），清晰展示启用总开关、开启即外发文档正文的隐私说明、独立的对话与向量化模型配置表单、检索参数及各自独立的连通测试结果。
- [x] 通过真实 PostgreSQL 与注入 `fetch` 接缝覆盖配置加解密、留空保旧、脱敏输出、创始人权限边界、审计写入以及探活成功/超时/错误响应测试。

## Comments

- 2026-12-16：已完成工单 02 全部实现与验证（分支 `ticket/ai-rag-02`）：
  - `bunx vitest run apps/server/tests/ai-config-and-probe.test.ts`：退出码 `0`（11 passed / 11 tests，覆盖原生 fetch 对话/流式/向量化客户端、429/503 指数退避重试与 Retry-After、超时与 AbortSignal、真实 PostgreSQL `app_settings` `ai.config` AES-256-GCM 加解密、脱敏读取、留空保旧、未保存参数覆盖探活与 `detectedDim`、创始人/普通管理员/未登录权限边界以及脱敏审计日志写入）。
  - `bun run check-types`：退出码 `0`（7/7 packages successful）。
  - `bun run lint`：退出码 `0`（Checked 512 files, 0 errors, 0 warnings）。
  - `bun run build`：退出码 `0`（6/6 packages successful，包含 `/admin/ai` 路由）。
  - `bun run tracker:check --dir ai-rag`：退出码 `0`。
