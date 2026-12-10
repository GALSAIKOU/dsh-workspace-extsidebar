# 会话笔记 / 待办

> 任务正文在 `notes/*.md`；本文件只做索引与未完成待办。与 MEMORY.md 的分工见 AGENTS.md。

## 任务线索引

- **notes/dsh-extsidebar.md** — 插件建仓与维护主线：2026-12-10 从邮件离线包建仓、改名 `dsh-workspace-extsidebar`、git 版本管理、本机 DSH 加载、测试验收环境；0.9.0 批次已改搜索/自动保存/SVN/快捷键/初始化容错；发布准备（CHANGELOG / RELEASE / 离线包白名单）已落；当前焦点=退出 DSH 后装 0.9.0 并真机复验

## 待办

- [ ] 退出 DSH 后运行 `.\tools\install.ps1` 安装 0.9.0，真机复验：内容搜索完整性/高亮、完整路径开页签、SVN 改动、自动保存状态、两处快捷键、启动日志
- [ ] 真机 UI 剩余项补签（首轮已验 U1/U2/U3/F1/F4/G1/T1 与宿主路由，证据 tmp/evidence/）：U4/U5、F2/F3/F5–F13、G2–G4、T2–T5、R1–R5
- [ ] 确认 GitHub 远程与推送（本仓目前仅本地 git，无 remote）
- [ ] 按 `docs/RELEASE.md` 发 0.9.0：CHANGELOG 定版 → tag `v0.9.0` → 干净 worktree 构建离线包 → GitHub Release 附 zip（不发布 npm）
- [ ] 视需要为 ZCode 会话设置定时任务：DSH 升级后提醒重跑验收

## 备注

- 上游离线包原件与 SHA256 清单存 `tmp/`（不入库）；`docs/MANIFEST.original.json` 为建仓存档。
- 宿主 DSH 升级后三类检查必须全过：`run-all.ps1 -WithInstallTempProfile` + ACCEPTANCE.md 真机表 + fork 重基线评估。