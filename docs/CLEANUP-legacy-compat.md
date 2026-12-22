# 废弃功能兼容代码清理方案（1/2/3 类）

> 历史设计存档（2026-12-21）：文中 `client.js` 已于 2026-12-22 随 L2 独立 UI 切换删除，当前实现位于
> `standalone/`；本文仅保留决策与清理记录，不再代表仓库现状。

> 2026-12-21。基于全仓审计结论制定；范围 = 审计报告的第 1、2、3 类。
> 第 4 类（设置页「紧凑模式 / 文件树排序」写入全局 prefs 但文件树读 `tabs.tree` 的失联缺陷）
> 与第 5 类（`docs/DESIGN-files-interaction.md` 等历史设计文档整篇重写）不在本次清理范围，另行处理。

## 1. 目标与边界

- 目标：删除已废弃功能的死代码、旧持久化数据迁移层、旧宿主/SVN 版本兼容分支，降低 `client.js`（1.37 万行）
  与 Host 半的维护噪声，并同步文档与测试。
- 不做：不引入新功能、不改变现有产品行为（除明确放弃的旧数据/旧环境兼容）、不改 fork、不改持久化键名。
- 风险策略：第 1 类零行为变化；第 2 类放弃对旧版 localStorage 数据（`layout:"split"` / `paneCount` /
  独立 `mdToc` 键 / 顶层 `locale` 注册形状）的回放，旧数据按默认值归一化、不崩溃；第 3 类放弃宿主
  0.2.x 与 SVN < 1.9 支持（撰写时基线 DSH 0.3.0-rc.3、fork 0.3.0-rc.2.4col.1；现基线 DSH 0.3.0-rc.4、fork 0.3.0-rc.4.4col.1）。

## 2. 清理清单与决策

### 2.1 第 1 类：零调用死代码（直接删）

| # | 位置 | 内容 | 决策 |
|---|---|---|---|
| 1.1 | `host/routes/upload.js` 全文；`index.js` import/路由/注释；`host/workspace.js` `assertRelativeName`、`uniqueName`；`host/wire.js` `MAX_UPLOAD_BYTES`；`client.js` `.wsr-uploadMeta` | 上传路由与仅被它使用的助手（客户端已无上传 UI） | 删除 |
| 1.2 | `host/routes/files.js` `handleArchive` / `handleDownload`；`index.js` import/路由；`pipeFileToRes` 的 `cleanup` 参数 | 打包下载 / 单文件下载路由（客户端零引用，产品已决定不提供下载） | 删除；保留 `handleRaw`、`contentTypeOf`、`pipeFileToRes` |
| 1.3 | `client.js` L9326–9335 | 依赖已删除字段 `tabs.layout === "split"` / `tabs.paneCount` 的空转 effect | 删除 |
| 1.4 | `client.js` `readMdTocPref` / `writeMdTocPref` | 无调用者的旧包装 | 删除 |
| 1.5 | `client.js` `paneRowSizes` 四处 | 旧 2×2 网格持久化字段，只写不读 | 删除 |
| 1.6 | `client.js` `file.preview.truncated`（zh/en）、`.wsr-pagerInfo`、孤立注释 L9272–9273 / L8149–8151 | 已移除分页/下载功能的残留文案、样式与断句注释 | 删除 |

### 2.2 第 2 类：旧数据/旧协议兼容层（删除迁移，保留不变量守卫）

| # | 位置 | 内容 | 决策 |
|---|---|---|---|
| 2.1 | `client.js` `normalizeTabs`：`layout:"split"` → `side`、`paneCount` 扩展窗格数 | 旧分屏模型迁移 | 删除；`layout` 只接受 `side`/`stacked`，`panes` 只按已存数组归一化（旧数据回落为 `stacked`/单窗格，不崩溃） |
| 2.2 | `client.js` `MD_TOC_PREF_KEY` 与 `readPrefs` 迁移分支 | 独立 `prefs.mdToc` 旧键一次性迁移 | 删除；只读 `prefs.v2` |
| 2.3 | `client.js` `entryLocale` 顶层 `locale` 形状回退；`render-smoke.mjs` `legacy shape` 用例 | 兼容旧注册项形状 | 删除回退，只读 `entry.options.locale`；删除该用例 |
| 2.4 | `client.js` `normalizeTabs` 的 `kind:"tree"` 窗格拒绝 + 渲染侧 `row.kind === "tree"` 兜底分支 | 旧 bug 脏数据剥离 + 渲染兜底 | 保留 `normalizeTabs` 的 `row.kind !== "tree"` 不变量（与 `isTreeKey` 守卫一致，属当前输入约束）；删除渲染侧不可达分支；测试保留并改称当前不变量 |

