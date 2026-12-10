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