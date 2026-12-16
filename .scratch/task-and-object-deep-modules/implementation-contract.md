# 实现契约：任务与对象深模块（工单 01–06 共用）

本文件把 spec.md、ADR-0018 与六张工单里跨工单的接口、错误码与适配器边界固定下来；规格与工单仍是验收依据。
实现可以调整内部文件拆分，但下列导出名、方法语义、错误码与状态规则必须一致，方便 04/05 并发开发与最终评审。

## 1. 模块位置与公开导出

- `packages/api/src/objects.ts`（顶层转发 `export * from "./objects/index"`）与 `packages/api/src/objects/` → `@cloudstorage/api/objects`（对象深模块）
- `packages/api/src/archives.ts`（顶层转发）与 `packages/api/src/archives/` → `@cloudstorage/api/archives`（归档任务深模块，zip + extract）
- `packages/api/src/sync.ts`（顶层转发）与 `packages/api/src/sync/` → `@cloudstorage/api/sync`（同步任务深模块）
- 沿用既有 `uploads.ts`/`webdav.ts` 的引用约定：`packages/api` 的 exports `./*` 映射到 `./src/*.ts`，因此顶层转发文件必须存在。
- 三个模块均为“工厂 + 普通依赖对象”构造，不依赖 Hono、oRPC、BullMQ、ioredis、`ApiContext`。
- 旧执行导出（`runZipTask`、`runExtractTask`、`runSyncTask`、`runThumbnail`）删除，不保留兼容转发。
- `lib/objects.ts` 保留连接查询（`getConnection`/`getDefaultConnectionOrThrow`）、只读窗口（`isWriteBlocked`/`assertWritable`）；其中未被引用的放置辅助（`activePlacementForNode`/`placementsForNodes`/`listActiveFileNodes`）删除。
- `lib/nodes.ts` 的通用节点查询（`getNodeById`/`getActiveNode`/`getFolder`/`getChildren`/`findActiveChildByName`/`buildBreadcrumb`/`getDefaultConnection`/`getStorageUsage`/`getConnectionUsage`/`evaluateUploadQuota`/`assertUploadAllowed`/`sortNodes`）保持原位；`collectSubtreeIds` 删除，由对象模块的仅节点标识遍历替代。
- `file-space.ts` 的提交路径（`commitFile`/`ensureFolderPath`）、连接查询、只读窗口、配额与缩略图入队行为保持原位；只把子树遍历与缩略图资格判断改为调用对象模块。

## 2. 对象深模块 `@cloudstorage/api/objects`

