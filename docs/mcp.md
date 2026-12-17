# MCP 配置与使用

外部 AI 客户端可以通过 MCP 浏览私人云盘、按**展示名**查找文件、分页读正文、检索相关段落，也可以把整理结果写回指定文件夹。所有**管理员**共享同一**文件空间**。建议先为每个客户端签发一份**只读、绑定一个文件夹、30 天有效**的 **MCP 凭据**，确认范围后再按需授权写入。

**首次接入**可以按以下顺序操作。

1. 登录云盘，在侧栏「系统」下打开「MCP 接入」设置页（`/settings/mcp`），点「复制地址」。
2. 点「新建凭据」，指定一个仅含测试资料的文件夹，生成并保存令牌。
3. 按下方对应客户端的说明配置 Streamable HTTP。连接后让客户端执行「用 cloudstorage 的 `list_directory` 列出授权起点下的前 5 项，只返回相对路径，不读取正文」。核对返回结果与所选文件夹一致。

## 服务与接入地址

按[生产环境部署指南](./deployment.md)完成安装或升级，应用数据库迁移，启动 Web、API 和 Worker。API 的 `/health` 应返回 HTTP 200。普通浏览和文本读写无需启用 AI。后台**文档索引**需要 Redis 和 Worker，语义检索还需要可用的向量化模型。

API 在 `ALL /mcp` 挂载无状态 Streamable HTTP 服务。客户端用 `POST` 发送 MCP 请求，每次都带 `Authorization: Bearer <MCP_TOKEN>`。管理中心登录态、**WebDAV 凭据**和**分享链接**都不能替代它。服务端不保存 MCP 会话，PM2 重启后可以继续用原有效令牌发起新请求。重启可能中断正在处理的请求，重试写入前先查看目标，避免重复创建。

### 选择客户端实际能访问的地址

设置页优先使用运行时 `API_URL`，去掉末尾的 `/` 后追加 `/mcp`。留空时使用当前访问源（协议、主机和端口）。不要在 `API_URL` 里重复填写 `/mcp`。

| 场景           | 配置或访问方式                                          | 客户端地址示例                      |
| -------------- | ------------------------------------------------------- | ----------------------------------- |
| 同源访问       | `API_URL` 留空，从 `https://drive.example.com` 打开云盘 | `https://drive.example.com/mcp`     |
| 指定 API 地址  | `API_URL=https://api.example.com`                       | `https://api.example.com/mcp`       |
| 同源且指定前缀 | `API_URL=/api`，从 `https://drive.example.com` 打开云盘 | `https://drive.example.com/api/mcp` |
| 同机开发验证   | `API_URL` 留空，从 `http://127.0.0.1:3001` 打开云盘     | `http://127.0.0.1:3001/mcp`         |

