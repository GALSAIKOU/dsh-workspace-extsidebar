# 任务线：插件建仓与维护

## 2026-12-10 建仓首役（完成）

### 来源

- 邮件「dsh-workspace-sidebar-region-offline」（发件人 zgcwork@163.com → 守岸人信箱，2026-12-10 17:10）
- 附件 `dsh-workspace-sidebar-region.zip`（3.1MB）→ 解包 44 文件，`SHA256SUMS.txt` 逐文件校验 44/44 通过
- 包元数据：`dsh-workspace-sidebar-region` 0.7.7 + fork `dsh-client-ui-layout-4col` 0.2.2-rc.5.4col.1 + ripgrep 1.18.0，验证宿主 DSH Desktop 0.2.2-rc.5

### 落盘决策

- 新仓 `E:\work\AIDev\dsh-workspace-extsidebar`（与 desktoppet / bg3mod 同级，独立仓）
- 结构：`packages/`（主插件）+ `forks/`（四栏 fork）+ `vendor/ripgrep` + `tools/` + `tests/` + `docs/` + `notes/`
- 改名范围：包名 / 模块 id / loader 行 id / 日志前缀 / 文档 / 离线包名；
  **保留** `dsh.workspace-region.v1.*` 持久化键、`/workspace-region/*` 路由、locale NS、快捷键 id（理由与清单见 docs/LESSONS.md「改名口径」）
- 显示名更新为「工作区扩展侧边栏」/「Workspace Ext Sidebar」

### 安装

- `tools/install.ps1` 重写为双形态（仓库/离线包）+ 双模式（copy / `-Dev` junction），保留原组合校验逻辑
- 本机执行 `-Dev` 链接安装到 `C:\Users\1\.dsh\profiles\desktop`：
  - `profile\bundles\{dsh-client-ui-layout-4col,dsh-workspace-extsidebar}` → 仓库源目录 junction
  - `profile\node_modules\<name>` → `bundles\<name>` junction
  - `dsh.profile.bundles` 追加两项，`dependencies` 写 `link:./bundles/<name>`
  - 组合校验：`# == dsh-client-ui-layout-4col`、`# == dsh-workspace-extsidebar` 均进入组合，loader 行 `workspace-extsidebar`，宿主版本 0.2.2-rc.5

### 测试验收环境

- `tests/check-static.ps1`：JS 语法、JSON、包元数据、inject、cordis name、files 条目、locale、旧名残留、PS1 BOM
- `tests/check-pii.ps1`：11 类规则（用户路径/邮箱/内网 IP/三类密钥/私钥块/赋值口令/手机号/本机机器名）
- `verify/render-smoke.mjs`：32 场景（改名后仍 32/32）
- `tests/verify-composition.ps1`：临时 home + 真实 profile junction → `--dump-config`
- `tests/install-temp-profile.ps1`：全新临时 home 最小 profile 安装→断言→卸载→断言复原
- `tests/run-all.ps1`：一键聚合；`tests/ACCEPTANCE.md`：真机 UI 清单；`tests/capture-screen.ps1`：取证

### 踩坑

- 重写 `install.ps1` 后无 UTF-8 BOM，PowerShell 5.1 按 GBK 解码 → 满屏假语法错误（「缺少右 }」在文件尾部）。
  加 BOM 即解，已固化为断言。
- 插件 README/DEVELOPMENT 指向上游仓的 `docs/LESSONS-workspace-sidebar-region.md` 与 `plugins/` 目录，
  建仓时统一为 `docs/LESSONS.md` 与 `packages/`。

### 真机验证（2026-12-10 17:31–17:44，DSH 0.2.2-rc.5）

窗口 3600×2000 物理像素下逐项实操，证据在 `tmp/evidence/`（不入库）：