```ts
export type ObjectModuleDeps = {
  db: Database;
  storage: StorageService;
  now?: () => Date;
};

export type ObjectErrorCode =
  | "node_not_found"    // 节点不存在
  | "node_deleted"      // 节点已软删
  | "not_a_file"        // 节点不是文件
  | "placement_missing" // 文件节点没有活跃对象放置
  | "object_read_failed"  // 存储读取/stat 失败或对象不存在
  | "object_write_failed" // 存储写入失败
  | "pack_aborted";     // packZip 因 shouldContinue=false 主动中止

export class ObjectError extends Error { readonly code: ObjectErrorCode }
export function isObjectError(error: unknown): error is ObjectError;

export type PackZipRoot = {
  id: string;
  /** ZIP 内根显示名：文件根作为条目名，文件夹根作为子路径前缀；省略时用节点自身 name */
  name?: string;
  /** 文件夹根是否显式写入 `<name>/` 目录条目（数据面为 true；归档任务为 false） */
  includeDirectoryEntry?: boolean;
};

export type PackZipSkipped = {
  id: string | null;
  path: string | null;
  reason: "node_missing" | "deleted" | "placement_missing";
};

export type PackZipInput = {
  roots: PackZipRoot[];
  shouldContinue?: () => Promise<boolean> | boolean;
  onProgress?: (event: { processed: number; total: number; path: string }) => void | Promise<void>;
  onSkipped?: (entry: PackZipSkipped) => void;
};

export type ThumbnailResult =
  | { status: "generated"; path: string }
  | { status: "skipped"; reason: "node_missing" | "deleted" | "not_file" | "not_image" | "svg" | "placement_missing" };

export type ObjectModule = {
  // 放置定位
  findActivePlacement(nodeId: string): Promise<{ placement: ObjectPlacementRow; connection: StorageConnectionRow } | null>;
  /** 某连接上全部活跃放置及未删除节点（保留查询顺序）；sync.start 据此按节点首次出现去重 */
  listActiveFilePlacements(connectionId: string): Promise<{ node: DriveNodeRow; placement: ObjectPlacementRow }[]>;
  resolveFile(nodeId: string): Promise<{ node: DriveNodeRow; placement: ObjectPlacementRow; connection: StorageConnectionRow }>;
  statFile(nodeId: string): Promise<{ node: DriveNodeRow; placement: ObjectPlacementRow; connection: StorageConnectionRow; stat: ObjectStat | null }>;
  // 内容读取/写入/哈希
  readObject(nodeId: string, range?: ObjectRange): Promise<{ node: DriveNodeRow; placement: ObjectPlacementRow; connection: StorageConnectionRow; object: GetObjectResult }>;
  statObjectByKey(connectionId: string, objectKey: string): Promise<ObjectStat | null>;
  readObjectByKey(connectionId: string, objectKey: string, range?: ObjectRange): Promise<GetObjectResult>;
  writeObject(input: {
    connectionId: string;
    objectKey: string;
    body: ByteSource;
    contentType?: string | null;
    contentLength?: number | null;
  }): Promise<{ size: number; checksum: string }>; // 流式 SHA-256 + 写入目标存储
  hashStream(stream: Readable): Promise<string>;     // 流式 SHA-256（hex）
  // 子树遍历（唯一实现）
  collectPathEntries(rootIds: string[]): Promise<{ id: string; path: string }[]>;
  collectNodeIds(rootIds: string[], options?: { includeDeleted?: boolean }): Promise<string[]>;
  // ZIP 打包（唯一实现）
  packZip(input: PackZipInput): Promise<Readable>;
  // 缩略图（资格、路径、生成）
  isThumbnailEligible(mimeType: string | null | undefined): boolean;
  thumbnailPath(nodeId: string): string; // `<storage.rootDir>/.thumbnails/<nodeId>.webp`
  generateThumbnail(nodeId: string): Promise<ThumbnailResult>;
  // 同步执行时的目标对象放置登记
  ensureTargetPlacement(input: {
    nodeId: string;
    connectionId: string;
    objectKey: string;
    size: number;
    checksum: string | null;
  }): Promise<"created" | "existing">;
};

export function createObjectModule(deps: ObjectModuleDeps): ObjectModule;
// 供 file-space 事务内使用（保留 tx/executor 参数）；
export function collectSubtreeNodeIds(
  db: Pick<Database, "select">,
  rootIds: string[],
  options?: { includeDeleted?: boolean },
): Promise<string[]>;
export function isThumbnailEligible(mimeType: string | null | undefined): boolean;
```

规则：

- **单一实现**：活动放置定位、对象内容读写、流式哈希、子树遍历、ZIP 打包、缩略图资格/路径/生成、同步目标放置登记只在 `objects/` 中实现。对象模块不导入任务表、不导入 `archives/` 或 `sync/`。
- **子树遍历**：唯一走查实现读取全部直接子节点；默认只返回活跃节点（已删除根/子节点不进入结果，遇到已删除子节点不下钻）；`includeDeleted: true` 返回完整子树（含已删除根/子节点并继续下钻，供回收站恢复与彻底清理使用）。路径形态：根文件 → `name`；根文件夹 → 后代文件 `<rootName>/...`，根文件夹自身不产生条目。packZip 走查时对已删除子节点调用 `onSkipped({ id, path, reason: "deleted" })` 且不再下钻。
- **packZip**：
  - 根条目按 `roots[].name` 生成路径；文件夹根若 `includeDirectoryEntry: true` 先写入 `<name>/` 空目录条目；根文件条目名为 `name`。归档任务（`includeDirectoryEntry: false`）保持旧 worker 命名；数据面（`true`）保持旧 data-plane 命名与根文件夹条目。
  - 先收集条目并解析放置；已删除/不存在节点与无活跃放置的条目跳过并调用 `onSkipped`。对进入打包的条目先 `statObject` 预检：对象不存在或 stat 失败抛 `ObjectError("object_read_failed")`（保证数据面能在发响应前映射错误）；之后流式 `getObject` 失败同样中止打包并让流报错。
  - `shouldContinue` 在每个条目边界（含目录条目后的文件条目）调用；返回 false 时中止打包、流以 `ObjectError("pack_aborted")` 报错，不产生“完整”ZIP。
  - `onProgress` 每个候选文件条目处理完调用一次（`processed` 含跳过项，`total` 为候选总数）。
  - 输出 Node `Readable`；对象模块不读任务表、不轮询任务状态。
