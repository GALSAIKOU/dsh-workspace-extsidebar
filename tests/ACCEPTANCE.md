# 验收手册：dsh-workspace-extsidebar

本手册分三层：**自动门禁**（可重复、无副作用）、**隔离安装验收**（临时 DSH home）、
**真机 UI 验收**（人工按表执行并留证）。发布前三层必须全过。

- 目标宿主：DSH Desktop `0.2.2-rc.5`（win32-x64），profile `desktop`。
- 被测对象：`packages/dsh-workspace-extsidebar` + `forks/dsh-client-ui-layout-4col`。

---

## 一、自动门禁

```powershell
.\tests\run-all.ps1
```

| 步骤 | 脚本 | 断言 |
|---|---|---|
| 静态检查 | `tests/check-static.ps1` | JS 语法（node --check）、JSON 可解析、包名/版本/inject、cordis patch name 与包名一致、`files` 条目存在、locale 元数据、无旧名残留、PS1 带 UTF-8 BOM |
| PII 扫描 | `tests/check-pii.ps1` | 无绝对用户路径、邮箱、内网 IP、密钥形态、私钥块、赋值型口令、手机号、本机机器名 |
| 渲染冒烟 | `packages/dsh-workspace-extsidebar/verify/render-smoke.mjs` | 32 个渲染场景全绿（含设置面板、5 类页签、窄栏降级、完整性门、拖放分屏、树菜单） |
| 组合校验 | `tests/verify-composition.ps1` | 临时 home 指向真实 profile 跑 `dsh --dump-config`：两个 `# ==` bundle 均进入组合、loader 行 `workspace-extsidebar` 存在、无 `cannot resolve`、宿主版本为 0.2.2-rc.5 |

预期总耗时 < 30s（组合校验含一次 DSH 启动）。

## 二、隔离安装验收

```powershell
.\tests\install-temp-profile.ps1          # 复制模式
.\tests\install-temp-profile.ps1 -Dev     # 链接模式
```

在全新临时 DSH home 中：最小 profile → `install.ps1` → 断言落盘结构与 profile 登记 →
`--dump-config` 断言组合 → `-Uninstall` → 断言恢复为两项核心 bundle 且依赖清理干净。
保留现场加 `-Keep`。

## 三、真机 UI 验收

前置：`.\tools\install.ps1 -Dev`（或复制模式）→ 完全退出并重启 DSH Desktop → 刷新页面。

### 3.1 安装与入口

| # | 步骤 | 预期 | 证据 |
|---|---|---|---|
| U1 | 设置 → 插件 | 同时出现 `dsh-client-ui-layout-4col` 与 `dsh-workspace-extsidebar`（显示名「工作区扩展侧边栏」），启用状态正常 | 截图 |
| U2 | 打开任意工作区的会话 | 会话区右侧出现**独立第四栏**；左栏/会话区/会话右栏/第四栏四轨并存 | 截图 |
| U3 | 左侧栏底部设置行旁 | 出现「工作区扩展侧边栏」开关行；左栏收成 56px 铁轨时只剩图标且有悬停提示 | 截图 ×2 |
| U4 | 快捷键 | `Ctrl+Alt+W` 收起/展开第四栏 | 录屏或两次截图 |
| U5 | 列头收起按钮 | 点击后第四栏收起；再次点入口恢复，宽度不变 | 截图 |

### 3.2 文件页