| 项 | 结果 | 证据 |
|---|---|---|
| 插件加载（client 半） | ✅ 左栏底部出现「工作区侧边栏」入口；设置→插件列表出现「工作区扩展侧边栏」与「应用布局（四栏）」两条目，均启用 | plugins-list2.png |
| 第四栏（U2） | ✅ 点击底部入口后出现独立第四栏；列头显示工作区名+路径 `dsh-plugin /works/dsh-plugin`；一级页签 文件/改动/Git/任务/终端 与二级实例条并存 | after-footer-click2.png |
| 文件页（F1/F4） | ✅ 文件树懒加载（.git / plugin / AGENTS.md，带大小与行数）；点开 AGENTS.md 走自绘 markdown，目录、代码块、列表渲染正常，实例计数 文件 2 | open-markdown.png |
| 改动页（G1） | ✅ 分支栏、拉取/推送、提交输入框、未暂存分组（AGENTS.md）就位 | changes-tab.png |
| Host 路由 | ✅ `/workspace-region/raw`、`/workspace-region/fs` 返回 403（围栏生效），未知路由 404 | curl 实测 |
| 组合/版本 | ✅ `--dump-config` 两个 bundle 均在组合中，loader 行 `workspace-extsidebar`，宿主 0.2.2-rc.5 | run-all |
| 持久化（T2） | ✅ 重启 DSH 后第四栏仍为展开态（窄窗下让位、入口呈琥珀色），放大窗口即恢复原宽度与页签（改动页 + AGENTS.md 实例） | restart-persistence.png / persistence-wide.png |

未做：窄窗让位、跨会话切换不刷新、编辑保存/上传/打包下载、Git diff 内容、卸载回归（见 NOTES.md 待办）。
过程中把窗口临时放大到 3600×2000，验证后已恢复原尺寸 (950,428,1942×1243)。

### 署名与命名核查（2026-12-10 用户确认）

- 用户确认：该插件为自己在离线环境所作，不存在需要保留的第三方个人署名。
- 许可证版权行随改名同步为 `dsh-workspace-extsidebar contributors`；fork 对上游
  `@deepseek-ai/dsh-client-ui-layout`（DeepSeek-AI, MIT）的衍生声明保留不动。
- 公开检索：`dsh-workspace-sidebar-region` / `dsh-workspace-extsidebar` /
  `dsh-client-ui-layout-4col` 均无命中；同类 `dsh-workspace-sidebar` 若干但与四栏实现不同构。

### 待确认

- 剩余真机项按 `tests/ACCEPTANCE.md` 补签（见 NOTES.md 待办）
- 远程仓库是否建立（当前无 remote）
### 0.9.0 批次（2026-12-10，搜索 / 自动保存 / SVN / 快捷键 / 容错）

用户反馈七项，逐项落地：

1. **搜索框双清除**：文件搜索输入从 `type=search` 改为 `type=text`，去掉 WebKit 原生 X，
   只保留自绘清除按钮。
2. **`_prep_` 搜索超时**：宿主内容搜索删掉 60s deadline 与 50k 记录预算，同时去掉
   `--max-count=2000`、`--max-filesize=4M`，让 rg 跑到自然结束；仍保留客户端断开即 kill。
   顺带修正 `gitignore` 参数两条分支都传 `--no-ignore-vcs` 的笔误；并补上两个只被引用、
   从未定义的常量 `CONTENT_HUNKS_PER_FILE` / `CONTENT_FLUSH_MS`（此前内容搜索第一帧即
   ReferenceError）。
3. **完整路径打不开**：`openPathAsTab` 调用了从未定义的 `openExternalInstance`，
   抛 ReferenceError；补上该函数（绝对路径 + host token、同路径去重、重开刷新 token），
   并把直达路径判断提到 carrier 门禁之前。
4. **SVN 改动**：宿主 `git/status` 在 git 失败后探测 `svn info`，返回 `vcs:"svn"` 的 status；
   `git/diff` 按 `vcs` 走 `svn diff`。客户端改动页为 SVN 隐藏暂存/丢弃/提交/拉取/推送，
   只保留文件列表与 diff；Git 页对 SVN 只显示「变更」。
5. **自动保存状态**：根因有两处——`saveRefLazy` 从未赋值（自动保存从未真正触发），
   且 `save()` 成功后会退出编辑态。现在自动保存 `{keepEditing:true}`，编辑栏在
   autoSave 开启时只渲染状态（等待/保存中/已自动保存 HH:MM:SS/磁盘冲突/失败），不再有
   保存/取消按钮；Ctrl+S 仍可手动保存并退出。
6. **快捷键**：不使用宿主 shortcuts 服务注册（Ctrl+F 与宿主命令默认冲突会抛错），
   改为栏内本地匹配；设置页可点击录制。默认 `Ctrl+F` 文件内查找、`Ctrl+Shift+F`
   聚焦文件树搜索框；仅焦点在第四栏时生效，按 pane 索引只打开当前窗格。