- **缩略图**：资格判断为 `mimeType` 以 `image/` 开头且不等于 `image/svg+xml`；生成前跳过不存在/已删除/非文件/非图片/SVG/无放置（返回 `skipped` 且不抛错）；路径仍为 `join(storage.rootDir, ".thumbnails", `${nodeId}.webp`)`，生成参数仍为 `sharp().rotate().resize({ width: 320, height: 320, fit: "inside" }).webp({ quality: 78 })`，临时文件 + rename，失败清理临时文件并抛出。
- **缩略图入队**：`file-space` 的提交/复制入队行为不变，但资格判断改为导入对象模块的 `isThumbnailEligible`。
- **读失败策略**：`statFile`/`readObject`/`readObjectByKey`/`statObjectByKey` 中适配器异常包装为 `object_read_failed`；`writeObject` 异常包装为 `object_write_failed`；`resolveFile` 的节点/类型/放置错误按上表抛稳定码；`hashStream` 的流错误包装为 `object_read_failed`。对象模块不静默吞错。
- **错误分类（业务失败 vs 基础设施异常）**：`ObjectError` 一律是业务失败（任务模块记为条目/任务 failed，数据面按码映射）；数据库、连接查询、适配器初始化（`storage.adapterFor`）等基础设施异常保持普通 `Error` 向上抛，交给队列按现有策略重试。
  - `statObjectByKey`/`readObjectByKey` 只包装适配器调用错误与缺失连接；其 DB 查询或 `adapterFor` 抛出的普通错误不包装。
  - `packZip` 预检直接调用 `statObjectByKey`，不再二次 `wrapReadError`，普通基础设施错误原样抛出；打包阶段 `readObjectByKey` 的 catch 直接 `fail(error)`（适配器读取错误已包装，DB/连接等保持普通 `Error`）；源流 `onSourceError` 仍把流错误包装为 `object_read_failed`。

## 3. 归档任务深模块 `@cloudstorage/api/archives`

```ts
export type ArchiveTaskModuleDeps = {
  db: Database;
  storage: StorageService;
  queue: QueuePort;
  now: () => Date;
};

export type ArchiveErrorCode =
  | "task_not_found"     // 任务不存在或不属于当前用户（路由映射 404 "任务不存在"）
  | "node_not_found"     // 创建/解压的源节点不存在或已删除（404 "文件或文件夹不存在"）
  | "invalid_name"       // 归档名不合法（400，保留 validateNodeName 文案）
  | "invalid_source"     // 解压源不是 ZIP 文件（404 "只能解压 ZIP 文件"）
  | "read_only"          // 只读窗口（403 "文件空间正在同步，暂时处于只读状态"）
  | "status_not_allowed" // 当前状态不允许该迁移（409，文案见下）
  | "queue_unavailable" // 入队失败（500 "后台任务队列不可用，请检查 Redis 配置"）
  | "create_failed";     // 任务行插入失败（500 "归档任务创建失败" / "解压归档创建失败"）

export class ArchiveError extends Error { readonly code: ArchiveErrorCode }
export function isArchiveError(error: unknown): error is ArchiveError;

export type ArchiveTaskModule = {
  createZip(input: { userId: string; nodeIds: string[]; name?: string | null }): Promise<ArchiveTaskRow>;
  createExtract(input: { userId: string; nodeId: string }): Promise<ArchiveTaskRow>;
  cancel(input: { taskId: string; userId: string }): Promise<ArchiveTaskRow>;
  retry(input: { taskId: string; userId: string }): Promise<ArchiveTaskRow>;
  execute(taskId: string): Promise<ArchiveTaskRow | null>;
};

export function createArchiveTaskModule(deps: ArchiveTaskModuleDeps): ArchiveTaskModule;
```

状态与契约：

