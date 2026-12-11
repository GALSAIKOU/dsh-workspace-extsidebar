# 会话笔记 / 待办

> 任务正文在 `notes/*.md`；本文件只做索引与未完成待办。与 MEMORY.md 的分工见 AGENTS.md。

## 任务线索引

- **notes/dsh-extsidebar.md** — 插件建仓与维护主线：2026-12-10 从邮件离线包建仓、改名 `dsh-workspace-extsidebar`、git 版本管理、本机 DSH 加载、测试验收环境；0.9.0 批次已改搜索/自动保存/SVN/快捷键/初始化容错；发布准备（CHANGELOG / RELEASE / 离线包白名单）已落；当前焦点=按 `docs/RELEASE.md` 发 0.9.0

## 待办

- [x] 2026-12-11 #300 报告定位：现场页面启动于 2026-12-10 19:31（早于 #310 修复提交），状态行 `rev=0.7.7`；钩子顺序已由 34d40d5 修复。本次另修 `RegionBoundary` 错误锁死（`canShow` 翻转时清错并重置重试预算），渲染冒烟新增 concession / boundary 两项回归
- [x] 2026-12-11 真机复验 #300 让位恢复（已授权直接重启 DSH）：调试端口实例中 `rev=0.9.0`，让位（280/424/576/0）→ 收起第三栏 → 第四栏 600 宽正文出现，两次翻转 `diag.errors=[]`；收尾去掉调试端口、按原参数重启。证据 `tmp/evidence/react300-*`。规范已写入 `AGENTS.md` §6
- [x] 0.9.0 真机复验（2026-12-10 晚）：内容搜索/高亮、完整路径开页签、自动保存、两处快捷键、折叠重开与启动日志 —— 均通过；过程中修复 4 个真实缺陷（内容搜索 `req.on`、React #310、`diag.rev`、预览 Ctrl+F）。**SVN 未验**：本机无 `svn` CLI，现有工作区不是 SVN 工作副本
- [ ] 真机 UI 剩余项补签（已验 U1/U2/U3/F1/F4/G1/T1/T2、内容搜索、路径开页签、文件内查找、自动保存、快捷键；证据 tmp/evidence/）：U4/U5、F2/F3/F5–F13、G2–G4、T3–T5、R1–R5
- [x] 确认 GitHub 远程与推送：`origin` 已配置（公开仓库），main 与 v0.7.7–v0.8.1 已推送
- [ ] 按 `docs/RELEASE.md` 发 0.9.0：CHANGELOG 定版 → tag `v0.9.0` → 干净 worktree 构建离线包 → GitHub Release 附 zip（不发布 npm）
- [ ] 视需要为 ZCode 会话设置定时任务：DSH 升级后提醒重跑验收

## 备注

- 上游离线包原件与 SHA256 清单存 `tmp/`（不入库）；`docs/MANIFEST.original.json` 为建仓存档。
- 宿主 DSH 升级后三类检查必须全过：`run-all.ps1 -WithInstallTempProfile` + ACCEPTANCE.md 真机表 + fork 重基线评估。