7. **启动稳定性**：host `apply` 整体 try 包裹，每个路由再用 `guardedRoute` 兜底；
   client `apply` 拆成 `applyUnsafe` + 安全入口，React 获取失败返回惰性插件；错误同时写
   localStorage diag 与 `~/.dsh/logs/dsh-workspace-extsidebar.log`（经 `/workspace-region/clientlog`）。

测试新增：`tests/host-smoke.mjs`（SVN 解析、git status/diff、非仓回退、rg 完整搜索）；
`render-smoke.mjs` 增加快捷键解析、UTF-8 高亮、完整路径开页签、自动保存纯状态 4 项。

### 2026-12-10 发布准备（文档 + 打包白名单）

用户决定：**不发布 npm，源码与发行物只走 GitHub**；分发形态 = GitHub Release
附离线包 zip。

- 新增 `CHANGELOG.md`：自 0.7.7 基线起记录；0.9.0 暂列 `[Unreleased]`，真机复验并
  打 tag 后改为版本段。
- 新增 `docs/RELEASE.md`：版本 / tag 规则、`main` + tag 的分支策略（冻结期才开短命
  `release/x.y.z`，旧线用 `maint/x.y`）、发版检查单、干净 worktree 打包、SHA256 回验、
  GitHub Release 与回滚；明确不发布 npm。
- `tools/build-offline.ps1`：bundle 复制从整目录改为各自 `package.json` 的 `files`
  白名单（与 npm 打包同源），每条白名单必须命中文件，否则构建失败；主插件额外带
  `verify/render-smoke.mjs`（离线包 README 的校验步骤要用）。设计稿、开发文档、
  测试与笔记不再进入离线包。
- 同步 `README.md`、`AGENTS.md`（目录地图 / 任务路由 / 文档地图）、
  `docs/install-offline.md`（「已验证范围」措辞 + SHA 校验命令补 `-Encoding UTF8`，
  否则 PS 5.1 按 ANSI 读 UTF-8 清单会把中文文件名 `README-安装说明.md` 读乱）。
- `MEMORY.md` / `NOTES.md` 记录分发形态与 0.9.0 发版待办。

验证（2026-12-10）：

- `check-static.ps1` 47/0；`check-pii.ps1` 51 个文本文件 0 命中。
- `run-all.ps1 -WithInstallTempProfile`：静态 / PII / 渲染 32 场景 / 宿主半冒烟 /
  组合 6 项 / 隔离安装 20 项全部通过。
- `build-offline.ps1 -Zip`：40 个文件，SHA256 回验全绿，zip 3.06 MB；解压后按
  `SHA256SUMS.txt` 复验 40/0。主插件 bundle 14 个文件（含 `verify/render-smoke.mjs`），
  fork 14 个文件；产物内无 `DESIGN.md` / `DEVELOPMENT.md` / `USAGE.md` / `ROADMAP-*`。

### 0.9.0 真机复验（2026-12-10 晚）

Profile 是 junction，重启即加载 0.9.0。窄窗（1280×822 CSS）第四栏按设计让位；
放大到 3600×2000 后第四栏出现，最右侧为「文件 / 改动 / Git / 任务 / 终端」。

过程中发现并修复 4 个真实缺陷：

1. **内容搜索启动即失败**：真实 DSH 适配器的请求对象没有 `.on`，日志报
   `req.on is not a function`（10:12）。改为监听响应 `close`；`host-smoke` 的假
   req 同步去掉 `.on`，按真实适配器形状建模。
2. **React #310**：第四栏从收起/让位展开时钩子数量变化（11:19）。`useSource(prefs)`
   原本在早退之后，移到顶部无条件区；渲染冒烟增加「收起 → 展开」root hook 顺序
   检查（旧代码 13→14 可复现，新代码通过），并让桩的 `useEffect` /
   `useSyncExternalStore` 等推进 hook 计数。
3. **`diag.rev` 永远显示旧版本**：`diagWrite` 里旧快照的 `rev`/`at` 覆盖了新值。
   调整展开顺序后实测 `rev=0.9.0`；这也让「rev 旧 = 缓存」的诊断恢复可信。
4. **预览页 Ctrl+F 不可达**：预览没有可聚焦元素，快捷键处理拿不到 pane。给
   `.wsr-filecontentPane` / `.wsr-pane` 加 `tabIndex: 0` 后，预览点击即可聚焦。

实测（临时 `--remote-debugging-port` + CDP，验后已按正常参数重启）：