- 合法状态：`queued | running | completed | failed | cancelled`（不改状态集合、不改表结构）。
- **创建**：
  - zip：`assertWritable` → 校验所有 `nodeIds` 活跃（缺失/软删 → `node_not_found`）；`parentId` 取首个节点；名称 `input.name?.trim() || archive-<now 毫秒>.zip`，不以 `.zip` 结尾则追加；过 `validateNodeName`（其 ORPC 错误包装为 `invalid_name`）。
  - extract：`assertWritable` → 源节点活跃、是文件且名以 `.zip` 结尾（否则 `invalid_source`）；`name = node.name.slice(0, -4) || extract-<now 毫秒>`。
  - 任务 id 规则不变：zip/extract 仍为 `crypto.randomUUID().replace(/-/g, "")`；队列名/载荷/jobId 不变：zip → `archive.zip` / `{ taskId }` / `archive_<taskId>`；extract → `archive.extract` / `{ taskId }` / `extract_<taskId>`。插入任务行未返回时抛 `create_failed`（路由映射 internalError），文案分别为「归档任务创建失败」「解压归档创建失败」。
  - 入队失败：任务置 `failed`、`error = "后台任务队列不可用"`、`updatedAt/finishedAt` 为当前时间，抛 `ArchiveError("queue_unavailable", "后台任务队列不可用，请检查 Redis 配置")`。
  - 写命令返回更新后的任务行。
- **取消**：仅 `queued | running` 可取消（非终态）；条件更新 `WHERE id=? AND status IN ('queued','running')` 置 `cancelled`、`error="用户已取消"`、`finishedAt=now`、`updatedAt=now`。终态（completed/failed/cancelled）抛 `status_not_allowed("任务已结束，不能取消")`；条件更新未命中（并发下已被取消或收尾）时重读并抛 `status_not_allowed("任务已结束，不能取消")`，不把并发终态掩盖为成功。
- **重试**：仅 `failed | cancelled` 可重试；条件更新 `WHERE id=? AND status IN ('failed','cancelled')` 置 `queued`、`progress=0`、`error=null`、`finishedAt=null`、`updatedAt=now`；其他状态抛 `status_not_allowed("只有失败或已取消的任务可以重试")`。入队 jobId 不变：`<type>_<taskId>_<now 毫秒>`；入队失败同创建（任务置 failed 并抛 `queue_unavailable`）。
- **执行（整任务）**：仅 `queued | running` 进入执行；`queued` 条件更新为 `running, progress=5`（`WHERE status='queued'`）；`running` 视为队列重试继续。其他状态直接返回当前行（不执行、不覆盖）。
  - zip：用对象模块 `collectPathEntries`/子树 + `packZip({ shouldContinue: 重读任务状态 })}` 打包；`shouldContinue` 在 `queued/running` 返回 true，否则 false；进度由模块写回（初值 5，打包中最多 90，完成 100）；打包到临时文件后通过对象模块 `writeObject`（流式 SHA-256）上传默认连接，`FileSpace.commitFile`（keepBoth）提交结果；ZIP 命名与结果节点行为不变。
  - extract：通过对象模块读取源 ZIP 对象、`writeObject` 写入解压对象并返回哈希、`FileSpace.ensureFolderPath/commitFile` 提交；路径穿越校验、符号链接跳过、`MAX_ENTRIES=10_000`、`MAX_TOTAL_BYTES=50GB`、`MAX_RATIO=100`、同名冲突 `keepBoth`、根目录 `appendUniqueSuffix` 命名全部保持原实现逻辑；在每个条目边界重读状态，`cancelled` 时 drain 当前条目后停止并释放解析流。
  - 收尾：完成/失败写入一律条件更新 `WHERE id=? AND status IN ('queued','running')`；条件未命中（被取消或暂停）时绝不覆盖终态，重读后返回当前行。`cancelled` 任务保持 `cancelled` 与 `error="用户已取消"`；`pack_aborted` 且任务已取消时正常返回，不记为失败。
  - **业务失败 vs 基础设施异常**：zip 执行中根/子节点缺失或已删除、无活跃放置属于跳过（`onSkipped`），不记失败；全部候选条目都被跳过时产出空 ZIP 并完成。zip 的 `packZip` 调用与 `pipeline` catch 仅在 `isObjectError(error)` 时记业务失败：`pack_aborted` 返回当前行，其余 `ObjectError`（对象读取/流式传输失败等）→ 条件更新为 `failed`（`error` 截断 500 字）并正常返回任务行；普通 `Error`、数据库错误、对象模块未包装的基础设施异常（含预检阶段 `adapterFor`/DB 错误）必须向上抛出，不能记 failed。zip 结果对象上传（`writeObject`）失败继续以 `object_write_failed` 上抛；`commitFile` 仅控制面业务拒绝转 failed，其余异常上抛。extract 的源节点/放置缺失、对象读写失败（`ObjectError`）、解压/打包失败、ZIP 限制等业务失败 → 条件更新为 `failed` 并正常返回任务行；数据库等异常经 `tagInfra` 标记后上抛，交给 BullMQ 现有重试策略。
  - 进度只由模块写回；适配器不改状态/计数。

