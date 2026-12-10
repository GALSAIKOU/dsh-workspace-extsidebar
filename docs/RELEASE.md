# 发布流程（维护者）

> 面向维护者的单一发布流程：版本号、分支、门禁、打包、回验与发布说明。
> 使用者安装说明见 [`install-offline.md`](install-offline.md)，变更摘要见
> [`../CHANGELOG.md`](../CHANGELOG.md)。

## 1. 发布形态

| 形态 | 状态 | 产物 | 入口 |
|---|---|---|---|
| GitHub 仓库（源码） | 启用 | `main` 分支 + `vx.y.z` tag | `git push` |
| GitHub Release（分发） | 启用 | 离线包 `.zip` + 发布说明 | Release 附件 |
| npm 双包 | **不发布** | — | — |
| 插件市场 | 未启用 | 两个 bundle 条目 + `locale/*.json` 元数据 | 市场侧登记 |

源码与版本历史在 GitHub；使用者从 GitHub Release 下载离线包。离线包是唯一
自足的分发形态：包含两个 bundle、ripgrep 兜底、`install.ps1` 与
`SHA256SUMS.txt`，目标机不需要本仓库。`package.json` 的 `files` 白名单仍是
产物内容的事实来源，即使不走 npm。

## 2. 版本与 tag

- 主插件遵循 semver，版本写在
  `packages/dsh-workspace-extsidebar/package.json`。
- fork 版本规则为 `<宿主版本>.4col.N`，写在
  `forks/dsh-client-ui-layout-4col/package.json`；宿主升级需先评估重基线
  （见 [`LESSONS.md`](LESSONS.md)「fork 重基线」）。
- 发布 tag 为 annotated `v<主插件版本>`，必须指向 `package.json` 版本一致的提交。
- 已发布的 tag 不移动、不复用；需要修正就发 patch 版本。
- 版本事实同步到 `MEMORY.md`，离线包 `MANIFEST.json` 在构建时自动写入。

## 3. 分支策略

- `main` 是唯一长期分支，发布从 tag 构建，不从工作区分支直接打包。
- 只有发布冻结窗口才开短命 `release/x.y.z`：只允许版本号、`CHANGELOG.md` 与
  文案改动；tag 后合回 `main` 并删除。
- 需要给旧版本线出补丁时，从对应 tag 拉 `maint/x.y`，只 cherry-pick 修复。
- 不设「清理 / 打包 / 发布说明」专用分支。开发文件是否进产物由
  `package.json` 的 `files` 白名单决定，打包脚本按白名单复制。
- 建议用干净 worktree 打包，避免把未提交改动带进产物：

  ```powershell
  git worktree add ..\dsh-extsidebar-v0.9.0 v0.9.0
  cd ..\dsh-extsidebar-v0.9.0
  .\tools\build-offline.ps1 -Zip
  git worktree remove ..\dsh-extsidebar-v0.9.0
  ```

## 4. 发版检查单（按顺序）

1. **汇总变更**：把 `CHANGELOG.md` 的 `[Unreleased]` 改为
   `[x.y.z] - YYYY-MM-DD`。
2. **改版本号**：主插件必须改；fork 有改动时同步改。
3. **跑门禁**：

   ```powershell
   .\tests\run-all.ps1                       # 静态 / PII / 渲染 / 组合
   .\tests\run-all.ps1 -WithInstallTempProfile  # 涉及安装、打包、profile 时必加
   ```

   UI 变更还需按 [`../tests/ACCEPTANCE.md`](../tests/ACCEPTANCE.md) 真机签收并
   留存截图 / 录屏（`tmp/evidence/`，不入库）。
4. **提交**：`chore(release): x.y.z —— 一句话摘要`，正文列要点。
5. **打 tag**：

   ```powershell
   git tag -a v0.9.0 -m "v0.9.0"
   ```

6. **从 tag 构建**：

   ```powershell
   .\tools\build-offline.ps1 -Zip
   ```

   构建脚本会断言：两个 bundle 的 `files` 条目全部命中、`SHA256SUMS.txt` 逐文件
   回验通过。bundle 内容只含白名单文件，主插件额外带
   `verify/render-smoke.mjs`（离线包 README 的校验步骤要用）。
7. **回验产物**（不要只看脚本退出码）：

   ```powershell
   Expand-Archive .\dist\dsh-workspace-extsidebar-complete-offline.zip -DestinationPath .\tmp\pkg-check
   # 按 SHA256SUMS.txt 逐文件校验；再在临时 DSH home 安装并跑 render-smoke
   ```

8. **发布**：把 zip 上传到 Release，正文取 `CHANGELOG.md` 对应版本段；标注
   已验证的宿主版本与已知问题。
9. **收尾**：同步 `MEMORY.md` 版本事实；在 `NOTES.md` 关闭对应待办，任务日志
   追加到 `notes/<任务线>.md`。

## 5. 产物内容规则

- 两个 bundle 的复制范围来自各自 `package.json` 的 `files`（与 npm 同源），
  `package.json` 本身总是包含。
- 离线包额外包含：`install.ps1`、`README-安装说明.md`、`MANIFEST.json`、
  `SHA256SUMS.txt`、`bundles/*`、`vendor/ripgrep/@vscode/*`。
- 不进入产物的仓库文件：`DESIGN.md`、`docs/DEVELOPMENT.md`、`docs/USAGE.md`、
  `docs/DESIGN-files-interaction.md`、`docs/ROADMAP-*.md`、`verify/` 其余文件、
  `tests/`、`notes/`、`dist/`、`tmp/`。
- `dist/`、`tmp/`、`*.zip` 不提交。

## 6. 发布说明（Release notes）

- 标题：`vx.y.z —— 一句话主题`。
- 正文：`CHANGELOG.md` 对应版本段，补安装 / 升级步骤与已知问题。
- 面向使用者，不写内部重构流水账；破坏性变更、数据契约变化单独标注。

## 7. 回滚

- 不删除或移动已发布 tag，不覆盖已分发的 zip。
- 发布内容有误：立即发 patch 版本，并在旧 Release 标注 deprecated。
- 严重事故：撤下 Release 附件并说明原因，保留 tag 与 CHANGELOG 记录以便追溯。

## 8. GitHub 远程与 Release

远程仓库尚未配置时先完成一次：

```powershell
git remote add origin <git-url>
git push -u origin main
```

每个版本：

```powershell
git push origin main
git push origin v0.9.0
```

然后在 GitHub 创建 Release：

- 标题：`vx.y.z —— 一句话主题`；
- 附件：`dist/dsh-workspace-extsidebar-complete-offline.zip`；
- 正文：`CHANGELOG.md` 对应版本段，补安装 / 升级步骤与已知问题；
- 目标是 tag，不是分支；Release 发布后不回改附件。

不发布 npm。若将来启用市场渠道，再补两件事：主插件与 fork 同版本对应发布
（fork 不能缺位），以及随包分发 Mermaid（MIT）、ripgrep（MIT/Unlicense）时的
`THIRD-PARTY-NOTICES`。