- **无域名访问**时，Next.js 支持 `/mcp` 和 `/api/mcp`，均转发至 `API_INTERNAL_URL` 下的 `/mcp`。默认后端为 `http://127.0.0.1:3000`。直接连接后端用 `/mcp`。其他设备上的 `127.0.0.1` 指向该设备自身。
- **生产环境必须使用 HTTPS**。Nginx 将 `/mcp` 原路径转发给 API，将 `/api/mcp` 去掉 `/api` 前缀。两处均保留 `Authorization` 和 MCP 协议头，设置 `proxy_buffering off;` 与 `proxy_request_buffering off;`。可直接采用[部署指南中的 Nginx 配置](./deployment.md#推荐生产-nginx-反向代理配置)。修改项目的运行时环境变量后执行 `pm2 restart ecosystem.config.cjs`。
- **浏览器跨源访问**时，将实际发起请求的来源加入 `CORS_ORIGIN`，多个来源用英文逗号分隔，例如 `https://drive.example.com,https://assistant.example.com`。来源不含路径。生产环境建议只允许受信来源。预检使用 `OPTIONS`，允许的方法为 `POST`、`OPTIONS`。

| CORS 方向                    | 协议头                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 客户端可发送                 | `Authorization`、`Content-Type`、`Accept`、`Mcp-Protocol-Version`、`Mcp-Session-Id`、`Last-Event-ID`、`X-Request-Id` |
| 浏览器脚本可读取的额外响应头 | `Mcp-Protocol-Version`、`Mcp-Session-Id`、`WWW-Authenticate`、`X-Request-Id`                                         |

放行协议头不代表每次响应都包含它们。当前服务不签发会话标识，也不提供常驻 SSE 连接。

## 签发、保存与撤销凭据

**创始人管理员**和**普通管理员**都能在「MCP 接入」管理本人签发的凭据。**分享访问者**无法进入该页。

1. 点「新建凭据」，填写「凭据名称」（去掉首尾空白后 1–100 个字符），例如「笔记本 Cursor」。
2. 选择「只读」（`read`，默认）或「读写」（`readWrite`）。只读可以浏览、读正文和语义检索。
3. **访问范围默认是全文件空间。** 如需限制范围，点「选择文件夹」，进入目标文件夹，再点「选择此文件夹」。授权包括该文件夹和整棵子树。
4. 选择 7 天、30 天（默认）、90 天或永不过期，核对范围后点「生成凭据」。
5. 在「MCP 凭据已生成」弹窗点「复制令牌」或「复制含令牌的配置」，妥善保存后点「我已保存」。**明文仅显示一次**。页面常驻的「复制配置示例」只含占位符。

令牌持有者可以在授权范围内以签发者的权限调用工具。将令牌保存在密码管理器或客户端的安全存储中，不要放入聊天消息、截图、共享配置或版本库。丢失、泄露或停用时，在「我的 MCP 凭据」找到对应名称和脱敏前缀，点「撤销」并确认。下一次请求即被拒绝。更换授权范围或权限时，签发新凭据并撤销旧凭据。

| 设置页状态               | 含义与处理                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------ |
| 正常 `active`            | 凭据和绑定范围有效。若签发者被禁用，服务仍会拒绝请求。                                           |
| 文件夹在回收站 `trashed` | 暂停访问。在**回收站**恢复原**节点**，凭据仍有效时可继续使用。                                   |
| 原文件夹已失效 `invalid` | 原节点缺失、标识为空或类型已不是文件夹。永久清除后须重新签发，在相同路径新建同名文件夹不会重绑。 |
| 已过期 `expired`         | 有效期已到，重新签发并更新客户端。                                                               |
| 已撤销 `revoked`         | 无法恢复。仍需接入时重新签发。                                                                   |

绑定依据是原节点标识。原文件夹改名后，列表展示当前名称，在回收站中也一样。原节点缺失或类型异常时才显示签发时的名称。状态判断先看撤销，再看到期，最后检查绑定范围。

## 客户端配置

以下示例中的 `cloudstorage` 是客户端里的服务名称。将示例 URL 换成「复制地址」的结果，将 `<MCP_TOKEN>` 连同尖括号一起换成完整令牌。只在请求头中加一次 `Bearer ` 前缀。已有其他服务时，把新配置合并到原有配置中。

### 通用 Streamable HTTP

支持手填连接的客户端选择 **Streamable HTTP**，填写 URL 和请求头 `Authorization: Bearer <MCP_TOKEN>`。支持 `mcpServers`、`url` 和 `headers` 的客户端可使用设置页提供的 JSON 格式。

```json
{
	"mcpServers": {
		"cloudstorage": {
			"url": "https://drive.example.com/mcp",
			"headers": {
				"Authorization": "Bearer <MCP_TOKEN>"
			}
		}
	}
}
```

### Cursor

将下方配置放在个人配置 `~/.cursor/mcp.json`，或放在仅供当前项目使用的 `.cursor/mcp.json`。在启动 Cursor 的环境中设置 `CLOUDSTORAGE_MCP_TOKEN`，值只含令牌。保留示例中的变量引用，重启 Cursor 后在 MCP 设置中确认服务已启用。详见 [Cursor MCP 配置](https://cursor.com/docs/mcp)。

```json
{
	"mcpServers": {
		"cloudstorage": {
			"url": "https://drive.example.com/mcp",
			"headers": {
				"Authorization": "Bearer ${env:CLOUDSTORAGE_MCP_TOKEN}"
			}
		}
	}
}
```

### Codex CLI

在启动 Codex 的终端中设置 `CLOUDSTORAGE_MCP_TOKEN`，值只含令牌。以下 PowerShell 7.1 及以上版本的示例会隐藏输入。首次使用时添加服务，随后用 `codex mcp list` 检查配置。

```powershell
$env:CLOUDSTORAGE_MCP_TOKEN = Read-Host "粘贴 MCP 令牌" -MaskInput
codex mcp add cloudstorage --url https://drive.example.com/mcp --bearer-token-env-var CLOUDSTORAGE_MCP_TOKEN
codex mcp list
```

也可以直接编辑 `~/.codex/config.toml`，与添加命令二选一。配置中保存的是环境变量名。新终端需要重新提供变量，随后在同一终端启动 `codex`。详见 [Codex MCP 配置](https://developers.openai.com/codex/mcp/)。

```toml
[mcp_servers.cloudstorage]
url = "https://drive.example.com/mcp"
bearer_token_env_var = "CLOUDSTORAGE_MCP_TOKEN"
```

### dsh（DeepSeek Harness）

本机验证的 dsh `0.2.2-rc.3` 内置 MCP 客户端，可直接连接 Streamable HTTP。以 `web` profile 为例，将下面的 YAML 保存为本机的 `cloudstorage.yml`。把 URL 换成「复制地址」的结果，保留 `!!js` 表达式和其中的反引号。

```yaml
- insert:
    - id: mcp-cloudstorage
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: cloudstorage
        transport: streamable-http
        url: https://drive.example.com/mcp
        headers:
          Authorization: !!js "`Bearer ${process.env.CLOUDSTORAGE_MCP_TOKEN}`"
```

在该文件所在目录打开 PowerShell 7.1 或更高版本，输入完整令牌（不含 `Bearer ` 前缀），并在同一终端启动 dsh。只加载可信的补丁，`!!js` 会执行 JavaScript 表达式。

```powershell
$env:CLOUDSTORAGE_MCP_TOKEN = Read-Host "粘贴 MCP 令牌" -MaskInput
dsh web --patch ./cloudstorage.yml
```

`--patch` 仅对本次启动生效。若要每次启动都加载，改将上面的 `- insert:` 整项合并到 `$DSH_HOME/profiles/web/cordis.patch.yml` 的顶层列表（Windows 默认在 `%USERPROFILE%\.dsh\profiles\web\cordis.patch.yml`）。空列表 `[]` 可直接替换。重新提供环境变量后运行 `dsh web`，不要再叠加同一补丁。让客户端调用 `mcp__cloudstorage__list_directory` 核对授权范围。

### Claude Desktop

[远程自定义连接器](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp)从 Claude 的云端发起请求。仅在本机或内网可达的地址不能直接用于这种连接。云盘要求每个请求都带 Bearer 令牌，单填 URL 不足以完成鉴权。

如果需要从本机访问，或远程连接器无法设置该请求头，可以使用 Claude Desktop 的本地 MCP 配置，借助第三方 [mcp-remote](https://github.com/punkpeye/mcp-remote) 将本地 stdio 转为 Streamable HTTP。选择此方式前确认允许使用本地连接器、已安装 Node.js 且能运行 `npx`。桥接程序会接触令牌及工具结果，只使用可信版本。

1. 在 Claude Desktop 的「Settings → Developer → Edit Config」打开 `claude_desktop_config.json`。
2. 合并下面的配置。替换 URL 和 `AUTH_HEADER` 中的占位符，保留 `Authorization:${AUTH_HEADER}` 原样。此示例会将令牌明文写入本机配置，限制文件读取权限且不要同步或分享。
3. 完全退出并重新启动 Claude Desktop，在新对话中启用该服务的工具。

```json
{
	"mcpServers": {
		"cloudstorage": {
			"command": "npx",
			"args": [
				"-y",
				"mcp-remote",
				"https://drive.example.com/mcp",
				"--transport",
				"http-only",
				"--header",
				"Authorization:${AUTH_HEADER}"
			],
			"env": {
				"AUTH_HEADER": "Bearer <MCP_TOKEN>"
			}
		}
	}
}
```

`CLOUDSTORAGE_MCP_TOKEN` 和 `AUTH_HEADER` 仅是以上客户端示例使用的变量，无需加入云盘的 `.env`。

## 验证连接与调用约定

让客户端完成 MCP 初始化并执行 `tools/list`。服务端对只读凭据列出 **5 个工具**，对读写凭据列出 **11 个工具**。客户端自身的工具开关可能进一步限制可见范围。可用以下 `tools/call` 请求验证连通性，图形客户端也可以直接使用开头的自然语言指令。

```json
{
	"jsonrpc": "2.0",
	"id": 1,
	"method": "tools/call",
	"params": {
		"name": "list_directory",
		"arguments": { "path": "", "limit": 5 }
	}
}
```

- **相对路径**以授权起点为基准。若绑定「项目甲」，读取它下面的资料用 `会议/纪要.md`，不要再加 `项目甲/`。空字符串 `""` 表示授权起点。用 `/` 连接原始展示名，不做 URL 编码，不加首尾斜杠，不用空路径段、`.`、`..` 或反斜杠。单段名称最多 255 个字符。
- **指定目标**时，`path` 与 `nodeId` 二选一。`nodeId` 取自列表或详情返回的 `id`。即使知道标识，也无法访问授权范围外或回收站中的节点。
- **分页**时，`offset` 是从 0 开始的非负整数。收到 `nextOffset` 后，保留其余条件并将这个值作为下一次的 `offset`，直到它为 `null`。
- **读取结果**时，工具成功数据位于 `result.structuredContent`，`result.content[0].text` 也包含同一份 JSON 文本。若 `result.isError` 为 `true`，查看 `content[0].text` 的提示。下表中的示例只给出 `arguments` 部分。

## 只读浏览与正文读取

| 工具             | 参数示例                                                       | 用途及返回                                                                                                                                        |
| ---------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_directory` | `{"path":"","sort":"updatedAt","direction":"desc","limit":10}` | 列出文件夹的直接子节点，返回 `items` 和 `nextOffset`。                                                                                            |
| `get_file_info`  | `{"path":"会议/纪要.md"}`                                      | 获取单个文件或文件夹的元数据。                                                                                                                    |
| `search_files`   | `{"path":"会议","query":"纪要"}`                               | 递归搜索子树内的文件和文件夹，按展示名匹配，返回 `items` 和 `nextOffset`。必填 `query`，去掉首尾空白后 1–255 个字符，按字面子串匹配，忽略大小写。 |
| `read_file_text` | `{"path":"会议/纪要.md","unit":"line","limit":20}`             | 必须指定一个文件。按字符、行或**文档分块**分页，返回相对路径 `path` 和对应的正文或处理状态。                                                      |

前三个工具都可以省略 `path` 和 `nodeId`，从授权起点开始。`list_directory` 与 `search_files` 的起点必须是文件夹，支持 `sort`（默认 `name`，也可选 `size`、`createdAt`、`updatedAt`）、`direction`（默认 `asc`，另可选 `desc`）、`offset`（默认 0）和 `limit`（1–100，默认 50）。

列表中的每项和节点详情包含 `id`、`path`、`name`、`type`、`size`（字节）、`mimeType`、`extension`、`createdAt`、`updatedAt`、`indexStatus`。文件夹的 `indexStatus` 为 `null`，文件可能为 `unindexed`、`pending`、`indexing`、`ready`、`failed` 或 `skipped`。全文件空间的虚拟起点没有节点，`get_file_info` 在此只返回 `{"id":null,"name":"","path":"","type":"folder","indexStatus":null}`。

### 纯文本、Markdown 和代码

`read_file_text` 要求受支持的 UTF-8 文本。默认 `unit: "character"`，每页 4000 个 Unicode 字符。选 `unit: "line"` 时默认每页 100 行，保留换行符。两种模式的 `limit` 均为 1–16384，返回 `path`、`text`、`unit`、`nextOffset`。若提示「本页过长」，减少行数或改用字符分页。

### PDF 与 DOCX

例如 `{"path":"会议/方案.pdf","unit":"chunk","offset":0,"limit":2}`。只能按文档分块读取，`unit` 可省略，`limit` 为 1–50，默认 8。本文中 1 MB 按 1,048,576 字节计算。

1. **先查已有文档索引。** 状态为 `ready` 且存在文档分块时直接复用，返回 `source: "index"`。即使已更换向量化模型或关闭 AI，也能复用。对 `skipped`，仅当结构化原因 `skip_reason` 为 `size_exceeded` 且文件不超过 5 MB 时进入下一步。其他情况返回 `status: "skipped"` 和 `reason`，不重复解析或入队，包括无文本层扫描件（`no_text_layer`）、历史原因未知（空值）及超过 5 MB 的已跳过文档。
2. **不超过 5 MB 时本地提取。** 未命中可用分块且通过上一步检查的文档，由 API 每个进程一次只提取一份，获得许可后再复核权限与索引。返回 `source: "local"`，本次提取不调用外部模型。例如后台上限是 1 MB 时，2 MB PDF 即使因体积被 Worker 跳过，关闭 AI 后仍可本地读取。
3. **超过 5 MB 时后台处理或拒收。** 未索引文档不在 API 进程解析。只有 AI 已启用、向量化模型就绪、文件不超过后台上限 `retrieval.maxFileSizeMb`（默认 20 MB）且未被跳过时，才按节点去重提交后台任务。收到 `status: "pending"` 和 `message` 后稍等，再用原参数读取。条件不满足时查看错误提示。

有正文时返回 `path`、`source`、`unit: "chunk"`、`chunks`、`nextOffset` 和 `overlapHint`。每块包含 `chunkIndex`、`content` 和 `locator`，可通过 PDF 的 `pageStart`、`pageEnd` 或 DOCX 的 `paragraphStart`、`paragraphEnd` 定位。相邻文档分块默认可能重叠 80 个字符，引用时保留边界，直接拼接可能重复。

> **数据去向**　本地提取零外发仅指云盘 API 不调用外部模型。正文仍会返回给客户端。即使使用只读凭据，读取大文档也可能触发后台向量化，正文可能发送到配置的模型服务。接入前请确认客户端和模型服务都适合处理这批资料。

## 语义检索

`semantic_search` 按内容检索相关段落，结合向量和关键词。必填 `query`（去掉首尾空白后 1–4000 个字符）。省略目标时，**检索作用域**覆盖凭据允许的范围。可以用 `path` 或 `nodeId` 缩小到子文件夹或单个文件，始终排除回收站。

```json
{ "query": "项目验收需要哪些材料？", "path": "会议" }
```

返回 `hits` 数组，每项包含 `path`、`excerpt`（摘录）、`locator`（定位信息）和 `score`（融合得分）。可用返回的 `path` 调用 `read_file_text` 核对上下文。

**创始人管理员**在「AI 模型」（`/admin/ai`）启用 AI 并配置向量化模型即可，无需配置对话模型。只检索与当前向量化模型及维度匹配的就绪文档索引。AI 未就绪会使检索报错，普通浏览和读写仍可使用。模型探活、数据外发范围和存量文档重建见 [AI 私有文档问答部署与配置](./ai-rag.md)。

## 受控写入

仅 `readWrite` 凭据能调用以下六个工具。只读凭据的 `tools/list` 隐藏它们，直接发起 `tools/call` 也会被拒绝。

| 工具              | 参数示例                                                           | 行为                                                                                 |
| ----------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `create_folder`   | `{"path":"整理结果"}`                                              | 必填新文件夹的相对路径。父文件夹须存在，同名失败。                                   |
| `write_text_file` | `{"path":"整理结果/摘要.md","content":"待核对","conflict":"fail"}` | 必填 `path` 和 `content`，父文件夹须存在。UTF-8 编码后最多 1 MB。`conflict` 可省略。 |
| `rename_node`     | `{"path":"整理结果/摘要.md","newName":"周报.md"}`                  | 指定源节点和新展示名 `newName`，不改变所在文件夹。与其他节点同名时失败。             |
| `move_node`       | `{"path":"整理结果/周报.md","targetParentPath":""}`                | 指定源节点和已存在的目标文件夹。目标中已有其他同名节点时失败。                       |
| `copy_node`       | `{"path":"周报.md","targetParentPath":"整理结果"}`                 | 复制文件或整棵文件夹子树，同名自动加后缀保留两份。                                   |
| `delete_node`     | `{"path":"整理结果/周报.md"}`                                      | 仅将指定节点及其子树移入回收站。                                                     |

前两项用 `path` 指定新路径。后四项用 `path` 或 `nodeId` 指定源节点，不能把授权起点本身作为源。移动、复制另须从 `targetParentPath` 和 `targetParentId` 中选一个，`targetParentPath: ""` 表示授权起点。不能将文件夹移动或复制到自身及其子树内。

**同名写入**只通过 `write_text_file` 的 `conflict` 控制。

- `fail`（默认）拒绝写入，保留原节点。
- `keepBoth` 自动为新文件加后缀，例如 `摘要 (1).md`。
- `overwrite` 将同名旧节点移入回收站，再创建新文件。**若同名的是文件夹，其子树也会一起移入回收站**。旧对象仍占用配额，覆盖前先用 `get_file_info` 核对目标。

六个工具成功时返回 `id`、`name`、`type`、`path` 和 `size`。删除返回移入回收站前的相对路径。写入与复制在新增物理字节前检查**配额**，复制按计划总字节数检查容量、按最大单文件检查上传上限。**只读窗口**内全部写入暂停。签发、撤销和成功写入均写入**审计日志**，**创始人管理员**可在 `/admin/audit` 按 MCP 来源、凭据标识和操作者追溯。

## 常见问题与排障

| 现象                                                   | 处理方法                                                                                                                                                                      |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401，提示「MCP 凭据无效」                         | 检查请求头是否带完整令牌，是否误留占位符、重复 `Bearer` 前缀或只复制了脱敏前缀。确认客户端进程能读取环境变量。已过期或已撤销时重新签发。                                      |
| HTTP 403，提示「MCP 授权不可用」                       | 核对签发者是否被禁用、原文件夹是否在回收站、缺失或类型异常。恢复原节点或重新指定范围签发凭据。                                                                                |
| HTTP 403，提示「不允许该来源访问 MCP」                 | 检查请求中的 `Origin` 与 `CORS_ORIGIN` 是否匹配，包括协议和端口。`Origin: null` 不受支持。                                                                                    |
| 浏览器直接打开地址得到 401 或 405                      | 地址用于协议调用。通过客户端携带令牌发起 `POST`，不要用地址栏的 `GET` 判断服务状态。                                                                                          |
| 「节点不存在或不在 MCP 授权范围内」                    | 重新执行 `list_directory`，使用返回的相对路径或节点标识。确认节点仍在授权子树且未进入回收站。                                                                                 |
| 看不到写工具或提示凭据只读                             | 查看「我的 MCP 凭据」中的权限。确需写入时为指定文件夹签发读写凭据，替换客户端配置并重新连接。                                                                                 |
| 同名写入失败、空间不足或同步期间只读                   | 同名时换展示名或使用 `keepBoth`。检查系统和默认连接的配额。等待排队、执行或暂停的**同步任务**结束后重试。                                                                     |
| 超过 5 MB 的 PDF 提示稍后重试、AI 未启用或超过后台上限 | 用 `get_file_info` 查看 `indexStatus`。若长期等待，检查 Worker 与 Redis。由创始人管理员核对 AI 开关、向量化模型与后台上限。对已因大小跳过的文件，调高上限后手动重建文档索引。 |
| `semantic_search` 报错或返回空列表                     | 报错时核对向量化模型接口地址、模型标识、密钥和维度（当前为 1024）。空列表表示未命中，检查检索作用域、文档索引状态和当前模型是否匹配。                                         |

进一步了解[领域术语](../GLOSSARY.md)和 [MCP 架构决策](./adr/0020-mcp-stateless-http-and-path-sandbox.md)。