## 4. 同步任务深模块 `@cloudstorage/api/sync`

```ts
export type SyncTaskModuleDeps = {
  db: Database;
  storage: StorageService;
  queue: QueuePort;
  now: () => Date;
};

export type SyncErrorCode =
  | "task_not_found"      // 404 "同步任务不存在"
  | "connection_not_found"// 404 "源连接不存在" / "目标连接不存在"
  | "invalid_connection"  // 400 "源连接和目标连接不能相同"
  | "status_not_allowed"  // 409
  | "queue_unavailable";  // 500 "后台任务队列不可用，请检查 Redis 配置"

export class SyncError extends Error { readonly code: SyncErrorCode }
export function isSyncError(error: unknown): error is SyncError;

export type SyncTaskModule = {
  start(input: { sourceConnectionId: string; targetConnectionId: string; createdById?: string | null }): Promise<SyncTaskRow>;
  pause(input: { taskId: string }): Promise<SyncTaskRow>;
  resume(input: { taskId: string }): Promise<SyncTaskRow>;
  cancel(input: { taskId: string }): Promise<SyncTaskRow>;
  retryFailed(input: { taskId: string }): Promise<SyncTaskRow>;
  execute(taskId: string): Promise<SyncTaskRow | null>;
};

export function createSyncTaskModule(deps: SyncTaskModuleDeps): SyncTaskModule;
```

状态与契约：