| # | 步骤 | 预期 |
|---|---|---|
| F1 | 打开文件页 | 懒加载树出现；展开子目录时按需加载，展开态可重试 |
| F2 | 目录内新建/删除文件 | 展开的目录 ~1s 内自动刷新 |
| F3 | 搜索文件名 | 结果按忽略规则过滤；点击结果打开查看器 |
| F4 | 打开 `.md` | 自绘 markdown 渲染；浮目录可跳转；` ```mermaid ` 代码块渲染成图（首次触发 chunk 注入） |
| F5 | 打开 `.html` | iframe 沙箱预览；页面内脚本不能访问宿主（DevTools 里 `window.parent` 被隔离） |
| F6 | 打开 `.jsonl` | 每行一张卡片，对象/数组折叠为摘要 |
| F7 | 打开图片 | 内联 `<img>` 渲染，不触发下载 |
| F8 | 打开大文本 | 行号 + 整文件滚动；超上限显示「文件过大」 |
| F9 | 右键树行 | 菜单出现：打开 / 新建 / 重命名 / 删除 / 复制路径 / 在文件管理器中显示 |
| F10 | Ctrl+点击多选 → 右键 | 批量菜单；删除前有汇总确认 |
| F11 | 拖文件进树 | 上传进度可取消；单文件 >100MB 被拒 |
| F12 | 工具条「打包下载」 | 未选中打包整个工作区，选中打包所选（zip 可正常解压） |
| F13 | 编辑文本 → Ctrl+S | 保存成功；外部改同一文件后再保存 → 服务器拒绝并提示冲突 |

### 3.3 改动 / Git

| # | 步骤 | 预期 |
|---|---|---|
| G1 | 打开 Git 仓库工作区的「改动」页 | 分支底栏显示分支与 ahead/behind |
| G2 | 修改一个已跟踪文件 | 列表分「已暂存 / 未暂存」，点击后右侧显示 diff |
| G3 | 文件树中看该文件 | 带 `M` / `??` 等 XY 徽标 |
| G4 | 打开非 Git 工作区 | 显示「该工作区不是 Git 仓库。」，其余页不报错 |

### 3.4 页签、持久化与工作区切换

| # | 步骤 | 预期 |
|---|---|---|
| T1 | 多开文件、关闭、中键关闭、拖拽排序 | 均正确；实例条溢出时 `▾` 下拉可用 |
| T2 | 重启 DSH 并重开同一工作区 | 页签集合、激活项、顺序、宽度、展开状态全部恢复 |
| T3 | 切换到另一个工作区 | 第四栏内容整体切换；宽度/页签用新工作区自己的记忆 |
| T4 | 同工作区内切换会话 | 第四栏**不刷新**，仅当前会话高亮变化 |
| T5 | 当前会话不属于任何工作区 | 列保持展开，显示无工作区引导文案 |

### 3.5 回归与隔离（关键）

| # | 步骤 | 预期 |
|---|---|---|
| R1 | 会话右侧栏页签/拆分/浮动 | 与本插件安装前完全一致，无重叠、无抖动 |
| R2 | 收起会话右栏（第三轨） | 第四栏仍存在，宽度正常 |
| R3 | 窄窗（宽度拖到 < ~1100px） | 第四栏让位：入口图标变琥珀色，提示「已打开但窗口过窄」；点击入口 = 收起 |
| R4 | 无会话的空工作区 | 文件页显示引导提示；第四栏不崩、不空白 |
| R5 | `-Uninstall` + 重启 | 恢复出厂三栏，无残留入口；localStorage 偏好可手动清除（键前缀 `dsh.workspace-region.v1.`） |

### 3.6 取证

```powershell
.\tests\capture-screen.ps1                 # 全屏截图到 tmp/evidence/
.\tests\capture-screen.ps1 -Out D:\x.png   # 指定输出
```

截图命名建议 `U1-plugins.png`、`F4-markdown-mermaid.png`……，与上表编号对应，
随版本发布归档（不入 git，放 `tmp/evidence/`）。

## 四、签收

| 层 | 执行人 | 日期 | 结果 |
|---|---|---|---|
| 自动门禁 | | | |
| 隔离安装 | | | |
| 真机 UI | | | |
| 宿主版本 | DSH `0.2.2-rc.5` | | |

> 宿主升级到新版本后，**必须重跑全部三层**；fork 可能需要按
> `docs/LESSONS.md`「fork 重基线」重做。