- 内容搜索 `plugin` → `state=done`；`host-smoke` 新增单文件 2500 命中用例，全量返回。
- 搜索框输入工作区文件的绝对路径 → 打开为独立页签并激活，同路径去重。
- 预览与编辑区 `Ctrl+F` 均打开查找条（1/5）；`Ctrl+Shift+F` 聚焦文件树搜索框。
- 自动保存：临时文件编辑后状态「已自动保存 19:30:14」，磁盘内容同步；测试后删除
  文件并关闭页签。
- 折叠 → 重开第四栏：`diag.errors` 为空，插件日志尺寸保持 7441 字节（无新错误）。
- 证据：`tmp/evidence/{wide-0.9.0,verify-find,verify-search,restored-normal}.png`。
  窗口恢复为 (950,428,1942×1243)，DSH 正常重启。

未验：SVN（本机无 `svn` CLI，当前工作区不是 SVN 工作副本）；其余 ACCEPTANCE
项仍按 `NOTES.md` 待办。

复验后全量门禁重跑：`run-all.ps1 -WithInstallTempProfile` 6 步全过；离线包重建
40 文件、SHA256 回验全绿。

### React #300：宽度让位后恢复仍显示渲染失败（2026-12-11）

用户反馈：左右宽度不足时第四栏按设计让位；收起第三栏（会话右侧栏）后第四栏
应恢复，却显示「第四栏渲染失败，已停用本次绘制」+ `Minified React error #300`，
状态行 `canShow=true`、`rev=0.7.7`。

根因分两层：

1. **#300（已由 34d40d5 修复，现场是旧页面）**：0.7.7 的 `WorkspaceBarRoot`
   把 `useSource(prefs)` 放在 `canShow` 早退之后，让位时钩子数 14→13 → #300。
   本机 `DeepSeek Harness` 进程启动于 2026-12-10 19:31:28，而修复提交在 19:33，
   页面从未重新加载，所以状态行仍报 `rev=0.7.7`（磁盘上的 junction 已指向
   0.9.0）。完全重启 DSH / 刷新页面即可加载修复后的客户端。
2. **错误边界锁死（本次修复）**：`RegionBoundary` 两次重试（350ms/700ms）耗尽后
   不再尝试；如果错误发生在让位期间，之后宽度恢复也不会清掉错误，状态行反而
   显示 `canShow=true` 的旧报错。现在 `componentDidUpdate` 在 `canShow` 翻转时
   清除已锁存错误并重置重试预算；成功绘制后也恢复预算，避免一次瞬时错误消耗
   掉整栏生命周期的重试次数。

回归覆盖（`verify/render-smoke.mjs`，现 32 场景 + 16 项专项）：

- `concession`：同一组件实例 `canShow=false → true`，断言 `WorkspaceBarRoot`
  钩子数不变（把旧顺序还原为临时副本时 13→14 稳定复现 FAIL）。
- `boundary`：已锁存错误 + `canShow` 翻转必须清错、重置 attempt；成功绘制
  恢复重试预算（去掉 `componentDidUpdate` 的临时副本稳定 FAIL）。

验证：`node --check`；`run-all.ps1` 全量 5 步通过（静态 47/0、PII 51 文件 0 命中、
渲染 32/32 + concession/boundary、宿主半冒烟、组合 6/0）。

**真机复验（2026-12-11，已完成）**：按用户授权直接退出并重启 DSH。以
`--remote-debugging-port=9222` 启动后用 CDP 读取，窗口 1942×1243（CSS 1280×822）：

- 初始复现现场：`rev=0.9.0`，`shown=true canShow=false conceded=true`；列宽
  280/424/576/0，`[data-wsr-status]` 存在但 0 宽不可见，`diag.errors=[]`。
- 点击「收起右侧边栏」：`canShow=true conceded=false`，列宽 280/400/0/600，
  第四栏正文 `[data-workspace-region]` 出现、状态块消失，`diag.errors=[]`。
- 再打开 / 再收起第三栏各一次：均正常让位与恢复，无 #300、无新错误。
- 证据：`tmp/evidence/react300-verify.txt`、`react300-after-restart.png`、
  `react300-normal-restart.png`。收尾已去掉调试端口并按原参数重启（9222 无监听，
  窗口 PID 35072，第四栏保持显示）。

规范同步：用户明确授权 agent 自行退出 / 重启 DSH 客户端，已写入 `AGENTS.md` §6
（重启前记录参数与窗口矩形；临时调试参数收尾必须去掉；安装 / 卸载期间仍停手）。