- **start**：源/目标连接存在且不同（`invalid_connection`）；源条目由对象模块 `listActiveFilePlacements(sourceConnectionId)` 查询（源连接上 `status=active` 且节点未删除的 `{ node, placement }`），按节点首次出现去重，保持条目全集/去重/顺序语义与旧实现一致；任务 id 仍为 `newId("sync")`；在同一事务创建 `sync_tasks`（`queued`，`total = 去重后的源活跃放置文件节点数`）与 `sync_items`（`pending`，按节点去重，字段与现实现一致）；入队 `sync.run` / `{ taskId }` / `sync_<taskId>`；入队失败把任务置 `failed`、`error="后台任务队列不可用，请检查 Redis"`、`finishedAt=now` 并抛 `queue_unavailable("后台任务队列不可用，请检查 Redis 配置")`。返回任务行。
- **pause**：仅 `queued | running`；条件更新 `WHERE status IN ('queued','running')` 置 `paused`、`updatedAt=now`；否则 `status_not_allowed("只有排队或执行中的同步任务可以暂停")`。
- **resume**：仅 `paused`；条件更新 `WHERE status='paused'` 置 `queued`、`error=null`、`finishedAt=null`、`updatedAt=now`；入队 `sync.run`/`{taskId}`/`sync_<taskId>`（jobId 规则不变；同 id 的已完成/失败 job 由 BullMQ 适配器在入队前清理，避免原生去重导致恢复后不执行）；入队失败置 failed + finishedAt + 原错误文案并抛 `queue_unavailable`；否则 `status_not_allowed("只有已暂停的同步任务可以恢复")`。
- **cancel**：仅 `queued | running | paused`；条件更新置 `cancelled`、`updatedAt/finishedAt=now`；已完成/失败/已取消等抛 `status_not_allowed("任务已结束，不能取消")`。
- **retryFailed**：仅 `failed`；事务内把该任务 `failed` 条目重置为 `pending, error=null`，从条目重算 `completed(copied)/failed=0/conflicts(conflict)` 与进度；任务置 `queued`、`error=null`、`finishedAt=null`、`updatedAt=now`；入队 `sync.run`/`{taskId}`/`sync_<taskId>`（jobId 规则不变；同 id 终态 job 由 BullMQ 适配器清理）；入队失败置 failed + finishedAt 并抛 `queue_unavailable`；否则 `status_not_allowed("只有失败的同步任务可以重试失败项")`。
- **execute**：仅 `queued | running` 执行；`queued` 条件更新为 `running`；`paused/cancelled/completed/failed` 直接返回当前行。
  - 连接不存在 → 置 `failed`、`error="同步连接不存在"`、`finishedAt=now` 正常返回。
  - 只处理 `pending` 条目；每个条目边界重读任务状态，`paused` 或 `cancelled` 立即停止后续条目（条目边界生效）。恢复后只处理剩余 `pending`。
  - 目标对象已存在：若 `item.checksum` 非空，读目标对象流式哈希比较；不一致 → 条目 `conflict`、`error="目标对象校验和不一致，未自动覆盖"`、不覆盖、不登记放置；一致（或源无校验和）→ 条目 `copied`，对象模块 `ensureTargetPlacement` 幂等登记（已有活跃放置不重复插入）。
  - 目标对象不存在：对象模块读取源对象（缺失 → 条目 failed）、流式复制到目标（`writeObject` 得到实际哈希）；若源有校验和且实际哈希不一致 → 条目 `conflict`、`error="复制后校验和不一致"`、不登记放置；否则 `copied` + 登记放置。
  - 仅 `isObjectError(error)` 的业务失败（对象读取/写入、`hashStream` 流错误包装的 `object_read_failed`、目标校验/放置等对象模块稳定错误）→ 该条目 `failed`，`error` 截断 500 字；数据库/基础设施异常（`ensureTargetPlacement` 的 DB 写入、`requireConnection`/连接查询 DB 错误、`adapterFor` 初始化错误等非 `ObjectError`）必须向上抛出，不能吞成条目失败或任务失败。
  - 计数每次从逐项状态重算：`completed = copied 数`、`failed = failed 数`、`conflicts = conflict 数`，写回现有列；进度 `min(99, floor((completed+failed+conflicts)/max(1,total)*100))`（完成后 100）。
  - 收尾：重读任务；`cancelled` 保持不动并返回；`paused` 只写回重算的计数/进度（不改状态、不写 finishedAt）并返回；否则条件更新 `WHERE status IN ('queued','running')`：`failed > 0` → `failed`、`error="部分文件同步失败，请查看逐项诊断"`、进度 `min(99, ...)`；否则 `completed`、`progress=100`、`error=null`（冲突不算失败）；写 `finishedAt=now`。条件未命中时重读返回当前行，绝不把已暂停/已取消覆盖为完成。
- **只读窗口**：仍由 `sync_tasks` 的 `queued/running/paused` 决定；`storage.status`、`isWriteBlocked`、`assertWritable` 不搬进任务模块；`storage.setDefault(sync: true)` 也改走 `sync` 模块 `start`。

## 5. 适配器边界