### 2.3 第 3 类：宿主版本 / 环境兼容（删除旧分支）

| # | 位置 | 内容 | 决策 |
|---|---|---|---|
| 3.1 | `host/router.js` 双代连接围栏；`tests/host-smoke.mjs` 旧 `requestRejection` 夹具 | 兼容宿主 0.2.x | 只保留 `ctx.connection?.isTrustedRequest?.(req) === true`；夹具改 `isTrustedRequest: () => true`，保留 0.3.0 信任/拒绝两项测试 |
| 3.2 | `host/routes/git.js` `svnStatusOf` 的 `svnInfoHuman` 回退；`host/routes/tortoise.js` `svnRootOf` 的人类输出回退；`git.js` `svnInfoHuman` | 兼容 SVN < 1.9（无 `--show-item`） | 删除回退与 `svnInfoHuman`；统一 `svn info --show-item relative-url` / `wc-root` |
| 3.3 | `host/routes/res.js` `/res/raw?path=` 无 token 分支 | 旧 path 形态，客户端只走 `?token=` | 删除；无 token 返回 400 `token is required`，未知 token 仍 404 `unknown-token` |

### 2.4 文档与门禁同步

- `AGENTS.md`：连接围栏措辞改为 `isTrustedRequest`；移除「上传上限 100 MB」硬约束。
- `MEMORY.md`：Host 路由前缀去掉 `upload/archive/download`。
- `packages/dsh-workspace-extsidebar/docs/DEVELOPMENT.md`：围栏说明、路由清单、已移除的 uploading/下载/旧数据迁移描述。
- `packages/dsh-workspace-extsidebar/docs/USAGE.md`：删除「拖拽上传」「打包下载」入口说明。
- `packages/dsh-workspace-extsidebar/docs/DESIGN-files-interaction.md`：顶部加注「上传/下载/分页章节为历史设计，已下线」。
- `CHANGELOG.md`：`[Unreleased]` 增加清理条目。
- 本方案文档作为执行记录回填结果。

## 3. 执行顺序

1. 先写本方案文档（本文件）。
2. 第 1 类 + 文档同步：`upload.js`、`files.js`、`index.js`、`workspace.js`、`wire.js`、`client.js` 残留。
3. 第 2 类：`normalizeTabs` / `readPrefs` / `entryLocale` + `render-smoke.mjs` 用例调整。
4. 第 3 类：`router.js`、`git.js`、`tortoise.js`、`res.js` + `host-smoke.mjs` 夹具。
5. 文档与 CHANGELOG 回填。

## 4. 验证门禁

| 步骤 | 命令 | 通过标准 |
|---|---|---|
| 语法 | `node --check` 受影响 JS / `.\tests\check-static.ps1` | 全过 |
| 隐私 | `.\tests\check-pii.ps1` | 0 命中 |
| 渲染 | `node .\packages\dsh-workspace-extsidebar\verify\render-smoke.mjs` | 全场景 PASS |
| Host | `node .\tests\host-smoke.mjs` | 全部 PASS（既有环境性 ripgrep 项除外，需注明） |
| 组合 | `.\tests\run-all.ps1`（含 `verify-composition.ps1`） | 各步通过，既有环境失败需注明 |
| 真机 | 隔离实例或现有 DSH 第四栏打开 / 设置 / 文件树 / 预览一遍；HTTP 探针确认 `/workspace-region/upload|archive|download` 已不可达、`/res/raw` 无 token 400 | 有日志/截图证据 |

## 5. 风险与回滚

- 第 1 类纯删除，回滚 = 还原对应 diff。
- 第 2 类：旧用户首次加载旧 `layout:"split"` 数据会退回单窗格（`stacked`），`panes` 仍保留；不丢文件页签。
- 第 3 类：仅支持 DSH ≥ 0.3.0；SVN 需 ≥ 1.9。若必须继续支持旧宿主，单独恢复 `router.js` 的
  `requestRejection` 分支即可（两行）。

## 6. 执行结果

2026-12-21 执行完毕，全部 1/2/3 类条目按本方案落地。

**代码改动**

- 第 1 类：`host/routes/upload.js` 删除（97 行）；`files.js` 删除 `handleArchive` /
  `handleDownload`（保留 `handleRaw` / `contentTypeOf` / `pipeFileToRes`，
  `cleanup` 参数一并移除）；`index.js` 路由表与 import；`workspace.js` 删
  `assertRelativeName` / `uniqueName`；`wire.js` 删 `MAX_UPLOAD_BYTES`；
  `client.js` 删 `readMdTocPref` / `writeMdTocPref`、`paneRowSizes` 四处、
  `file.preview.truncated`（zh/en）、`.wsr-pagerInfo` / `.wsr-uploadMeta`、
  空转的分屏预填 effect、渲染侧不可达 `row.kind === "tree"` 分支与孤立注释。
- 第 2 类：`normalizeTabs` 删 `layout:"split"` / `paneCount` / `paneRowSizes`
  旧模型迁移（旧数据按默认值归一化）；`readPrefs` 删 `MD_TOC_PREF_KEY` 一次性迁移；
  `entryLocale` 只读 `entry.options.locale`；`normalizeTabs` 的 `kind:"tree"`
  剥离按方案保留为当前不变量，渲染侧兜底删除。
- 第 3 类：`router.js` 围栏只留 `isTrustedRequest`；`git.js` 删 `svnInfoHuman`
  与 `svnStatusOf` 回退（SVN ≥ 1.9 为最低要求）；`tortoise.js` `svnRootOf`
  删人类输出回退；`res.js` `/res/raw` 删无 token `?path=` 分支（无 token 400）。
- 测试：`host-smoke.mjs` 夹具改 `isTrustedRequest: () => true`，新增两项探针
  （废弃路由不再注册、`res/raw` 无 token 400）；`render-smoke.mjs` 删
  `legacy shape (top-level locale)` 用例，树窗格守卫用例保留（文案改称当前不变量）。

**文档同步**：AGENTS.md（围栏措辞、删 100 MB 上传上限）、MEMORY.md（路由前缀）、
DEVELOPMENT.md（围栏两处、上传/打包下载段落改「已移除」）、USAGE.md（删上传/打包下载
入口）、DESIGN-files-interaction.md（顶部历史设计声明）、CHANGELOG.md（清理条目 +
围栏条目改为最终形态）、install.ps1 安装提示与 docs/install-offline.md（删 tar/打包
下载依赖行）。

**门禁**

| 层 | 结果 |
|---|---|
| 静态 check-static.ps1 | 67 项全过 |
| 隐私 check-pii.ps1 | 12 项全过，0 命中 |
| 渲染 render-smoke.mjs | 全场景 PASS |
| Host host-smoke.mjs | 除 16 个依赖 vendored ripgrep 的搜索用例外全 PASS（本机沙箱拦截 rg.exe 任意启动，环境性；与本次清理无关。清理相关探针两项 PASS） |
| 组合 verify-composition.ps1 | bundle 进入组合；唯一 FAIL 为既有项（宿主 0.3.0-rc.3 vs fork 基线 rc.2，fork 重基线另行任务） |

**隔离实例 HTTP 探针**（`tmp/probe/cleanup-verify.ps1`，证据
`tmp/evidence/cleanup-legacy-compat/probe-results.txt`，临时 home 已清理）：

- `GET /workspace-region/upload|archive|download` → 全部 404（路由已删）。
- `GET /workspace-region/res/stat`（存在性参照）→ 401（webserver 认证门应答，
  插件路由表健在；裸探针无会话凭证）。
- `GET /workspace-region/res/raw` 无 res-token → 401 同上；处理层「无 token 400」
  由 host-smoke 探针覆盖（PASS）。

未做 GUI 点选层：被清理的功能本就没有 UI 入口，A/B/HTTP 三层已覆盖全部改动路径。