- **worker（`apps/server/src/worker.ts`）**：导出 `handleWorkerJob(deps: Services, job: { name: string; data?: unknown }): Promise<void>` 作为唯一分发入口（`startWorker` 调它）；负责按任务名构造模块并调用，不写任务表、不判断状态、不读对象。`handleWorkerJob` 让模块抛出的基础设施异常冒泡给 BullMQ；业务失败由模块记录并正常返回。`archive.zip` / `archive.extract` → `createArchiveTaskModule(...).execute(taskId)`；`sync.run` → `createSyncTaskModule(...).execute(taskId)`；`thumbnail.generate` → `createObjectModule(...).generateThumbnail(nodeId)`；清理任务沿用 `FileSpace`；保留 `runTrashCleanup` 导出供现有测试直接调用，并纳入 `handleWorkerJob`。删除 `runZipTask`/`runExtractTask`/`runSyncTask`/`runThumbnail` 导出；旧测试改为模块调用或 `handleWorkerJob`。必须保留 `new Worker("cloudstorage"` 字面量（preflight 用它解析队列名）。
- **队列适配器（`apps/server/src/services.ts`）**：`BullQueueAdapter.enqueue` 不改 jobId 规则；当传入 `jobId` 且同 id 既有 BullMQ job 处于 `completed`/`failed` 状态时，先 `remove` 再 `add`；`waiting`/`active`/`delayed` 保持 BullMQ 原生去重语义。超时、日志与错误处理风格沿用原实现。这样同步 `start/resume/retryFailed` 均可用 `sync_<taskId>` 让恢复/重试真正重新执行。
- **data-plane（`apps/server/src/data-plane.ts`）**：文件读取（`streamNodeContent`，同时服务 WebDAV）改走对象模块 `statFile`/`readObject`；Range/ETag/内容/响应头保持不变。缩略图路由用对象模块的 `thumbnailPath`。删除 `filePlacement`/`collectFilesUnder`/`buildZipStream` 与本地 `archiver` 导入；ZIP 下载/分享 ZIP 统一调用对象模块 `packZip`（`includeDirectoryEntry: true`）并转成 Web 流。`ObjectError` 映射：`node_not_found`/`placement_missing` → 404 + 既有文案；`node_deleted` → 410 GONE；`not_a_file` → 400 + 既有文案；`object_read_failed` → 500 JSON `{ error: "INTERNAL_SERVER_ERROR", message: "服务器处理请求失败" }`（发响应前失败时）。分享路由同样把对象模块错误映射为既有错误体，不泄漏内部细节。
- **routers**：`archives.ts` 只保留鉴权、输入校验、列表/查询、序列化与 `ArchiveError` → ORPC 映射（`task_not_found/node_not_found/invalid_source` → `notFound`；`invalid_name` → `badRequest`；`read_only` → `forbidden`；`status_not_allowed` → `conflict`；`queue_unavailable`/`create_failed` → `internalError`），不直接写 `archive_tasks`、不入队、不读节点。`create` 返回 `{ task }`、`extract` 返回 `{ task }`、`cancel` 仍返回 `{ ok: true as const }`、`retry` 返回 `{ task }`。`storage.ts` 的 `sync.*` 与 `setDefault` 只做校验、查询、序列化与 `SyncError` 映射（`task_not_found/connection_not_found` → `notFound`；`invalid_connection` → `badRequest`；`status_not_allowed` → `conflict`；`queue_unavailable` → `internalError`），不直接写 `sync_tasks`/`sync_items`、不入队；响应形状不变（`start` 等返回 `{ task }`，`pause/resume/cancel/retryFailed` 返回 `{ task }`，`setDefault` 返回 `{ connection, syncTask }`）。`storage.ts` 的 `list/get/status` 查询保留。
- 队列名、载荷、jobId、任务 id 规则、数据库 schema、oRPC/HTTP 响应形状、ZIP 命名、缩略图路径均不变；无新迁移。
- **依赖归属**：工单 01 一次性把 `archiver`、`sharp`、`unzipper`（及 `@types/archiver`、`@types/unzipper`）加入 `packages/api/package.json` 并更新 `bun.lock`（server 侧暂保留声明直到 06）；02/04 直接使用，不再单独改 lockfile；06 从 `apps/server/package.json` 移除已无引用的这四个声明并同步 `bun.lock`。

## 6. 测试与验证约定

- 模块测试放 `apps/server/tests/`，命名建议：`objects-module.test.ts`、`archive-task-module.test.ts`、`sync-task-module.test.ts`；直接构造工厂，真实 PostgreSQL + `helpers/memory-ports.ts` 的内存存储/队列，不启动 Hono/BullMQ/Redis；每个用例自建用户/节点/连接数据并在 afterEach 清理（参考 `upload-task-module.test.ts`）。
- 适配器测试：worker 用 `handleWorkerJob` 验证任务名分发、业务失败不抛、基础设施异常冒泡；数据面用 `createApp`/`registerDataPlane` 验证 ZIP 成功与读取失败、Range/ETag 回归；路由用 `call` 或 app 请求验证错误映射与响应形状。
- 命令：单文件 `bun run test -- apps/server/tests/<file>.test.ts`；类型 `bun run check-types`；lint `bun run lint`；全量单测 `bun run test`；E2E `bun run verify:e2e -- 05-archive`（需 Web/API/Worker 在线）；冒烟 `bun run smoke`（需 API 在线）；工单 `bun run tracker:check --dir task-and-object-deep-modules`。
- 提交前：`git status` 确认无无关改动；保留根目录既有未跟踪文件（`_tmp/`、`tmp-list.*`）不动。
- 外部工作树里不要运行 `turbo` 命令（`bun run check-types`/`build`/`verify` 会因宿主沙箱无法在外部工作树写 `.turbo` 日志而失败）；在工单工作树改用 `bunx tsc -b packages/api`、`cd apps/server && bunx tsc --noEmit`、`bun run test -- <files>`、`bunx biome check <files>`；最终 `check-types`/`build`/`verify` 在集成工作区（主仓库）执行。
- 工单关闭：勾选验收项 → 写 `Status: resolved` → 在 `## Comments` 记录命令、退出码、关键输出/已知限制 → `tracker:check` 通过。03/04/05 的最终全链证据在 06 收齐，可在 Comments 注明。
## 7. 补充裁定（来自只读探索，01–06 统一遵守）

- **resolveFile 判定顺序**：节点不存在 → `node_not_found`；已软删 → `node_deleted`；非文件 → `not_a_file`；无活跃放置 → `placement_missing`。已删除文件夹读取必须仍是 410，不能先判类型成 400。
- **thumbnailPath 动态根**：每次调用读取 `storage.rootDir`，不要在工厂构造时缓存（现有 error-status 测试会在运行期改 `rootDir`）。
- **streamNodeContent 继续从 data-plane 导出**（webdav.ts 与既有测试直接 import）；`runTrashCleanup` 继续从 worker 导出（webdav-worker 测试直接调用）。
- **解压不额外 ensureTargetPlacement**：解压对象经 `FileSpace.commitFile` 已登记 active 放置；不要重复调用对象模块的放置登记。
- **同步校验和与放置**：目标放置的 `checksum` 沿用 `item.checksum`（可为 null），不改成实际哈希；目标已有 active 放置（即使 objectKey 不同）返回 `existing` 不更新；源 `checksum` 为 null 且目标已有对象时沿用旧语义记 `copied`。
- **jobId 规则与 BullMQ 去重**：同步 `start/resume/retryFailed` 一律 `sync_<taskId>`；归档创建 `archive_<taskId>`/`extract_<taskId>`，重试沿用基线 `<type>_<taskId>_<now 毫秒>`。`BullQueueAdapter.enqueue` 在传入 jobId 且同 id 既有 job 为 `completed`/`failed` 时先 `remove` 再 `add`，`waiting`/`active`/`delayed` 保持原生去重；同步的恢复/重试不再通过给 jobId 加时间戳规避去重。
- **已知限制（写入 06 Comments）**：
  - sync pause 后立即 resume 时旧 worker 在下一个条目边界可能看到 queued 而继续，与新 job 并行；条目写入与放置登记幂等，计数从条目重算，但可能产生一次重复复制；本次不做运行代际隔离（无 schema 变更）。
  - 归档任务 cancel 后立即 retry 与上同类：旧执行面可能在新任务 queued 状态下继续到下一个条目边界并与新 job 并行（无运行代际隔离、无 schema 变更；可能多产出一个结果节点或重复解压产物）。
  - 真实 ZIP 符号链接条目沿用旧基线：`unzipper@0.12.5` 的 `Parse({ forceStream: true })` 不产出 `SymbolicLink`（该库流式解析只读本地头，不读中央目录 external attributes），防御分支用解析流桩测试。
  - ZIP 提交期取消可能留下已提交结果节点/孤儿对象（任务仍保持 cancelled、resultNodeId 不写）；extract 取消/失败后已创建的部分目录与文件保留。
- **e2e-scope 实际映射**（实现现状，由 `scripts/lib/e2e-scope-map.ts` 与 `tests/tools/e2e-scope.test.ts` 守住）：`packages/api/src/archives.ts`/`archives/**`/`sync.ts`/`sync/**` → `05-archive`（`archive` 规则）；`packages/api/src/objects.ts`/`objects/**` 本次未单独映射，继续走全量兜底 `all`；`apps/server/src/data-plane.ts` 等保持既有 `03-upload`/`08-domain-free-proxy`/`10-upload-recovery` 映射（本次不扩到 02/04/05/06）；`packages/api/src/routers/storage.ts` 由 `storage` 规则独立映射 `07-admin-storage`。
- **lint**：`.scratch`（含原型 HTML）、`_tmp` 与 `tmp-list*.txt` 已从 Biome 排除；原型 HTML 已移至 `.scratch/task-and-object-deep-modules/prototype/worker-object-unification.html`，`biome.json` 移除原型目录的独立排除项（现由 `.scratch` 统一排除）；`bun run lint` 基线通过。
