/**
 * dsh-workspace-extsidebar — client half.
 *
 * Adds the fourth layout region: a workspace-bound column to the right of the
 * session-bound right sidebar. The column is the fork's root-scoped
 * `workspacebar` seat (declared by dsh-client-ui-layout-4col); this plugin is
 * its only occupant.
 *
 * The column is a two-level workbench (ROADMAP §3): level one is the fixed set
 * of workspace-scoped TYPES (files / changes / git / tasks / terminals), level
 * two is the INSTANCES of the active type (open files, open terminals, …).
 * Instance state is persisted per workspace under `tabs` in the same key domain.
 *
 * Read-only data comes from the host's `remote.workspaceFiles` namespace
 * (list / read / search / stat / changes) through the workspace's carrier
 * Session — the workspace column has no Session of its own (ROADMAP §5 risk 1).
 *
 * Separation from the session sidebar is total and asserted at runtime: no
 * registration into rightbar / rightbar.session / sidebar.right.pane.tab*, no
 * ctx.sidebarRight / ctx.sidebarRightTabs, no uiSession.adapter.current
 * patching, no per-session persistence keys. The binding key is the WORKSPACE,
 * derived read-only from workspaces.list + uiSession.adapter.current.
 *
 * Degradation: without the fork the inject('workspacebar') callback never runs,
 * forkPresent stays false, and the plugin renders nothing anywhere.
 */
window.__ModuleLoader__.load({
  id: "dsh-workspace-extsidebar",
  factory(require) {
    // A module that cannot even obtain React must not take the client boot
    // down: report it and register an inert plugin instead.
    let React;
    try {
      React = require("react");
    } catch (error) {
      try {
        console.error("dsh-workspace-extsidebar: cannot load react", error);
      } catch (_noConsole) {
        /* nothing else can be done here */
      }
      return { inject: [], apply() {} };
    }
    if (React === null || React === undefined || typeof React.createElement !== "function") {
      try {
        console.error("dsh-workspace-extsidebar: react module is unusable");
      } catch (_noConsole) {
        /* ignore */
      }
      return { inject: [], apply() {} };
    }
    const h = React.createElement;
    const { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React;
    const primitives = (() => {
      try {
        return require("@deepseek-ai/dsh-client-ui-primitives");
      } catch (_unavailable) {
        return undefined;
      }
    })();

    const NS = "workspaceRegion";
    const SHORTCUT_ID = "sidebar.workspace.toggle";
    // Per-workspace persistence key domain. Workspace-scoped by design — never
    // session-scoped, and never any dsh.sidebar-right.v1.* / dsh-sidebar:v1:* key.
    const PERSIST_PREFIX = "dsh.workspace-region.v1.";
    const DEFAULT_WORKSPACE_DIRECTORY = "default-workspace";
    const WORKSPACEBAR_MIN = 300;
    // Side-by-side (tree + content) needs room; below this the page falls back
    // to the stacked layout (DESIGN-files-interaction §4.2/§11).
    const SIDE_MIN_COLUMN = 520;
    // Level-one types. `file` is the only type with a body in B1; the others are
    // declared now so the type bar, instance model, and persistence are stable.
    const TAB_TYPES = ["file", "changes", "git", "tasks", "terminal"];
    // Saves stay on the single JSON request while ≤1M JS chars (worst-case
    // JSON escaping is ≤6 bytes/char, below the host's 8 MiB JSON body cap).
    // Larger drafts page through the host's atomic chunked-save session.
    const SAVE_CHUNK_CHARS = 1000000;
    // Large read-only previews (text / code) render as content-visibility
    // chunks instead of one giant text node: Chromium then lays out and paints
    // only the chunks near the viewport, so opening a 14k+ line file no longer
    // freezes the column while scrolling, selecting or finding stays lazy per
    // chunk, and the line-number gutter is chunked alongside the text so its
    // width is fixed by the total digit count. Small files keep the original
    // single-node markup.
    const CODE_CHUNK_LINES = 100;
    const LARGE_PREVIEW_LINES = 1500;
    const LARGE_PREVIEW_BYTES = 400000;
    // JSONL rows are all parsed/rendered one row at a time; past this line
    // count the list is windowed to the rows near the scroll viewport instead
    // of creating tens of thousands of DOM nodes up front.
    const JSONL_VIRTUAL_LINES = 1000;
    const JSONL_ROW_HEIGHT = 26.5;
    // Search results render in batches so a large result set never blocks the
    // UI in one paint (feedback #2).
    const SEARCH_BATCH = 200;
    // A name search has no total cap, so the streamed match array can grow
    // into the hundreds of thousands. Persisting that on every batch would
    // burn localStorage quota and spend most of a flush serializing it; small
    // finished result sets still survive a reload, and larger ones re-run
    // from the persisted query on mount.
    const SEARCH_PERSIST_MAX = 2000;
    // Content-search streaming cadence and per-file preview page size. Every
    // hit is kept on the group; the tree draws this many lines per file up
    // front and offers an explicit "show more" row for the rest so a hot file
    // neither floods the first paint nor hides later hits.
    const CONTENT_FLUSH_MS = 120;
    const CONTENT_HUNKS_PER_FILE = 50;
    // The column's own shortcuts are LOCAL (not registered with the host
    // shortcut service): Ctrl+F already belongs to the host's find command, so
    // a second global default would collide. They are matched only while focus
    // is inside the column, and every one of them is editable in Settings.
    const DEFAULT_SHORTCUTS = {
      findInFile: "Ctrl+F",
      searchFiles: "Ctrl+Shift+F",
      goToLine: "Ctrl+G",
    };
    const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);
    // Stable key names for keys whose `event.key` changes with Shift or layout.
    const CODE_KEY_NAMES = {
      Slash: "/",
      Backslash: "\\",
      Comma: ",",
      Period: ".",
      Semicolon: ";",
      Quote: "'",
      BracketLeft: "[",
      BracketRight: "]",
      Minus: "-",
      Equal: "=",
      Backquote: "`",
      Space: "Space",
      Enter: "Enter",
      Escape: "Escape",
      Tab: "Tab",
      Backspace: "Backspace",
      Delete: "Delete",
      Insert: "Insert",
      Home: "Home",
      End: "End",
      PageUp: "PageUp",
      PageDown: "PageDown",
      ArrowUp: "ArrowUp",
      ArrowDown: "ArrowDown",
      ArrowLeft: "ArrowLeft",
      ArrowRight: "ArrowRight",
    };

    const zh = {
      "footer.label": "工作区扩展侧边栏",
      "footer.aria": "切换工作区扩展侧边栏（第四栏）",
      "footer.concededTitle": "第四栏已打开，但窗口过窄暂时让位；点击可将其收起",
      "setting.status.conceded": "已展开，但窗口宽度不足，第四栏暂时让位给会话侧边栏",
      "setting.title": "工作区扩展侧边栏（第四栏）",
      "setting.description":
        "在会话区域右侧显示独立的第四栏：绑定当前工作区的工作台（文件 / 改动 / Git / 任务 / 终端），宽度按工作区记忆。需要四栏布局 fork（dsh-client-ui-layout-4col）。",
      "setting.hintFork":
        "未检测到四栏布局 fork：请安装 dsh-client-ui-layout-4col 后刷新客户端。",
      "setting.status.on": "已展开：显示当前工作区的工作台",
      "setting.status.off": "已收起：第四栏不占用布局空间",
      "setting.status.none": "当前会话不属于任何工作区",
      "region.defaultName": "默认工作区",
      "region.path": "路径",
      "region.collapse": "收起第四栏",
      "region.empty": "这个工作区还没有会话。",
      "region.noWorkspace": "当前会话不属于任何工作区；第四栏仅在打开属于某工作区的会话时显示内容。",
      "region.waiting": "正在读取工作区…",
      "region.openFailed": "无法打开该会话。",
      "tab.file": "文件",
      "tab.changes": "改动",
      "tab.git": "Git",
      "tab.tasks": "任务",
      "tab.terminal": "终端",
      "tab.more": "更多实例",
      "tab.close": "关闭",
      "tab.closeAll": "关闭全部",
      "tab.tree": "文件树",
      "tab.addTree": "新建文件树页签",
      "tab.open": "打开",
      "tab.copyRelative": "复制相对路径",
      "tab.copyAbsolute": "复制绝对路径",
      "tab.copyName": "复制文件名",
      "tab.reveal": "在文件管理器中显示",
      "tab.viewChanges": "查看改动",
      "tab.splitOpen": "并排显示此文件",
      "tab.closeRight": "关闭右侧",
      "tab.copied": "已复制。",
      "tab.copyFailed": "复制失败。",
      "tab.actionFailed": "打开失败。",
      "tab.openUnavailable": "当前环境不支持用系统程序打开。",
      "tab.empty.hint": "从文件树打开一个文件，或等待后续批次接入本类型的实例。",
      "file.search.placeholder": "搜索工作区文件…",
      "file.search.hint": "输入名称或路径；支持忽略规则过滤。",
      "file.refresh": "刷新文件树",
      "file.compact": "紧凑模式",
      "file.compact.on": "紧凑模式已开启：目录链折叠为单行。",
      "file.compact.off": "紧凑模式已关闭。",
      "file.tree": "文件树",
      "file.tree.collapse": "折叠文件树",
      "file.tree.expand": "展开文件树",
      "file.tree.resize": "调整文件树宽度",
      "file.side.toggle": "并排布局",
      "file.side.on": "并排布局已开启（需要 ≥520px）。",
      "file.side.off": "并排布局：树与文件同屏（需要 ≥520px）。",
      "file.side.warn": "窗口宽度不足：文件树侧栏需要 ≥520px，已临时收起。",
      "file.side.back": "收起文件树",
      "file.layout.toggle": "切换文件树侧栏",
      "file.layout.toggleOn": "显示文件树侧栏（≥520px）",
      "file.layout.toggleOff": "隐藏文件树侧栏",
      "file.more.label": "更多文件操作",
      "file.more.treeShow": "显示文件树侧栏",
      "file.more.treeHide": "隐藏文件树侧栏",
      "file.preview.tooLarge": "文件过大，无法预览。",
      "file.openNew": "在新页签中打开",
      "tab.duplicate": "再开一个相同页签",
      "file.pane.empty": "空窗格：点上方页签、在文件树里打开文件，或把页签拖进来",
      "file.sort": "排序",
      "file.sort.name": "按名称排序",
      "file.sort.type": "按类型排序",
      "file.sort.dirsFirst": "文件夹优先",
      "file.loading": "正在读取目录…",
      "file.failed": "读取失败：{message}",
      "file.retry": "重试",
      "file.truncated": "目录条目过多，仅显示前 {count} 项。",
      "file.search.partial": "搜索可能不完整：部分文件或目录无法读取。",
      "file.noCarrier": "该工作区没有可用会话，无法读取文件。请先在该工作区打开一个会话。",
      "file.empty": "这个工作区还没有可列出的文件。",
      "file.search.empty": "没有匹配的文件。",
      "file.search.clear": "清除搜索",
      "file.search.count": "{count} 个匹配",
      "file.search.truncated": "结果过多，仅显示部分。",
      "file.search.progress": "正在显示 {shown}/{total}…",
      "file.search.working": "正在搜索…",
      "file.search.excludeVcs": "排除版本控制目录（.git / .svn / …）",
      "file.search.excludeNodeModules": "排除 node_modules 依赖目录",
      "file.search.excludeBinary": "排除二进制文件",
      "file.search.noFollowSymlinks": "不跟随符号链接",
      "file.search.respectDotIgnore": "尊重 .ignore / .rgignore",
      "file.search.modeName": "文件名搜索",
      "file.search.modeContent": "内容搜索",
      "file.search.placeholderContent": "搜索工作区文件内容…",
      "file.search.modeSwitch": "切换搜索模式：文件名 / 内容",
      "file.search.filter": "搜索过滤",
      "file.search.filterTitle": "搜索过滤（包含 / 排除 / 大小写 / 正则）",
      "file.search.include": "包含（每行一个 glob）",
      "file.search.exclude": "排除（每行一个 glob）",
      "file.search.case": "区分大小写",
      "file.search.word": "全字匹配",
      "file.search.regex": "使用正则表达式",
      "file.search.hidden": "包含隐藏文件",
      "file.search.gitignore": "尊重 .gitignore",
      "file.search.filterReset": "重置过滤",
      "file.search.filterDone": "完成",
      "file.search.presets": "搜索配置",
      "file.search.presetsTitle": "保存 / 切换搜索配置",
      "file.search.presetsActive": "搜索配置（当前：{name}）",
      "file.search.preset.save": "保存当前搜索配置…",
      "file.search.preset.saveShort": "保存为配置…",
      "file.search.preset.name": "为当前搜索配置命名",
      "file.search.preset.placeholder": "例如：只看 TS 源码",
      "file.search.preset.saveAction": "保存",
      "file.search.preset.saved": "已保存搜索配置：{name}",
      "file.search.preset.updated": "已更新搜索配置：{name}",
      "file.search.preset.applied": "已切换搜索配置：{name}",
      "file.search.preset.switchHeader": "切换搜索配置",
      "file.search.preset.manageHeader": "管理配置",
      "file.search.preset.delete": "删除配置：{name}",
      "file.search.preset.deleteTitle": "删除搜索配置？",
      "file.search.preset.deleteMessage": "确定删除搜索配置「{name}」吗？此操作不可撤销。",
      "file.search.preset.deleteAction": "删除",
      "file.search.preset.deleted": "已删除搜索配置：{name}",
      "file.search.preset.reset": "恢复默认搜索配置",
      "file.search.preset.resetDone": "已恢复默认搜索配置",
      "file.autosave.saving": "正在自动保存…",
      "file.autosave.pending": "等待自动保存…",
      "file.autosave.saved": "已自动保存 {time}",
      "file.autosave.on": "自动保存已开启",
      "file.autosave.hint": "自动保存已开启；按 Ctrl+S 立即保存并保持编辑。",
      "file.autosave.paused": "自动保存已暂停（磁盘上的文件已更改）",
      "file.autosave.failed": "自动保存失败",
      "file.preview": "预览",
      "file.preview.loading": "正在读取文件…",
      "file.preview.rendering": "正在渲染…",
      "file.preview.failed": "无法读取该文件：{message}",
      "file.preview.empty": "该文件为空。",
      "file.preview.close": "关闭",
      "file.preview.back": "返回浏览",
      "file.instance.dirty": "未保存",
      "file.instance.unread": "未读",
      "file.open": "打开",
      "file.copy.done": "已复制。",
      "file.copy.failed": "复制失败。",
      "file.copy.relative": "复制相对路径",
      "file.copy.absolute": "复制绝对路径",
      "file.copy.name": "复制文件名",
      "file.copy.nameMany": "复制文件名（{count} 项）",
      "file.selected.copy": "复制路径（{count} 项）",
      "file.removeSelected": "删除所选",
      "file.viewChanges": "查看改动",
      "file.close.title": "关闭文件？",
      "file.close.titleMany": "关闭文件？",
      "file.close.all.dirty": "{count} 个文件有未保存的修改。",
      "file.close.all.discard": "丢弃并关闭全部",
      "file.edit": "编辑",
      "file.edit.cancel": "取消",
      "file.edit.tooLarge": "文件过大，仅可分页查看。",
      "file.conflict.message": "文件已在磁盘上被其他来源修改。",
      "file.conflict.reload": "重新载入磁盘内容",
      "file.conflict.keep": "继续编辑",
      "file.save": "保存",
      "file.close.dirty": "该文件有未保存的修改。",
      "file.close.discard": "丢弃并关闭",
      "file.close.save": "保存并关闭",
      "file.preview.refresh": "刷新预览",
      "file.reload.title": "重新载入文件？",
      "file.reload.confirm": "该文件有未保存的修改；刷新将丢弃这些修改。",
      "file.reload.apply": "重新载入",
      "file.new.file": "新建文件",
      "file.new.folder": "新建目录",
      "file.rename": "重命名",
      "file.remove": "删除",
      "file.find.placeholder": "在文件中查找…",
      "file.find.prev": "上一个",
      "file.find.next": "下一个",
      "file.find.close": "关闭查找",
      "file.find.toggle": "在文件中查找",
      "file.find.matchCase": "区分大小写",
      "file.find.regex": "使用正则表达式",
      "file.find.regexError": "正则无效",
      "file.find.replaceToggle": "展开 / 收起替换",
      "file.find.replacePlaceholder": "替换为…",
      "file.find.replaceOne": "替换",
      "file.find.replaceAll": "全部替换",
      "file.goToLine.placeholder": "跳转到物理行…",
      "file.goToLine.inputLabel": "物理行号",
      "file.goToLine.invalid": "请输入 1–{max} 的行号",
      "file.goToLine.close": "关闭行跳转",
      "file.search.replaceToggle": "展开 / 收起工作区替换",
      "file.search.replacePlaceholder": "替换为…",
      "file.search.replaceAll": "全部替换",
      "file.search.replaceTitle": "替换整个工作区的内容？",
      "file.search.replaceMessage": "将在 {files} 个文件中替换 {count} 处匹配（含 {sample}）。此操作直接改写磁盘文件且不可撤销；已有未保存修改的页签不会自动覆盖。",
      "file.search.replaceMessageNoCount": "将按当前内容搜索条件把匹配项替换为「{replacement}」。此操作直接改写磁盘文件且不可撤销；已有未保存修改的页签不会自动覆盖。",
      "file.search.replaceConfirm": "全部替换",
      "file.search.replaceRunning": "正在替换（已改 {files} 个文件、{count} 处）…",
      "file.search.replaceDone": "已在 {files} 个文件中替换 {count} 处",
      "file.search.replaceDoneSkipped": "已在 {files} 个文件中替换 {count} 处（跳过 {skipped} 个，失败 {failed} 个）",
      "file.search.replaceReportSummary": "上次替换结果：已改 {files} 个文件、{count} 处；跳过 {skipped} 个，失败 {failed} 个",
      "file.search.replaceSkippedLabel": "跳过：",
      "file.search.replaceFailedLabel": "失败：",
      "file.search.replaceReportClose": "关闭替换结果",
      "file.search.skip.dirty": "页签有未保存修改",
      "file.search.skip.binary": "二进制文件",
      "file.search.skip.unmatched": "匹配结果与搜索不一致",
      "file.search.skip.unknown": "未知原因",
      "file.search.replaceEmpty": "没有可替换的匹配项。",
      "file.search.moreHits": "显示其余 {count} 行",
      "file.search.fewerHits": "收起命中行",
      "file.name.placeholder": "名称…",
      "file.create": "创建",
      "file.rename.apply": "重命名",
      "file.remove.confirm": "删除",
      "file.remove.title": "删除项目？",
      "file.remove.message": "确定删除 {name} 吗？此操作不可撤销。",
      "file.action.failed": "操作失败：{message}",
      "file.action.done": "已完成。",
      "cancel": "取消",
      "file.selected": "已选 {count} 项",
      "file.select.clear": "清除",
      "file.openExternal": "打开方式",
      "file.openDefault": "用默认应用打开",
      "file.reveal": "在文件管理器中显示",
      "file.openExternal.unavailable": "当前环境不支持用系统程序打开。",
      "file.removeMany.message": "确定删除选中的 {count} 项吗？此操作不可撤销。",
      "file.removeMany.title": "删除选中的项目？",
      "file.removeMany.done": "已删除 {count} 项。",
      "git.notRepo": "该工作区不是 Git 仓库。",
      "changes.notRepo": "该工作区不是 Git / SVN 工作副本。",
      "changes.svn": "SVN 改动",
      "tortoise.wrongVcs": "当前目标不是 {tool} 工作副本",
      "tortoise.noSession": "当前会话不可用。",
      "tortoise.failed": "无法启动 {tool}：{message}",
      "tortoise.svnName": "TortoiseSVN",
      "tortoise.gitName": "TortoiseGit",
      "tortoise.svn.update": "更新",
      "tortoise.svn.commit": "提交…",
      "tortoise.svn.history": "历史",
      "tortoise.svn.log": "显示日志",
      "tortoise.svn.repobrowser": "版本库浏览器",
      "tortoise.svn.revisiongraph": "版本图",
      "tortoise.svn.repostatus": "检查修改",
      "tortoise.svn.blame": "追溯",
      "tortoise.svn.changes": "改动",
      "tortoise.svn.diff": "比较差异",
      "tortoise.svn.prevdiff": "与前一版本比较",
      "tortoise.svn.revert": "还原…",
      "tortoise.svn.cleanup": "清理…",
      "tortoise.svn.resolve": "解决冲突",
      "tortoise.svn.add": "添加…",
      "tortoise.svn.branch": "分支 / 合并",
      "tortoise.svn.copy": "分支/标记…",
      "tortoise.svn.switch": "切换…",
      "tortoise.svn.merge": "合并…",
      "tortoise.svn.mergeall": "合并全部…",
      "tortoise.svn.relocate": "重定位…",
      "tortoise.svn.patch": "补丁",
      "tortoise.svn.createpatch": "创建补丁…",
      "tortoise.svn.repo": "仓库",
      "tortoise.svn.import": "导入…",
      "tortoise.svn.export": "导出…",
      "tortoise.svn.tools": "TortoiseSVN",
      "tortoise.svn.settings": "设置",
      "tortoise.svn.help": "帮助",
      "tortoise.svn.about": "关于",
      "tortoise.git.commit": "提交…",
      "tortoise.git.sync": "同步…",
      "tortoise.git.pull": "拉取…",
      "tortoise.git.push": "推送…",
      "tortoise.git.fetch": "获取…",
      "tortoise.git.history": "历史",
      "tortoise.git.log": "显示日志",
      "tortoise.git.reflog": "显示引用日志",
      "tortoise.git.refbrowse": "浏览引用",
      "tortoise.git.revisiongraph": "版本图",
      "tortoise.git.repobrowser": "版本库浏览器",
      "tortoise.git.blame": "追溯",
      "tortoise.git.changes": "改动",
      "tortoise.git.diff": "比较差异",
      "tortoise.git.prevdiff": "与前一版本比较",
      "tortoise.git.repostatus": "检查修改",
      "tortoise.git.revert": "还原…",
      "tortoise.git.cleanup": "清理…",
      "tortoise.git.resolve": "解决冲突",
      "tortoise.git.add": "添加…",
      "tortoise.git.branchGroup": "分支 / 合并",
      "tortoise.git.switch": "切换/检出…",
      "tortoise.git.merge": "合并…",
      "tortoise.git.rebase": "变基…",
      "tortoise.git.branch": "创建分支…",
      "tortoise.git.tag": "创建标记…",
      "tortoise.git.stash": "贮藏",
      "tortoise.git.stashsave": "贮藏改动",
      "tortoise.git.stashapply": "应用贮藏",
      "tortoise.git.stashpop": "弹出贮藏",
      "tortoise.git.stashlist": "贮藏列表",
      "tortoise.git.patch": "补丁",
      "tortoise.git.formatpatch": "创建补丁序列…",
      "tortoise.git.importpatch": "应用补丁序列…",
      "tortoise.git.submodule": "子模块",
      "tortoise.git.subadd": "添加子模块…",
      "tortoise.git.subupdate": "更新子模块…",
      "tortoise.git.subsync": "同步子模块",
      "tortoise.git.repo": "仓库",
      "tortoise.git.export": "导出…",
      "tortoise.git.tools": "TortoiseGit",
      "tortoise.git.settings": "设置",
      "tortoise.git.help": "帮助",
      "tortoise.git.about": "关于",
      "settings.groupTortoise": "Tortoise 右键菜单",
      "settings.tortoiseHint": "工作区是 Git/SVN 仓库且本机安装了对应 Tortoise 时，文件树与文件页签的右键菜单出现工具子菜单。这里控制子菜单内的指令显隐；两个工具入口固定保留。",
      "settings.tortoiseEnable": "启用 Tortoise 子菜单",
      "settings.tortoise.notInstalled": "未检测到安装",
      "settings.tortoise.all": "全选",
      "settings.tortoise.none": "全不选",
      "settings.instRows": "页签条行数",
      "settings.instRowsHint": "两行时页签条换行显示，窄栏也能同时看到更多已打开的文件；也可在页签条「更多」下拉里切换。",
      "settings.instRowsOne": "一行",
      "settings.instRowsTwo": "两行",
      "settings.groupStrip": "页签条",
      "git.svnUnsupported": "SVN 工作副本不支持提交图与历史；请在「变更」页查看差异。",
      "file.git.badge": "查看改动：{path}",
      "git.clean": "工作区没有改动。",
      "git.staged": "已暂存",
      "git.unstaged": "未暂存",
      "git.noDiff": "该文件没有可显示的差异。",
      "git.view.changes": "变更",
      "git.view.history": "历史",
      "git.view.graph": "提交图",
      "git.history.title": "提交历史",
      "git.graph.title": "提交图",
      "git.show.title": "提交详情",
      "git.loadMore": "加载更多",
      "git.loadingMore": "正在加载更多…",
      "git.loadedAll": "已加载全部 {count} 条",
      "git.stage": "暂存",
      "git.unstage": "取消暂存",
      "git.discard": "丢弃",
      "git.commit": "提交",
      "git.commit.placeholder": "提交消息…",
      "git.pull": "拉取",
      "git.push": "推送",
      "git.confirm.discard": "确定丢弃 {name} 的改动吗？未提交的改动将丢失。",
      "git.confirm.commit": "确定提交当前已暂存的改动吗？",
      "git.confirm.pull": "确定从上游拉取吗？（仅快进）",
      "git.confirm.push": "确定推送到上游吗？",
      "git.confirm.title.discard": "丢弃改动？",
      "git.confirm.title.commit": "提交改动？",
      "git.confirm.title.pull": "拉取改动？",
      "git.confirm.title.push": "推送改动？",
      "git.busy": "正在执行…",
      "git.done": "已完成。",
      "file.exists": "同名条目已存在。",
      "file.toc": "目录",
      "file.page.prev": "上一页",
      "file.page.next": "下一页",
      "file.page.info": "第 {page} 页",
      "file.line": "第 {count} 行",
      "changes.empty": "改动页将在 Git 批次（B4）接入 git.status / git.diff。",
      "git.empty": "Git 页将在 B4 接入提交图、历史与 blame。",
      "tasks.empty": "任务页将在 B5 接入跨会话子代理拓扑与后台任务。",
      "terminal.empty": "终端页将在 B5 接入工作区各会话终端聚合。",
      "terminal.landing": "在第四栏内运行工作区终端；关闭页签会终止进程，切走页签时进程保留。",
      "terminal.new": "新建终端",
      "terminal.newTab": "新建终端页签",
      "terminal.unavailable": "宿主未提供终端服务，无法创建终端。",
      "terminal.noSession": "当前工作区没有可用会话，无法创建终端。",
      "terminal.existing": "可接入的终端",
      "terminal.attach": "接入",
      "terminal.loadingList": "正在读取终端…",
      "terminal.loadFailed": "终端运行库加载失败。",
      "terminal.missing": "该终端已不存在。",
      "terminal.status.loading": "正在加载终端…",
      "terminal.status.creating": "正在创建终端…",
      "terminal.status.connecting": "正在连接…",
      "terminal.status.disconnected": "连接已断开",
      "terminal.status.closed": "终端已关闭",
      "terminal.status.exited": "进程已退出（{code}）",
      "terminal.status.failed": "终端不可用",
      "terminal.status.readonly": "只读（另一个视图持有输入）",
      "terminal.retry": "重试",
      "terminal.reconnect": "重新连接",
      "terminal.control": "接管输入",
      "terminal.failedDetail": "终端操作失败：{message}",
      "terminal.state.running": "运行中",
      "terminal.state.exited": "已退出",
      "terminal.state.failed": "不可用",
      "terminal.close.title": "关闭终端？",
      "terminal.close.confirm": "关闭终端将终止其进程。",
      "terminal.close.confirmCount": "将终止 {count} 个终端进程。",
      "terminal.close.terminate": "终止并关闭",
    };
    const en = {
      "footer.label": "Workspace Ext Sidebar",
      "footer.aria": "Toggle the workspace ext sidebar (fourth region)",
      "footer.concededTitle": "The fourth region is open but conceded for width; click to collapse it",
      "setting.status.conceded": "Expanded, but the frame is too narrow for both columns; the fourth region is conceded",
      "setting.title": "Workspace ext sidebar (fourth region)",
      "setting.description":
        "Show an independent fourth region to the right of the conversation area: the current workspace's workbench (files / changes / Git / tasks / terminals), with per-workspace width memory. Requires the four-column layout fork (dsh-client-ui-layout-4col).",
      "setting.hintFork":
        "Four-column layout fork not detected: install dsh-client-ui-layout-4col and refresh the client.",
      "setting.status.on": "Expanded: shows the current workspace's workbench",
      "setting.status.off": "Collapsed: the fourth region reserves no layout space",
      "setting.status.none": "The current session belongs to no workspace",
      "region.defaultName": "Default workspace",
      "region.path": "Path",
      "region.collapse": "Collapse the workspace column",
      "region.empty": "This workspace has no sessions yet.",
      "region.noWorkspace":
        "The current session belongs to no workspace; the column shows content only while a session of some workspace is open.",
      "region.waiting": "Loading workspaces…",
      "region.openFailed": "Could not open that session.",
      "tab.file": "Files",
      "tab.changes": "Changes",
      "tab.git": "Git",
      "tab.tasks": "Tasks",
      "tab.terminal": "Terminal",
      "tab.more": "More instances",
      "tab.close": "Close",
      "tab.closeAll": "Close all",
      "tab.tree": "Files",
      "tab.addTree": "New file-tree tab",
      "tab.open": "Open",
      "tab.copyRelative": "Copy relative path",
      "tab.copyAbsolute": "Copy absolute path",
      "tab.copyName": "Copy file name",
      "tab.reveal": "Reveal in file manager",
      "tab.viewChanges": "View changes",
      "tab.splitOpen": "Split this file",
      "tab.closeRight": "Close to the right",
      "tab.copied": "Copied.",
      "tab.copyFailed": "Copy failed.",
      "tab.actionFailed": "Open failed.",
      "tab.openUnavailable": "Opening with the system app is unavailable here.",
      "tab.empty.hint": "Open a file from the tree, or wait for a later batch to fill this type.",
      "file.search.placeholder": "Search workspace files…",
      "file.search.hint": "Name or path; respects ignore rules.",
      "file.refresh": "Refresh the file tree",
      "file.compact": "Compact mode",
      "file.compact.on": "Compact mode on: directory chains fold into one row.",
      "file.compact.off": "Compact mode off.",
      "file.tree": "File tree",
      "file.tree.collapse": "Collapse the file tree",
      "file.tree.expand": "Expand the file tree",
      "file.tree.resize": "Resize the file tree",
      "file.side.toggle": "Side-by-side layout",
      "file.side.on": "Side-by-side on (needs a >=520px column).",
      "file.side.off": "Side-by-side: tree and file together (needs >=520px).",
      "file.side.warn": "The column is under 520px: the file tree pane needs >=520px, so it is hidden.",
      "file.side.back": "Hide tree",
      "file.layout.toggle": "Toggle the file tree pane",
      "file.layout.toggleOn": "Show the file tree pane (>=520px)",
      "file.layout.toggleOff": "Hide the file tree pane",
      "file.more.label": "More file actions",
      "file.more.treeShow": "Show the file tree pane",
      "file.more.treeHide": "Hide the file tree pane",
      "file.preview.tooLarge": "This file is too large to preview.",
      "file.openNew": "Open in new tab",
      "tab.duplicate": "Open another tab for this file",
      "file.pane.empty": "Empty pane: pick a tab above, open a file in the tree, or drag a tab here",
      "file.sort": "Sort",
      "file.sort.name": "Sort by name",
      "file.sort.type": "Sort by type",
      "file.sort.dirsFirst": "Folders first",
      "file.loading": "Loading directory…",
      "file.failed": "Read failed: {message}",
      "file.retry": "Retry",
      "file.truncated": "Too many entries; showing the first {count}.",
      "file.search.partial": "Search may be incomplete: some files or folders could not be read.",
      "file.noCarrier": "This workspace has no usable session, so files cannot be read. Open a session in this workspace first.",
      "file.empty": "This workspace has no listable files yet.",
      "file.search.empty": "No matching files.",
      "file.search.clear": "Clear search",
      "file.search.count": "{count} match(es)",
      "file.search.truncated": "Too many results; showing a part.",
      "file.search.progress": "Showing {shown}/{total}…",
      "file.search.working": "Searching…",
      "file.search.excludeVcs": "Exclude VCS metadata dirs (.git / .svn / …)",
      "file.search.excludeNodeModules": "Exclude node_modules dependency dirs",
      "file.search.excludeBinary": "Exclude binary files",
      "file.search.noFollowSymlinks": "Do not follow symbolic links",
      "file.search.respectDotIgnore": "Respect .ignore / .rgignore",
      "file.search.modeName": "Search file names",
      "file.search.modeContent": "Search contents",
      "file.search.placeholderContent": "Search workspace file contents…",
      "file.search.modeSwitch": "Switch mode: file names / contents",
      "file.search.filter": "Search filters",
      "file.search.filterTitle": "Search filters (include / exclude / case / regex)",
      "file.search.include": "Include (one glob per line)",
      "file.search.exclude": "Exclude (one glob per line)",
      "file.search.case": "Match case",
      "file.search.word": "Whole word",
      "file.search.regex": "Use regex",
      "file.search.hidden": "Include hidden",
      "file.search.gitignore": "Respect .gitignore",
      "file.search.filterReset": "Reset filters",
      "file.search.filterDone": "Done",
      "file.search.presets": "Saved search setups",
      "file.search.presetsTitle": "Save / switch search setups",
      "file.search.presetsActive": "Search setups (current: {name})",
      "file.search.preset.save": "Save current search setup…",
      "file.search.preset.saveShort": "Save as setup…",
      "file.search.preset.name": "Name this search setup",
      "file.search.preset.placeholder": "For example: TS sources only",
      "file.search.preset.saveAction": "Save",
      "file.search.preset.saved": "Saved search setup: {name}",
      "file.search.preset.updated": "Updated search setup: {name}",
      "file.search.preset.applied": "Switched to search setup: {name}",
      "file.search.preset.switchHeader": "Switch setup",
      "file.search.preset.manageHeader": "Manage setups",
      "file.search.preset.delete": "Delete setup: {name}",
      "file.search.preset.deleteTitle": "Delete search setup?",
      "file.search.preset.deleteMessage": "Delete the saved search setup \"{name}\"? This cannot be undone.",
      "file.search.preset.deleteAction": "Delete",
      "file.search.preset.deleted": "Deleted search setup: {name}",
      "file.search.preset.reset": "Reset to default search setup",
      "file.search.preset.resetDone": "Restored the default search setup",
      "file.autosave.saving": "Auto-saving…",
      "file.autosave.pending": "Waiting to auto-save…",
      "file.autosave.saved": "Auto-saved {time}",
      "file.autosave.on": "Auto-save is on",
      "file.autosave.hint": "Auto-save is on; press Ctrl+S to save now and keep editing.",
      "file.autosave.paused": "Auto-save paused (the file changed on disk)",
      "file.autosave.failed": "Auto-save failed",
      "file.preview": "Preview",
      "file.preview.loading": "Reading file…",
      "file.preview.rendering": "Rendering…",
      "file.preview.failed": "Could not read this file: {message}",
      "file.preview.empty": "This file is empty.",
      "file.preview.close": "Close",
      "file.preview.back": "Back to the file tree",
      "file.instance.dirty": "Unsaved",
      "file.instance.unread": "Unread",
      "file.open": "Open",
      "file.copy.done": "Copied.",
      "file.copy.failed": "Copy failed.",
      "file.copy.relative": "Copy relative path",
      "file.copy.absolute": "Copy absolute path",
      "file.copy.name": "Copy file name",
      "file.copy.nameMany": "Copy file names ({count})",
      "file.selected.copy": "Copy paths ({count})",
      "file.removeSelected": "Delete selected",
      "file.viewChanges": "View changes",
      "file.close.title": "Close file?",
      "file.close.titleMany": "Close files?",
      "file.close.all.dirty": "{count} file(s) have unsaved changes.",
      "file.close.all.discard": "Discard and close all",
      "file.edit": "Edit",
      "file.edit.cancel": "Cancel",
      "file.edit.tooLarge": "This file is too large to edit; it stays read-only.",
      "file.conflict.message": "This file changed on disk since it was loaded.",
      "file.conflict.reload": "Reload from disk",
      "file.conflict.keep": "Keep editing",
      "file.save": "Save",
      "file.close.dirty": "This file has unsaved changes.",
      "file.close.discard": "Discard and close",
      "file.close.save": "Save and close",
      "file.preview.refresh": "Refresh preview",
      "file.reload.title": "Reload file?",
      "file.reload.confirm": "This file has unsaved changes; reloading discards them.",
      "file.reload.apply": "Reload",
      "file.new.file": "New file",
      "file.new.folder": "New folder",
      "file.rename": "Rename",
      "file.remove": "Delete",
      "file.find.placeholder": "Find in file…",
      "file.find.prev": "Previous match",
      "file.find.next": "Next match",
      "file.find.close": "Close find",
      "file.find.toggle": "Find in file",
      "file.find.matchCase": "Match case",
      "file.find.regex": "Use regular expression",
      "file.find.regexError": "Invalid regex",
      "file.find.replaceToggle": "Toggle replace",
      "file.find.replacePlaceholder": "Replace with…",
      "file.find.replaceOne": "Replace",
      "file.find.replaceAll": "Replace all",
      "file.goToLine.placeholder": "Go to physical line…",
      "file.goToLine.inputLabel": "Physical line number",
      "file.goToLine.invalid": "Enter a line from 1 to {max}",
      "file.goToLine.close": "Close go to line",
      "file.search.replaceToggle": "Toggle workspace replace",
      "file.search.replacePlaceholder": "Replace with…",
      "file.search.replaceAll": "Replace all",
      "file.search.replaceTitle": "Replace across the workspace?",
      "file.search.replaceMessage": "Replace {count} matches across {files} files (including {sample}). Disk files are overwritten immediately and this cannot be undone; tabs with unsaved edits will stay untouched.",
      "file.search.replaceMessageNoCount": "Replace matches for the current content search with \"{replacement}\". Disk files are overwritten immediately and this cannot be undone; tabs with unsaved edits will stay untouched.",
      "file.search.replaceConfirm": "Replace all",
      "file.search.replaceRunning": "Replacing ({files} files, {count} matches)…",
      "file.search.replaceDone": "Replaced {count} matches in {files} files",
      "file.search.replaceDoneSkipped": "Replaced {count} matches in {files} files ({skipped} skipped, {failed} failed)",
      "file.search.replaceReportSummary": "Last replace: {count} matches in {files} files; {skipped} skipped, {failed} failed",
      "file.search.replaceSkippedLabel": "Skipped:",
      "file.search.replaceFailedLabel": "Failed:",
      "file.search.replaceReportClose": "Close replace report",
      "file.search.skip.dirty": "tab has unsaved edits",
      "file.search.skip.binary": "binary file",
      "file.search.skip.unmatched": "ripgrep and matcher disagree",
      "file.search.skip.unknown": "unknown reason",
      "file.search.replaceEmpty": "No matches to replace.",
      "file.search.moreHits": "Show {count} more lines",
      "file.search.fewerHits": "Show fewer lines",
      "file.name.placeholder": "Name…",
      "file.create": "Create",
      "file.rename.apply": "Rename",
      "file.remove.confirm": "Delete",
      "file.remove.title": "Delete item?",
      "file.remove.message": "Delete {name}? This cannot be undone.",
      "file.action.failed": "Action failed: {message}",
      "file.action.done": "Done.",
      "cancel": "Cancel",
      "file.selected": "{count} selected",
      "file.select.clear": "Clear",
      "file.openExternal": "Open with",
      "file.openDefault": "Open with default app",
      "file.reveal": "Reveal in file manager",
      "file.openExternal.unavailable": "Opening with the system app is unavailable here.",
      "file.removeMany.message": "Delete the {count} selected item(s)? This cannot be undone.",
      "file.removeMany.title": "Delete selected items?",
      "file.removeMany.done": "Deleted {count} item(s).",
      "git.notRepo": "This workspace is not a Git repository.",
      "changes.notRepo": "This workspace is not a Git or SVN working copy.",
      "changes.svn": "SVN changes",
      "tortoise.wrongVcs": "This target is not a {tool} working copy",
      "tortoise.noSession": "The current session is unavailable.",
      "tortoise.failed": "Could not start {tool}: {message}",
      "tortoise.svnName": "TortoiseSVN",
      "tortoise.gitName": "TortoiseGit",
      "tortoise.svn.update": "Update",
      "tortoise.svn.commit": "Commit…",
      "tortoise.svn.history": "History",
      "tortoise.svn.log": "Show log",
      "tortoise.svn.repobrowser": "Repo-browser",
      "tortoise.svn.revisiongraph": "Revision graph",
      "tortoise.svn.repostatus": "Check for modifications",
      "tortoise.svn.blame": "Blame",
      "tortoise.svn.changes": "Changes",
      "tortoise.svn.diff": "Diff",
      "tortoise.svn.prevdiff": "Diff with previous version",
      "tortoise.svn.revert": "Revert…",
      "tortoise.svn.cleanup": "Clean up…",
      "tortoise.svn.resolve": "Resolve",
      "tortoise.svn.add": "Add…",
      "tortoise.svn.branch": "Branch / Merge",
      "tortoise.svn.copy": "Branch/tag…",
      "tortoise.svn.switch": "Switch…",
      "tortoise.svn.merge": "Merge…",
      "tortoise.svn.mergeall": "Merge all…",
      "tortoise.svn.relocate": "Relocate…",
      "tortoise.svn.patch": "Patch",
      "tortoise.svn.createpatch": "Create patch…",
      "tortoise.svn.repo": "Repository",
      "tortoise.svn.import": "Import…",
      "tortoise.svn.export": "Export…",
      "tortoise.svn.tools": "TortoiseSVN",
      "tortoise.svn.settings": "Settings",
      "tortoise.svn.help": "Help",
      "tortoise.svn.about": "About",
      "tortoise.git.commit": "Commit…",
      "tortoise.git.sync": "Sync…",
      "tortoise.git.pull": "Pull…",
      "tortoise.git.push": "Push…",
      "tortoise.git.fetch": "Fetch…",
      "tortoise.git.history": "History",
      "tortoise.git.log": "Show log",
      "tortoise.git.reflog": "Show Reflog",
      "tortoise.git.refbrowse": "Browse References",
      "tortoise.git.revisiongraph": "Revision graph",
      "tortoise.git.repobrowser": "Repo-browser",
      "tortoise.git.blame": "Blame",
      "tortoise.git.changes": "Changes",
      "tortoise.git.diff": "Diff",
      "tortoise.git.prevdiff": "Diff with previous version",
      "tortoise.git.repostatus": "Check for modifications",
      "tortoise.git.revert": "Revert…",
      "tortoise.git.cleanup": "Clean up…",
      "tortoise.git.resolve": "Resolve",
      "tortoise.git.add": "Add…",
      "tortoise.git.branchGroup": "Branch / Merge",
      "tortoise.git.switch": "Switch/Checkout…",
      "tortoise.git.merge": "Merge…",
      "tortoise.git.rebase": "Rebase…",
      "tortoise.git.branch": "Create Branch…",
      "tortoise.git.tag": "Create Tag…",
      "tortoise.git.stash": "Stash",
      "tortoise.git.stashsave": "Stash changes",
      "tortoise.git.stashapply": "Stash Apply",
      "tortoise.git.stashpop": "Stash Pop",
      "tortoise.git.stashlist": "Stash List",
      "tortoise.git.patch": "Patch",
      "tortoise.git.formatpatch": "Create Patch Serial…",
      "tortoise.git.importpatch": "Apply Patch Serial…",
      "tortoise.git.submodule": "Submodule",
      "tortoise.git.subadd": "Submodule Add…",
      "tortoise.git.subupdate": "Submodule Update…",
      "tortoise.git.subsync": "Submodule Sync",
      "tortoise.git.repo": "Repository",
      "tortoise.git.export": "Export…",
      "tortoise.git.tools": "TortoiseGit",
      "tortoise.git.settings": "Settings",
      "tortoise.git.help": "Help",
      "tortoise.git.about": "About",
      "settings.groupTortoise": "Tortoise context menu",
      "settings.tortoiseHint": "When the workspace is a Git/SVN working copy and the matching Tortoise client is installed, the file-tree and file-tab context menus gain its submenu. Choose which commands it contains; the two tool entries stay fixed.",
      "settings.tortoiseEnable": "Enable Tortoise submenus",
      "settings.tortoise.notInstalled": "Not installed",
      "settings.tortoise.all": "All",
      "settings.tortoise.none": "None",
      "settings.instRows": "Tab strip rows",
      "settings.instRowsHint": "With two rows the tab strip wraps, so a narrow column shows more open files at once; you can also switch from the strip's More menu.",
      "settings.instRowsOne": "One row",
      "settings.instRowsTwo": "Two rows",
      "settings.groupStrip": "Tab strip",
      "git.svnUnsupported": "An SVN working copy has no commit graph or history here; open the Changes page for its diffs.",
      "file.git.badge": "View changes: {path}",
      "git.clean": "No changes in the working tree.",
      "git.staged": "Staged",
      "git.unstaged": "Unstaged",
      "git.noDiff": "No diff to show for this file.",
      "git.view.changes": "Changes",
      "git.view.history": "History",
      "git.view.graph": "Graph",
      "git.history.title": "Commit history",
      "git.graph.title": "Commit graph",
      "git.show.title": "Commit detail",
      "git.loadMore": "Load more",
      "git.loadingMore": "Loading more…",
      "git.loadedAll": "All {count} loaded",
      "git.stage": "Stage",
      "git.unstage": "Unstage",
      "git.discard": "Discard",
      "git.commit": "Commit",
      "git.commit.placeholder": "Commit message…",
      "git.pull": "Pull",
      "git.push": "Push",
      "git.confirm.discard": "Discard the changes in {name}? Uncommitted work will be lost.",
      "git.confirm.commit": "Commit the staged changes?",
      "git.confirm.pull": "Pull from upstream? (fast-forward only)",
      "git.confirm.push": "Push to upstream?",
      "git.confirm.title.discard": "Discard changes?",
      "git.confirm.title.commit": "Commit changes?",
      "git.confirm.title.pull": "Pull changes?",
      "git.confirm.title.push": "Push changes?",
      "git.busy": "Working…",
      "git.done": "Done.",
      "file.exists": "An entry with that name already exists.",
      "file.toc": "Table of contents",
      "file.page.prev": "Previous page",
      "file.page.next": "Next page",
      "file.page.info": "Page {page}",
      "file.line": "Line {count}",
      "changes.empty": "The changes page arrives with the Git batch (B4) via git.status / git.diff.",
      "git.empty": "The Git page arrives in B4 with the commit graph, history, and blame.",
      "tasks.empty": "The tasks page arrives in B5 with the cross-session subagent topology and background jobs.",
      "terminal.empty": "The terminal page arrives in B5 with the per-session terminal aggregator.",
      "terminal.landing": "Run workspace terminals inside the fourth column; closing a tab ends the process, switching away keeps it.",
      "terminal.new": "New terminal",
      "terminal.newTab": "New terminal tab",
      "terminal.unavailable": "The host does not provide a terminal service, so no terminal can be created.",
      "terminal.noSession": "This workspace has no session available to host a terminal.",
      "terminal.existing": "Unattached terminals",
      "terminal.attach": "Attach",
      "terminal.loadingList": "Reading terminals…",
      "terminal.loadFailed": "Could not load the terminal runtime.",
      "terminal.missing": "This terminal no longer exists.",
      "terminal.status.loading": "Loading terminal…",
      "terminal.status.creating": "Creating terminal…",
      "terminal.status.connecting": "Connecting…",
      "terminal.status.disconnected": "Disconnected",
      "terminal.status.closed": "Terminal closed",
      "terminal.status.exited": "Process exited ({code})",
      "terminal.status.failed": "Terminal unavailable",
      "terminal.status.readonly": "Read-only (another view holds input)",
      "terminal.retry": "Retry",
      "terminal.reconnect": "Reconnect",
      "terminal.control": "Take control",
      "terminal.failedDetail": "Terminal failed: {message}",
      "terminal.state.running": "Running",
      "terminal.state.exited": "Exited",
      "terminal.state.failed": "Unavailable",
      "terminal.close.title": "Close terminal?",
      "terminal.close.confirm": "Closing the terminal ends its process.",
      "terminal.close.confirmCount": "{count} terminal process(es) will be ended.",
      "terminal.close.terminate": "End and close",
    };

    /* ------------------------------------------------------------------ *
     * Small utilities (patterns proven by the installed plugin corpus)      *
     * ------------------------------------------------------------------ */

    function createSource(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        set(next) {
          if (Object.is(value, next)) return;
          value = next;
          for (const listener of listeners) listener();
        },
      };
    }

    function localized(t, key, zhText, enText) {
      let value;
      try {
        value = t(key);
      } catch (_unavailable) {
        value = undefined;
      }
      if (
        typeof value === "string" &&
        value !== "" &&
        value !== key &&
        !value.startsWith(`${key}.`)
      ) {
        return value;
      }
      return /^zh/i.test(
        typeof navigator === "undefined" ? "" : navigator.language || "",
      )
        ? zhText
        : enText;
    }

    function formatTemplate(template, values) {
      if (values === null || values === undefined) return template;
      if (typeof values === "number" || typeof values === "string") {
        return template.replace("{count}", String(values));
      }
      return template.replace(/\{(\w+)\}/g, (whole, name) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole,
      );
    }

    /* ------------------------------------------------------------------ *
     * Global preferences (settings UI state)                               *
     * ------------------------------------------------------------------ */

    /**
     * Global (cross-workspace) preferences, persisted under ONE key. They are
     * deliberately not per-workspace: "which type tabs do I use", "does a mark
     * click edit this file" and "how wide may a line get" are properties of how
     * a person works, not of one repository.
     *
     * Shape (every reader compensates for a missing/malformed member):
     *   hiddenTypes   type tabs the user switched off
     *   treeCompact   compact directory chains
     *   treeSort      { key: 'name'|'type', dirsFirst }
     *   instRows      rows the instance (tab) strip wraps onto: 1 or 2
     *   mdToc         markdown outline panel
     *   mdPreview     markdown opens in preview mode (editing is the alternative)
     *   autoEdit      non-markdown/non-HTML text opens straight in the editor
     *   autoSave      that editor saves itself (debounced) instead of waiting
     *   wrapLines     long lines fold inside the width (off = horizontal scroll)
     *   search        the saved workspace-search configuration
     */
    const PREFS_KEY = "dsh.workspace-region.v1.prefs.v2";

    const DEFAULT_SEARCH_PREFS = {
      mode: "name", // name | content
      include: "",
      exclude: "",
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      includeHidden: false,
      respectGitignore: true,
      // Hidden defaults that used to be hard-coded in the host. All are
      // "filter ON" by default so the checked state mirrors the behaviour
      // users already had; unchecking relaxes that filter.
      excludeVcsDirs: true,
      excludeNodeModules: true,
      excludeBinary: true,
      noFollowSymlinks: true,
      respectDotIgnore: true,
    };

    const DEFAULT_PREFS = {
      hiddenTypes: [],
      treeCompact: true,
      treeSort: { key: "name", dirsFirst: true },
      // Rows the instance strip wraps onto: 1 (single scrolling line) or 2
      // (a second line so a narrow column shows more open tabs at once).
      instRows: 1,
      mdToc: false,
      mdPreview: true,
      autoEdit: false,
      autoSave: true,
      wrapLines: true,
      shortcuts: { ...DEFAULT_SHORTCUTS },
      search: { ...DEFAULT_SEARCH_PREFS },
      // Named search setups: { name, ...searchConfig }[] (see normalizePresets).
      searchPresets: [],
      // TortoiseSVN/TortoiseGit context-menu integration. The two tool entries
      // are fixed; `hidden` only filters commands inside their submenus.
      tortoise: { enabled: true, hidden: { svn: [], git: [] } },
    };

    /** The display/parse name of one keyboard event. */
    function shortcutKeyOf(event) {
      if (CODE_KEY_NAMES[event.code] !== undefined) return CODE_KEY_NAMES[event.code];
      if (typeof event.code === "string" && /^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
      if (typeof event.code === "string" && /^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
      if (typeof event.code === "string" && /^F[0-9]{1,2}$/.test(event.code)) return event.code;
      if (typeof event.key === "string" && event.key !== "") {
        return event.key.length === 1 ? event.key.toUpperCase() : event.key;
      }
      return "";
    }

    /** Canonical text for a keydown: modifier order is Ctrl, Alt, Shift, Meta. */
    function shortcutFromEvent(event) {
      const key = shortcutKeyOf(event);
      if (key === "" || MODIFIER_KEYS.has(event.key)) return "";
      const parts = [];
      if (event.ctrlKey) parts.push("Ctrl");
      if (event.altKey) parts.push("Alt");
      if (event.shiftKey) parts.push("Shift");
      if (event.metaKey) parts.push("Meta");
      parts.push(key);
      return parts.join("+");
    }

    /** Normalize a stored binding; an empty/invalid value falls back. */
    function normalizeShortcut(raw, fallback) {
      if (typeof raw !== "string") return fallback;
      const parts = raw
        .split("+")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      if (parts.length === 0) return fallback;
      const key = parts[parts.length - 1];
      const mods = new Set();
      for (const part of parts.slice(0, -1)) {
        const lower = part.toLowerCase();
        if (lower === "ctrl" || lower === "control" || lower === "cmdorctrl" || lower === "primary") mods.add("Ctrl");
        else if (lower === "alt" || lower === "option") mods.add("Alt");
        else if (lower === "shift") mods.add("Shift");
        else if (lower === "meta" || lower === "cmd" || lower === "command" || lower === "super") mods.add("Meta");
        else return fallback;
      }
      if (key === "") return fallback;
      const ordered = [];
      if (mods.has("Ctrl")) ordered.push("Ctrl");
      if (mods.has("Alt")) ordered.push("Alt");
      if (mods.has("Shift")) ordered.push("Shift");
      if (mods.has("Meta")) ordered.push("Meta");
      ordered.push(key.length === 1 ? key.toUpperCase() : key);
      return ordered.join("+");
    }

    /** Whether a keydown matches a stored binding. */
    function shortcutMatches(event, binding) {
      const expected = normalizeShortcut(binding, "");
      if (expected === "") return false;
      const actual = shortcutFromEvent(event);
      return actual !== "" && actual === expected;
    }

    /**
     * Dispatch one column-local shortcut event. The detail object is shared
     * with the listeners, so a listener that handles it sets `detail.handled`
     * and the root can then prevent the browser's own default for the key.
     */
    function emitColumnEvent(name, detail) {
      try {
        if (typeof window === "undefined" || window === null || typeof window.dispatchEvent !== "function") {
          return false;
        }
        if (typeof CustomEvent !== "function") return false;
        window.dispatchEvent(new CustomEvent(name, { detail: detail }));
        return true;
      } catch (_unavailable) {
        return false;
      }
    }

    function normalizeSearchPrefs(raw) {
      const value = raw !== null && typeof raw === "object" ? raw : {};
      const text = (input) => (typeof input === "string" ? input : "");
      return {
        mode: value.mode === "content" ? "content" : "name",
        include: text(value.include),
        exclude: text(value.exclude),
        caseSensitive: value.caseSensitive === true,
        wholeWord: value.wholeWord === true,
        regex: value.regex === true,
        includeHidden: value.includeHidden === true,
        respectGitignore: value.respectGitignore !== false,
        excludeVcsDirs: value.excludeVcsDirs !== false,
        excludeNodeModules: value.excludeNodeModules !== false,
        excludeBinary: value.excludeBinary !== false,
        noFollowSymlinks: value.noFollowSymlinks !== false,
        respectDotIgnore: value.respectDotIgnore !== false,
      };
    }

    /** The complete set of persisted search-configuration keys, in one order. */
    const SEARCH_PREF_KEYS = Object.keys(DEFAULT_SEARCH_PREFS);

    /**
     * Whether two search configurations describe the same saved setup.
     * Normalized on both sides so partial/legacy stored objects still compare
     * by their effective configuration (a preset carries its `name` too).
     */
    function sameSearchPrefs(left, right) {
      const a = normalizeSearchPrefs(left);
      const b = normalizeSearchPrefs(right);
      return SEARCH_PREF_KEYS.every((key) => a[key] === b[key]);
    }

    /** Normalize the saved search setups (a name plus a full config each). */
    function normalizePresets(raw) {
      if (!Array.isArray(raw)) return [];
      const seen = new Set();
      const out = [];
      for (const entry of raw) {
        if (entry === null || typeof entry !== "object") continue;
        const name = typeof entry.name === "string" ? entry.name.trim() : "";
        if (name === "" || seen.has(name)) continue;
        seen.add(name);
        out.push({ name: name, ...normalizeSearchPrefs(entry) });
      }
      return out;
    }

    /** One tool's hidden Tortoise command ids (order preserved, duplicates dropped). */
    function normalizeHiddenCommands(raw) {
      if (!Array.isArray(raw)) return [];
      const out = [];
      for (const entry of raw) {
        if (typeof entry !== "string" || entry === "" || out.includes(entry)) continue;
        out.push(entry);
        if (out.length >= 256) break;
      }
      return out;
    }

    function normalizeTortoisePrefs(raw) {
      const value = raw !== null && typeof raw === "object" ? raw : {};
      const hidden = value.hidden !== null && typeof value.hidden === "object" ? value.hidden : {};
      return {
        enabled: value.enabled !== false,
        hidden: {
          svn: normalizeHiddenCommands(hidden.svn),
          git: normalizeHiddenCommands(hidden.git),
        },
      };
    }

    function normalizePrefs(raw) {
      const value = raw !== null && typeof raw === "object" ? raw : {};
      const hidden = Array.isArray(value.hiddenTypes)
        ? value.hiddenTypes.filter((type) => TAB_TYPES.includes(type))
        : [];
      // At least one type must stay visible: an all-hidden bar would have no
      // way back.
      const unique = Array.from(new Set(hidden));
      const hiddenTypes = unique.length >= TAB_TYPES.length ? unique.slice(0, TAB_TYPES.length - 1) : unique;
      const sortRaw = value.treeSort !== null && typeof value.treeSort === "object" ? value.treeSort : {};
      return {
        hiddenTypes,
        treeCompact: value.treeCompact !== false,
        treeSort: {
          key: sortRaw.key === "type" ? "type" : "name",
          dirsFirst: sortRaw.dirsFirst !== false,
        },
        // Only 1 or 2 rows make sense; anything else falls back to one line.
        instRows: value.instRows === 2 ? 2 : 1,
        mdToc: value.mdToc === true,
        mdPreview: value.mdPreview !== false,
        autoEdit: value.autoEdit === true,
        autoSave: value.autoSave !== false,
        wrapLines: value.wrapLines !== false,
        shortcuts: (() => {
          const raw = value.shortcuts !== null && typeof value.shortcuts === "object" ? value.shortcuts : {};
          return {
            findInFile: normalizeShortcut(raw.findInFile, DEFAULT_SHORTCUTS.findInFile),
            searchFiles: normalizeShortcut(raw.searchFiles, DEFAULT_SHORTCUTS.searchFiles),
            goToLine: normalizeShortcut(raw.goToLine, DEFAULT_SHORTCUTS.goToLine),
          };
        })(),
        search: normalizeSearchPrefs(value.search),
        searchPresets: normalizePresets(value.searchPresets),
        tortoise: normalizeTortoisePrefs(value.tortoise),
      };
    }

    function readPrefs() {
      let stored = null;
      try {
        const raw = localStorage.getItem(PREFS_KEY);
        if (typeof raw === "string" && raw !== "") stored = JSON.parse(raw);
      } catch (_unavailable) {
        stored = null;
      }
      return normalizePrefs(stored);
    }

    function writePrefs(prefs) {
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(normalizePrefs(prefs)));
      } catch (_unavailable) {
        // The switch still applies to this page.
      }
    }

    /** The live preference snapshot every component reads. */
    const prefsSource = createSource(readPrefs());

    function prefsValue() {
      return prefsSource.getSnapshot();
    }

    /** Merge a patch and persist it; a no-op patch keeps snapshot identity. */
    function commitPrefs(patch) {
      const current = prefsValue();
      const next = normalizePrefs({ ...current, ...patch });
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      prefsSource.set(next);
      writePrefs(next);
    }

    /** The type tabs that are actually shown, in declaration order. */
    function visibleTypes(prefs) {
      const hidden = new Set(prefs.hiddenTypes);
      const shown = TAB_TYPES.filter((type) => !hidden.has(type));
      // Defensive: never return an empty bar.
      return shown.length > 0 ? shown : TAB_TYPES.slice(0, 1);
    }

    /**
     * Which type the column lands on, given the visible set. A hidden active
     * type falls back to the first visible one; a single visible type is
     * simply that type.
     */
    function resolveActiveType(activeType, prefs) {
      const shown = visibleTypes(prefs);
      return shown.includes(activeType) ? activeType : shown[0];
    }

    /**
     * Subscribe a source. Components call this directly with the module-level
     * source, so they re-render on every committed change without depending on
     * a hook name injected by the slot loader.
     */
    function useSource(_hookName, source, selector) {
      return useSyncExternalStore(
        source.subscribe,
        () => selector(source.getSnapshot()),
        () => selector(source.getSnapshot()),
      );
    }

    /** Upstream workspaceDisplayTitle, inlined (the package publishes no client row). */
    function workspaceDisplayTitle(title, localizedDefault) {
      return title === DEFAULT_WORKSPACE_DIRECTORY ? localizedDefault : title;
    }

    function baseName(path) {
      const trimmed = String(path || "").replace(/[\\/]+$/, "");
      const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
      return at === -1 ? trimmed : trimmed.slice(at + 1);
    }

    /** Directory portion of a workspace-relative path ('' for a root-level entry). */
    function parentPathOf(path) {
      const trimmed = String(path || "").replace(/[\\/]+$/, "");
      const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
      return at === -1 ? "" : trimmed.slice(0, at).replace(/\\/g, "/");
    }

    /** A direct child path of one tree level (`''` is the workspace root). */
    function joinChild(dir, name) {
      return dir === "" || dir === undefined ? name : `${dir}/${name}`;
    }

    /** The wire path for a workspace-relative tree path (empty root becomes '.'). */
    function wirePath(path) {
      return path === "" || path === undefined ? "." : String(path);
    }

    /* ------------------------------------------------------------------ *
     * Persistence (per workspace; `tabs` was added by the workbench batch)  *
     * ------------------------------------------------------------------ */

    const DEFAULT_TABS = {
      activeType: "file",
      // File-page view (DESIGN-files-interaction §4.2): `browse` (tree/search)
      // and `content` (the active file instance) are mutually exclusive in the
      // stacked layout; `side` (>=520px column) draws both panes together.
      view: "browse",
      // `stacked` | `side`. There is no longer a "split MODE": a split exists
      // exactly when `panes.length > 1`, and it is created by dropping a tab
      // into the content area (or by the tab menu's explicit split).
      layout: "stacked",
      layoutTreeWidth: 200,
      tree: { sort: { key: "name", dirsFirst: true }, compact: true },
      // Content panes. `panes` holds one instance key per pane (null = empty)
      // and its LENGTH is the pane count: 1 means "no split". `paneCols` are
      // the user-draggable widths, so an unsplit layout carries none.
      panes: [],
      paneCols: [],
      activePane: 0,
      // Collapsible chrome (persisted view state): the level-one type bar and
      // the file page's toolbar row (search / new / layout / sort / refresh).
      typeBarCollapsed: false,
      fileBarCollapsed: false,
      // Workspace search: the live query plus its rendered result pages. Hits
      // arrive in growing batches (never one giant paint), so `searchShown`
      // is how many leading results are currently mounted.
      search: { query: "", mode: "name", matches: null, state: "idle", error: undefined, truncated: false, partial: false, shown: 0, scanned: 0, running: false },
      instances: [],
      active: { file: null, changes: null, git: null, tasks: null, terminal: null },
    };

    /** Normalize an array of flex ratios to `count` positive numbers summing to 1. */
    function normalizeSizes(raw, count) {
      const src = Array.isArray(raw) ? raw : [];
      const out = Array.from({ length: count }, (_, index) => {
        const value = src[index];
        return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 1;
      });
      const sum = out.reduce((a, b) => a + b, 0) || 1;
      return out.map((value) => value / sum);
    }

    /**
     * Normalize one persisted tabs object. Everything the workbench persists
     * arrives here — restored storage, every helper's output, and explicit
     * commits — so the shape is enforced in exactly one place.
     *
     * Two invariants carry the split model: `panes.length` IS the pane count
     * (1 = unsplit) and `paneCols.length` always matches it, so a ratio array
     * can never describe a layout that is not on screen.
     */
    function normalizeTabs(value) {
      const fallback = () => ({
        activeType: "file",
        view: "browse",
        layout: "stacked",
        layoutTreeWidth: DEFAULT_TABS.layoutTreeWidth,
        tree: { ...DEFAULT_TABS.tree, sort: { ...DEFAULT_TABS.tree.sort } },
        panes: [],
        paneCols: [],
        activePane: 0,
        typeBarCollapsed: false,
        fileBarCollapsed: false,
        search: { ...DEFAULT_TABS.search },
        instances: [],
        active: { ...DEFAULT_TABS.active },
      });
      if (value === null || typeof value !== "object") return fallback();
      const activeType = TAB_TYPES.includes(value.activeType) ? value.activeType : "file";
      const seen = new Set();
      const instances = [];
      if (Array.isArray(value.instances)) {
        for (const row of value.instances) {
          if (!row || typeof row.key !== "string") continue;
          if (!TAB_TYPES.includes(row.type)) continue;
          if (seen.has(row.key)) continue;
          if (row.type === "terminal") {
            // Terminal instances own no file path: they carry the host Session
            // they belong to plus the content identity the host binding keys
            // on (`dsh.terminal.binding.v1.*` is the host's own key domain).
            if (typeof row.sessionId !== "string" || row.sessionId === "") continue;
            if (typeof row.contentId !== "string" || row.contentId === "") continue;
            seen.add(row.key);
            instances.push({
              key: row.key,
              type: "terminal",
              kind: "terminal",
              path: typeof row.path === "string" ? row.path : "",
              sessionId: row.sessionId,
              contentId: row.contentId,
              terminalId: typeof row.terminalId === "string" && row.terminalId !== "" ? row.terminalId : undefined,
              name: typeof row.name === "string" && row.name !== "" ? row.name : "终端",
              unread: row.unread === true,
            });
            continue;
          }
          if (typeof row.path !== "string") continue;
          seen.add(row.key);
          const external = row.external === true;
          instances.push({
            key: row.key,
            type: row.type,
            kind: row.kind === "tree" ? "tree" : "file",
            path: row.path,
            // A tab opened from a full path lives OUTSIDE the workspace: it
            // keeps the absolute path, carries the host's read handle, and is
            // never joined to the workspace root.
            external: external,
            token: external && typeof row.token === "string" ? row.token : undefined,
            name: typeof row.name === "string" ? row.name : baseName(row.path),
            cursorLine: typeof row.cursorLine === "number" ? row.cursorLine : 1,
            // Background open (agent / cross-page) marks the row unread until
            // the user activates it (DESIGN-files-interaction §4.3).
            unread: row.unread === true,
          });
        }
      }
      // Reconcile the active keys against the surviving instances: a key that
      // was dropped (LRU) or hand-edited away must never stay dangling.
      const stored = value.active !== null && typeof value.active === "object" ? value.active : {};
      const active = { ...DEFAULT_TABS.active };
      for (const type of TAB_TYPES) {
        const key = stored[type];
        if (typeof key === "string" && seen.has(key)) {
          active[type] = key;
        } else {
          const same = instances.filter((row) => row.type === type);
          active[type] = same.length > 0 ? same[same.length - 1].key : null;
        }
      }
      if (active[activeType] === null) {
        const same = instances.filter((row) => row.type === activeType);
        if (same.length > 0) active[activeType] = same[same.length - 1].key;
      }
      const view = value.view === "content" ? "content" : "browse";
      const storedLayout = value.layout === "side" ? "side" : "stacked";
      const layoutTreeWidth =
        typeof value.layoutTreeWidth === "number" && Number.isFinite(value.layoutTreeWidth)
          ? Math.min(320, Math.max(160, Math.round(value.layoutTreeWidth)))
          : DEFAULT_TABS.layoutTreeWidth;
      const storedTree = value.tree !== null && typeof value.tree === "object" ? value.tree : {};
      const sortRaw = storedTree.sort !== null && typeof storedTree.sort === "object" ? storedTree.sort : {};
      const tree = {
        compact: storedTree.compact !== false,
        sort: {
          key: sortRaw.key === "type" ? "type" : "name",
          dirsFirst: sortRaw.dirsFirst !== false,
        },
      };
      // --- panes -------------------------------------------------------
      // `panes` IS the pane count. A pane naming a tab that no longer exists
      // (LRU-evicted, hand-edited) is emptied instead of drawing a viewer for
      // a dead key; the TREE tab is refused too (it is never pane content).
      const storedPanes = Array.isArray(value.panes) ? value.panes : [];
      let panes = Array.from({ length: Math.max(storedPanes.length, 1) }, (_, index) => {
        const key = storedPanes[index];
        const row = typeof key === "string" && key !== "" && seen.has(key)
          ? instances.find((item) => item.key === key)
          : undefined;
        return row !== undefined && row.kind !== "tree" ? key : null;
      });
      // A persisted split never resurrects an EMPTY pane either (feedback #1):
      // drop the null slots the same way a close does.
      if (panes.length >= 2) {
        const filled = panes.filter((slot) => slot !== null);
        if (filled.length < panes.length) panes = filled.length >= 1 ? filled : [null];
      }
      // A split needs at least two panes; one pane means "not split".
      if (panes.length < 2) panes.length = 1;
      const paneCols = normalizeSizes(value.paneCols, panes.length);
      const activePane =
        typeof value.activePane === "number" && value.activePane >= 0 && value.activePane < panes.length
          ? Math.floor(value.activePane)
          : 0;
      // Tree-pane visibility and content panes are independent: a split no
      // longer forces the tree open (and hiding the tree must not close it).
      const layout = storedLayout;
      const typeBarCollapsed = value.typeBarCollapsed === true;
      const fileBarCollapsed = value.fileBarCollapsed === true;
      const storedSearch = value.search !== null && typeof value.search === "object" ? value.search : {};
      const search = {
        query: typeof storedSearch.query === "string" ? storedSearch.query : "",
        mode: storedSearch.mode === "content" ? "content" : "name",
        matches: Array.isArray(storedSearch.matches) ? storedSearch.matches : null,
        state: ["idle", "loading", "done", "error"].includes(storedSearch.state) ? storedSearch.state : "idle",
        error: typeof storedSearch.error === "string" ? storedSearch.error : undefined,
        truncated: storedSearch.truncated === true,
        partial: storedSearch.partial === true,
        shown: typeof storedSearch.shown === "number" ? storedSearch.shown : 0,
        scanned: typeof storedSearch.scanned === "number" ? storedSearch.scanned : 0,
        running: storedSearch.running === true,
      };
      return {
        activeType,
        view,
        layout,
        layoutTreeWidth,
        tree,
        panes,
        paneCols,
        activePane,
        typeBarCollapsed,
        fileBarCollapsed,
        search,
        instances,
        active,
      };
    }

    function readPersisted(workspaceId) {
      if (typeof workspaceId !== "string" || workspaceId === "") return null;
      try {
        const raw = localStorage.getItem(PERSIST_PREFIX + workspaceId);
        if (typeof raw !== "string" || raw === "") return null;
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object") return null;
        const shown = parsed.shown === true;
        const width =
          typeof parsed.width === "number" && Number.isFinite(parsed.width)
            ? Math.max(WORKSPACEBAR_MIN, Math.round(parsed.width))
            : null;
        return { shown, width, tabs: normalizeTabs(parsed.tabs) };
      } catch (_unavailable) {
        return null;
      }
    }

    function writePersisted(workspaceId, patch) {
      if (typeof workspaceId !== "string" || workspaceId === "") return;
      try {
        const current = readPersisted(workspaceId) || {
          shown: false,
          width: null,
          tabs: normalizeTabs(null),
        };
        const next = { ...current, ...patch };
        if (patch.tabs) next.tabs = normalizeTabs(patch.tabs);
        // ONE stringify, compared against the stored raw text: this runs on
        // every tab commit (and, during a pane drag, every pointer frame), so
        // the old double-JSON.stringify showed up as click-time jank. The
        // spread keeps key order stable, so an unchanged state serializes to
        // exactly the stored text.
        const serialized = JSON.stringify(next);
        const currentRaw = localStorage.getItem(PERSIST_PREFIX + workspaceId);
        if (serialized === currentRaw) return;
        localStorage.setItem(PERSIST_PREFIX + workspaceId, serialized);
      } catch (_unavailable) {
        // The preference still applies to this page; the next load re-chooses.
      }
    }

    /** Read a late-bound client service through the guarded facade, re-fetched at call time. */
    function service(ctx, name) {
      try {
        return typeof ctx.get === "function" ? ctx.get(name) : undefined;
      } catch (_unavailable) {
        return undefined;
      }
    }

    /** A direct-path query: the OS's own absolute forms, `~`/`~/`/`~\` home
     *  spellings, and dot-anchored relative paths. Mirrors the sibling
     *  sidebar's `isDirectPathQuery`, which is what makes "paste a full path"
     *  work instead of being treated as a name filter. */
    function isDirectPathQuery(query) {
      const q = String(query || "").trim();
      if (q === "") return false;
      // POSIX root, Windows drive path (C:\ or C:/), UNC share (\\server\...)
      if (q.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(q) || q.startsWith("\\\\")) return true;
      if (q === "~" || q.startsWith("~/") || q.startsWith("~\\")) return true;
      if (q.startsWith("./") || q.startsWith("../") || q.startsWith(".\\") || q.startsWith("..\\")) return true;
      return false;
    }

    function workspaceFilesOf(ctx) {
      const remote = service(ctx, "remote");
      return remote && remote.workspaceFiles ? remote.workspaceFiles : undefined;
    }

    /* ------------------------------------------------------------------ *
     * Region state source                                                   *
     * ------------------------------------------------------------------ */

    /**
     * The single source the column, the footer row, and the settings row read.
     * `sessions` is the assembled row list for the bound workspace; it is only
     * recomputed when the WORKSPACE changes (or its rows actually settle) —
     * switching sessions inside one workspace updates `activeSessionId` alone.
     */
    const regionSource = createSource({
      forkPresent: false,
      broken: false,
      workspaceId: undefined,
      workspaceTitle: undefined,
      workspacePath: undefined,
      shown: false,
      conceded: false,
      width: null,
      activeSessionId: undefined,
      sessions: [],
      phase: "waiting", // waiting | ready | none
    });

    /* ------------------------------------------------------------------ *
     * Tabs state source (level-one type + level-two instances)              *
     * ------------------------------------------------------------------ */

    const tabsSource = createSource(normalizeTabs(null));

    // A pane drag commits every pointer frame; the localStorage write behind
    // persistTabs is trailing-throttled so the main thread pays for roughly
    // one stringify per drag tick (the in-memory store still updates per
    // frame — only the DISK write coalesces).
    const PERSIST_THROTTLE_MS = 150;
    const persistPending = new Map();
    function persistTabs(workspaceId, tabs) {
      const pending = persistPending.get(workspaceId);
      if (pending !== undefined) {
        pending.tabs = tabs;
        return;
      }
      // The first write of a burst stays synchronous (a single commit like
      // "closed a tab" persists right away); later frames of a burst coalesce
      // into one trailing write.
      writePersisted(workspaceId, { tabs });
      const slot = { tabs: null };
      persistPending.set(workspaceId, slot);
      setTimeout(() => {
        persistPending.delete(workspaceId);
        if (slot.tabs !== null) writePersisted(workspaceId, { tabs: slot.tabs });
      }, PERSIST_THROTTLE_MS);
    }

    /** Deduplicate key of a file instance: its workspace-relative path. */
    function fileInstanceKey(path) {
      return `file:${path}`;
    }

    /**
     * Open (or focus) one file instance. A hit on the key focuses instead of
     * duplicating (ROADMAP §3.3a). The FILE TREE is its own instance, so opening
     * a file never closes it (feedback #1). A BACKGROUND open (`{background:true}`)
     * only adds the row with an unread mark and never steals the active tab.
     */
    function openFileInstance(tabs, path, options) {
      const background =
        options === true ||
        (options !== undefined && options !== null && options.background === true);
      const newInstance = options !== undefined && options !== null && options.newInstance === true;
      // A content-search hit opens the file AT its line; the cursor is part of
      // the tab display state, so re-opening the same file at another hit
      // moves the cursor instead of opening a second tab.
      const cursorLine =
        options !== undefined && options !== null && typeof options.cursorLine === "number" && options.cursorLine > 0
          ? Math.floor(options.cursorLine)
          : 1;
      const key = newInstance ? newFileInstanceKey(tabs, path) : fileInstanceKey(path);
      if (!newInstance && tabs.instances.some((row) => row.key === key)) {
        const instances = tabs.instances.map((row) =>
          row.key === key ? { ...row, unread: background ? true : false, cursorLine: cursorLine } : row,
        );
        if (background) return { ...tabs, instances };
        return {
          ...tabs,
          activeType: "file",
          instances,
          active: { ...tabs.active, file: key },
        };
      }
      const instances = [
        ...tabs.instances,
        { key, type: "file", kind: "file", path, name: baseName(path), cursorLine: cursorLine, unread: background },
      ];
      if (background) return { ...tabs, instances };
      return {
        ...tabs,
        activeType: "file",
        instances,
        active: { ...tabs.active, file: key },
      };
    }

    /** A fresh key for a second (third, …) instance of the same file. */
    function newFileInstanceKey(tabs, path) {
      const base = fileInstanceKey(path);
      if (!tabs.instances.some((row) => row.key === base)) return base;
      let n = 2;
      while (tabs.instances.some((row) => row.key === `${base}#${n}`)) n += 1;
      return `${base}#${n}`;
    }

    /**
     * Open a file resolved from a FULL path typed into the search box. The
     * host answers `{ absolutePath, token, name, mtimeMs, … }`; the tab keeps
     * the absolute path and the opaque read/write handle, so it behaves like a
     * workspace tab while living outside it. Re-opening the same path focuses
     * the existing tab (and refreshes its handle, which a host restart
     * invalidates) instead of piling up duplicates.
     */
    function openExternalInstance(tabs, payload) {
      const absolutePath =
        payload !== null && payload !== undefined && typeof payload.absolutePath === "string"
          ? payload.absolutePath.trim()
          : "";
      if (absolutePath === "") return tabs;
      const key = fileInstanceKey(absolutePath);
      const token = typeof payload.token === "string" ? payload.token : undefined;
      const name =
        typeof payload.name === "string" && payload.name !== "" ? payload.name : baseName(absolutePath);
      const existing = tabs.instances.find((row) => row.key === key);
      if (existing !== undefined) {
        const instances = tabs.instances.map((row) =>
          row.key === key ? { ...row, external: true, token, name, unread: false, cursorLine: 1 } : row,
        );
        return { ...tabs, activeType: "file", instances, active: { ...tabs.active, file: key } };
      }
      const instances = [
        ...tabs.instances,
        {
          key,
          type: "file",
          kind: "file",
          path: absolutePath,
          external: true,
          token,
          name,
          cursorLine: 1,
          unread: false,
        },
      ];
      return { ...tabs, activeType: "file", instances, active: { ...tabs.active, file: key } };
    }

    /** The file-tree tab: a single, always-reopenable instance (feedback #1/#2). */
    const TREE_INSTANCE_KEY = "tree";
    function openTreeInstance(tabs) {
      if (tabs.instances.some((row) => row.key === TREE_INSTANCE_KEY)) {
        return { ...tabs, activeType: "file", active: { ...tabs.active, file: TREE_INSTANCE_KEY } };
      }
      return {
        ...tabs,
        activeType: "file",
        instances: [
          ...tabs.instances,
          {
            key: TREE_INSTANCE_KEY,
            type: "file",
            kind: "tree",
            path: "",
            name: "文件树",
            cursorLine: 1,
            unread: false,
          },
        ],
        active: { ...tabs.active, file: TREE_INSTANCE_KEY },
      };
    }

    /** Open (or focus) one changes instance: a changed file's diff (B4). */
    function openChangesInstance(tabs, path) {
      const key = `changes:${path}`;
      const instances = tabs.instances.some((row) => row.key === key)
        ? tabs.instances
        : [...tabs.instances, { key, type: "changes", path, name: baseName(path) }];
      return { ...tabs, activeType: "changes", instances, active: { ...tabs.active, changes: key } };
    }

    /* ---- terminals (host webTerminals service, B5) --------------------- */

    // The host binding key domain for our terminal occurrences. The host keys
    // its recovery binding by (sessionId, contentId) in localStorage, so the
    // namespace must never collide with the host sidebar's own content ids.
    const TERMINAL_ID_NS = "dsh-workspace-region:terminal";

    /**
     * The host's browser terminal service, probed STRUCTURALLY (never injected):
     * a deployment without the terminal controller must still activate this
     * plugin, and the terminal page then degrades to a clear message.
     */
    function webTerminalsOf(ctx) {
      const host = service(ctx, "webTerminals");
      if (host === undefined || host === null) return undefined;
      if (typeof host.view !== "function" || typeof host.close !== "function") return undefined;
      return host;
    }

    let terminalIdSeq = 0;
    /** A fresh content identity: the host allocates a terminal for it once. */
    function newTerminalContentId() {
      let id = "";
      try {
        if (typeof crypto !== "undefined" && crypto !== null && typeof crypto.randomUUID === "function") {
          id = crypto.randomUUID();
        }
      } catch (_unavailable) {
        /* fall through to the counter */
      }
      if (id === "") {
        terminalIdSeq += 1;
        id = `${Date.now().toString(36)}-${terminalIdSeq}`;
      }
      return `${TERMINAL_ID_NS}:${id}`;
    }

    /**
     * Open (or focus) one fourth-column terminal. `contentId` is the instance's
     * stable identity across reloads (the host re-adopts the saved process);
     * `terminalId` is only set when attaching a terminal the host already owns.
     */
    function openTerminalInstance(tabs, options) {
      const sessionId = options !== null && options !== undefined ? options.sessionId : undefined;
      if (typeof sessionId !== "string" || sessionId === "") return tabs;
      const contentId =
        typeof options.contentId === "string" && options.contentId !== "" ? options.contentId : newTerminalContentId();
      const key = `terminal:${sessionId}:${contentId}`;
      if (tabs.instances.some((row) => row.key === key)) {
        return { ...tabs, activeType: "terminal", active: { ...tabs.active, terminal: key } };
      }
      const name =
        typeof options.name === "string" && options.name !== ""
          ? options.name
          : localized(undefined, "tab.terminal", "终端", "Terminal");
      const instances = [
        ...tabs.instances,
        {
          key,
          type: "terminal",
          kind: "terminal",
          path: "",
          sessionId,
          contentId,
          terminalId:
            typeof options.terminalId === "string" && options.terminalId !== "" ? options.terminalId : undefined,
          name,
          unread: false,
        },
      ];
      return { ...tabs, activeType: "terminal", instances, active: { ...tabs.active, terminal: key } };
    }

    /** Attach a host-owned terminal (survived a reload / opened elsewhere). */
    function attachTerminalInstance(tabs, sessionId, info) {
      const id = info !== null && info !== undefined && typeof info.id === "string" ? info.id : "";
      if (typeof sessionId !== "string" || sessionId === "" || id === "") return tabs;
      return openTerminalInstance(tabs, {
        sessionId,
        contentId: `${TERMINAL_ID_NS}:attach:${id}`,
        terminalId: id,
        name:
          typeof info.title === "string" && info.title !== ""
            ? info.title
            : localized(undefined, "tab.terminal", "终端", "Terminal"),
      });
    }

    function closeInstance(tabs, key) {
      const instances = tabs.instances.filter((row) => row.key !== key);
      const active = { ...tabs.active };
      for (const type of TAB_TYPES) {
        if (active[type] === key) {
          const rest = instances.filter((row) => row.type === type);
          active[type] = rest.length > 0 ? rest[rest.length - 1].key : null;
        }
      }
      // A tab may sit in several panes (multi-open); closing it clears them
      // all — and any pane that ends up EMPTY closes itself (feedback #1):
      // the survivors keep their relative widths and fill the freed space.
      const panes = tabs.panes.map((current) => (current === key ? null : current));
      return compactPanes({ ...tabs, instances, active, panes });
    }

    /** Clear a set of instance keys out of every pane (and compact empties). */
    function clearPanes(tabs, keys) {
      const drop = keys instanceof Set ? keys : new Set(keys);
      const panes = tabs.panes.map((current) => (current !== null && drop.has(current) ? null : current));
      return compactPanes({ ...tabs, panes });
    }

    /** The multi-open key suffix (file:a.ts#2 -> #2), or "". */
    function keySuffix(key) {
      const at = typeof key === "string" ? key.lastIndexOf("#") : -1;
      return at !== -1 && /^#\d+$/.test(key.slice(at)) ? key.slice(at) : "";
    }

    /** Close a set of instances (tab menu: others / to the right). */
    function closeMany(tabs, keys) {
      const drop = new Set(keys);
      const instances = tabs.instances.filter((row) => !drop.has(row.key));
      const active = { ...tabs.active };
      for (const type of TAB_TYPES) {
        if (active[type] !== null && drop.has(active[type])) {
          const rest = instances.filter((row) => row.type === type);
          active[type] = rest.length > 0 ? rest[rest.length - 1].key : null;
        }
      }
      return clearPanes({ ...tabs, instances, active }, drop);
    }

    function activateInstance(tabs, key) {
      const row = tabs.instances.find((candidate) => candidate.key === key);
      if (row === undefined) return tabs;
      // Activation does NOT reorder the strip (feedback #3) — the order is the
      // user's. It only clears the row's unread mark; the per-type cap's
      // eviction stays insertion-ordered.
      const instances = tabs.instances.map((candidate) =>
        candidate.key === key ? { ...candidate, unread: false } : candidate,
      );
      return { ...tabs, instances, activeType: row.type, active: { ...tabs.active, [row.type]: key } };
    }

    /** Collapse/expand the level-one type bar (persisted view state). */
    function setTypeBarCollapsed(tabs, collapsed) {
      const next = collapsed === true;
      if (tabs.typeBarCollapsed === next) return tabs;
      return { ...tabs, typeBarCollapsed: next };
    }

    /** Collapse/expand the file page's toolbar row (search / new file …). */
    function setFileBarCollapsed(tabs, collapsed) {
      const next = collapsed === true;
      if (tabs.fileBarCollapsed === next) return tabs;
      return { ...tabs, fileBarCollapsed: next };
    }

    /* ------------------------------------------------------------------ *
     * Pane layout (a split exists exactly when there are 2+ panes)         *
     * ------------------------------------------------------------------ */

    /**
     * Give every pane an even share. Used when a split is first created: the
     * caller has just decided HOW MANY panes there are, not how wide they are.
     */
    function evenRatios(count) {
      const n = Math.max(1, count);
      return Array.from({ length: n }, () => 1 / n);
    }

    /**
     * Assign `key` to pane `index`, growing the split when needed.
     *
     * This is the whole "drag a tab into the content area" model: dropping on
     * the single visible pane CREATES the split (the previous content stays in
     * pane 0 and the dropped tab takes pane 1); dropping on an existing pane
     * replaces that pane's tab. Widths are only computed when the count
     * changes, and then they are even — a drag never decides a pixel width.
     */
    /** The pane-occupant check: the tree tab never lives in a pane (feedback
     *  #11 — an old bug wrote the "tree" key into a pane slot, which pinned a
     *  half-width tree with no resize handle while the toggle showed OFF). */
    function isTreeKey(tabs, key) {
      if (key === TREE_INSTANCE_KEY) {
        const row = tabs.instances.find((candidate) => candidate !== null && candidate.key === key);
        return row !== undefined && row.kind === "tree";
      }
      return false;
    }

    function assignPane(tabs, index, key) {
      // The tree tab is the 文件 type's home, never a pane occupant (the same
      // invariant displayedFileKey enforces for drops): assigning it is a no-op.
      if (isTreeKey(tabs, key)) return tabs;
      const panes = tabs.panes.length > 0 ? tabs.panes.slice() : [null];
      const at = Math.max(0, Math.floor(index));
      // A target past the current list GROWS it: the first drop turns the one
      // pane into two, a later drop beyond that adds a third column, and so on.
      // (Clamping to the last pane instead was a real defect: the split could
      // never reach three columns, and the existing tab was silently replaced.)
      while (panes.length <= at) panes.push(null);
      panes[at] = key;
      return withPanes(tabs, panes, at);
    }

    /**
     * Commit a pane list, keeping the width ratios consistent with its length.
     * Ratios are PRESERVED when the count is unchanged (a drag or a replace
     * must never silently reset the widths) and rebalanced only when it grows
     * or shrinks, which is what "recalculate on close" means.
     */
    function withPanes(tabs, panes, activePane) {
      const next = panes.length >= 2 ? panes.slice() : panes.slice(0, 1);
      const count = Math.max(1, next.length);
      const sameCount = count === tabs.panes.length && count > 1;
      let cols;
      if (count === 1) {
        cols = [];
      } else if (sameCount) {
        cols = fitPaneRatios(tabs.paneCols, count);
      } else if (tabs.panes.length >= 2) {
        // Growing or shrinking a real split: carry the existing widths over and
        // let the new pane join with the average share, then renormalize.
        cols = fitPaneRatios(tabs.paneCols, count);
      } else {
        cols = evenRatios(count);
      }
      const resolvedActive =
        typeof activePane === "number" && activePane >= 0 && activePane < count
          ? Math.floor(activePane)
          : Math.min(tabs.activePane || 0, count - 1);
      // Exiting a split (2+ panes -> 1 pane) must surface the SURVIVING pane:
      // the unsplit body displays `active.file`, not `panes[0]`, so leaving the
      // active tab pointing at the closed pane's tab (or any other tab) showed
      // the wrong content after the split closed — closing pane 0 of [A,B]
      // brought the closed A back instead of the surviving B. Every 2->1 path
      // funnels through here (removePane / compactPanes), so the survivor
      // becomes the active tab exactly once, at the moment of exit. A survivor
      // of null means "nothing left to show" and leaves `active` alone.
      const collapsedTo = tabs.panes.length >= 2 && count === 1 && next[0] !== null ? next[0] : null;
      const active =
        collapsedTo !== null && tabs.active.file !== collapsedTo
          ? { ...tabs.active, file: collapsedTo }
          : tabs.active;
      return {
        ...tabs,
        panes: next,
        paneCols: cols,
        active,
        // Content panes and the tree pane are INDEPENDENT: a split never
        // touches `layout`, and collapsing to one pane never changes the tree
        // either. Dragging a tab only decides what the content area shows.
        activePane: Math.max(0, resolvedActive),
      };
    }

    /** Remove one pane (its tab stays open elsewhere): recalculate the rest. */
    function removePane(tabs, index) {
      if (index < 0 || index >= tabs.panes.length) return tabs;
      const panes = tabs.panes.slice();
      panes.splice(index, 1);
      const nextActive = Math.min(tabs.activePane > index ? tabs.activePane - 1 : tabs.activePane, panes.length - 1);
      return withPanes(tabs, panes, nextActive);
    }

    /**
     * Drop every EMPTY pane slot (feedback #1, the VSCode behavior): closing a
     * tab must not strand a "empty pane" placeholder. The survivors keep their
     * relative sizes and grow to fill the freed space (withPanes renormalizes
     * when the count changes); shrinking to one pane exits the split.
     */
    function compactPanes(tabs) {
      const filled = tabs.panes.filter((slot) => slot !== null);
      if (filled.length === tabs.panes.length) return tabs;
      const panes = filled.length >= 1 ? filled : [null];
      // The focused pane may itself have been removed; land on the nearest
      // surviving index.
      const nextActive = Math.min(Math.max(tabs.activePane || 0, 0), panes.length - 1);
      return withPanes(tabs, panes, nextActive);
    }

    /**
     * The file tab the content area is showing while the layout is NOT split.
     *
     * `panes` can legitimately be `[null]` in that state: normalization keeps
     * one slot, but an unsplit layout displays `active.file`, not `panes[0]`.
     * A drop that only read the pane slot therefore saw "empty pane" and
     * replaced the content instead of splitting (the reported defect).
     */
    function displayedFileKey(tabs) {
      if (tabs === null || tabs === undefined || typeof tabs !== "object") return null;
      const active = tabs.active;
      const key = active !== null && typeof active === "object" ? active.file : null;
      if (typeof key !== "string" || key === "") return null;
      const row = Array.isArray(tabs.instances)
        ? tabs.instances.find((item) => item !== null && item !== undefined && item.key === key)
        : undefined;
      // The tree tab is the 文件 type's home, not a content viewer: a split
      // only preserves file viewers, so the tree tab is never carried into a
      // content pane.
      if (row === undefined || row === null || row.type !== "file" || row.kind === "tree") return null;
      return key;
    }

    /**
     * Place a tab dropped INTO the content area.
     *
     * On the single visible pane a DIFFERENT tab SPLITS the area: the current
     * content stays in pane 0 and the dropped tab takes the new pane. On an
     * existing pane of a real split it replaces that pane. Without this rule a
     * drop could never create a split at all — `assignPane` on a one-entry list
     * just overwrote pane 0, so dragging a tab looked like it "only switched
     * tabs" (the reported defect).
     *
     * `options.visible` is the tab the caller saw on screen BEFORE a tree/path
     * drag opened the dropped file (opening changes `active`), and
     * `options.side === "left"` puts the new pane before the preserved one.
     */
    function dropIntoPane(tabs, index, key, options) {
      // The tree tab never splits or fills the content area (same invariant
      // as assignPane / showInPanes): dropping it is a no-op.
      if (isTreeKey(tabs, key)) return tabs;
      const current = Array.isArray(tabs.panes) ? tabs.panes : [];
      if (current.length <= 1) {
        const slot = current.length === 1 ? current[0] : null;
        // Prefer what the user SEES over an empty/stale single slot: in the
        // unsplit layout the displayed tab lives in `active.file`. An explicit
        // `visible: null` from the caller means "nothing was displayed"
        // (e.g. the tree tab was active) and must NOT fall back to `active`,
        // which a path drag has just switched to the dropped file.
        const hasVisible =
          options !== null &&
          options !== undefined &&
          typeof options === "object" &&
          Object.prototype.hasOwnProperty.call(options, "visible");
        const shown = hasVisible ? options.visible : displayedFileKey(tabs);
        const occupant = shown !== null && shown !== undefined ? shown : slot;
        if (occupant === null || occupant === undefined || occupant === key) {
          return withPanes(tabs, [key], 0);
        }
        // Dropping on the LEFT edge puts the new pane first; the rest keeps
        // the documented "current content left, dropped tab right" order.
        if (options !== null && options !== undefined && options.side === "left") {
          return withPanes(tabs, [key, occupant], 0);
        }
        return withPanes(tabs, [occupant, key], 1);
      }
      return assignPane(tabs, index, key);
    }

    /** Show `key` where the user expects it: focused pane, else a new split. */
    function showInPanes(tabs, key) {
      // Activating the tree tab just SHOWS the tree (it fills the body in
      // stacked layout); panes keep their state untouched (feedback #11).
      if (isTreeKey(tabs, key)) return tabs;
      if (tabs.panes.length >= 2 && tabs.panes[tabs.activePane] === null) {
        return withPanes(tabs, tabs.panes.map((cur, at) => (at === tabs.activePane ? key : cur)), tabs.activePane);
      }
      return assignPane(tabs, tabs.activePane, key);
    }

    /** Activating a tab shows it in the focused pane (splitting when needed). */
    function focusPaneWithKey(tabs, key) {
      const at = tabs.panes.indexOf(key);
      if (at !== -1) return { ...tabs, activePane: at };
      return showInPanes(tabs, key);
    }

    function clearPane(tabs, index) {
      if (index < 0 || index >= tabs.panes.length) return tabs;
      const panes = tabs.panes.slice();
      panes[index] = null;
      return { ...tabs, panes };
    }

    function focusPane(tabs, index) {
      if (index < 0 || index >= tabs.panes.length) return tabs;
      if (tabs.activePane === index) return tabs;
      return { ...tabs, activePane: index };
    }

    /** Show/hide the file tree pane (independent of the content panes). */
    function setLayout(tabs, layout) {
      if (layout !== "stacked" && layout !== "side") return tabs;
      if (tabs.layout === layout) return tabs;
      return { ...tabs, layout };
    }

    /** The tree column's allowed width range, shared by drag and persistence. */
    const TREE_WIDTH_MIN = 160;
    const TREE_WIDTH_MAX = 420;

    function clampTreeWidth(width) {
      const value = Math.round(Number(width));
      if (!Number.isFinite(value)) return TREE_WIDTH_MIN;
      return Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, value));
    }

    function setLayoutTreeWidth(tabs, width) {
      const next = clampTreeWidth(width);
      if (tabs.layoutTreeWidth === next) return tabs;
      return { ...tabs, layoutTreeWidth: next };
    }

    function setTreeSort(tabs, patch) {
      const sort = { ...tabs.tree.sort, ...patch };
      return { ...tabs, tree: { ...tabs.tree, sort } };
    }

    function setTreeCompact(tabs, compact) {
      return { ...tabs, tree: { ...tabs.tree, compact: compact === true } };
    }

    /**
     * Retarget open FILE instances after a rename. A renamed directory carries
     * its subtree (`dir/a.ts` follows `dir` → `renamed`), so the editor keeps
     * its document and the next save lands on the new path (DESIGN-files-
     * interaction §6.3; fixes the dangling-instance / write-back-to-old-path
     * bug where only an exact-path match was rewritten).
     */
    function retargetInstances(tabs, oldPath, newPath) {
      if (oldPath === newPath) return tabs;
      const prefix = oldPath === "" ? "" : `${oldPath}/`;
      const move = (path) => {
        if (path === oldPath) return newPath;
        if (prefix !== "" && path.startsWith(prefix)) {
          return `${newPath}/${path.slice(prefix.length)}`;
        }
        return null;
      };
      let changed = false;
      const instances = tabs.instances.map((row) => {
        if (row.type !== "file") return row;
        const nextPath = move(row.path);
        if (nextPath === null) return row;
        changed = true;
        return { ...row, path: nextPath, name: baseName(nextPath), key: fileInstanceKey(nextPath) + keySuffix(row.key) };
      });
      if (!changed) return tabs;
      const active = { ...tabs.active };
      for (const type of TAB_TYPES) {
        const row = tabs.instances.find((item) => item.key === active[type]);
        if (row !== undefined && row.type === "file") {
          const nextPath = move(row.path);
          if (nextPath !== null) active[type] = fileInstanceKey(nextPath) + keySuffix(row.key);
        }
      }
      return { ...tabs, instances, active };
    }

    /** Close open FILE instances at or under a removed path (a directory delete
     *  takes its whole subtree of open files with it), fixing the dangling
     *  viewers left by a batch delete that only removed the tree rows. */
    function closeInstancesUnder(tabs, prefix) {
      const under = (path) => path === prefix || path.startsWith(`${prefix}/`);
      const instances = tabs.instances.filter(
        (row) => !(row.type === "file" && under(row.path)),
      );
      if (instances.length === tabs.instances.length) return tabs;
      const active = { ...tabs.active };
      for (const type of TAB_TYPES) {
        if (active[type] !== null && !instances.some((row) => row.key === active[type])) {
          const rest = instances.filter((row) => row.type === type);
          active[type] = rest.length > 0 ? rest[rest.length - 1].key : null;
        }
      }
      const dropped = tabs.instances.filter((row) => !instances.some((row2) => row2.key === row.key)).map((row) => row.key);
      return clearPanes({ ...tabs, instances, active }, dropped);
    }

    /** Parent directory of a workspace-relative path ("" = the root). */
    function parentDirOf(path) {
      const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
      return at === -1 ? "" : path.slice(0, at);
    }

    /**
     * Every ancestor directory of a workspace-relative path, root-ward.
     * `a/b/c.ts` -> ["a", "a/b"]; a root-level path -> []. The root ("") is
     * always the implicit base level and is never listed here.
     */
    function ancestorDirsOf(path) {
      const dirs = [];
      let cursor = parentDirOf(path);
      while (typeof cursor === "string" && cursor !== "") {
        dirs.unshift(cursor);
        const next = parentDirOf(cursor);
        if (next === cursor) break;
        cursor = next;
      }
      return dirs;
    }

    function moveInstance(tabs, key, offset) {
      const type = tabs.instances.find((row) => row.key === key)?.type;
      if (type === undefined) return tabs;
      const rest = tabs.instances.filter((row) => row.type !== type);
      const same = tabs.instances.filter((row) => row.type === type);
      const index = same.findIndex((row) => row.key === key);
      const target = index + offset;
      if (index === -1 || target < 0 || target >= same.length) return tabs;
      const next = [...same];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return { ...tabs, instances: [...rest, ...next] };
    }

    function setActiveType(tabs, type) {
      if (!TAB_TYPES.includes(type)) return tabs;
      return { ...tabs, activeType: type };
    }

    function closeType(tabs, type) {
      const active = { ...tabs.active, [type]: null };
      const dropped = tabs.instances.filter((row) => row.type === type).map((row) => row.key);
      const instances = tabs.instances.filter((row) => row.type !== type);
      return clearPanes({ ...tabs, instances, active }, dropped);
    }

    /* ------------------------------------------------------------------ *
     * File tree state source (lazy levels + search; watch lives in the UI)  *
     * ------------------------------------------------------------------ */

    /**
     * The tree's OWN state: expanded levels, their listings, the selection and
     * the display flags. The search query and its results live on
     * `tabs.search` instead, because a search is a workspace-scoped, persisted
     * workbench state with two modes — not a property of the tree widget.
     */
    const treeSource = createSource({
      expanded: [], // workspace-relative directory paths; '' is the root
      levels: {}, // path -> { entries, error, truncated }
      compact: true,
      selected: {}, // path -> true (Ctrl/Cmd-click multi-select, B3)
    });

    function treeValue() {
      return treeSource.getSnapshot();
    }

    // Per-workspace level stash (feedback #2): switching A → B → A used to
    // drop every level and re-list from scratch, which is why the tree took
    // "a while" to look right after a switch. Levels AND the expanded set
    // survive in a small LRU; each restored directory re-establishes its own
    // watch, and manual refresh still forces a full re-list.
    const TREE_STASH_WORKSPACES = 4;
    const treeStashByWorkspace = new Map(); // workspaceId -> { levels, expanded }
    function stashTreeForWorkspace(workspaceId) {
      if (typeof workspaceId !== "string" || workspaceId === "") return;
      treeStashByWorkspace.delete(workspaceId);
      const value = treeValue();
      treeStashByWorkspace.set(workspaceId, { levels: value.levels, expanded: value.expanded });
      while (treeStashByWorkspace.size > TREE_STASH_WORKSPACES) {
        const oldest = treeStashByWorkspace.keys().next();
        if (oldest.done === true) break;
        treeStashByWorkspace.delete(oldest.value);
      }
    }

    /**
     * Unsaved editor state by instance key (B3). The instance bar and the close
     * path consult it so a dirty editor is never discarded silently.
     */
    const editorDirtySource = createSource({});
    function setEditorDirty(key, dirty) {
      const current = editorDirtySource.getSnapshot();
      if (current[key] === dirty) return;
      editorDirtySource.set({ ...current, [key]: dirty });
    }

    /**
     * Save handlers keyed by instance, so the close-confirm dialog can ask the
     * mounted editor to save before the tab goes away (three-option close:
     * save / discard / cancel). A viewer registers on mount and clears on
     * unmount, so a stale handler can never save a closed file.
     */
    const editorSaveHandlers = new Map();
    function requestEditorSave(key) {
      const handler = editorSaveHandlers.get(key);
      if (typeof handler !== "function") return Promise.resolve(false);
      return Promise.resolve().then(() => handler());
    }

    function setExpanded(paths) {
      const unique = Array.from(new Set(paths));
      treeSource.set({ ...treeValue(), expanded: unique });
    }

    function setSelected(paths) {
      const next = {};
      for (const path of paths) next[path] = true;
      treeSource.set({ ...treeValue(), selected: next });
    }

    function toggleSelected(path) {
      const current = { ...treeValue().selected };
      if (current[path] === true) delete current[path];
      else current[path] = true;
      treeSource.set({ ...treeValue(), selected: current });
    }

    function setLevel(path, level) {
      const levels = { ...treeValue().levels };
      levels[path] = level;
      treeSource.set({ ...treeValue(), levels });
    }

    /* ------------------------------------------------------------------ *
     * Workspace binding (read-only derivation; no adapter patching)         *
     * ------------------------------------------------------------------ */

    function currentSessionId(ctx) {
      const uiSession = service(ctx, "uiSession");
      const current = uiSession && uiSession.adapter && uiSession.adapter.current;
      if (!current || typeof current.getSnapshot !== "function") return undefined;
      try {
        const value = current.getSnapshot();
        return value === undefined || value === null ? undefined : value.key;
      } catch (_unavailable) {
        return undefined;
      }
    }

    function workspaceOf(ctx, sessionId) {
      const workspaces = service(ctx, "workspaces");
      const list = workspaces && workspaces.list;
      if (!list || typeof list.getSnapshot !== "function") return undefined;
      if (typeof sessionId !== "string" || sessionId === "") return undefined;
      let snapshot;
      try {
        snapshot = list.getSnapshot();
      } catch (_unavailable) {
        return undefined;
      }
      const items = snapshot && snapshot.items;
      if (!Array.isArray(items)) return undefined;
      for (const item of items) {
        if (item && Array.isArray(item.sessionIds) && item.sessionIds.indexOf(sessionId) !== -1) {
          return item;
        }
      }
      return undefined;
    }

    function archivedSessionIds(ctx) {
      const workspaces = service(ctx, "workspaces");
      const list = workspaces && workspaces.list;
      if (!list || typeof list.getSnapshot !== "function") return [];
      try {
        const ids = list.getSnapshot().archivedSessionIds;
        return Array.isArray(ids) ? ids : [];
      } catch (_unavailable) {
        return [];
      }
    }

    /** Assemble the workspace's session rows (skipping archived sessions). */
    function sessionRows(ctx, workspace) {
      const sessions = service(ctx, "sessions");
      const list = sessions && sessions.list;
      if (!list || typeof list.getSnapshot !== "function") return [];
      let byId;
      try {
        byId = list.getSnapshot().byId;
      } catch (_unavailable) {
        return [];
      }
      const archived = new Set(archivedSessionIds(ctx));
      const rows = [];
      for (const sessionId of workspace.sessionIds) {
        if (archived.has(sessionId)) continue;
        const row = byId && byId[sessionId];
        if (!row) continue;
        const title =
          typeof row.displayTitle === "string" && row.displayTitle !== ""
            ? row.displayTitle
            : typeof row.title === "string" && row.title !== ""
              ? row.title
              : undefined;
        rows.push({
          sessionId,
          title,
          cwd: typeof row.cwd === "string" ? row.cwd : undefined,
          running: row.running === true,
          updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
        });
      }
      return rows;
    }

    function rowSignature(rows) {
      return rows
        .map((row) => `${row.sessionId}:${row.title}:${row.cwd}:${row.running}`)
        .join("|");
    }

    /** Path comparison key: `/`-joined, trailing slash removed, case-folded. */
    function normalizePathKey(value) {
      if (typeof value !== "string" || value === "") return "";
      return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    }

    /**
     * The workspace's carrier Session for file reads (ROADMAP §5 risk 1). The
     * host resolves workspace-relative file paths against the Session header's
     * cwd, which is not always the Workspace's registered path — so prefer the
     * most recently updated Session whose cwd matches the workspace path, and
     * fall back to the most recently updated Session when none matches.
     * `null` means "no Session".
     */
    function carrierSessionId(region) {
      const rows = region.sessions;
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const want = normalizePathKey(region.workspacePath);
      const matching = want === "" ? [] : rows.filter((row) => normalizePathKey(row.cwd) === want);
      const pool = matching.length > 0 ? matching : rows;
      let best = pool[0];
      for (const row of pool) {
        if (row.updatedAt > best.updatedAt) best = row;
      }
      return best.sessionId;
    }

    /**
     * Play the presentation into the fork's layout store (silent no-op without
     * the fork — the capability check is the probe's second half).
     */
    function reportToLayout(ctx, shown, width) {
      const layout = service(ctx, "layout");
      if (!layout || typeof layout.openWorkspacebar !== "function") return;
      try {
        if (shown) {
          if (typeof width === "number") layout.setWorkspacebar(width);
          layout.openWorkspacebar(true);
        } else {
          layout.closeWorkspacebar();
        }
      } catch (error) {
        console.error("dsh-workspace-extsidebar: layout report failed", error);
      }
    }

    /**
     * Whether the four-column fork is loaded, probed from the LAYOUT SERVICE
     * rather than from the seat callback. `region.forkPresent` is only ever set
     * inside `ctx.slots.inject("workspacebar", …)`, so a module re-evaluation
     * (hot reload, a re-registration whose callback does not re-fire) leaves it
     * false forever even though the fork is present and the column is mounted —
     * which surfaced as "fork 未加载" in a working column.
     */
    function forkLayoutPresent(ctx) {
      const layout = service(ctx, "layout");
      return Boolean(layout && typeof layout.openWorkspacebar === "function");
    }

    /**
     * Recompute the binding. The workspace-change path reloads the row list,
     * replays the persisted presentation, and loads that workspace's tabs; a
     * session-only change updates the active-row highlight (and settled titles)
     * without touching the list or the tabs.
     */
    function rebind(ctx) {
      const region = regionSource.getSnapshot();
      if (region.broken) return;
      const sessionId = currentSessionId(ctx);
      const workspace = workspaceOf(ctx, sessionId);
      const nextWorkspaceId = workspace ? workspace.workspaceId : undefined;
      const phase =
        nextWorkspaceId !== undefined
          ? "ready"
          : sessionId === undefined
            ? "waiting"
            : "none";

      if (
        nextWorkspaceId !== region.workspaceId ||
        (workspace !== undefined &&
          (workspace.title !== region.workspaceTitle || workspace.path !== region.workspacePath))
      ) {
        // Workspace change (or first bind, or a rename): reload everything,
        // replay the persisted presentation, and swap the tabs state.
        const persisted = nextWorkspaceId === undefined ? null : readPersisted(nextWorkspaceId);
        const shown = persisted ? persisted.shown : region.shown;
        const width = persisted ? persisted.width : region.width;
        if (shown) reportToLayout(ctx, true, width);
        else reportToLayout(ctx, false, null);
        tabsSource.set(persisted ? persisted.tabs : normalizeTabs(null));
        // Swap the tree through the per-workspace stash instead of wiping it:
        // the incoming workspace repaints from its cached levels instantly,
        // and the outgoing one keeps its state for the way back. Freshness is
        // re-established by the per-directory watches; manual refresh forces
        // a full re-list.
        stashTreeForWorkspace(region.workspaceId);
        const stashedTree = treeStashByWorkspace.get(nextWorkspaceId);
        treeStashByWorkspace.delete(nextWorkspaceId);
        treeSource.set({
          ...treeValue(),
          levels: stashedTree !== undefined ? stashedTree.levels : {},
          expanded: stashedTree !== undefined ? stashedTree.expanded : [],
          selected: {},
        });
        clearWholeTextCache();
        regionSource.set({
          ...region,
          workspaceId: nextWorkspaceId,
          workspaceTitle: workspace ? workspace.title : undefined,
          workspacePath: workspace ? workspace.path : undefined,
          shown,
          width,
          activeSessionId: sessionId,
          sessions: workspace ? sessionRows(ctx, workspace) : [],
          // Probe the fork on every bind: the seat callback may not re-fire.
          forkPresent: region.forkPresent === true || forkLayoutPresent(ctx),
          phase,
        });
        return;
      }

      // Same workspace: the active-row highlight follows the current session;
      // titles/running flags update only when their content actually changed.
      const sessions = workspace ? sessionRows(ctx, workspace) : [];
      if (
        sessionId === region.activeSessionId &&
        rowSignature(sessions) === rowSignature(region.sessions) &&
        phase === region.phase
      ) {
        return;
      }
      regionSource.set({
        ...region,
        activeSessionId: sessionId,
        forkPresent: region.forkPresent === true || forkLayoutPresent(ctx),
        sessions,
        phase,
      });
    }

    function toggleRegion(ctx, next) {
      const region = regionSource.getSnapshot();
      // The layout face is the real capability check; `forkPresent` is only
      // bookkeeping and may be stale after a module re-evaluation.
      if (region.broken === true) {
        console.error("dsh-workspace-extsidebar: toggle refused — the four-column fork is not present");
        return;
      }
      const layout = service(ctx, "layout");
      if (!layout || typeof layout.openWorkspacebar !== "function") {
        console.error("dsh-workspace-extsidebar: toggle refused — ctx.layout has no workspacebar face");
        return;
      }
      const target = next === undefined ? region.shown !== true : next !== false;
      if (target === region.shown) return;
      // The preference is durable only while a workspace is bound; the
      // ungrouped session's presentation is transient (its content is the
      // guidance empty state either way).
      if (typeof region.workspaceId === "string") {
        writePersisted(region.workspaceId, { shown: target });
      }
      if (target) {
        // The store already holds the user's preference (drag-set, or replayed
        // by rebind on workspace change); re-sending the in-memory copy would
        // clobber a newer drag with a stale value.
        try {
          layout.openWorkspacebar(true);
        } catch (error) {
          console.error("dsh-workspace-extsidebar: open report failed", error);
        }
      } else {
        try {
          layout.closeWorkspacebar();
        } catch (error) {
          console.error("dsh-workspace-extsidebar: close report failed", error);
        }
      }
      regionSource.set({ ...region, shown: target });
    }

    /** Apply a tabs change and persist it for the bound workspace. */
    function commitTabs(_ctx, next) {
      // Normalize on the way in so every commit path (helpers, external calls,
      // restored storage) carries the same shape — layout/tree/sort included.
      const normalized = normalizeTabs(next);
      tabsSource.set(normalized);
      const region = regionSource.getSnapshot();
      if (typeof region.workspaceId === "string") persistTabs(region.workspaceId, normalized);
    }

    /* ------------------------------------------------------------------ *
     * Integrity self-assertions (acceptance gate 7)                        *
     * ------------------------------------------------------------------ */

    /**
     * Runtime self-assertions (acceptance gate 7). What is introspectable at
     * runtime: the fourth region owns the workspacebar seat, and this plugin
     * holds no registration anywhere in the session sidebar's rightbar family.
     */
    /**
     * The locale a registered entry carries. The runtime wraps registrations
     * as `{ options }` (the sibling sidebar reads `entry.options.priority`).
     * A seat whose entries expose no locale must not blank the column.
     */
    function entryLocale(entry) {
      const options = entry !== null && typeof entry === "object" ? entry.options : undefined;
      return options !== null && typeof options === "object" && typeof options.locale === "string"
        ? options.locale
        : undefined;
    }

    function checkIntegrity(ctx, options) {
      const region = regionSource.getSnapshot();
      if (region.broken) return;
      const assertOwnership = Boolean(options && options.assertOwnership);
      const problems = [];
      try {
        if (typeof ctx.slots.entries === "function") {
          // Ownership is asserted only on the second pass: the seat must already
          // reflect this plugin registration, which the first pass (run
          // immediately after register) cannot guarantee.
          if (assertOwnership) {
            const workspacebarEntries = ctx.slots.entries("workspacebar");
            const list = Array.isArray(workspacebarEntries) ? workspacebarEntries : [];
            const locales = list.map((entry) => entryLocale(entry)).filter((value) => typeof value === "string");
            // A seat that is EMPTY is a real problem. A seat whose entries
            // expose no locale at all proves nothing, so it must not blank the
            // column on a shape assumption alone.
            const ours = locales.includes(NS);
            const provesForeign = locales.length > 0 && !ours;
            if (list.length === 0 || provesForeign) {
              problems.push("this plugin does not occupy the workspacebar seat");
            }
          }
          for (const seat of ["rightbar", "rightbar.session"]) {
            const entries = ctx.slots.entries(seat);
            const intruded = Array.isArray(entries)
              ? entries.some((entry) => entryLocale(entry) === NS)
              : false;
            if (intruded) problems.push(`this plugin registered into the session sidebar ${seat} seat`);
          }
          const tabSeats = ["sidebar.right.pane.tab", "sidebar.right.pane.tab.title", "sidebar.right.tab.guide"];
          for (const seat of tabSeats) {
            const entries = ctx.slots.entries(seat);
            const intruded = Array.isArray(entries)
              ? entries.some((entry) => entryLocale(entry) === NS)
              : false;
            if (intruded) problems.push(`this plugin registered into the session sidebar ${seat} seat`);
          }
        }
      } catch (error) {
        problems.push(`seat introspection failed: ${String(error && error.message)}`);
      }
      if (problems.length > 0) {
        for (const problem of problems) {
          console.error(`workspace-extsidebar: integrity check failed — ${problem}`);
        }
        regionSource.set({ ...region, broken: true, sessions: [], phase: "none" });
      }
    }

    /* ------------------------------------------------------------------ *
     * Styles                                                                *
     * ------------------------------------------------------------------ */

    // The sheet is 100% static; caching it keeps the join off every render of
    // the panel / status page (and off every drag-frame width re-render).
    let regionStyleCache = null;
    function regionStyle() {
      if (regionStyleCache !== null) return regionStyleCache;
      regionStyleCache = [
        ".wsr-panel{position:absolute;top:0;bottom:0;right:0;display:flex;flex-direction:column;min-height:0;box-sizing:border-box;border-left:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-base)}",
        ".wsr-header{display:flex;align-items:center;flex-wrap:nowrap;gap:4px;height:34px;box-sizing:border-box;padding:0 6px 0 14px;border-bottom:.5px solid var(--dsw-alias-border-l2);overflow:hidden;flex:none}",
        ".wsr-headerBtn{flex:none}",
        ".wsr-title{flex:0 1 auto;min-width:0;font-size:13px;font-weight:600;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-path{flex:1 1 auto;min-width:0;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}",
        ".wsr-collapse{box-sizing:border-box;appearance:none;-webkit-appearance:none;width:24px;height:24px;flex:none;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center}",
        ".wsr-collapse:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-collapse:focus{outline:none}",
        ".wsr-collapse:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
        ".wsr-collapse svg{width:14px;height:14px}",
        ".wsr-typebar{display:flex;align-items:center;gap:2px;padding:2px 4px 2px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);min-height:30px;box-sizing:border-box;flex:none}",
        ".wsr-typebarScroll{display:flex;align-items:center;gap:2px;flex:1;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none}",
        ".wsr-type{flex:none;appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;padding:5px 8px;border-radius:var(--dsw-radius-sm);cursor:pointer;white-space:nowrap;display:flex;align-items:center;gap:5px}",
        ".wsr-type:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-type:focus{outline:none}",
        ".wsr-type:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
        ".wsr-type[data-active='true']{color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 10%,transparent)}",
        ".wsr-typeBadge{font-size:10px;line-height:12px;min-width:14px;text-align:center;padding:0 3px;border-radius:8px;background:var(--dsw-alias-interactive-bg-active);color:inherit}",
        ".wsr-instbar{display:flex;align-items:center;gap:4px;padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);min-height:30px;position:relative}",
        ".wsr-instbar[data-empty='true']{padding:0;border-bottom:0;min-height:0}",
        ".wsr-instscroll{display:flex;align-items:center;gap:4px;flex:1;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l2) transparent;padding-bottom:1px}",
        // Two-row mode: the strip wraps onto a second line so a narrow column
        // shows more open files at once. The band stays two chip rows tall
        // (22px chip + 4px row gap); tabs beyond that scroll inside it.
        ".wsr-instbar[data-rows='2'] .wsr-instscroll{flex-wrap:wrap;align-content:flex-start;row-gap:4px;overflow-x:hidden;overflow-y:auto;max-height:50px}",
        // border-box: the base rule caps the CONTENT box at 180px, so the chip
        // is 192px wide with its padding — wider than a narrow column. Here the
        // chip must never exceed the column itself.
        ".wsr-instbar[data-rows='2'] .wsr-inst{box-sizing:border-box;max-width:min(180px,100%)}",
        // The right-hand buttons belong to the FIRST row, not to the band.
        ".wsr-instbar[data-rows='2'] .wsr-instMore,.wsr-instbar[data-rows='2'] .wsr-instAdd{align-self:flex-start;margin-top:2px}",
        ".wsr-instscroll::-webkit-scrollbar{height:4px;width:4px}",
        ".wsr-instscroll::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l2);border-radius:2px}",
        ".wsr-instscroll::-webkit-scrollbar-track{background:transparent}",
        ".wsr-inst{display:flex;align-items:center;gap:5px;flex:none;max-width:180px;padding:3px 6px;border-radius:var(--dsw-radius-sm);font-size:12px;line-height:16px;cursor:pointer;color:var(--dsw-alias-label-secondary);background:transparent;border:0;appearance:none;-webkit-appearance:none;text-align:left}",
        ".wsr-inst:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-inst:focus{outline:none}",
        ".wsr-inst:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
        ".wsr-inst[data-active='true']{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 10%,transparent)}",
        ".wsr-inst[data-dragging='true']{opacity:.45}",
        ".wsr-instName{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-instClose{appearance:none;-webkit-appearance:none;border:0;background:transparent;padding:0;width:14px;height:14px;flex:none;border-radius:3px;color:inherit;cursor:pointer;display:none;align-items:center;justify-content:center}",
        ".wsr-inst:hover .wsr-instClose,.wsr-inst[data-active='true'] .wsr-instClose{display:flex}",
        ".wsr-instClose:hover{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-instClose svg{width:10px;height:10px}",
        ".wsr-instMore{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:2px 4px;border-radius:var(--dsw-radius-sm);font:inherit;font-size:11px;line-height:14px;flex:none}",
        ".wsr-instMore:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        // Anchored to the strip itself (`.wsr-instbar` is the positioned
        // ancestor), so the menu always hangs below it — one row or two.
        ".wsr-instDropdown{position:absolute;right:8px;top:100%;margin-top:2px;z-index:20;background:var(--dsw-specific-menu,rgba(48,49,54,.82));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(24px) saturate(150%));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(24px) saturate(150%));border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);box-shadow:0 6px 20px rgba(0,0,0,.18);padding:4px;min-width:180px;max-width:260px;max-height:50vh;overflow-y:auto}",
        ".wsr-instDropdownRow{display:flex;align-items:center;gap:6px;width:100%;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:16px;padding:5px 8px;border-radius:var(--dsw-radius-sm);cursor:pointer;text-align:left}",
        ".wsr-instDropdownRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-instDropdownRow[data-active='true']{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        // Quick one-row / two-row switch at the foot of the More menu: it
        // shares the prefs value with the settings select (either entry point
        // stays in sync and persists immediately).
        ".wsr-instRowsRow{display:flex;align-items:center;gap:4px;margin-top:4px;padding:6px 8px 2px;border-top:.5px solid var(--dsw-alias-border-l2)}",
        ".wsr-instRowsLabel{flex:1;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-instRowsOpt{appearance:none;-webkit-appearance:none;border:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:16px;padding:2px 7px;border-radius:var(--dsw-radius-sm);cursor:pointer;flex:none}",
        ".wsr-instRowsOpt:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-instRowsOpt[data-active='true']{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 10%,transparent)}",
        ".wsr-body{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}",
        ".wsr-filebar{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);flex:none;min-width:0;container-type:inline-size;container-name:filebar}",
        // The re-open affordance of a folded toolbar: a slim full-width strip,
        // NOT a toolbar-shaped band (a row that folds away must give its space
        // back, so what replaces it stays minimal and clearly a handle).
        ".wsr-filebarHandle{display:flex;align-items:center;justify-content:center;gap:4px;width:100%;box-sizing:border-box;height:16px;flex:none;padding:0;border:0;border-bottom:.5px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:10px;line-height:16px;cursor:pointer;opacity:.75}",
        ".wsr-filebarHandle:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-filebarHandle:focus{outline:none}",
        ".wsr-filebarHandle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
        ".wsr-filebarHandle svg{width:12px;height:12px;flex:none}",
        ".wsr-filebarInline{padding:4px 8px}",
        ".wsr-filebarToggle{flex:none}",
        // ---- workspace search: mode switch, filters, saved setups --------
        ".wsr-searchMode{flex:none;display:flex;align-items:center;gap:4px;height:20px;padding:0 6px;border:0;border-radius:3px;background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:14px;cursor:pointer;white-space:nowrap}",
        ".wsr-searchMode:hover{color:var(--dsw-alias-label-primary)}",
        ".wsr-searchMode[data-mode='content']{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-searchModeText{display:none}",
        ".wsr-filebarSearch[data-mode='content'] .wsr-searchModeText{display:inline}",
        ".wsr-searchFilter{appearance:none;-webkit-appearance:none;width:20px;height:20px;flex:none;padding:0;border:0;border-radius:3px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center}",
        ".wsr-searchFilter:hover{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}",
        ".wsr-searchFilter[data-pressed='true']{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-findOpt{appearance:none;-webkit-appearance:none;min-width:20px;height:20px;flex:none;padding:0 3px;border:.5px solid transparent;border-radius:3px;background:transparent;color:var(--dsw-alias-label-secondary);font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;font-weight:600;line-height:14px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}",
        ".wsr-findOpt:hover{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}",
        ".wsr-findOpt[data-pressed='true']{color:var(--dsw-alias-state-business-primary,#2563eb);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 55%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 14%,transparent)}",
        ".wsr-replaceInput{flex:1;min-width:0;height:24px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;font-size:12px;outline:none}",
        ".wsr-replaceInput:focus{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-replaceBtn{appearance:none;-webkit-appearance:none;height:24px;padding:0 8px;flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;line-height:14px;cursor:pointer;white-space:nowrap}",
        ".wsr-replaceBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-replaceBtn:disabled{opacity:.45;cursor:default}",
        ".wsr-replaceRow{display:flex;align-items:center;gap:6px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);flex:none}",
        ".wsr-filterPanel{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);flex:none}",
        ".wsr-filterHead{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-filterField{display:flex;flex-direction:column;gap:2px}",
        ".wsr-filterLabel{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-filterInput{resize:vertical;min-height:22px;max-height:72px;padding:3px 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:16px;outline:none}",
        ".wsr-filterInput:focus{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-filterFlags{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px}",
        ".wsr-filterFlag{display:flex;align-items:center;gap:4px;min-width:0;font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);cursor:pointer}",
        ".wsr-filterFlag input{flex:none}",
        ".wsr-filterFoot{display:flex;align-items:center;justify-content:flex-end;gap:6px;padding-top:2px}",
        // ---- content-search result rows ---------------------------------
        ".wsr-hunkRow{display:flex;align-items:baseline;gap:6px;padding:1px 8px 1px 0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;overflow:hidden}",
        ".wsr-hunkMore{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-truncatedRow{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);cursor:default;white-space:normal;padding-top:2px;padding-bottom:2px}",
        ".wsr-hunkRow:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-hunkLine{flex:none;min-width:34px;text-align:right;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);color:var(--dsw-alias-label-disabled,var(--dsw-alias-label-secondary))}",
        ".wsr-hunkText{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace)}",
        ".wsr-hitMark{background:color-mix(in srgb,var(--dsw-alias-state-warning,#d97706) 40%,transparent);color:inherit;border-radius:2px;padding:0 1px}",
        ".wsr-hunkCount{flex:none;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-active);border-radius:8px;padding:0 5px;margin-left:auto}",
        ".wsr-row[data-content='true'] .wsr-rowName{font-weight:500}",
        // ---- long-line folding ------------------------------------------
        ".wsr-code[data-wrap='true']{min-width:0;max-width:100%;overflow-x:hidden}",
        ".wsr-code[data-wrap='true'] .wsr-codeText{white-space:pre-wrap;overflow-wrap:anywhere;min-width:0}",
        ".wsr-code[data-wrap='false']{overflow-x:auto}",
        ".wsr-code[data-wrap='false'] .wsr-codeRow{display:flex;width:max-content;min-width:100%}",
        // A content-visibility chunk clips its own horizontal overflow, so in
        // the no-wrap mode the chunk itself must grow to the widest row for
        // the outer `.wsr-code` scroll container to get a horizontal scrollbar.
        ".wsr-code[data-wrap='false'] .wsr-codeChunk{width:max-content;min-width:100%}",
        ".wsr-code[data-wrap='false'] .wsr-codeNo{flex:none}",
        ".wsr-code[data-wrap='false'] .wsr-codeText{flex:none;white-space:pre}",
        ".wsr-editorArea{white-space:pre;overflow:auto}",
        ".wsr-editorArea[wrap='soft']{white-space:pre-wrap;overflow-wrap:anywhere;overflow-x:hidden}",
        // ---- settings sheet ---------------------------------------------
        ".wsr-settings{flex:1;min-height:0;display:flex;flex-direction:column;overflow-y:auto;padding:0 12px 12px}",
        ".wsr-setHead{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 0 6px;flex:none}",
        ".wsr-setHeading{font-size:13px;font-weight:600;line-height:18px}",
        ".wsr-setGroup{margin-top:12px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2);font-size:12px;font-weight:600;line-height:16px;flex:none}",
        ".wsr-setGroupHint{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);margin:2px 0 4px}",
        ".wsr-setRow{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0;cursor:pointer}",
        ".wsr-setRow[data-disabled='true']{opacity:.5;cursor:default}",
        ".wsr-setTortoise{margin:2px 0 6px;padding:2px 0 4px;border-top:.5px solid var(--dsw-alias-border-l1)}",
        ".wsr-setToolBar{display:flex;align-items:center;gap:6px;padding:4px 0}",
        ".wsr-setToolBar .wsr-setHint{flex:1}",
        ".wsr-setLinkBtn{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-state-business-primary,#2563eb);font:inherit;font-size:11px;line-height:16px;padding:2px 4px;cursor:pointer}",
        ".wsr-setLinkBtn:hover{text-decoration:underline}",
        ".wsr-setDetails{margin:0}",
        ".wsr-setSummary{cursor:pointer;user-select:none;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);padding:4px 0}",
        ".wsr-setText{display:flex;flex-direction:column;gap:2px;min-width:0}",
        ".wsr-setTitle{font-size:12px;line-height:16px}",
        ".wsr-setHint{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-setSwitch{flex:none;width:32px;height:18px;margin:0;appearance:none;-webkit-appearance:none;border-radius:9px;background:var(--dsw-alias-interactive-bg-active);position:relative;cursor:pointer;transition:background .12s ease}",
        ".wsr-setSwitch::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.3);transition:transform .12s ease}",
        ".wsr-setSwitch:checked{background:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-setSwitch:checked::after{transform:translateX(14px)}",
        ".wsr-setSwitch:disabled{cursor:default}",
        ".wsr-setShortcut{flex:none;min-width:96px;padding:4px 8px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:16px;cursor:pointer;white-space:nowrap}",
        ".wsr-setShortcut:hover{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-setShortcut[data-recording='true']{border-color:var(--dsw-alias-state-business-primary,#2563eb);color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-setSelect{flex:none;max-width:150px;height:24px;padding:0 4px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:inherit;font:inherit;font-size:12px}",
        // ---- drop target feedback ---------------------------------------
        ".wsr-pane[data-drop='true'],.wsr-filecontentPane[data-drop='true']{box-shadow:inset 0 0 0 2px var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-filecontentEmpty{min-height:120px;border:1px dashed var(--dsw-alias-border-l2);margin:6px;border-radius:var(--dsw-radius-sm)}",
        ".wsr-filecontentEmpty[data-drop='true']{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-filebarSearch{flex:1;min-width:0;display:flex;align-items:center;gap:6px;padding:0 8px;height:26px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-filebarSearch:focus-within{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-filebarInput{flex:1;min-width:0;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:16px;outline:none}",
        ".wsr-searchClear{appearance:none;-webkit-appearance:none;width:18px;height:18px;flex:none;padding:0;border:0;border-radius:3px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center}",
        ".wsr-searchClear:hover{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}",
        ".wsr-searchMeta{display:flex;align-items:center;gap:8px;padding:4px 10px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l1);flex:none}",
        ".wsr-searchProgress{padding:4px 10px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);border-top:.5px solid var(--dsw-alias-border-l1);flex:none}",
        ".wsr-searchWarn{color:var(--dsw-alias-label-danger,#dc2626)}",
        ".wsr-iconBtn{appearance:none;-webkit-appearance:none;width:26px;height:26px;flex:none;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center;font:inherit;font-size:11px;line-height:14px}",
        ".wsr-iconBtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-iconBtn:focus{outline:none}",
        ".wsr-iconBtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
        ".wsr-iconBtn[data-pressed='true']{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-iconBtn svg{width:13px;height:13px}",
        // ---- narrow toolbar: secondary actions fold into a More menu -----
        ".wsr-filebarActions{display:flex;align-items:center;gap:6px;flex:none;margin-left:auto}",
        ".wsr-filebarSecondary{display:flex;align-items:center;gap:6px}",
        ".wsr-iconBtn.wsr-filebarMore{display:none}",
        // Queries are against the toolbar's content box (column width minus
        // 16px padding and the panel border), so 500px content ~= 517px column.
        "@container filebar (max-width:500px){.wsr-filebarSearch{gap:4px;padding:0 6px}.wsr-filebarSearch[data-mode='content'] .wsr-searchModeText{display:none}.wsr-filebarSecondary{display:none}.wsr-iconBtn.wsr-filebarMore{display:flex}}",
        // At the narrowest columns the two inline search flags move into the
        // More menu + filter panel so the input keeps a usable width
        // (340px content ~= 357px column).
        "@container filebar (max-width:340px){.wsr-filebarSearch .wsr-findOpt{display:none}}",
        ".wsr-tree{flex:1;min-height:0;overflow:auto;padding:2px 0}",
        ".wsr-filebody{flex:1;min-height:0;display:flex;overflow:hidden;position:relative}",
        ".wsr-filetreePane{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-filetreePane[data-hidden='true']{display:none}",
        ".wsr-filecontentPane{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-panes{position:relative;flex:1;min-height:0;min-width:0;display:flex;overflow:hidden}",
        ".wsr-panesGrid{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr}",
        ".wsr-paneResizeCol{position:absolute;top:0;bottom:0;width:7px;margin-left:-3.5px;cursor:col-resize;z-index:5;touch-action:none;-webkit-user-select:none;user-select:none}",
        ".wsr-paneResizeCol::after{content:'';position:absolute;top:0;bottom:0;left:3px;width:1px;background:transparent}",
        ".wsr-paneResizeCol:hover::after,.wsr-paneResizeCol:focus-visible::after{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-paneResizeRow{position:absolute;left:0;right:0;height:7px;margin-top:-3.5px;cursor:row-resize;z-index:5;touch-action:none;-webkit-user-select:none;user-select:none}",
        ".wsr-paneResizeRow::after{content:'';position:absolute;left:0;right:0;top:3px;height:1px;background:transparent}",
        ".wsr-paneResizeRow:hover::after,.wsr-paneResizeRow:focus-visible::after{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-paneResizeCol:focus,.wsr-paneResizeRow:focus{outline:none}",
        ".wsr-paneResizeCol:focus-visible,.wsr-paneResizeRow:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:0}",
        ".wsr-imageBody{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:12px;overflow:auto;background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-image{max-width:100%;max-height:100%;object-fit:contain;user-select:none}",
        // A pane is sized by its container (percentage flex-basis), never by
        // its content: `min-width:0` + `overflow:hidden` stop a wide code line
        // from inflating the track and pushing the neighbours to nothing.
        // A pane takes its width from `--wsr-pane-basis`, which SplitPanes sets
        // per pane. The `1 1 var(...)` basis is read from the CUSTOM PROPERTY,
        // not from an inline `flex-basis`, because the `flex` shorthand in a
        // class rule wins over an inline longhand and would pin every pane to
        // an equal share (the "drag does nothing" defect).
        ".wsr-pane{flex:1 1 var(--wsr-pane-basis,0);min-width:0;min-height:0;min-inline-size:0;display:flex;flex-direction:column;overflow:hidden;border-right:.5px solid var(--dsw-alias-border-l2)}",
        ".wsr-panesGrid .wsr-pane{min-width:0;min-height:0;border-right:0;border-bottom:.5px solid var(--dsw-alias-border-l2)}",
        ".wsr-pane[data-focus='true']{box-shadow:inset 0 0 0 .5px var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-paneEmpty{flex:1;display:flex;align-items:center;justify-content:center;padding:12px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:center}",
        ".wsr-filetreeResize{flex:none;width:5px;cursor:col-resize;background:transparent}",
        ".wsr-filetreeResize:hover{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-sideWarn{display:flex;align-items:center;gap:8px;padding:6px 10px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);flex:none}",
        ".wsr-sideWarnText{flex:1;min-width:0}",
        ".wsr-instDot{width:6px;height:6px;flex:none;border-radius:50%;background:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-instDot[data-dirty='true']{background:var(--dsw-alias-state-warning,#d97706)}",
        ".wsr-instIcon{display:flex;align-items:center;flex:none;color:var(--dsw-alias-label-secondary)}",
        ".wsr-instAdd{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:2px 4px;border-radius:var(--dsw-radius-sm);font:inherit;font-size:11px;line-height:14px;flex:none}",
        ".wsr-instAdd:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-row{display:flex;align-items:center;gap:4px;width:100%;box-sizing:border-box;text-align:left;padding:3px 8px;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap;overflow:hidden}",
        ".wsr-row:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-row[data-selected='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 12%,transparent)}",
        ".wsr-row[data-revealed='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 14%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 45%,transparent)}",
        ".wsr-row:focus{outline:none}",
        ".wsr-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}",
        ".wsr-rowActions{display:none;align-items:center;gap:2px;flex:none;margin-left:auto}",
        ".wsr-row:hover .wsr-rowActions,.wsr-row:focus-within .wsr-rowActions{display:flex}",
        ".wsr-rowAction{appearance:none;-webkit-appearance:none;border:0;background:transparent;padding:0;width:18px;height:18px;border-radius:3px;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center}",
        ".wsr-rowAction:hover{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}",
        ".wsr-rowAction svg{width:12px;height:12px}",
        ".wsr-rowEditing{background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-rowInput{flex:1;min-width:0;height:20px;border:0;border-bottom:.5px solid var(--dsw-alias-state-business-primary,#2563eb);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;outline:none;padding:0 2px}",
        ".wsr-rowIcon{flex:none;color:var(--dsw-alias-label-secondary);display:flex;align-items:center}",
        ".wsr-rowIcon svg{width:12px;height:12px}",
        ".wsr-rowChevron{appearance:none;-webkit-appearance:none;border:0;background:transparent;padding:0;width:14px;height:14px;flex:none;color:var(--dsw-alias-label-secondary);cursor:pointer;display:flex;align-items:center;justify-content:center;border-radius:3px}",
        ".wsr-rowChevron:hover{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-rowChevron svg{width:10px;height:10px;transition:transform .12s ease}",
        ".wsr-rowChevron[data-open='true'] svg{transform:rotate(90deg)}",
        ".wsr-rowChevron[data-leaf='true']{visibility:hidden}",
        ".wsr-rowName{overflow:hidden;text-overflow:ellipsis;min-width:0}",
        ".wsr-rowName[data-dir='true']{font-weight:500}",
        ".wsr-rowName[data-chain='true']{color:var(--dsw-alias-label-primary)}",
        ".wsr-rowPath{margin-left:6px;flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-rowMeta{flex:none;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-rowErr{color:var(--dsw-alias-label-danger,#dc2626);cursor:default}",
        ".wsr-rowErr:hover{background:transparent}",
        ".wsr-empty{padding:16px 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-preview{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-previewHead{display:flex;align-items:center;gap:6px;padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);min-height:32px}",
        ".wsr-previewTitle{flex:1;min-width:0;font-size:12px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary)}",
        ".wsr-previewBody{flex:1;min-height:0;overflow:auto;padding:4px 0;display:flex;flex-direction:column}",
        ".wsr-codePane{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-code{flex:1;min-height:0;min-width:0;max-width:100%;overflow:auto;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px}",
        ".wsr-findBar{display:flex;flex-direction:column;gap:4px;padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);flex:none}",
        ".wsr-findRow{display:flex;align-items:center;gap:4px;min-width:0}",
        ".wsr-findInput{flex:1;min-width:0;height:24px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;font-size:12px;outline:none}",
        ".wsr-findInput:focus{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-findInput[data-error='true']{border-color:var(--dsw-alias-state-danger,#dc2626)}",
        ".wsr-goToLineLabel{flex:none;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-goToLineRange{flex:none;min-width:34px;text-align:right;font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);white-space:nowrap}",
        ".wsr-findCount{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);min-width:34px;text-align:right;flex:none}",
        ".wsr-findErr{font-size:11px;line-height:14px;color:var(--dsw-alias-state-danger,#dc2626);flex:none;white-space:nowrap}",
        ".wsr-codeRow{display:grid;grid-template-columns:calc(var(--wsr-line-digits,2) * 1ch + 18.5px) minmax(0,1fr);align-items:start;min-height:18px}",
        ".wsr-codeNo{display:block;box-sizing:border-box;width:calc(var(--wsr-line-digits,2) * 1ch + 18.5px);padding:0 8px 0 10px;text-align:right;color:var(--dsw-alias-label-disabled,var(--dsw-alias-label-secondary));user-select:none;white-space:pre;line-height:18px;border-right:.5px solid var(--dsw-alias-border-l1)}",
        ".wsr-codeText{display:block;min-width:0;padding:0 12px;white-space:pre;line-height:18px}",
        // Large previews: one content-visibility chunk per CODE_CHUNK_LINES
        // lines. Every physical line is its own grid row (its number and
        // wrapped text share the row height), so soft-wrapped lines keep
        // their physical line numbers aligned; off-screen chunks skip
        // layout/paint until they scroll near the view.
        ".wsr-code[data-chunked='true']{display:block}",
        ".wsr-codeChunk{display:block;content-visibility:auto;contain-intrinsic-size:auto var(--wsr-chunk-h,1800px)}",
        ".wsr-placeholder{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:20px 16px;text-align:center;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}",
        // Terminal page (B5): the vendored xterm.css sizes from `.xterm`'s own
        // height, so the screen wrapper must be the flex child that fills.
        ".wsr-term{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-termBar{flex:none;display:flex;align-items:center;gap:6px;padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);min-width:0}",
        ".wsr-termTitle{font-size:11px;line-height:14px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}",
        ".wsr-termStatus{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0}",
        ".wsr-termScreen{flex:1;min-height:0;min-width:0;overflow:hidden;padding:6px;background:var(--dsw-alias-bg-base)}",
        ".wsr-termScreen .xterm{height:100%}",
        ".wsr-termScreen .xterm-viewport{background:var(--dsw-alias-bg-base)}",
        ".wsr-termNotice{flex:none;padding:6px 10px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);border-top:.5px solid var(--dsw-alias-border-l2);overflow-wrap:anywhere}",
        ".wsr-termEmpty{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;gap:8px;padding:20px 16px;overflow:auto;text-align:center}",
        ".wsr-termEmptyTitle{font-size:13px;line-height:18px;color:var(--dsw-alias-label-primary)}",
        ".wsr-termEmptyText{max-width:34ch;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}",
        ".wsr-termActions{display:flex;align-items:center;gap:6px}",
        ".wsr-termList{width:100%;margin-top:8px;display:flex;flex-direction:column;gap:4px;text-align:left}",
        ".wsr-termListTitle{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-termRow{display:flex;align-items:center;gap:8px;padding:5px 6px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm)}",
        ".wsr-termRowMain{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}",
        ".wsr-termRowTitle{font-size:12px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-termRowMeta{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-previewActions{display:flex;align-items:center;gap:6px;flex:none}",
        ".wsr-editor{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-editorBody{flex:1;min-height:0;display:flex;overflow:hidden;position:relative}",
        // `overflow:hidden` is REQUIRED for `gutter.scrollTop = area.scrollTop`
        // to move the line numbers: a visible-overflow flex item is not a
        // scroll container, so scrollTop stays 0 and the gutter is stuck at 1-32
        // however far the textarea scrolls. Numbers are positioned at the
        // measured top of each physical line (virtualized to the visible
        // range), so soft wrap keeps them on the source line that owns them.
        ".wsr-editorGutter{flex:none;overflow:hidden;position:relative;box-sizing:border-box;width:calc(var(--wsr-line-digits,0) * 1ch + 18.5px);color:var(--dsw-alias-label-disabled,var(--dsw-alias-label-secondary));font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px;user-select:none;white-space:pre;border-right:.5px solid var(--dsw-alias-border-l1)}",
        ".wsr-editorGutterPad{width:1px;height:0}",
        ".wsr-editorGutterLayer{position:absolute;top:0;left:0;right:0;height:0}",
        ".wsr-editorLineNo{position:absolute;left:0;right:0;box-sizing:border-box;padding:0 8px 0 10px;text-align:right;white-space:pre;line-height:18px;height:18px}",
        ".wsr-editorArea{flex:1;min-width:0;height:100%;box-sizing:border-box;border:0;resize:none;padding:8px 12px;background:transparent;color:inherit;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px;outline:none;white-space:pre;overflow:auto}",
        // Off-screen probe used to measure a physical line's wrap rows under
        // the same font / width / wrap as the textarea. Only edited lines are
        // measured (the whole document is never laid out per keystroke).
        ".wsr-editorMirror{position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal;tab-size:8;padding:0;margin:0;border:0;box-sizing:content-box;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px}",
        ".wsr-editorMirrorLine{display:block;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal}",
        ".wsr-conflict{display:flex;align-items:center;gap:6px;padding:6px 8px;margin:6px 8px 0;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-conflictText{flex:1;min-width:0;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-pager{display:flex;align-items:center;gap:6px;flex:none}",
        ".wsr-autosaveBar{gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:14px;white-space:nowrap}",
        ".wsr-autosaveDot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success,#16a34a);flex:none}",
        ".wsr-autosaveBar[data-state='saving'] .wsr-autosaveDot{background:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-autosaveBar[data-state='pending'] .wsr-autosaveDot{background:var(--dsw-alias-state-warning,#d97706)}",
        ".wsr-autosaveBar[data-state='paused'] .wsr-autosaveDot,.wsr-autosaveBar[data-state='error'] .wsr-autosaveDot{background:var(--dsw-alias-state-danger,#dc2626)}",
        ".wsr-autosaveText{overflow:hidden;text-overflow:ellipsis}",
        ".wsr-markdown{flex:1;min-height:0;display:flex;overflow:hidden}",
        ".wsr-toc{flex:none;width:180px;max-width:40%;overflow-y:auto;padding:8px 10px;border-right:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-tocTitle{font-size:11px;line-height:14px;color:var(--dsw-alias-label-secondary);margin-bottom:4px}",
        ".wsr-tocRow{display:block;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:3px;padding:1px 6px}",
        ".wsr-tocRow:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-markdownBody{flex:1;min-width:0;overflow:auto;padding:10px 14px;font-size:13px;line-height:20px}",
        // Markdown viewer shell: a fixed find bar above a scrolling body, so
        // the search controls never scroll away with the document. This shell
        // owns the scrolling (markdownBody scrolls), which is why the outer
        // preview body must not scroll for a markdown viewer — see
        // `.wsr-previewBody[data-md='true']`.
        ".wsr-mdShell{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-previewBody[data-md='true']{overflow:hidden}",
        ".wsr-mdHit{background:color-mix(in srgb,var(--dsw-alias-state-warning,#d97706) 35%,transparent);color:inherit;border-radius:2px;padding:0 1px}",
        ".wsr-mdHitActive{background:var(--dsw-alias-state-business-primary,#2563eb);color:#fff}",
        ".wsr-markdownBody::highlight(wsr-md-find){background:color-mix(in srgb,var(--dsw-alias-state-warning,#d97706) 35%,transparent);color:inherit}",
        ".wsr-markdownBody::highlight(wsr-md-find-active){background:var(--dsw-alias-state-business-primary,#2563eb);color:#fff}",
        ".wsr-markdownBody h1,.wsr-markdownBody h2,.wsr-markdownBody h3,.wsr-markdownBody h4,.wsr-markdownBody h5,.wsr-markdownBody h6{line-height:1.35;margin:16px 0 8px;font-weight:600}",
        ".wsr-markdownBody h1{font-size:20px}.wsr-markdownBody h2{font-size:17px}.wsr-markdownBody h3{font-size:15px}.wsr-markdownBody h4,.wsr-markdownBody h5,.wsr-markdownBody h6{font-size:13px}",
        ".wsr-markdownBody p{margin:8px 0}",
        ".wsr-markdownBody a{color:var(--dsw-alias-state-business-primary,#2563eb);text-decoration:none}",
        ".wsr-markdownBody a:hover{text-decoration:underline}",
        ".wsr-markdownBody code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;background:var(--dsw-alias-interactive-bg-active);padding:1px 4px;border-radius:3px}",
        ".wsr-markdownBody pre.wsr-codeBlock{background:var(--dsw-alias-bg-subtle,var(--dsw-alias-interactive-bg-active));border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);padding:8px 10px;overflow:auto;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px;margin:8px 0}",
        ".wsr-markdownBody pre.wsr-codeBlock code{background:transparent;padding:0}",
        ".wsr-markdownBody blockquote{margin:8px 0;padding:2px 10px;border-left:3px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}",
        ".wsr-markdownBody table{border-collapse:collapse;margin:8px 0;font-size:12px}",
        ".wsr-markdownBody th,.wsr-markdownBody td{border:.5px solid var(--dsw-alias-border-l2);padding:4px 8px;text-align:left}",
        ".wsr-markdownBody th{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-markdownBody img{max-width:100%}",
        ".wsr-markdownBody hr{border:0;border-top:.5px solid var(--dsw-alias-border-l2);margin:12px 0}",
        ".wsr-mermaid{margin:10px 0;text-align:center;overflow:auto}",
        ".wsr-mermaidCode{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px}",
        ".wsr-jsonl{flex:1;min-height:0;overflow:auto;padding:6px 0}",
        ".wsr-jsonlRow{display:flex;gap:8px;align-items:baseline;padding:4px 10px;font-size:12px;line-height:18px;border-bottom:.5px solid var(--dsw-alias-border-l1)}",
        ".wsr-jsonlRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-jsonlIndex{flex:none;width:34px;text-align:right;color:var(--dsw-alias-label-disabled,var(--dsw-alias-label-secondary));font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px}",
        ".wsr-jsonlSummary{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace)}",
        ".wsr-jsonlRowError{color:var(--dsw-alias-label-danger,#dc2626)}",
        // Windowed JSONL lists pin the row box so spacer math is exact.
        ".wsr-jsonl[data-virtual='true'] .wsr-jsonlRow{height:26.5px;box-sizing:border-box;overflow:hidden}",
        ".wsr-jsonlSpacer{pointer-events:none}",
        ".wsr-htmlFrame{flex:1;min-height:0;width:100%;border:0;background:#fff}",
        ".wsr-inlineInput{flex:1;min-width:0;height:26px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;font-size:12px;outline:none}",
        ".wsr-inlineInput:focus{border-color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-inlineBtn{appearance:none;-webkit-appearance:none;height:26px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-state-business-primary,#2563eb);color:#fff;font:inherit;font-size:12px;cursor:pointer}",
        ".wsr-inlineBtn:disabled{opacity:.5;cursor:default}",
        ".wsr-inlineBtn.wsr-danger{background:var(--dsw-alias-state-danger,#dc2626)}",
        ".wsr-inlineBtnGhost{appearance:none;-webkit-appearance:none;height:26px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}",
        ".wsr-inlineBtnGhost:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-notice{padding:6px 10px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l2)}",
        ".wsr-noticeError{color:var(--dsw-alias-label-danger,#dc2626)}",
        ".wsr-replaceReport{flex:none;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent);padding:6px 10px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-replaceReportHead{display:flex;align-items:flex-start;gap:6px}",
        ".wsr-replaceReportTitle{flex:1;min-width:0}",
        ".wsr-replaceReportList{max-height:120px;overflow:auto;margin-top:4px;display:flex;flex-direction:column;gap:2px}",
        ".wsr-replaceReportRow{display:flex;align-items:baseline;gap:8px;min-width:0}",
        ".wsr-replaceReportPath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:10px;color:var(--dsw-alias-label-primary)}",
        ".wsr-replaceReportReason{flex:none;font-size:10px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-menu{position:fixed;z-index:50;min-width:170px;box-sizing:border-box;padding:4px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);box-shadow:0 8px 24px rgba(0,0,0,.22)}",
        ".wsr-menu::before{content:'';position:absolute;inset:0;z-index:-1;border-radius:inherit;pointer-events:none;background:var(--dsw-specific-menu,rgba(48,49,54,.82));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(24px) saturate(150%));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(24px) saturate(150%))}",
        ".wsr-menuRow{display:block;width:100%;border:0;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:16px;text-align:left;padding:6px 8px;border-radius:var(--dsw-radius-sm);cursor:pointer;box-sizing:border-box}",
        ".wsr-menuRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-menuRow:disabled{opacity:.5;cursor:default}",
        ".wsr-menuRow.wsr-menuChecked{color:var(--dsw-alias-state-business-primary,#2563eb);font-weight:500}",
        ".wsr-menuCheck{float:right;margin-left:8px;color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-menuHeader{padding:4px 8px 2px;font-size:10px;line-height:14px;color:var(--dsw-alias-label-secondary);user-select:none}",
        ".wsr-menuParent{display:flex;align-items:center;justify-content:space-between;gap:8px}",
        ".wsr-menuParent[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-menuArrow{flex:none;font-size:10px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-menuDanger{color:var(--dsw-alias-label-danger,#dc2626)}",
        ".wsr-menuSep{height:.5px;background:var(--dsw-alias-border-l2);margin:4px 0}",
        ".wsr-git{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-gitTabs{display:flex;align-items:center;gap:4px;padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l2);flex:none}",
        ".wsr-gitTab{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:16px;padding:5px 8px;border-radius:var(--dsw-radius-sm);cursor:pointer}",
        ".wsr-gitTab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-gitTab[data-active='true']{color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 10%,transparent)}",
        ".wsr-gitPane{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-gitPaneTitle{padding:6px 10px;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l1);flex:none}",
        ".wsr-logList{flex:1;min-height:0;overflow-y:auto}",
        ".wsr-logRow{display:flex;align-items:baseline;gap:8px;padding:4px 10px;font-size:12px;line-height:18px;cursor:pointer;border-bottom:.5px solid var(--dsw-alias-border-l1)}",
        ".wsr-logRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-logHash{flex:none;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11px;color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-logSubject{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".wsr-logMeta{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-logDetail{flex:none;max-height:45%;overflow:auto;border-top:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-subtle,transparent)}",
        ".wsr-loadFooter{display:flex;flex-direction:column;align-items:center;gap:4px;padding:6px 8px;flex:none}",
        ".wsr-loadMore{appearance:none;-webkit-appearance:none;width:100%;padding:6px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;line-height:14px;cursor:pointer}",
        ".wsr-loadMore:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}",
        ".wsr-loadMore:disabled{opacity:.5;cursor:default}",
        ".wsr-loadEnd{font-size:11px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-changes{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-branchBar{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px;flex:none}",
        ".wsr-branchName{font-weight:600}",
        ".wsr-branchMeta{color:var(--dsw-alias-label-secondary);font-size:11px}",
        ".wsr-changesBody{flex:1;min-height:0;display:flex;overflow:hidden}",
        ".wsr-changePane{flex:none;width:50%;max-width:60%;overflow-y:auto;border-right:.5px solid var(--dsw-alias-border-l2)}",
        ".wsr-changeGroup{padding:6px 10px 2px;font-size:11px;color:var(--dsw-alias-label-secondary)}",
        ".wsr-changeRow{display:flex;align-items:center;gap:6px;padding:3px 10px;font-size:12px;line-height:18px;cursor:pointer;white-space:nowrap}",
        ".wsr-changeRow:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-changeRow[data-active='true']{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 12%,transparent)}",
        ".wsr-changePath{overflow:hidden;text-overflow:ellipsis;min-width:0}",
        ".wsr-changeActions{display:none;align-items:center;gap:2px;flex:none;margin-left:auto}",
        ".wsr-changeRow:hover .wsr-changeActions,.wsr-changeRow:focus-within .wsr-changeActions{display:flex}",
        ".wsr-branchActions{display:flex;align-items:center;gap:4px;margin-left:auto}",
        ".wsr-commitBar{display:flex;align-items:center;gap:6px;padding:6px 10px;border-top:.5px solid var(--dsw-alias-border-l2);flex:none}",
        ".wsr-diffPane{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-diff{flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden}",
        ".wsr-diffTitle{padding:6px 10px;font-size:12px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none}",
        ".wsr-diffText{flex:1;min-height:0;overflow:auto;margin:0;padding:8px 10px;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px;line-height:18px;white-space:pre}",
        ".wsr-gitBadge{flex:none;min-width:18px;text-align:center;padding:0 3px;border-radius:3px;font-size:10px;line-height:14px;font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-secondary);cursor:pointer}",
        ".wsr-vcsBadge{flex:none;padding:0 5px;border-radius:3px;font-size:10px;line-height:14px;letter-spacing:.04em;background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-secondary)}",
        ".wsr-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-bg-base,#000) 45%,transparent);padding:12px}",
        ".wsr-overlayCard{width:100%;max-width:320px;padding:12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-elevated,var(--dsw-alias-bg-base));box-shadow:0 10px 30px rgba(0,0,0,.25)}",
        ".wsr-overlayTitle{font-size:13px;font-weight:600;line-height:18px}",
        ".wsr-overlayDir{font-size:11px;line-height:15px;color:var(--dsw-alias-label-secondary);margin:2px 0 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".wsr-overlayBar{height:4px;border-radius:2px;background:var(--dsw-alias-interactive-bg-active);overflow:hidden}",
        ".wsr-overlayFill{height:100%;background:var(--dsw-alias-state-business-primary,#2563eb);transition:width .12s ease}",
        ".wsr-overlayMeta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);margin:6px 0}",
        ".wsr-overlayError{font-size:11px;line-height:16px;color:var(--dsw-alias-label-danger,#dc2626);margin:2px 0}",
        ".wsr-overlayCard.wsr-overlayDanger{border-color:color-mix(in srgb,var(--dsw-alias-state-danger,#dc2626) 55%,var(--dsw-alias-border-l2) 45%)}",
        ".wsr-overlayTitleRow{display:flex;align-items:center;gap:6px}",
        ".wsr-overlayTitleIcon{display:flex;flex:none;color:var(--dsw-alias-state-danger,#dc2626)}",
        ".wsr-overlayText{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin:4px 0 10px}",
        ".wsr-srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}",
        // Open/close presentation: the occupant mounts fresh on every gate flip,
        // so the fork's width transition (which needs a previous computed value)
        // cannot play and the panel would pop in at full width while only the
        // grid track eases. Slide the panel instead, with the SAME duration and
        // easing tokens as the track: the panel is anchored to the frame's right
        // edge, so a translateX from 100% keeps its left edge exactly on the
        // track's left edge for the whole animation (open and close alike).
        // `transition:none` suppresses the fork's width rule so the two never
        // double-move; the classes are added only on animated gate flips (the
        // render-phase check needs a real fork frame, so headless harnesses and
        // non-animated paths never see them).
        "@keyframes wsrPanelIn{from{transform:translateX(100%)}to{transform:translateX(0)}}",
        "@keyframes wsrPanelOut{from{transform:translateX(0)}to{transform:translateX(100%)}}",
        ".wsr-panel.wsr-panelEnter{animation:wsrPanelIn var(--ds-transition-duration-slow,280ms) var(--ds-ease-in-out,cubic-bezier(.4,0,.2,1)) both;transition:none!important;will-change:transform}",
        ".wsr-panel.wsr-panelExit{animation:wsrPanelOut var(--ds-transition-duration-slow,280ms) var(--ds-ease-in-out,cubic-bezier(.4,0,.2,1)) both;transition:none!important;will-change:transform;pointer-events:none}",
        "@media (prefers-reduced-motion:reduce){.wsr-panel.wsr-panelEnter,.wsr-panel.wsr-panelExit{animation:none;transition:none}}",
      ].join("\n");
      return regionStyleCache;
    }

    /* ------------------------------------------------------------------ *
     * Icons                                                                 *
     * ------------------------------------------------------------------ */

    /** Original four-bar glyph (mirrors the bundle icon); no icon-name dependency. */
    function WsrGlyph(props) {
      const size = props && props.size ? props.size : 14;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("rect", { x: "1", y: "2", width: "14", height: "12", rx: "2", stroke: "currentColor", "stroke-width": "1.3" }),
        h("rect", { x: "3.4", y: "4.6", width: "1.6", height: "6.8", rx: "0.6", fill: "currentColor" }),
        h("rect", { x: "6", y: "4.6", width: "4.2", height: "6.8", rx: "0.6", fill: "currentColor" }),
        h("rect", { x: "11", y: "4.6", width: "1.5", height: "6.8", rx: "0.6", fill: "currentColor" }),
      );
    }

    /** Chevron pointing right (collapse an edge column); `direction` rotates it. */
    function WsrChevron(props) {
      const size = props && props.size ? props.size : 14;
      const direction = props && props.direction ? props.direction : "right";
      const rotate = { right: 0, down: 90, left: 180, up: 270 }[direction] || 0;
      return h(
        "svg",
        {
          viewBox: "0 0 16 16",
          width: size,
          height: size,
          "aria-hidden": true,
          fill: "none",
          focusable: "false",
          style: rotate === 0 ? undefined : { transform: `rotate(${rotate}deg)` },
        },
        h("path", { d: "M6 3.5 10.5 8 6 12.5", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }

    /** Chevron pointing down (a disclosure triangle). */
    function WsrCaret(props) {
      const size = props && props.size ? props.size : 10;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M4 6 8 10 12 6", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }

    /** Right-pointing triangle used as the tree expander. */
    function WsrTriangle(props) {
      const size = props && props.size ? props.size : 10;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M5 3.5 11 8 5 12.5", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }

    function WsrFolderIcon(props) {
      const size = props && props.size ? props.size : 12;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.4 1.6h4.6A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z", stroke: "currentColor", "stroke-width": "1.2", "stroke-linejoin": "round" }),
      );
    }

    function WsrFileIcon(props) {
      const size = props && props.size ? props.size : 12;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M4 2.5h5.5L12 5v8.5H4V2.5Z", stroke: "currentColor", "stroke-width": "1.2", "stroke-linejoin": "round" }),
        h("path", { d: "M9.5 2.5V5H12", stroke: "currentColor", "stroke-width": "1.2", "stroke-linejoin": "round" }),
      );
    }

    function WsrCloseIcon(props) {
      const size = props && props.size ? props.size : 10;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M4 4 12 12M12 4 4 12", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round" }),
      );
    }

    function WsrWarnIcon(props) {
      const size = props && props.size ? props.size : 14;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M8 2.6 14 13H2L8 2.6Z", stroke: "currentColor", "stroke-width": "1.3", "stroke-linejoin": "round" }),
        h("path", { d: "M8 6.6v3.1M8 11.6v.5", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round" }),
      );
    }

    function WsrRefreshIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }

    function WsrMoreIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("circle", { cx: "3.5", cy: "8", r: "1.25", fill: "currentColor" }),
        h("circle", { cx: "8", cy: "8", r: "1.25", fill: "currentColor" }),
        h("circle", { cx: "12.5", cy: "8", r: "1.25", fill: "currentColor" }),
      );
    }

    function WsrSearchIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("circle", { cx: "7", cy: "7", r: "4.2", stroke: "currentColor", "stroke-width": "1.4" }),
        h("path", { d: "m10.2 10.2 3 3", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round" }),
      );
    }

    function WsrPlusIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M8 3.5v9M3.5 8h9", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" }),
      );
    }

    function WsrEditIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M11.3 2.7a1.4 1.4 0 0 1 2 2L5.6 12.4 3 13l.6-2.6 7.7-7.7Z", stroke: "currentColor", "stroke-width": "1.2", "stroke-linejoin": "round" }),
      );
    }

    function WsrTrashIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M3.5 4.5h9M6.5 4V3.2A.7.7 0 0 1 7.2 2.5h1.6a.7.7 0 0 1 .7.7V4M5 4.5l.4 8a.6.6 0 0 0 .6.6h4a.6.6 0 0 0 .6-.6l.4-8", stroke: "currentColor", "stroke-width": "1.2", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }


    function WsrSideIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("rect", { x: "1.5", y: "2.5", width: "13", height: "11", rx: "1.5", stroke: "currentColor", "stroke-width": "1.2" }),
        h("path", { d: "M8 2.5v11", stroke: "currentColor", "stroke-width": "1.2" }),
      );
    }

    function WsrSortIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M5 3.5 2.8 5.7M2.8 5.7 5 7.9M2.8 5.7h10.4M11 12.5l2.2-2.2m2.2 2.2-2.2 2.2m2.2-2.2H3.4", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    }
    /** Content-search glyph: a magnifier over text lines. */
    function WsrContentIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M2 4h7M2 7h5M2 10h7", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round" }),
        h("circle", { cx: "10.5", cy: "9.5", r: "2.6", stroke: "currentColor", "stroke-width": "1.3" }),
        h("path", { d: "M12.4 11.4 14.4 13.4", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round" }),
      );
    }

    /** Filter glyph (the funnel beside the search box). */
    function WsrFilterIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M2.5 3.5h11l-4.2 5v4l-2.6 1.2v-5.2z", stroke: "currentColor", "stroke-width": "1.3", "stroke-linejoin": "round" }),
      );
    }

    /** Saved-setup glyph (a bookmark). */
    function WsrBookmarkIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M4 2.5h8v11l-4-2.8-4 2.8z", stroke: "currentColor", "stroke-width": "1.3", "stroke-linejoin": "round" }),
      );
    }

    /** Settings glyph: a six-tooth cog (the old sun-like radial ticks read wrong). */
    function WsrGearIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("circle", { cx: "8", cy: "8", r: "2.2", stroke: "currentColor", "stroke-width": "1.3" }),
        h("path", {
          d: "M6.6 3.2L6.8 1.3L9.2 1.3L9.4 3.2A5 5 0 0 1 11.5 4.4L13.2 3.6L14.4 5.7L12.9 6.8A5 5 0 0 1 12.9 9.2L14.4 10.3L13.2 12.4L11.5 11.6A5 5 0 0 1 9.4 12.8L9.2 14.7L6.8 14.7L6.6 12.8A5 5 0 0 1 4.5 11.6L2.8 12.4L1.6 10.3L3.1 9.2A5 5 0 0 1 3.1 6.8L1.6 5.7L2.8 3.6L4.5 4.4A5 5 0 0 1 6.6 3.2Z",
          stroke: "currentColor",
          "stroke-width": "1.3",
          "stroke-linejoin": "round",
        }),
      );
    }


    /** Compact-folders glyph: indented list lines, unlike the folder icon. */
    function WsrCompactIcon(props) {
      const size = props && props.size ? props.size : 13;
      return h(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
        h("path", { d: "M2 4h12M5 8h9M8 12h6", stroke: "currentColor", "stroke-width": "1.4", "stroke-linecap": "round" }),
      );
    }

    function WsrTypeIcon(props) {
      const type = props && props.type;
      const size = 13;
      if (type === "changes") {
        return h(
          "svg",
          { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
          h("path", { d: "M3 4h10M3 8h7M3 12h4", stroke: "currentColor", "stroke-width": "1.5", "stroke-linecap": "round" }),
        );
      }
      if (type === "git") {
        return h(
          "svg",
          { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
          h("circle", { cx: "8", cy: "4", r: "2", stroke: "currentColor", "stroke-width": "1.3" }),
          h("circle", { cx: "8", cy: "12", r: "2", stroke: "currentColor", "stroke-width": "1.3" }),
          h("path", { d: "M8 6v4M8 10c0-2 3-2 3-4", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round" }),
        );
      }
      if (type === "tasks") {
        return h(
          "svg",
          { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
          h("rect", { x: "2.5", y: "3", width: "11", height: "10", rx: "1.5", stroke: "currentColor", "stroke-width": "1.2" }),
          h("path", { d: "m5.5 8 1.6 1.6L10.8 6", stroke: "currentColor", "stroke-width": "1.3", "stroke-linecap": "round", "stroke-linejoin": "round" }),
        );
      }
      if (type === "terminal") {
        return h(
          "svg",
          { viewBox: "0 0 16 16", width: size, height: size, "aria-hidden": true, fill: "none", focusable: "false" },
          h("rect", { x: "2", y: "3", width: "12", height: "10", rx: "1.5", stroke: "currentColor", "stroke-width": "1.2" }),
          h("path", { d: "m4.5 6.5 2 2-2 2M8.5 10h3", stroke: "currentColor", "stroke-width": "1.2", "stroke-linecap": "round", "stroke-linejoin": "round" }),
        );
      }
      return h(WsrFolderIcon, { size: size });
    }

    /** A ghost icon button: primitive Button when available, plain button otherwise. */
    function makeGhostButton(ariaLabel, onClick, icon) {
      const Button = primitives && primitives.Button;
      if (Button != null) {
        return h(
          Button,
          { size: "sm", variant: "ghost", "aria-label": ariaLabel, onClick: onClick },
          icon,
        );
      }
      return h("button", { type: "button", "aria-label": ariaLabel, onClick: onClick }, icon);
    }

    /* ------------------------------------------------------------------ *
     * File tree helpers                                                    *
     * ------------------------------------------------------------------ */

    /** Row order (DESIGN-files-interaction §6.1): a name/type key plus a
     *  folders-first switch. Defaults reproduce the host's own order. */
    function sortEntries(entries, sort) {
      const key = sort && sort.key === "type" ? "type" : "name";
      const dirsFirst = !(sort && sort.dirsFirst === false);
      const typeOf = (entry) => {
        if (entry.type === "directory") return "";
        const name = String(entry.name);
        const at = name.lastIndexOf(".");
        return at <= 0 ? "" : name.slice(at + 1).toLowerCase();
      };
      return [...entries].sort((left, right) => {
        const ld = left.type === "directory" ? 0 : 1;
        const rd = right.type === "directory" ? 0 : 1;
        if (dirsFirst && ld !== rd) return ld - rd;
        if (key === "type") {
          const lt = typeOf(left);
          const rt = typeOf(right);
          if (lt !== rt) return lt < rt ? -1 : 1;
        }
        const ln = String(left.name).toLowerCase();
        const rn = String(right.name).toLowerCase();
        if (ln !== rn) return ln < rn ? -1 : 1;
        return String(left.name) < String(right.name) ? -1 : 1;
      });
    }

    /**
     * Flatten the visible tree into rows (one row per expanded level). Compact
     * directory chains are folded later, by `compactRows`, so this stays the
     * plain DFS every other consumer (reveal, selection, keyboard) expects.
     */
    function visibleRows(tree, sort) {
      const rows = [];
      const visit = (dir, depth) => {
        const level = tree.levels[dir];
        const entries = sortEntries(level && Array.isArray(level.entries) ? level.entries : [], sort);
        for (const entry of entries) {
          const childPath = joinChild(dir, entry.name);
          const isOpen = tree.expanded.includes(childPath);
          rows.push({
            path: childPath,
            name: entry.name,
            type: entry.type,
            size: entry.size,
            depth,
            open: entry.type === "directory" ? isOpen : false,
            leaf: entry.type !== "directory",
          });
          if (entry.type === "directory" && isOpen) visit(childPath, depth + 1);
        }
        if (level && level.truncated === true) {
          rows.push({
            path: dir,
            name: "",
            type: "notice",
            depth,
            open: false,
            leaf: true,
            truncatedNotice: true,
            count: entries.length,
          });
        }
      };
      visit("", 0);
      return rows;
    }

    /** Indices of the direct children of the row at `startIndex` (DFS order). */
    function directChildIndices(rows, startIndex) {
      const parentDepth = rows[startIndex].depth;
      const out = [];
      let index = startIndex + 1;
      while (index < rows.length && rows[index].depth > parentDepth) {
        if (rows[index].depth === parentDepth + 1) out.push(index);
        index += 1;
      }
      return out;
    }

    /**
     * Fold single-directory chains (`a/b/c`) when compact mode is on.
     *
     * A chain row stands for every segment in `chainPaths`: the head is the
     * row's own path and `open` is the TAIL's state. The tail's children stay
     * UNDER the chain row, re-based one level, so a file inside a compacted
     * directory is never lost (the old pass skipped the whole subtree, which
     * made such a file unreachable from the tree). A listing cut by the host's
     * entry cap is never folded: "exactly one child" is not knowable then.
     */
    function compactRows(rows, levels) {
      const truncated = (path) => {
        const level = levels === undefined ? undefined : levels[path];
        return level !== undefined && level.truncated === true;
      };
      const fold = (list) => {
        const out = [];
        let index = 0;
        while (index < list.length) {
          const row = list[index];
          // A chain can only start at an OPEN directory (a closed one has no
          // rendered children to fold) and may END at a closed segment: that
          // is the chain-collapsed row the user opens again in one click.
          const chain = [row];
          if (row.type === "directory" && row.open) {
            let cursor = index;
            for (;;) {
              if (truncated(list[cursor].path)) break;
              const children = directChildIndices(list, cursor);
              if (children.length !== 1) break;
              const child = list[children[0]];
              if (child.type !== "directory") break;
              chain.push(child);
              if (!child.open) break;
              cursor = children[0];
            }
          }
          if (chain.length > 1) {
            const head = chain[0];
            const tail = chain[chain.length - 1];
            const shift = tail.depth - head.depth;
            out.push({
              ...head,
              name: chain.map((segment) => segment.name).join("/"),
              chain: true,
              leaf: false,
              open: tail.open,
              chainPaths: chain.map((segment) => segment.path),
            });
            // Keep the tail's children, re-based so they sit directly under the
            // chain row; fold nested chains inside them the same way.
            const descendants = [];
            let next = index + 1;
            while (next < list.length && list[next].depth > head.depth) {
              if (list[next].depth > tail.depth) {
                descendants.push({ ...list[next], depth: list[next].depth - shift });
              }
              next += 1;
            }
            out.push(...fold(descendants));
            index = next;
            continue;
          }
          out.push(row);
          index += 1;
        }
        return out;
      };
      return fold(rows);
    }

    /**
     * The rows the tree renders: the active search's results while a query is
     * set, otherwise the tree itself.
     *
     * A NAME search and a CONTENT search render differently, and both stream:
     * name matches page in as a flat list of paths, content hits group into
     * one collapsible node per file with its line hits underneath.
     */
    function displayRows(tree, sort, search) {
      const query = search !== undefined && search !== null && typeof search.query === "string" ? search.query.trim() : "";
      if (query === "") {
        const rows = visibleRows(tree, sort);
        return tree.compact ? compactRows(rows, tree.levels) : rows;
      }
      // No result set yet means the search is still in flight: render nothing
      // so the empty state can say "searching" instead of flashing the tree.
      if (!Array.isArray(search.matches)) return [];
      if (search.mode === "content") return contentRows(search);
      return search.matches.map((match) => ({
        path: match.path,
        name: baseName(match.path),
        type: match.type,
        depth: match.path.split("/").length - 1,
        open: false,
        leaf: match.type !== "directory",
        search: true,
      }));
    }

    /**
     * Flatten content hits into rows: one parent row per file (open by
     * default, showing the hit count) and one child row per hit, which opens
     * the file AT that line. `collapsedFiles` carries the files the user has
     * collapsed, so collapsing survives the next streamed batch.
     */
    function contentRows(search) {
      const collapsed = search.collapsedFiles instanceof Set ? search.collapsedFiles : new Set();
      const expanded = search.expandedFiles instanceof Set ? search.expandedFiles : new Set();
      const groups = Array.isArray(search.groups) ? search.groups : [];
      const rows = [];
      for (const group of groups) {
        if (group.path === "") continue;
        const hunks = Array.isArray(group.hunks) ? group.hunks : [];
        rows.push({
          path: group.path,
          name: baseName(group.path),
          type: "file",
          depth: 0,
          open: !collapsed.has(group.path),
          leaf: true,
          search: true,
          contentParent: true,
          hits: group.hits,
        });
        if (collapsed.has(group.path)) continue;
        const isExpanded = expanded.has(group.path);
        const shown = isExpanded ? hunks : hunks.slice(0, CONTENT_HUNKS_PER_FILE);
        for (const hunk of shown) {
          rows.push({
            path: group.path,
            name: (hunk.text || "").trim() || "L" + String(hunk.line),
            // The raw line and rg's submatch byte offsets are kept so the row
            // can mark the exact matched text instead of showing it plain.
            text: typeof hunk.text === "string" ? hunk.text.replace(/[\r\n]+$/, "") : "",
            ranges: Array.isArray(hunk.ranges) ? hunk.ranges : [],
            type: "hunk",
            depth: 1,
            line: hunk.line,
            open: false,
            leaf: true,
            search: true,
            contentHunk: true,
          });
        }
        if (hunks.length > CONTENT_HUNKS_PER_FILE) {
          rows.push({
            path: group.path,
            name: "",
            type: "hunk",
            depth: 1,
            line: 0,
            open: false,
            leaf: true,
            search: true,
            contentMore: true,
            expanded: isExpanded,
            remaining: hunks.length - CONTENT_HUNKS_PER_FILE,
          });
        }
      }
      return rows;
    }

    /**
     * ripgrep reports submatch offsets in UTF-8 BYTES; JavaScript strings are
     * UTF-16 code units. Mapping every offset through one code-point walk keeps
     * non-ASCII lines highlighted exactly (a byte offset used as a string index
     * slices Chinese text mid-character otherwise).
     */
    function utf8ByteMap(text) {
      const map = new Map();
      const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
      let bytes = 0;
      let index = 0;
      map.set(0, 0);
      for (const char of text) {
        bytes += encoder === null ? char.length : encoder.encode(char).length;
        index += char.length;
        map.set(bytes, index);
      }
      return map;
    }

    /** React children for `text` with each [start, end) range wrapped in mark. */
    function highlightSegments(text, ranges, rangesAreBytes) {
      const value = typeof text === "string" ? text : "";
      if (value === "" || !Array.isArray(ranges) || ranges.length === 0) return [value];
      const byteMap = rangesAreBytes === false ? null : utf8ByteMap(value);
      const parts = [];
      let cursor = 0;
      let mark = 0;
      for (const range of ranges) {
        if (!Array.isArray(range) || range.length < 2) continue;
        const start = byteMap === null ? range[0] : byteMap.get(range[0]) ?? range[0];
        const end = byteMap === null ? range[1] : byteMap.get(range[1]) ?? range[1];
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        const from = Math.max(cursor, Math.max(0, Math.min(value.length, start)));
        const to = Math.max(from, Math.max(0, Math.min(value.length, end)));
        if (to <= from) continue;
        if (from > cursor) parts.push(value.slice(cursor, from));
        parts.push(
          h(
            "mark",
            { key: `hit-${String(mark)}`, className: "wsr-hitMark" },
            value.slice(from, to),
          ),
        );
        mark += 1;
        cursor = to;
      }
      if (cursor < value.length) parts.push(value.slice(cursor));
      return parts.length === 0 ? [value] : parts;
    }

    /**
     * Ranges for a NAME hit inside one file name. Honors the search's
     * case / regex toggles (stamped onto the search state when the run
     * started), so the highlight agrees with the host matcher.
     */
    function literalRanges(text, query, options) {
      const opts = options !== null && typeof options === "object" ? options : {};
      return findTextMatches(text, query, opts).map((match) => [match.at, match.at + match.len]);
    }

    /* ------------------------------------------------------------------ *
     * Workspace search: the run engine                                    *
     * ------------------------------------------------------------------ */

    /**
     * Commit a search-state patch without touching the rest of the workbench.
     *
     * Search commits arrive many times per run (every streamed content batch),
     * so they deliberately bypass `commitTabs` normalization: `normalizeTabs`
     * rejects an unknown `groups` array and would drop the streamed results on
     * every frame. Persistence still receives the normalized object, which
     * keeps `query`/`mode`/`matches` across a reload and drops the transient
     * grouping.
     */
    /**
     * The search object that goes to localStorage. A name search has no total
     * cap, so a finished result set above SEARCH_PERSIST_MAX (or any in-flight
     * one) is stored without its matches: the query survives and the mount
     * effect re-runs it, instead of burning quota on every streamed batch.
     * Content searches keep their compact group list.
     */
    function persistableSearch(search) {
      if (search.mode !== "name") return search;
      if (search.state === "done" && Array.isArray(search.matches) && search.matches.length <= SEARCH_PERSIST_MAX) {
        return search;
      }
      return { ...search, matches: null };
    }

    function commitSearch(nextSearch) {
      const committed = { ...tabsSource.getSnapshot(), search: nextSearch };
      tabsSource.set(committed);
      const region = regionSource.getSnapshot();
      if (typeof region.workspaceId === "string") {
        persistTabs(region.workspaceId, { ...committed, search: persistableSearch(nextSearch) });
      }
    }

    /** Append one content hit to its file's group, creating the group. */
    function addContentHit(groups, hit) {
      const index = groups.findIndex((group) => group.path === hit.path);
      if (index === -1) {
        const group = { path: hit.path, hits: 1, hunks: [hit] };
        groups.push(group);
        return group;
      }
      const group = groups[index];
      group.hits += 1;
      // Keep every hit on the group; contentRows draws the first page per
      // file and exposes the remainder behind an explicit "show more" row.
      group.hunks.push(hit);
      return group;
    }

    /**
     * Stream a CONTENT search and append hits as they arrive.
     *
     * The response is NDJSON from the host's ripgrep run, so the UI grows while
     * the scan is still running: no result cap, but also no long freeze. Text
     * is decoded through the stream reader directly (not `TextDecoderStream`,
     * which some engines gate behind a flag).
     */
    async function runContentSearch(options) {
      const { term, requestId, controller, workspaceId, patchSearch, isCurrent } = options;
      if (options.files === undefined || options.carrier === undefined) {
        patchSearch({ matches: [], groups: [], state: "error", error: "no-carrier", running: false });
        return;
      }
      const sessionId = options.carrier;
      const params = new URLSearchParams({
        sessionId: String(sessionId),
        q: term,
        caseSensitive: options.prefs.caseSensitive === true ? "1" : "0",
        wholeWord: options.prefs.wholeWord === true ? "1" : "0",
        regex: options.prefs.regex === true ? "1" : "0",
        // The host's content route reads `hidden` (the name route shares the
        // same query-param vocabulary); keep the wire name stable.
        hidden: options.prefs.includeHidden === true ? "1" : "0",
        gitignore: options.prefs.respectGitignore !== false ? "1" : "0",
        include: options.prefs.include || "",
        exclude: options.prefs.exclude || "",
        excludeVcs: options.prefs.excludeVcsDirs !== false ? "1" : "0",
        excludeNodeModules: options.prefs.excludeNodeModules !== false ? "1" : "0",
        excludeBinary: options.prefs.excludeBinary !== false ? "1" : "0",
        followSymlinks: options.prefs.noFollowSymlinks === false ? "1" : "0",
        dotIgnore: options.prefs.respectDotIgnore !== false ? "1" : "0",
      });
      const encoded = params.toString();
      const request =
        encoded.length > 6000
          ? {
              url: "/workspace-region/res/content",
              init: {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(Object.fromEntries(params)),
              },
            }
          : { url: `/workspace-region/res/content?${encoded}`, init: {} };
      patchSearch({
        mode: "content",
        state: "loading",
        running: true,
        groups: [],
        totalHits: 0,
        matches: [],
        truncated: false,
        partial: false,
        error: undefined,
        matchCase: options.prefs.caseSensitive === true,
        useRegex: options.prefs.regex === true,
      });
      let groups = [];
      let totalHits = 0;
      let lastFlush = 0;
      let donePartial = false;
      // Flushing every frame would commit hundreds of times for a big scan, so
      // batches are published on a short cadence instead. The cadence keeps the
      // list visibly growing without starving the renderer.
      const flush = (force) => {
        const now = Date.now();
        if (!force && now - lastFlush < CONTENT_FLUSH_MS) return;
        lastFlush = now;
        patchSearch({ groups: groups.slice(), totalHits, matches: groups.map((g) => ({ path: g.path, type: "file" })) });
      };
      try {
        const response = await fetch(request.url, {
          credentials: "same-origin",
          signal: controller.signal,
          ...request.init,
        });
        if (!response.ok || response.body === null) {
          patchSearch({ matches: [], groups: [], state: "error", error: `request failed (${response.status})`, running: false });
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let pending = "";
        let failure = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            if (line === "") continue;
            let frame;
            try {
              frame = JSON.parse(line);
            } catch {
              continue;
            }
            if (frame.type === "match") {
              addContentHit(groups, {
                path: frame.path,
                line: frame.line,
                text: typeof frame.text === "string" ? frame.text.replace(/[\r\n]+$/, "") : "",
                ranges: Array.isArray(frame.ranges) ? frame.ranges : [],
              });
              totalHits += 1;
              // Group order is by first hit; keep the list stable and readable.
              flush(false);
            } else if (frame.type === "done") {
              // ripgrep exits with code 2 when some files/directories could
              // not be read: the host flags `partial` so the UI can warn that
              // the result set may be incomplete instead of claiming success.
              donePartial = frame.partial === true || frame.truncated === true;
            } else if (frame.type === "error") {
              failure = frame.message || "search failed";
            } else if (frame.type === "stopped") {
              // The host no longer stops a search on time or record count, but
              // an explicitly capped run may still report a reason. Mark the
              // result as partial instead of pretending it completed.
              flush(true);
              patchSearch({
                groups: groups.slice(),
                totalHits,
                matches: groups.map((g) => ({ path: g.path, type: "file" })),
                state: "done",
                truncated: true,
                partial: false,
                running: false,
              });
              return;
            }
          }
          // Stop painting a superseded run immediately.
          if (!isCurrent(requestId)) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
        if (!isCurrent(requestId)) return;
        if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
        if (failure !== null) {
          patchSearch({ matches: [], groups: [], state: "error", error: failure, running: false });
          return;
        }
        patchSearch({
          groups: groups.slice(),
          totalHits,
          matches: groups.map((g) => ({ path: g.path, type: "file" })),
          state: "done",
          truncated: false,
          partial: donePartial,
          running: false,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        patchSearch({ matches: [], groups: [], state: "error", error: errorMessage(error), running: false });
      }
    }

    /**
     * Stream a NAME search. The host walks the workspace and sends matching
     * files and directories as NDJSON batches; the client appends them in
     * arrival order. There is no total cap, and empty directories are part of
     * the result set (the old host search only returned files and their
     * matching ancestors).
     */
    async function runNameSearch(options) {
      const { term, requestId, controller, workspaceId, patchSearch, prefs, isCurrent } = options;
      if (options.carrier === undefined || options.carrier === null) {
        patchSearch({ matches: [], groups: [], state: "error", error: "no-carrier", running: false });
        return;
      }
      const params = new URLSearchParams({
        sessionId: String(options.carrier),
        q: term,
        // The name search honors the same case / regex toggles as the content
        // search (feedback #3): the host matcher compiles them per run.
        case: prefs.caseSensitive === true ? "1" : "0",
        regex: prefs.regex === true ? "1" : "0",
        hidden: prefs.includeHidden === true ? "1" : "0",
        gitignore: prefs.respectGitignore !== false ? "1" : "0",
        // The include / exclude globs apply to name search too: the host
        // feeds them to rg for files and filters directory hits with the
        // same rules.
        include: prefs.include || "",
        exclude: prefs.exclude || "",
        excludeVcs: prefs.excludeVcsDirs !== false ? "1" : "0",
        excludeNodeModules: prefs.excludeNodeModules !== false ? "1" : "0",
        // Binary detection is content-based; name search lists file names,
        // so this flag only exists for the shared config shape.
        excludeBinary: prefs.excludeBinary !== false ? "1" : "0",
        followSymlinks: prefs.noFollowSymlinks === false ? "1" : "0",
        dotIgnore: prefs.respectDotIgnore !== false ? "1" : "0",
      });
      const encoded = params.toString();
      const request =
        encoded.length > 6000
          ? {
              url: "/workspace-region/res/names",
              init: {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(Object.fromEntries(params)),
              },
            }
          : { url: `/workspace-region/res/names?${encoded}`, init: {} };
      // Stamp the effective flags so result-row highlighting (`literalRanges`)
      // matches what the host matched with, without threading prefs deeper.
      patchSearch({
        mode: "name",
        matches: [],
        groups: [],
        state: "loading",
        running: true,
        truncated: false,
        partial: false,
        error: undefined,
        matchCase: prefs.caseSensitive === true,
        useRegex: prefs.regex === true,
      });
      const matches = [];
      const seen = new Set();
      let lastFlush = 0;
      // Batch commits at the same cadence as content search: a workspace-wide
      // name search can produce thousands of hits, and one commit per server
      // batch would persist far more often than the UI needs.
      const flush = (force) => {
        const now = Date.now();
        if (!force && now - lastFlush < CONTENT_FLUSH_MS) return;
        lastFlush = now;
        patchSearch({ matches: matches.slice(), state: "loading", running: true, truncated: false });
      };
      try {
        const response = await fetch(request.url, {
          credentials: "same-origin",
          signal: controller.signal,
          ...request.init,
        });
        if (!response.ok || response.body === null) {
          patchSearch({ matches: [], groups: [], state: "error", error: `request failed (${response.status})`, running: false });
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let pending = "";
        let failure = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            if (line === "") continue;
            let frame;
            try {
              frame = JSON.parse(line);
            } catch {
              continue;
            }
            if (frame.type === "batch" && Array.isArray(frame.matches)) {
              for (const match of frame.matches) {
                const path = typeof match.path === "string" ? match.path : "";
                if (path === "" || seen.has(path)) continue;
                seen.add(path);
                matches.push({ path: path, type: match.type === "directory" ? "directory" : "file" });
              }
              flush(false);
            } else if (frame.type === "done") {
              flush(true);
              patchSearch({
                matches: matches.slice(),
                state: "done",
                truncated: frame.truncated === true,
                partial: frame.partial === true || frame.truncated === true,
                running: false,
                scanned: matches.length,
                error: undefined,
              });
              return;
            } else if (frame.type === "error") {
              failure = typeof frame.message === "string" && frame.message !== "" ? frame.message : "search failed";
            }
          }
          if (!isCurrent(requestId)) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
        if (!isCurrent(requestId)) return;
        if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
        if (failure !== null) {
          patchSearch({ matches: [], groups: [], state: "error", error: failure, running: false });
          return;
        }
        // A host that ends the stream without a `done` frame still produced
        // a complete result set as far as this client can tell.
        flush(true);
        patchSearch({ matches: matches.slice(), state: "done", truncated: false, partial: false, running: false, scanned: matches.length, error: undefined });
      } catch (error) {
        if (controller.signal.aborted) return;
        patchSearch({ matches: [], groups: [], state: "error", error: errorMessage(error), running: false });
      }
    }

    /* ------------------------------------------------------------------ *
     * File page: data access                                               *
     * ------------------------------------------------------------------ */

    /**
     * List one directory into the tree, replacing any stale level. The result
     * is dropped when the bound workspace changes while the request is in
     * flight, so a slow listing can never land in another workspace's tree.
     */
    /**
     * The Remote face never rejects a unary call: it answers `{ok:true,value}`
     * or `{ok:false,error:{code,message,details}}`. Unwrap it once here so the
     * callers can branch on `ok`.
     */
    function unwrapRemote(result) {
      if (result && result.ok === true) {
        return { ok: true, value: result.value };
      }
      const message =
        result && result.error && typeof result.error.message === "string" && result.error.message !== ""
          ? result.error.message
          : "request failed";
      return { ok: false, error: message };
    }

    // One-level lookahead (feedback #2): after a level lands, its immediate
    // subdirectories are listed quietly so the FIRST expand of a folder is
    // instant. Bounded (12 dirs, 3 concurrent, abortable) — this is a warm-up,
    // not a full crawl.
    const TREE_PREFETCH_DIRS = 12;
    const TREE_PREFETCH_CONCURRENCY = 3;
    const treePrefetchInflight = new Set();
    function prefetchChildDirs(ctx, sessionId, entries, signal) {
      const files = workspaceFilesOf(ctx);
      if (files === undefined || sessionId === null || sessionId === undefined) return;
      const dirs = [];
      for (const entry of entries) {
        if (dirs.length >= TREE_PREFETCH_DIRS) break;
        if (entry === null || entry === undefined || entry.type !== "directory") continue;
        const path = typeof entry.path === "string" ? entry.path : "";
        if (path === "" || treePrefetchInflight.has(path)) continue;
        if (treeValue().levels[path] !== undefined) continue;
        dirs.push(path);
      }
      let cursor = 0;
      const workers = Array.from({ length: Math.min(TREE_PREFETCH_CONCURRENCY, dirs.length) }, async () => {
        for (;;) {
          if (signal && signal.aborted) return;
          const at = cursor;
          cursor += 1;
          if (at >= dirs.length) return;
          const path = dirs[at];
          treePrefetchInflight.add(path);
          try {
            await loadDir(ctx, sessionId, path, signal);
          } finally {
            treePrefetchInflight.delete(path);
          }
        }
      });
      void Promise.all(workers).catch(() => {});
    }

    async function loadDir(ctx, sessionId, path, signal) {
      const files = workspaceFilesOf(ctx);
      const workspaceId = regionSource.getSnapshot().workspaceId;
      if (files === undefined || sessionId === null || sessionId === undefined) {
        setLevel(path, { entries: [], error: "no-carrier" });
        return;
      }
      try {
        const result = await files.list(sessionId, wirePath(path), signal);
        if (signal && signal.aborted) return;
        if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
        const unwrapped = unwrapRemote(result);
        if (!unwrapped.ok) {
          setLevel(path, { entries: [], error: unwrapped.error });
          return;
        }
        const listing = unwrapped.value || {};
        const entries = Array.isArray(listing.entries) ? listing.entries : [];
        setLevel(path, {
          entries: entries,
          truncated: listing.truncated === true,
        });
        // Warm the level BELOW this one so the first expand is instant.
        prefetchChildDirs(ctx, sessionId, entries, signal);
      } catch (error) {
        if (signal && signal.aborted) return;
        if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
        setLevel(path, { entries: [], error: errorMessage(error) });
      }
    }

    /** POST a workspace fs method; throws the server's message on failure. */
    async function fsApi(method, payload) {
      const response = await fetch(`/workspace-region/fs/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      let result;
      try {
        result = await response.json();
      } catch (_unavailable) {
        throw new Error("server returned a non-JSON response");
      }
      if (response.status === 403 || result.ok === false) {
        const message = result && result.error && result.error.message ? result.error.message : `request failed (${response.status})`;
        // Keep the wire code so callers can branch (fs-conflict → the editor's
        // conflict banner; outside-workspace → a security message; …).
        const error = new Error(message);
        error.code = result && result.error && result.error.code ? result.error.code : String(response.status);
        throw error;
      }
      return result;
    }

    /** POST a git read method; throws the server's message on failure. */
    async function gitApi(method, payload) {
      const response = await fetch(`/workspace-region/git/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      let result;
      try {
        result = await response.json();
      } catch (_unavailable) {
        throw new Error("server returned a non-JSON response");
      }
      if (response.status === 403 || result.ok === false) {
        const message = result && result.error && result.error.message ? result.error.message : `request failed (${response.status})`;
        throw new Error(message);
      }
      return result;
    }

    /** Git read snapshot for the bound workspace (B4): status entries + branch. */
    const gitSource = createSource({ loading: false, status: null, error: undefined });

    function reloadGit(ctx, sessionId) {
      if (sessionId === null || sessionId === undefined) {
        gitSource.set({ loading: false, status: null, error: undefined });
        return;
      }
      const workspaceId = regionSource.getSnapshot().workspaceId;
      gitSource.set({ ...gitSource.getSnapshot(), loading: true, error: undefined });
      gitApi("status", { sessionId })
        .then((status) => {
          if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
          gitSource.set({ loading: false, status, error: undefined });
        })
        .catch((error) => {
          if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
          gitSource.set({ loading: false, status: null, error: errorMessage(error) });
        });
    }

    function errorMessage(error) {
      if (error && typeof error.message === "string" && error.message !== "") return error.message;
      return String(error);
    }

    /* ------------------------------------------------------------------ *
     * TortoiseSVN / TortoiseGit context menus                            *
     *                                                                     *
     * The native clients are optional and Windows-only; the host probes   *
     * the registry once and exposes what it found. The tree below mirrors *
     * the Tortoise Explorer submenu and only contains commands launchable *
     * from a single path. `filesOnly` items are dropped for directories.  *
     * Keep ids in sync with TORTOISE_TOOLS in index.js.                   *
     * ------------------------------------------------------------------ */

    const TORTOISE_MENU = {
      svn: [
        { id: "update", zh: "更新", en: "Update" },
        { id: "commit", zh: "提交…", en: "Commit…" },
        { id: "sep1", separator: true },
        {
          id: "history",
          zh: "历史",
          en: "History",
          children: [
            { id: "log", zh: "显示日志", en: "Show log" },
            { id: "repobrowser", zh: "版本库浏览器", en: "Repo-browser" },
            { id: "revisiongraph", zh: "版本图", en: "Revision graph" },
            { id: "repostatus", zh: "检查修改", en: "Check for modifications" },
            { id: "blame", zh: "追溯", en: "Blame", filesOnly: true },
          ],
        },
        {
          id: "changes",
          zh: "改动",
          en: "Changes",
          children: [
            { id: "diff", zh: "比较差异", en: "Diff" },
            { id: "prevdiff", zh: "与前一版本比较", en: "Diff with previous version", filesOnly: true },
            { id: "revert", zh: "还原…", en: "Revert…" },
            { id: "cleanup", zh: "清理…", en: "Clean up…" },
            { id: "resolve", zh: "解决冲突", en: "Resolve" },
            { id: "add", zh: "添加…", en: "Add…" },
          ],
        },
        {
          id: "branch",
          zh: "分支 / 合并",
          en: "Branch / Merge",
          children: [
            { id: "copy", zh: "分支/标记…", en: "Branch/tag…" },
            { id: "switch", zh: "切换…", en: "Switch…" },
            { id: "merge", zh: "合并…", en: "Merge…" },
            { id: "mergeall", zh: "合并全部…", en: "Merge all…" },
            { id: "relocate", zh: "重定位…", en: "Relocate…" },
          ],
        },
        {
          id: "patch",
          zh: "补丁",
          en: "Patch",
          children: [{ id: "createpatch", zh: "创建补丁…", en: "Create patch…" }],
        },
        {
          id: "repo",
          zh: "仓库",
          en: "Repository",
          children: [
            { id: "import", zh: "导入…", en: "Import…" },
            { id: "export", zh: "导出…", en: "Export…" },
          ],
        },
        { id: "sep2", separator: true },
        {
          id: "tools",
          zh: "TortoiseSVN",
          en: "TortoiseSVN",
          children: [
            { id: "settings", zh: "设置", en: "Settings" },
            { id: "help", zh: "帮助", en: "Help" },
            { id: "about", zh: "关于", en: "About" },
          ],
        },
      ],
      git: [
        { id: "commit", zh: "提交…", en: "Commit…" },
        { id: "sync", zh: "同步…", en: "Sync…" },
        { id: "pull", zh: "拉取…", en: "Pull…" },
        { id: "push", zh: "推送…", en: "Push…" },
        { id: "fetch", zh: "获取…", en: "Fetch…" },
        { id: "sep1", separator: true },
        {
          id: "history",
          zh: "历史",
          en: "History",
          children: [
            { id: "log", zh: "显示日志", en: "Show log" },
            { id: "reflog", zh: "显示引用日志", en: "Show Reflog" },
            { id: "refbrowse", zh: "浏览引用", en: "Browse References" },
            { id: "revisiongraph", zh: "版本图", en: "Revision graph" },
            { id: "repobrowser", zh: "版本库浏览器", en: "Repo-browser" },
            { id: "blame", zh: "追溯", en: "Blame", filesOnly: true },
          ],
        },
        {
          id: "changes",
          zh: "改动",
          en: "Changes",
          children: [
            { id: "diff", zh: "比较差异", en: "Diff" },
            { id: "prevdiff", zh: "与前一版本比较", en: "Diff with previous version", filesOnly: true },
            { id: "repostatus", zh: "检查修改", en: "Check for modifications" },
            { id: "revert", zh: "还原…", en: "Revert…" },
            { id: "cleanup", zh: "清理…", en: "Clean up…" },
            { id: "resolve", zh: "解决冲突", en: "Resolve" },
            { id: "add", zh: "添加…", en: "Add…" },
          ],
        },
        {
          id: "branchGroup",
          zh: "分支 / 合并",
          en: "Branch / Merge",
          children: [
            { id: "switch", zh: "切换/检出…", en: "Switch/Checkout…" },
            { id: "merge", zh: "合并…", en: "Merge…" },
            { id: "rebase", zh: "变基…", en: "Rebase…" },
            { id: "branch", zh: "创建分支…", en: "Create Branch…" },
            { id: "tag", zh: "创建标记…", en: "Create Tag…" },
          ],
        },
        {
          id: "stash",
          zh: "贮藏",
          en: "Stash",
          children: [
            { id: "stashsave", zh: "贮藏改动", en: "Stash changes" },
            { id: "stashapply", zh: "应用贮藏", en: "Stash Apply" },
            { id: "stashpop", zh: "弹出贮藏", en: "Stash Pop" },
            { id: "stashlist", zh: "贮藏列表", en: "Stash List" },
          ],
        },
        {
          id: "patch",
          zh: "补丁",
          en: "Patch",
          children: [
            { id: "formatpatch", zh: "创建补丁序列…", en: "Create Patch Serial…" },
            { id: "importpatch", zh: "应用补丁序列…", en: "Apply Patch Serial…", filesOnly: true },
          ],
        },
        {
          id: "submodule",
          zh: "子模块",
          en: "Submodule",
          children: [
            { id: "subadd", zh: "添加子模块…", en: "Submodule Add…" },
            { id: "subupdate", zh: "更新子模块…", en: "Submodule Update…" },
            { id: "subsync", zh: "同步子模块", en: "Submodule Sync" },
          ],
        },
        {
          id: "repo",
          zh: "仓库",
          en: "Repository",
          children: [{ id: "export", zh: "导出…", en: "Export…" }],
        },
        { id: "sep2", separator: true },
        {
          id: "tools",
          zh: "TortoiseGit",
          en: "TortoiseGit",
          children: [
            { id: "settings", zh: "设置", en: "Settings" },
            { id: "help", zh: "帮助", en: "Help" },
            { id: "about", zh: "关于", en: "About" },
          ],
        },
      ],
    };

    const vcsToolsSource = createSource({ loaded: false, svn: null, git: null });
    let vcsToolsLoading = null;

    /** Host-probed Tortoise availability + the command ids it accepts. */
    function loadVcsTools() {
      if (vcsToolsLoading !== null) return vcsToolsLoading;
      vcsToolsLoading = fetch("/workspace-region/vcs/tools", { credentials: "same-origin" })
        .then((response) => response.json())
        .then((payload) => {
          if (!payload || payload.ok !== true) throw new Error("vcs tools request failed");
          const one = (raw) => ({
            available: raw !== null && typeof raw === "object" && raw.available === true,
            commands: raw !== null && typeof raw === "object" && Array.isArray(raw.commands) ? raw.commands : [],
          });
          vcsToolsSource.set({ loaded: true, svn: one(payload.svn), git: one(payload.git) });
        })
        .catch(() => {
          vcsToolsLoading = null;
          // Keep the last successful probe: a later transient failure must not
          // make working Tortoise submenus disappear.
          if (vcsToolsSource.getSnapshot().loaded !== true) {
            vcsToolsSource.set({ loaded: false, svn: null, git: null });
          }
        });
      return vcsToolsLoading;
    }

    /** Nearest-repository probes, keyed by session + workspace-relative directory. */
    const vcsRepoCache = new Map();
    const VCS_REPO_TTL_MS = 60 * 1000;

    /** The workspace root's VCS, used only when the per-target probe fails. */
    function rootVcsOf(gitFeed) {
      const status = gitFeed === null || gitFeed === undefined ? null : gitFeed.status;
      if (status === null || status === undefined) return null;
      if (status.vcs === "svn" || status.isSvn === true) return "svn";
      if (status.vcs === "git" || status.isRepo === true) return "git";
      return null;
    }

    /**
     * The nearest Git/SVN repository for `dir`, or null when the host probe
     * fails. The host walks `.git`/`.svn` markers from the target up to the
     * workspace root, so an independent repository in a subdirectory wins over
     * the workspace root's repository (or the lack of one).
     */
    async function probeVcsRepo(sessionId, dir, token) {
      const byToken = typeof token === "string" && token !== "";
      if (!byToken && (sessionId === null || sessionId === undefined)) return null;
      const key = byToken ? `token:${token}` : `${sessionId}|${dir}`;
      const cached = vcsRepoCache.get(key);
      if (cached !== undefined && Date.now() - cached.at < VCS_REPO_TTL_MS) return cached.value;
      try {
        const response = await fetch("/workspace-region/vcs/repo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(byToken ? { sessionId: sessionId, token: token } : { sessionId: sessionId, path: dir }),
        });
        let payload;
        try {
          payload = await response.json();
        } catch (_unavailable) {
          throw new Error("server returned a non-JSON response");
        }
        if (!response.ok || payload.ok !== true) {
          const message = payload && payload.error && payload.error.message ? payload.error.message : `request failed (${response.status})`;
          throw new Error(message);
        }
        const value = {
          vcs: payload.vcs === "git" || payload.vcs === "svn" ? payload.vcs : null,
          root: typeof payload.root === "string" ? payload.root : "",
        };
        vcsRepoCache.set(key, { at: Date.now(), value: value });
        return value;
      } catch (_unavailable) {
        return null;
      }
    }

    function trimTortoiseSeparators(nodes) {
      const out = [];
      for (const node of nodes) {
        if (node.separator === true) {
          if (out.length === 0 || out[out.length - 1].separator === true) continue;
          out.push(node);
          continue;
        }
        out.push(node);
      }
      while (out.length > 0 && out[out.length - 1].separator === true) out.pop();
      return out;
    }

    /** Filter a catalog level by directory-ness, the host allowlist and user prefs. */
    function filterTortoiseNodes(nodes, isDir, allowed, hidden) {
      const out = [];
      for (const node of nodes) {
        if (node.separator === true) {
          out.push(node);
          continue;
        }
        if (Array.isArray(node.children)) {
          const children = filterTortoiseNodes(node.children, isDir, allowed, hidden);
          if (children.some((child) => child.separator !== true)) {
            out.push({ ...node, children });
          }
          continue;
        }
        if (node.filesOnly === true && isDir) continue;
        if (!allowed.has(node.id) || hidden.has(node.id)) continue;
        out.push(node);
      }
      return trimTortoiseSeparators(out);
    }

    /** Turn filtered catalog nodes into WsrMenu items (localized, prefixed ids). */
    function tortoiseMenuItems(nodes, tool, t) {
      return nodes.map((node) => {
        const id = `tortoise:${tool}:${node.id}`;
        if (node.separator === true) return { id: id, separator: true };
        const item = {
          id: id,
          label: localized(t, `tortoise.${tool}.${node.id}`, node.zh, node.en),
        };
        if (Array.isArray(node.children)) item.children = tortoiseMenuItems(node.children, tool, t);
        return item;
      });
    }

    /**
     * The fixed Tortoise tool entries for one context menu. `vcs` is the
     * nearest repository for the RIGHT-CLICKED target (not the workspace root):
     * installed tools always get an entry, and the one whose VCS does not match
     * the target is disabled instead of hidden.
     */
    function tortoiseMenuEntries(t, vcs, tools, tortoisePrefs, isDir) {
      if (tortoisePrefs === null || tortoisePrefs === undefined || tortoisePrefs.enabled === false) return [];
      if (tools === null || tools === undefined || tools.loaded !== true) return [];
      if (vcs !== "git" && vcs !== "svn") return [];
      const entries = [];
      for (const tool of ["svn", "git"]) {
        const capability = tools[tool];
        if (capability === null || capability === undefined || capability.available !== true) continue;
        const allowed = new Set(Array.isArray(capability.commands) ? capability.commands : []);
        const hiddenRaw = tortoisePrefs.hidden && Array.isArray(tortoisePrefs.hidden[tool]) ? tortoisePrefs.hidden[tool] : [];
        const nodes = filterTortoiseNodes(TORTOISE_MENU[tool], isDir === true, allowed, new Set(hiddenRaw));
        const children = tortoiseMenuItems(nodes, tool, t);
        if (children.length === 0) continue;
        const matches = vcs === tool;
        const toolName = tool === "svn" ? "TortoiseSVN" : "TortoiseGit";
        entries.push({
          id: `tortoise:${tool}`,
          label: toolName,
          children: children,
          disabled: !matches,
          title: matches
            ? undefined
            : formatTemplate(
                localized(t, "tortoise.wrongVcs", "当前目标不是 {tool} 工作副本", "This target is not a {tool} working copy"),
                { tool: toolName },
              ),
        });
      }
      return entries;
    }

    /** POST one `/command` to the host's Tortoise launcher. */
    async function launchTortoise(sessionId, tool, command, path, token) {
      const byToken = typeof token === "string" && token !== "";
      const response = await fetch("/workspace-region/vcs/launch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(byToken ? { sessionId: sessionId, tool: tool, command: command, token: token } : { sessionId: sessionId, tool: tool, command: command, path: path }),
      });
      let payload;
      try {
        payload = await response.json();
      } catch (_unavailable) {
        throw new Error("server returned a non-JSON response");
      }
      if (!response.ok || payload.ok !== true) {
        const message = payload && payload.error && payload.error.message ? payload.error.message : `request failed (${response.status})`;
        throw new Error(message);
      }
      return payload;
    }

    /* ------------------------------------------------------------------ *
     * Components: header                                                    *
     * ------------------------------------------------------------------ */

    /**
     * The column header: ONE line holding title, path and this column's own
     * collapse button — plus the fold switch for the level-one type bar
     * (requested: the fold control must live in the TITLE row, not inside the
     * type bar it folds).
     *
     * The session statistics row (session count / running count) was removed by
     * request — the header must always fit on a single line, so every part is
     * `nowrap` + ellipsis and the line never wraps.
     */
    function WorkspaceHeader(props) {
      const region = useSource(null, regionSource, (value) => value);
      const tabs = useSource(null, tabsSource, (value) => value);
      const prefs = useSource(null, prefsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const title = workspaceDisplayTitle(
        typeof region.workspaceTitle === "string" ? region.workspaceTitle : "",
        localized(t, "region.defaultName", "默认工作区", "Default workspace"),
      );
      const path = typeof region.workspacePath === "string" ? region.workspacePath : "";
      // With a single type enabled the bar carries no choice, so it is not
      // drawn at all: the user asked for that row to disappear by itself.
      const singleType = visibleTypes(prefs).length <= 1;
      const typesCollapsed = tabs.typeBarCollapsed === true || singleType;
      const typesLabel = typesCollapsed
        ? localized(t, "typebar.expand", "展开功能页签", "Expand the type tabs")
        : localized(t, "typebar.collapse", "收起功能页签", "Collapse the type tabs");
      return h(
        "div",
        { className: "wsr-header" },
        h(
          "span",
          { className: "wsr-title", title: title },
          title,
        ),
        path !== "" ? h("span", { className: "wsr-path", title: path }, path) : null,
        // Settings sits beside the type-bar fold switch: both are chrome for
        // the column itself, not for the current tab.
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn wsr-headerBtn",
            "aria-haspopup": "dialog",
            "aria-expanded": props.settingsOpen === true,
            "data-pressed": props.settingsOpen === true || undefined,
            "aria-label": localized(t, "region.settings", "设置", "Settings"),
            title: localized(t, "region.settings", "设置", "Settings"),
            onClick: () => {
              if (typeof props.onToggleSettings === "function") props.onToggleSettings();
            },
          },
          h(WsrGearIcon, { size: 13 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-iconBtn wsr-headerBtn",
            "data-pressed": tabs.typeBarCollapsed === true || singleType || undefined,
            "aria-expanded": !typesCollapsed,
            "aria-label": singleType ? localized(t, "typebar.single", "只启用了一个功能页签，已自动收起", "Only one type tab is enabled, so the bar is hidden") : typesLabel,
            title: singleType ? localized(t, "typebar.single", "只启用了一个功能页签，已自动收起", "Only one type tab is enabled, so the bar is hidden") : typesLabel,
            // A single visible type has nothing to fold: the switch is inert
            // (and says why) instead of fighting the automatic collapse.
            disabled: singleType,
            onClick: () => {
              if (typeof props.setTypeBarCollapsed === "function") {
                props.setTypeBarCollapsed(!(tabs.typeBarCollapsed === true));
              }
            },
          },
          h(WsrChevron, { size: 13, direction: typesCollapsed ? "down" : "up" }),
        ),
        makeGhostButton(
          localized(t, "region.collapse", "收起第四栏", "Collapse the workspace column"),
          () => {
            if (typeof props.toggle === "function") props.toggle(false);
          },
          h(WsrChevron, { size: 14 }),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: type bar (level one)                                     *
     * ------------------------------------------------------------------ */

    /**
     * Level-one type bar (the file / changes / git / tasks / terminal tabs).
     *
     * The fold switch is NOT here — it lives in the column's title row, per
     * request. Collapsing removes this row entirely (the parent renders
     * nothing instead of a compact chip), so the whole row's height returns to
     * the content area below instead of shrinking by a couple of pixels.
     */
    function TypeBar(props) {
      const tabs = useSource(null, tabsSource, (value) => value);
      const prefs = useSource(null, prefsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const label = localized(t, "setting.title", "工作区侧边栏（第四栏）", "Workspace sidebar (fourth region)");
      return h(
        "div",
        { className: "wsr-typebar", role: "tablist", "aria-label": label },
        h(
          "div",
          { className: "wsr-typebarScroll" },
          // Only the ENABLED types are drawn; with a single type the bar is
          // not rendered at all (see WorkspaceBarRoot).
          visibleTypes(prefs).map((type) => {
            const count = tabs.instances.filter((row) => row.type === type).length;
            const typeLabel = localized(t, `tab.${type}`, type, type);
            return h(
              "button",
              {
                key: type,
                type: "button",
                role: "tab",
                className: "wsr-type",
                "data-active": tabs.activeType === type || undefined,
                "aria-selected": tabs.activeType === type,
                "data-type": type,
                title: typeLabel,
                onClick: () => props.setActiveType(type),
              },
              h(WsrTypeIcon, { type: type }),
              h("span", null, typeLabel),
              count > 0 ? h("span", { className: "wsr-typeBadge" }, String(count)) : null,
            );
          }),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: instance bar (level two)                                 *
     * ------------------------------------------------------------------ */

    /**
     * Bring `chip` inside the scroll viewport of `box` along whichever axis
     * actually overflows (horizontal in one-row mode, vertical in two-row
     * mode), without scrolling ancestors — `scrollIntoView` would also move
     * the page/window. Returns whether anything was adjusted.
     */
    function revealInScrollBox(box, chip) {
      if (
        box === null ||
        box === undefined ||
        chip === null ||
        chip === undefined ||
        typeof box.getBoundingClientRect !== "function" ||
        typeof chip.getBoundingClientRect !== "function"
      ) {
        return false;
      }
      const chipRect = chip.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      let changed = false;
      if (chipRect.top < boxRect.top) {
        box.scrollTop -= boxRect.top - chipRect.top;
        changed = true;
      } else if (chipRect.bottom > boxRect.bottom) {
        box.scrollTop += chipRect.bottom - boxRect.bottom;
        changed = true;
      }
      if (chipRect.left < boxRect.left) {
        box.scrollLeft -= boxRect.left - chipRect.left;
        changed = true;
      } else if (chipRect.right > boxRect.right) {
        box.scrollLeft += chipRect.right - boxRect.right;
        changed = true;
      }
      return changed;
    }

    function InstanceBar(props) {
      const tabs = useSource(null, tabsSource, (value) => value);
      const dirtyMap = useSource(null, editorDirtySource, (value) => value);
      const gitFeed = useSource(null, gitSource, (value) => value);
      const vcsTools = useSource(null, vcsToolsSource, (value) => value);
      // How many lines the strip wraps onto (1 or 2). Two rows let a narrow
      // column show more open tabs without sideways scrolling.
      const instRows = useSource(null, prefsSource, (value) => (value.instRows === 2 ? 2 : 1));
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const [dropdown, setDropdown] = useState(false);
      const [dragKey, setDragKey] = useState(null);
      const [tabMenu, setTabMenu] = useState(null); // { key, x, y }
      // Nearest-repository probe for the open tab menu: { key, vcs }.
      const [tabMenuVcs, setTabMenuVcs] = useState(null);
      const tabMenuProbeRef = useRef(0);
      const barRef = useRef(null);
      const type = tabs.activeType;
      const rows = tabs.instances.filter((row) => row.type === type);
      const activeKey = tabs.active[type];

      // Narrow-column behaviour (feedback #5): the chip row scrolls hori-
      // zontally instead of collapsing into a dropdown, so every open tab stays
      // reachable; the `▾` menu still lists all instances and "close all".
      useEffect(() => {
        if (!dropdown) return;
        const close = () => setDropdown(false);
        const onKey = (event) => {
          if (event.key === "Escape") setDropdown(false);
        };
        window.addEventListener("click", close);
        window.addEventListener("keydown", onKey);
        return () => {
          window.removeEventListener("click", close);
          window.removeEventListener("keydown", onKey);
        };
      }, [dropdown]);

      // Keep the ACTIVE chip inside the visible strip: one-row mode scrolls
      // horizontally when tabs overflow, while two-row mode caps the band at
      // two visible rows and scrolls vertically. Opening, switching or
      // restoring a tab must not leave its chip off-screen.
      useEffect(() => {
        const box = barRef.current;
        if (box === null || box === undefined || typeof box.querySelector !== "function") return;
        const chip = box.querySelector('.wsr-inst[data-active="true"]');
        if (chip === null || chip === undefined) return;
        revealInScrollBox(box, chip);
      }, [activeKey, type, rows.length, instRows]);

      if (rows.length === 0) {
        return h("div", { className: "wsr-instbar", "data-empty": "true", "data-rows": instRows });
      }

      const ordered = rows;
      const hidden = [];
      // Drag-and-drop reorder (ROADMAP §3.3a). The drop target's index delta
      // drives the single `move` operation, so persistence stays one commit.
      const move = (fromKey, toKey) => {
        const from = rows.findIndex((row) => row.key === fromKey);
        const to = rows.findIndex((row) => row.key === toKey);
        if (from === -1 || to === -1 || from === to) return;
        props.move(fromKey, to - from);
      };
      const copyText = async (text) => {
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            await navigator.clipboard.writeText(text);
            if (typeof props.notify === "function") {
              props.notify("done", localized(t, "tab.copied", "已复制。", "Copied."));
            }
            return;
          }
        } catch (_unavailable) {
          /* fall through */
        }
        if (typeof props.notify === "function") {
          props.notify("error", localized(t, "tab.copyFailed", "复制失败。", "Copy failed."));
        }
      };

      /** Tab kinds that can carry Tortoise operations, and their probe mode. */
      const tabTortoiseTarget = (row) => {
        if (row === null || row === undefined) return null;
        if (typeof row.path !== "string" || row.path === "") return null;
        const isFile = row.type === "file" && row.kind !== "tree";
        const isChanges = row.type === "changes";
        if (!isFile && !isChanges) return null;
        // Full-path external tabs carry an opaque host token instead of a
        // workspace-relative path; the token names the exact abs file.
        if (row.external === true) {
          return typeof row.token === "string" && row.token !== ""
            ? { key: row.key, token: row.token, dir: "", fallback: false }
            : null;
        }
        return { key: row.key, token: undefined, dir: parentDirOf(row.path), fallback: true };
      };

      /** Open the tab menu and probe the nearest repository for the tab's target. */
      const openTabMenu = (row, event) => {
        const token = ++tabMenuProbeRef.current;
        setTabMenu({ key: row.key, x: event.clientX, y: event.clientY });
        setTabMenuVcs(null);
        const target = tabTortoiseTarget(row);
        if (target === null) return;
        void probeVcsRepo(props.sessionId, target.dir, target.token).then((result) => {
          if (tabMenuProbeRef.current !== token) return;
          const vcs = result !== null ? result.vcs : target.fallback ? rootVcsOf(gitFeed) : null;
          setTabMenuVcs({ key: row.key, vcs: vcs });
        });
      };

      /** Tab context menu: the file-row actions plus tab operations. */
      const tabMenuItems = () => {
        if (tabMenu === null) return [];
        const row = tabs.instances.find((item) => item.key === tabMenu.key);
        if (row === undefined) return [];
        const isTree = row.kind === "tree";
        const isTerminal = row.type === "terminal";
        const items = [{ id: "open", label: localized(t, "tab.open", "打开", "Open") }];
        if (!isTree && !isTerminal) {
          items.push({ id: "duplicate", label: localized(t, "tab.duplicate", "再开一个相同页签", "Open another tab for this file") });
          items.push({ id: "open-with", label: localized(t, "file.openDefault", "用默认应用打开", "Open with default app") });
          items.push({ id: "copy-relative", label: localized(t, "tab.copyRelative", "复制相对路径", "Copy relative path") });
          items.push({ id: "copy-absolute", label: localized(t, "tab.copyAbsolute", "复制绝对路径", "Copy absolute path") });
          items.push({ id: "copy-name", label: localized(t, "tab.copyName", "复制文件名", "Copy file name") });
          items.push({ id: "reveal", label: localized(t, "tab.reveal", "在文件管理器中显示", "Reveal in file manager") });
          items.push({ id: "view-changes", label: localized(t, "tab.viewChanges", "查看改动", "View changes") });
          items.push({ id: "split-open", label: localized(t, "tab.splitOpen", "并排显示此文件", "Split this file") });
          // Same fixed tool entries as the tree menu. Workspace-relative file
          // and changes tabs probe by parent dir; full-path external tabs
          // probe by their host token.
          if (tabTortoiseTarget(row) !== null) {
            const tabMenuVcsValue =
              tabMenu !== null && tabMenuVcs !== null && tabMenuVcs.key === tabMenu.key ? tabMenuVcs.vcs : null;
            const tortoise = tortoiseMenuEntries(t, tabMenuVcsValue, vcsTools, props.tortoise, false);
            if (tortoise.length > 0) {
              items.push({ id: "sepTortoise", separator: true });
              for (const entry of tortoise) items.push(entry);
            }
          }
        }
        items.push({ id: "sep", separator: true });
        items.push({ id: "close", label: localized(t, "tab.close", "关闭", "Close") });
        items.push({ id: "close-others", label: localized(t, "tab.closeOthers", "关闭其他", "Close others") });
        items.push({ id: "close-right", label: localized(t, "tab.closeRight", "关闭右侧", "Close to the right") });
        items.push({ id: "close-all", label: localized(t, "tab.closeAll", "关闭全部", "Close all") });
        return items;
      };

      const runTortoise = async (tool, command, path, token) => {
        const sessionId = props.sessionId;
        if (sessionId === null || sessionId === undefined) {
          if (typeof props.notify === "function") {
            props.notify("error", localized(t, "tortoise.noSession", "当前会话不可用。", "The current session is unavailable."));
          }
          return;
        }
        try {
          await launchTortoise(sessionId, tool, command, path, token);
          if (typeof props.onVcsChanged === "function") props.onVcsChanged();
        } catch (error) {
          if (typeof props.notify === "function") {
            props.notify(
              "error",
              formatTemplate(
                localized(t, "tortoise.failed", "无法启动 {tool}：{message}", "Could not start {tool}: {message}"),
                { tool: tool === "svn" ? "TortoiseSVN" : "TortoiseGit", message: errorMessage(error) },
              ),
            );
          }
        }
      };

      const onTabMenuSelect = (id) => {
        const key = tabMenu === null ? null : tabMenu.key;
        setTabMenu(null);
        if (key === null) return;
        const row = tabs.instances.find((item) => item.key === key);
        if (id === "open") {
          props.activate(key);
          return;
        }
        if (row === undefined) return;
        const path = row.path || "";
        const absolute = path === "" ? props.workspacePath : `${props.workspacePath}/${path}`;
        if (id.startsWith("tortoise:")) {
          const parts = id.split(":");
          const token = row.external === true && typeof row.token === "string" ? row.token : undefined;
          if (parts.length === 3) void runTortoise(parts[1], parts[2], path, token);
          return;
        }
        if (id === "duplicate") {
          if (typeof props.onDuplicate === "function") props.onDuplicate(key);
          return;
        }
        if (id === "open-with") {
          if (typeof props.onOpenWith === "function") props.onOpenWith(path);
          return;
        }
        if (id === "copy-relative") {
          void copyText(path);
          return;
        }
        if (id === "copy-absolute") {
          void copyText(absolute);
          return;
        }
        if (id === "copy-name") {
          void copyText(baseName(path));
          return;
        }
        if (id === "reveal") {
          if (typeof props.onReveal === "function") props.onReveal(path);
          return;
        }
        if (id === "view-changes") {
          if (typeof props.onViewChanges === "function") props.onViewChanges(path);
          return;
        }
        if (id === "split-open") {
          if (typeof props.onSplitOpen === "function") props.onSplitOpen(path);
          return;
        }
        if (id === "close") {
          props.close(key);
          return;
        }
        if (id === "close-others") {
          if (typeof props.closeOthers === "function") props.closeOthers(key);
          return;
        }
        if (id === "close-right") {
          if (typeof props.closeRight === "function") props.closeRight(key);
          return;
        }
        if (id === "close-all") {
          props.closeType(tabs.activeType);
        }
      };

      const chip = (row) =>
        h(
          "div",
          {
            key: row.key,
            role: "tab",
            className: "wsr-inst",
            tabIndex: 0,
            "data-active": row.key === activeKey || undefined,
            "data-dragging": dragKey === row.key || undefined,
            "aria-selected": row.key === activeKey,
            title:
              row.type === "terminal"
                ? row.name
                : row.kind === "tree"
                  ? localized(t, "tab.tree", "文件树", "Files")
                  : row.path || row.name,
            draggable: true,
            onKeyDown: (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                props.activate(row.key);
              } else if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                props.close(row.key);
              }
            },
            onDragStart: (event) => {
              setDragKey(row.key);
              // copyMove: the strip uses this as a reorder source AND the
              // content area uses it to create a pane. The custom types carry
              // the actual key; text/plain stays the same-bar fallback.
              event.dataTransfer.effectAllowed = "copyMove";
              try {
                event.dataTransfer.setData("text/plain", row.key);
                event.dataTransfer.setData("application/x-wsr-tab", row.key);
              } catch (_unavailable) {
                // Some browsers restrict setData during dragstart; the
                // in-memory dragKey is enough for same-bar reordering.
              }
            },
            onDragOver: (event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            },
            onDrop: (event) => {
              event.preventDefault();
              event.stopPropagation();
              if (dragKey !== null && dragKey !== row.key) move(dragKey, row.key);
              setDragKey(null);
            },
            onDragEnd: () => setDragKey(null),
            onClick: () => props.activate(row.key),
            onContextMenu: (event) => {
              event.preventDefault();
              event.stopPropagation();
              openTabMenu(row, event);
            },
            onAuxClick: (event) => {
              if (event.button === 1) {
                event.preventDefault();
                props.close(row.key);
              }
            },
          },
          row.kind === "tree"
            ? h("span", { className: "wsr-instIcon", "aria-hidden": true }, h(WsrFolderIcon, { size: 11 }))
            : row.type === "terminal"
              ? h("span", { className: "wsr-instIcon", "aria-hidden": true }, h(WsrTypeIcon, { type: "terminal", size: 11 }))
              : h("span", { className: "wsr-instIcon", "aria-hidden": true }, h(WsrFileIcon, { size: 11 })),
          h("span", { className: "wsr-instName" }, row.kind === "tree" ? localized(t, "tab.tree", "文件树", "Files") : row.name || row.key),
          dirtyMap[row.key] === true
            ? h("span", {
                className: "wsr-instDot",
                "data-dirty": "true",
                title: localized(t, "file.instance.dirty", "未保存", "Unsaved"),
              })
            : row.unread === true
              ? h("span", {
                  className: "wsr-instDot",
                  title: localized(t, "file.instance.unread", "未读", "Unread"),
                })
              : null,
          h(
            "button",
            {
              type: "button",
              className: "wsr-instClose",
              "aria-label": localized(t, "tab.close", "关闭", "Close"),
              onClick: (event) => {
                event.stopPropagation();
                props.close(row.key);
              },
            },
            h(WsrCloseIcon, { size: 10 }),
          ),
        );

      return h(
        "div",
        { className: "wsr-instbar", role: "tablist", "aria-label": localized(t, "setting.title", "工作区侧边栏（第四栏）", "Workspace sidebar (fourth region)"), "data-rows": instRows },
        h(
          "div",
          { className: "wsr-instscroll", ref: barRef },
          ordered.map(chip),
        ),
        true
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-instMore",
                "aria-expanded": dropdown,
                "aria-label": localized(t, "tab.more", "更多实例", "More instances"),
                onClick: (event) => {
                  event.stopPropagation();
                  setDropdown((value) => !value);
                },
              },
              h(WsrCaret, { size: 10 }),
            )
          : null,
        type === "file"
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-instAdd",
                "aria-label": localized(t, "tab.addTree", "新建文件树页签", "New file-tree tab"),
                title: localized(t, "tab.addTree", "新建文件树页签", "New file-tree tab"),
                onClick: () => {
                  if (typeof props.addTree === "function") props.addTree();
                },
              },
              h(WsrPlusIcon, { size: 11 }),
            )
          : type === "terminal"
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-instAdd",
                  "aria-label": localized(t, "terminal.newTab", "新建终端页签", "New terminal tab"),
                  title: localized(t, "terminal.newTab", "新建终端页签", "New terminal tab"),
                  onClick: () => {
                    if (typeof props.addTerminal === "function") props.addTerminal();
                  },
                },
                h(WsrPlusIcon, { size: 11 }),
              )
            : null,
        dropdown
          ? h(
              "div",
              { className: "wsr-instDropdown", role: "menu" },
              rows.map((row) =>
                h(
                  "button",
                  {
                    key: row.key,
                    type: "button",
                    role: "menuitem",
                    className: "wsr-instDropdownRow",
                    "data-active": row.key === activeKey || undefined,
                    onClick: () => {
                      props.activate(row.key);
                      setDropdown(false);
                    },
                  },
                  h("span", { className: "wsr-instName" }, row.name || row.key),
                ),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-instDropdownRow",
                  onClick: () => {
                    props.closeType(type);
                    setDropdown(false);
                  },
                },
                localized(t, "tab.closeAll", "关闭全部", "Close all"),
              ),
              h(
                "div",
                {
                  className: "wsr-instRowsRow",
                  role: "group",
                  "aria-label": localized(t, "settings.instRows", "页签条行数", "Tab strip rows"),
                },
                h("span", { className: "wsr-instRowsLabel" }, localized(t, "settings.instRows", "页签条行数", "Tab strip rows")),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-instRowsOpt",
                    "data-active": instRows === 1 ? "true" : undefined,
                    "aria-pressed": instRows === 1,
                    onClick: () => {
                      if (typeof props.setInstRows === "function") props.setInstRows(1);
                    },
                  },
                  localized(t, "settings.instRowsOne", "一行", "One row"),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-instRowsOpt",
                    "data-active": instRows === 2 ? "true" : undefined,
                    "aria-pressed": instRows === 2,
                    onClick: () => {
                      if (typeof props.setInstRows === "function") props.setInstRows(2);
                    },
                  },
                  localized(t, "settings.instRowsTwo", "两行", "Two rows"),
                ),
              ),
            )
          : null,
        h(WsrMenu, {
          open: tabMenu !== null,
          x: tabMenu === null ? 0 : tabMenu.x,
          y: tabMenu === null ? 0 : tabMenu.y,
          items: tabMenuItems(),
          onClose: () => setTabMenu(null),
          onSelect: onTabMenuSelect,
        }),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: context menu (fixed, portal-free)                        *
     * ------------------------------------------------------------------ */

    /**
     * The row/selection context menu. `position: fixed` + a high z-index draws
     * above the panel's overflow clip without a portal (ReactDOM is not a
     * dependency of this plugin). Dismissal: outside mousedown, Escape.
     *
     * An item may carry `children`; such a row opens a nested menu anchored to
     * its right edge (flipped left when the viewport is narrow). Leaf items
     * still call `onSelect(id)` and the owning component closes the whole tree.
     */
    function WsrMenu(props) {
      const open = props.open === true;
      const [submenu, setSubmenu] = useState(null); // { id, x, y }
      useEffect(() => {
        if (!open) {
          if (submenu !== null) setSubmenu(null);
          return undefined;
        }
        const onDown = (event) => {
          const target = event.target;
          if (target && typeof target.closest === "function" && target.closest(".wsr-menu")) return;
          props.onClose();
        };
        const onKey = (event) => {
          if (event.key === "Escape") props.onClose();
        };
        window.addEventListener("mousedown", onDown, true);
        window.addEventListener("keydown", onKey, true);
        return () => {
          window.removeEventListener("mousedown", onDown, true);
          window.removeEventListener("keydown", onKey, true);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [open]);
      if (!open) return null;
      const items = Array.isArray(props.items) ? props.items : [];
      const viewportWidth = typeof window.innerWidth === "number" ? window.innerWidth : 800;
      const viewportHeight = typeof window.innerHeight === "number" ? window.innerHeight : 600;
      const width = 190;
      const estimatedHeight = items.length * 28 + 12;
      const height = Math.min(viewportHeight - 8, estimatedHeight);
      const left = Math.max(4, Math.min(props.x, viewportWidth - width - 4));
      const top = Math.max(4, Math.min(props.y, viewportHeight - height - 4));
      // A menu that opens submenus must not clip them: only a leaf menu gets a
      // scroll box when the viewport is too short for its items.
      const hasChildren = items.some((item) => Array.isArray(item.children) && item.children.length > 0);
      const scrollable = !hasChildren && height < estimatedHeight;
      const openSubmenu = (item, element) => {
        const rect =
          element && typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect() : null;
        const anchorLeft = rect === null ? 4 : rect.right;
        const anchorTop = rect === null ? 4 : rect.top;
        // Keep the whole chain on one side: a submenu opened left continues
        // left, so nested groups never flip back over the trigger menu.
        const flipLeft = props.side === "left" || anchorLeft + width + 8 > viewportWidth;
        const subLeft = flipLeft ? (rect === null ? 4 : rect.left) - width - 2 : anchorLeft + 2;
        setSubmenu({
          id: item.id,
          x: Math.max(4, subLeft),
          y: Math.max(4, anchorTop - 4),
          side: flipLeft ? "left" : "right",
        });
      };
      return h(
        "div",
        {
          className: "wsr-menu",
          role: "menu",
          style: {
            left: `${left}px`,
            top: `${top}px`,
            width: `${width}px`,
          },
        },
        // The frosted surface lives on ::before (see `.wsr-menu::before`):
        // backdrop-filter on the menu root itself would become the containing
        // block of the fixed-position submenu and break its viewport coords.
        // Rows scroll on an inner wrapper so that surface never scrolls away.
        h(
          "div",
          {
            className: "wsr-menuList",
            style: {
              maxHeight: scrollable ? `${height}px` : undefined,
              overflowY: scrollable ? "auto" : undefined,
            },
          },
          items.map((item) => {
            if (item.separator === true) {
              return h("div", { key: item.id, className: "wsr-menuSep" });
            }
            if (item.header === true) {
              return h("div", { key: item.id, className: "wsr-menuHeader", role: "presentation" }, item.label);
            }
            const children = Array.isArray(item.children) ? item.children : null;
            if (children === null || children.length === 0) {
              const checked = item.checked === true;
              return h(
                "button",
                {
                  key: item.id,
                  type: "button",
                  role: "menuitem",
                  "aria-checked": checked ? true : undefined,
                  className:
                    "wsr-menuRow" +
                    (checked ? " wsr-menuChecked" : "") +
                    (item.danger === true ? " wsr-menuDanger" : ""),
                  disabled: item.disabled === true,
                  title: item.title,
                  onMouseEnter: () => {
                    if (submenu !== null) setSubmenu(null);
                  },
                  onClick: () => props.onSelect(item.id),
                },
                checked
                  ? [
                      h("span", { key: "label" }, item.label),
                      h("span", { key: "check", className: "wsr-menuCheck", "aria-hidden": true }, "✓"),
                    ]
                  : item.label,
              );
            }
            const expanded = submenu !== null && submenu.id === item.id;
            return h(
              "div",
              {
                key: item.id,
                className: "wsr-menuItem",
                onMouseEnter: (event) => {
                  if (item.disabled === true) return;
                  openSubmenu(item, event.currentTarget);
                },
              },
              h(
                "button",
                {
                  type: "button",
                  role: "menuitem",
                  className: "wsr-menuRow wsr-menuParent" + (item.danger === true ? " wsr-menuDanger" : ""),
                  disabled: item.disabled === true,
                  title: item.title,
                  "aria-haspopup": "menu",
                  "aria-expanded": expanded,
                  onClick: (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (item.disabled === true) return;
                    // Hover already opens it; a click must not toggle it shut
                    // (moving the pointer onto the row fires mouseenter first).
                    openSubmenu(item, event.currentTarget);
                  },
                },
                item.label,
                h("span", { className: "wsr-menuArrow", "aria-hidden": true }, "\u25B8"),
              ),
              expanded
                ? h(WsrMenu, {
                    open: true,
                    x: submenu.x,
                    y: submenu.y,
                    side: submenu.side,
                    items: children,
                    onClose: () => setSubmenu(null),
                    onSelect: props.onSelect,
                  })
                : null,
            );
          }),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: confirmation dialog (fixed, portal-free)                 *
     * ------------------------------------------------------------------ */

    /**
     * The one confirmation surface in the column. Destructive or state-losing
     * actions ask in a CENTERED dialog instead of an inline bar: a bar docked
     * to the top/bottom of a pane is easy to miss, which reads as "the action
     * did nothing" (the terminal close was reported exactly that way).
     *
     * `actions` render left-to-right after Cancel; each entry is
     * `{ label, onClick, tone: "danger" | "primary", disabled }`. Cancel is the
     * focused default so Enter never fires the destructive action, and a busy
     * dialog cannot be dismissed (Escape / scrim) while its action runs.
     */
    function ConfirmDialog(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const busy = props.busy === true;
      const danger = props.tone === "danger";
      const actions = Array.isArray(props.actions) ? props.actions : [];
      const onCancel = typeof props.onCancel === "function" ? props.onCancel : () => {};
      const cancel = () => {
        if (busy) return;
        onCancel();
      };
      return h(
        "div",
        {
          className: "wsr-overlay",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": props.title,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) cancel();
          },
          onKeyDown: (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            cancel();
          },
        },
        h(
          "div",
          { className: danger ? "wsr-overlayCard wsr-overlayDanger" : "wsr-overlayCard" },
          h(
            "div",
            { className: "wsr-overlayTitleRow" },
            danger ? h("span", { className: "wsr-overlayTitleIcon", "aria-hidden": true }, h(WsrWarnIcon, { size: 14 })) : null,
            h("div", { className: "wsr-overlayTitle" }, props.title),
          ),
          props.message !== undefined && props.message !== null && props.message !== ""
            ? h("div", { className: "wsr-overlayText" }, props.message)
            : null,
          h(
            "div",
            { className: "wsr-filterFoot" },
            h(
              "button",
              { type: "button", className: "wsr-inlineBtnGhost", autoFocus: true, disabled: busy, onClick: cancel },
              props.cancelLabel !== undefined ? props.cancelLabel : localized(t, "cancel", "取消", "Cancel"),
            ),
            actions.map((action, index) =>
              h(
                "button",
                {
                  key: index,
                  type: "button",
                  className: action.tone === "danger" ? "wsr-inlineBtn wsr-danger" : "wsr-inlineBtn",
                  disabled: busy || action.disabled === true,
                  onClick: () => {
                    if (busy) return;
                    if (typeof action.onClick === "function") action.onClick();
                  },
                },
                action.label,
              ),
            ),
          ),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: file tree                                                *
     * ------------------------------------------------------------------ */

    function FileTree(props) {
      const tree = useSource(null, treeSource, (value) => value);
      const git = useSource(null, gitSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      // Derived rows / git map are memoized: the tree re-renders on every
      // selection, hover and copy flash, and a full DFS + map rebuild on each
      // one is the avoidable cost (DESIGN-files-interaction §10).
      const statusByPath = useMemo(() => {
        const map = {};
        const gitEntries = git.status && Array.isArray(git.status.entries) ? git.status.entries : [];
        for (const entry of gitEntries) map[entry.path] = entry.xy;
        return map;
      }, [git.status]);
      // The search lives on `tabs.search` (it is a workbench state, not a tree
      // widget state), so the tree reads it as a prop.
      const search = props.search !== undefined && props.search !== null ? props.search : null;
      const rowsRaw = useMemo(() => displayRows(tree, props.sort, search), [tree, props.sort, search]);
      const searching = search !== null && search.query.trim() !== "" && Array.isArray(search.matches);
      // Progressive rendering: the search itself streams its hits in, and the
      // rows are additionally revealed in batches so a very large result set
      // never paints in one frame.
      const [searchVisible, setSearchVisible] = useState(SEARCH_BATCH);
      useEffect(() => {
        // Reset only when the query/mode changes: streamed batches grow the
        // result set without sending the mounted prefix back to 200. The
        // timer below pages the rest in progressively.
        setSearchVisible(SEARCH_BATCH);
      }, [search === null ? "" : search.query, search === null ? "" : search.mode]);
      useEffect(() => {
        if (!searching) return undefined;
        if (searchVisible >= rowsRaw.length) return undefined;
        const timer = window.setTimeout(() => {
          setSearchVisible((count) => Math.min(count + SEARCH_BATCH, rowsRaw.length));
        }, 0);
        return () => window.clearTimeout(timer);
      }, [searching, rowsRaw.length, searchVisible]);
      const rows = searching ? rowsRaw.slice(0, searchVisible) : rowsRaw;
      // Shift-range anchor and the visible-row order it ranges over (§5.2).
      const anchorRef = useRef(null);
      const selectVisibleRef = useRef([]);
      const selectAllRef = useRef([]);
      const selectablePath = (row) => row.truncatedNotice !== true && row.contentMore !== true;
      selectVisibleRef.current = rows.filter(selectablePath).map((row) => row.path);
      // Ctrl/Cmd+A selects the whole current result set (including streamed
      // rows not yet mounted by progressive rendering), not just the prefix.
      selectAllRef.current = Array.from(new Set(rowsRaw.filter(selectablePath).map((row) => row.path)));
      // Reveal support (§6.1): the scroll container, the row nodes by path and
      // the row currently flashing. A directory hit asks for a reveal before
      // its level exists, so the effect below waits for the row to appear.
      const treeRef = useRef(null);
      const rowNodesRef = useRef(new Map());
      const [revealedPath, setRevealedPath] = useState(null);
      const revealDoneRef = useRef(0);
      const reveal = props.reveal !== undefined && props.reveal !== null ? props.reveal : null;
      const revealSeq = reveal === null ? 0 : reveal.seq;
      useEffect(() => {
        if (reveal === null || searching) return undefined;
        if (revealDoneRef.current === revealSeq) return undefined;
        const node = rowNodesRef.current.get(reveal.path);
        if (node === undefined) return undefined;
        const box = treeRef.current;
        if (box !== null && box !== undefined && typeof node.getBoundingClientRect === "function") {
          // Scroll ONLY the tree's own container (§6.1), never the column.
          const rowRect = node.getBoundingClientRect();
          const boxRect = box.getBoundingClientRect();
          if (rowRect.top < boxRect.top) box.scrollTop -= boxRect.top - rowRect.top;
          else if (rowRect.bottom > boxRect.bottom) box.scrollTop += rowRect.bottom - boxRect.bottom;
        }
        revealDoneRef.current = revealSeq;
        setRevealedPath(reveal.path);
        // Consume the request so a later remount cannot replay a stale reveal.
        if (typeof props.onRevealed === "function") props.onRevealed();
        // `rows` changes when a lazily loaded level arrives, which is also when
        // the target row first exists.
      }, [revealSeq, searching, rows]);
      // The highlight is transient; its timer must NOT share the reveal
      // effect, whose cleanup runs whenever the tree rows change.
      useEffect(() => {
        if (revealedPath === null) return undefined;
        const timer = window.setTimeout(() => setRevealedPath(null), 1800);
        return () => window.clearTimeout(timer);
      }, [revealedPath]);
      const loadRef = useRef(null);
      loadRef.current = (path, signal) => loadDir(props.ctx, props.sessionId, path, signal);

      // Load every expanded level (the root on mount), then watch each expanded
      // directory for invalidations (ROADMAP §6 B1 item 4; §5 multi-watch risk).
      const expandedKey = tree.expanded.join("|");
      useEffect(() => {
        const controller = new AbortController();
        const dirs = tree.expanded.includes("") ? tree.expanded : ["", ...tree.expanded];
        for (const dir of dirs) {
          // A level that failed to load is retried on the next expansion pass;
          // only a successful level is left alone.
          const level = tree.levels[dir];
          if (level === undefined || level.error !== undefined) {
            loadRef.current(dir, controller.signal);
          }
        }
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [expandedKey, props.sessionId]);

      // Watch each expanded directory for invalidations: one stream per path,
      // added and removed as the expansion set changes (ROADMAP §5 multi-watch
      // risk — only expanded directories are watched, and the body unmounts
      // when the level-one type changes). A stream that ends on its own is
      // dropped and rebuilt, bounded by a failure count.
      const watchersRef = useRef(new Map());
      const lastSessionRef = useRef(undefined);
      const watchFailuresRef = useRef(0);
      const [watchEpoch, setWatchEpoch] = useState(0);
      useEffect(() => {
        const files = workspaceFilesOf(props.ctx);
        const watchers = watchersRef.current;
        if (lastSessionRef.current !== props.sessionId) {
          for (const controller of watchers.values()) controller.abort();
          watchers.clear();
          watchFailuresRef.current = 0;
          lastSessionRef.current = props.sessionId;
        }
        if (files === undefined || props.sessionId === null || props.sessionId === undefined) return;
        const dirs = tree.expanded.includes("") ? [...tree.expanded] : ["", ...tree.expanded];
        for (const dir of Array.from(watchers.keys())) {
          if (!dirs.includes(dir)) {
            watchers.get(dir).abort();
            watchers.delete(dir);
          }
        }
        for (const dir of dirs) {
          if (watchers.has(dir)) continue;
          if (watchFailuresRef.current >= 10) break;
          const controller = new AbortController();
          watchers.set(dir, controller);
          void (async () => {
            try {
              for await (const rawFrame of files.changes(props.sessionId, wirePath(dir), controller.signal)) {
                // The stream yields watch frames; tolerate a RemoteResult wrap
                // so a future transport change cannot silently disable watch.
                const frame = rawFrame && rawFrame.ok === true && rawFrame.value !== undefined ? rawFrame.value : rawFrame;
                if (frame && frame.kind === "change" && !controller.signal.aborted) {
                  loadRef.current(dir, controller.signal);
                }
              }
            } catch (_unavailable) {
              // fall through to the reconnect below
            }
            if (controller.signal.aborted) return;
            watchers.delete(dir);
            watchFailuresRef.current += 1;
            if (watchFailuresRef.current < 10) setWatchEpoch((value) => value + 1);
          })();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [expandedKey, props.sessionId, watchEpoch]);

      // Dispose every watcher on unmount.
      useEffect(
        () => () => {
          for (const controller of watchersRef.current.values()) controller.abort();
          watchersRef.current.clear();
        },
        [],
      );

      const openFile = (path, event) => {
        // Ctrl/Cmd+click = open another tab for the same file (multi-open).
        if (event && (event.ctrlKey || event.metaKey)) {
          props.openFile(path, { newInstance: true });
          return;
        }
        props.openFile(path);
      };

      // Blur-after-Enter must not fire a second submit (the parent commits and
      // clears the editor on Enter; the blur that follows would re-commit the
      // stale value).
      const createCommittedRef = useRef(false);
      const renameCommittedRef = useRef(false);

      /** Inline new-file/folder editor at the top of the target directory. */
      const creatorRow = (depth) => {
        const creating = props.creating;
        if (creating === null || creating === undefined) return null;
        const isFolder = creating.kind === "folder";
        const label = isFolder
          ? localized(t, "file.new.folder", "新建目录", "New folder")
          : localized(t, "file.new.file", "新建文件", "New file");
        return h(
          "div",
          {
            key: "__wsr_creating__",
            role: "treeitem",
            className: "wsr-row wsr-rowEditing",
            style: { paddingLeft: `${8 + depth * 12}px` },
          },
          h("span", { className: "wsr-rowChevron", "data-leaf": "true" }),
          h(
            "span",
            { className: "wsr-rowIcon" },
            isFolder ? h(WsrFolderIcon, { size: 12 }) : h(WsrFileIcon, { size: 12 }),
          ),
          h("input", {
            className: "wsr-rowInput",
            autoFocus: true,
            value: creating.name,
            placeholder: localized(t, "file.name.placeholder", "名称…", "Name…"),
            "aria-label": `${label} · ${creating.dir === "" ? "/" : creating.dir}`,
            title: creating.dir === "" ? "/" : creating.dir,
            onChange: (event) => props.onCreatingChange(event.target.value),
            onKeyDown: (event) => {
              if (event.isComposing === true) return;
              if (event.key === "Enter") {
                event.preventDefault();
                createCommittedRef.current = true;
                props.onSubmitCreate();
              } else if (event.key === "Escape") {
                event.preventDefault();
                createCommittedRef.current = true;
                props.onCancelCreate();
              }
            },
            onBlur: () => {
              if (createCommittedRef.current) {
                createCommittedRef.current = false;
                return;
              }
              // Clicking anywhere else is a CANCEL, not a submit. The old
              // submit-on-blur left an empty creator open forever (submit
              // returns early for an empty name), so there was no way to
              // dismiss a pending row.
              props.onCancelCreate();
            },
          }),
        );
      };

      /** Inline rename editor replacing the target row. */
      const renameRowElement = (row) => {
        const renaming = props.renaming;
        if (renaming === null || renaming === undefined) return null;
        const isDir = row.type === "directory";
        return h(
          "div",
          {
            key: "__wsr_renaming__",
            role: "treeitem",
            className: "wsr-row wsr-rowEditing",
            style: { paddingLeft: `${8 + row.depth * 12}px` },
          },
          h("span", { className: "wsr-rowChevron", "data-leaf": isDir ? undefined : "true" }),
          h(
            "span",
            { className: "wsr-rowIcon" },
            isDir ? h(WsrFolderIcon, { size: 12 }) : h(WsrFileIcon, { size: 12 }),
          ),
          h("input", {
            className: "wsr-rowInput",
            autoFocus: true,
            value: renaming.name,
            "aria-label": localized(t, "file.rename", "重命名", "Rename"),
            onChange: (event) => props.onRenamingChange(event.target.value),
            onKeyDown: (event) => {
              if (event.isComposing === true) return;
              if (event.key === "Enter") {
                event.preventDefault();
                renameCommittedRef.current = true;
                props.onSubmitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                renameCommittedRef.current = true;
                props.onCancelRename();
              }
            },
            onBlur: () => {
              if (renameCommittedRef.current) {
                renameCommittedRef.current = false;
                return;
              }
              props.onSubmitRename();
            },
          }),
        );
      };

      const renderRow = (row) => {
        if (row.truncatedNotice === true) {
          return h(
            "div",
            {
              key: `truncated:${row.path}`,
              role: "note",
              className: "wsr-row wsr-truncatedRow",
              style: { paddingLeft: `${8 + row.depth * 12}px` },
            },
            formatTemplate(
              localized(t, "file.truncated", "目录条目过多，仅显示前 {count} 项。", "Too many entries; showing the first {count}."),
              { count: String(row.count) },
            ),
          );
        }
        if (
          props.renaming !== null &&
          props.renaming !== undefined &&
          props.renaming.path === row.path
        ) {
          return renameRowElement(row);
        }
        if (row.contentMore === true) {
          const label = row.expanded
            ? localized(t, "file.search.fewerHits", "收起命中行", "Show fewer lines")
            : formatTemplate(
                localized(t, "file.search.moreHits", "显示其余 {count} 行", "Show {count} more lines"),
                { count: String(row.remaining) },
              );
          return h(
            "div",
            {
              key: `more:${row.path}`,
              role: "treeitem",
              className: "wsr-row wsr-hunkRow wsr-hunkMore",
              tabIndex: 0,
              "aria-label": `${row.path}: ${label}`,
              style: { paddingLeft: `${8 + row.depth * 12}px` },
              onClick: () => {
                if (typeof props.onToggleExpandFile === "function") props.onToggleExpandFile(row.path);
              },
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                if (typeof props.onToggleExpandFile === "function") props.onToggleExpandFile(row.path);
              },
            },
            h("span", { className: "wsr-hunkLine" }, row.expanded ? "−" : "…"),
            h("span", { className: "wsr-hunkText" }, label),
          );
        }
        // A content hit under a file: a compact line row. Clicking it opens the
        // file AT that line, which is the only useful action for a hit.
        if (row.contentHunk === true) {
          return h(
            "div",
            {
              key: `${row.path}#${row.line}`,
              role: "treeitem",
              className: "wsr-row wsr-hunkRow",
              tabIndex: 0,
              "aria-label": `${row.path}:${row.line}`,
              title: `${row.path}:${row.line}`,
              style: { paddingLeft: `${8 + row.depth * 12}px` },
              onClick: () => {
                const hit = row.result;
                if (typeof props.onOpenHit === "function") props.onOpenHit(row.path, row.line, hit);
              },
              onKeyDown: (event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                if (typeof props.onOpenHit === "function") props.onOpenHit(row.path, row.line, row.result);
              },
            },
            h("span", { className: "wsr-hunkLine" }, String(row.line)),
            h(
              "span",
              { className: "wsr-hunkText" },
              row.text === "" ? row.name : highlightSegments(row.text, row.ranges),
            ),
          );
        }
        const isDir = row.type === "directory";
        // A compact chain row represents every segment in `chainPaths`, so a
        // reveal aimed at the chain TAIL must light up the row as well.
        const isRevealed =
          revealedPath !== null &&
          (revealedPath === row.path ||
            (Array.isArray(row.chainPaths) && row.chainPaths.includes(revealedPath)));
        return h(
          "div",
          {
            key: row.contentParent === true ? `file:${row.path}` : row.path,
            ref: (node) => {
              // Register the chain segments too: the reveal target may be a
              // tail that has no row of its own in compact mode.
              const paths = [row.path].concat(Array.isArray(row.chainPaths) ? row.chainPaths : []);
              for (const path of paths) {
                if (node === null) rowNodesRef.current.delete(path);
                else rowNodesRef.current.set(path, node);
              }
            },
            role: "treeitem",
            className: "wsr-row",
            tabIndex: 0,
            "aria-expanded": row.leaf ? undefined : row.open,
            "aria-label": row.path,
            style: { paddingLeft: `${8 + row.depth * 12}px` },
            onClick: (event) => {
              if (event.ctrlKey || event.metaKey) {
                anchorRef.current = row.path;
                if (typeof props.toggleSelect === "function") props.toggleSelect(row.path);
                return;
              }
              if (event.shiftKey) {
                // Shift+click: range between the anchor and this row over the
                // VISIBLE rows (the same order the tree draws, §5.2).
                const list = selectVisibleRef.current;
                const from = anchorRef.current === null ? -1 : list.indexOf(anchorRef.current);
                const to = list.indexOf(row.path);
                if (from !== -1 && to !== -1) {
                  const low = Math.min(from, to);
                  const high = Math.max(from, to);
                  const paths = [];
                  for (let index = low; index <= high; index += 1) paths.push(list[index]);
                  if (typeof props.setSelection === "function") props.setSelection(paths);
                } else {
                  anchorRef.current = row.path;
                  if (typeof props.setSelection === "function") props.setSelection([row.path]);
                }
                return;
              }
              anchorRef.current = row.path;
              if (Object.keys(tree.selected).length > 0 && typeof props.clearSelection === "function") {
                props.clearSelection();
              }
              // A content-search file row toggles its hit list instead of
              // opening the file (its hits are the point of the result).
              if (row.contentParent === true) {
                if (typeof props.onToggleFile === "function") props.onToggleFile(row.path);
                return;
              }
              if (row.search === true && isDir) {
                // A search DIRECTORY hit navigates the tree (expand ancestors,
                // clear the query) instead of toggling a row that is not drawn
                // in its tree position (DESIGN-files-interaction §6.2).
                if (typeof props.onSearchDir === "function") props.onSearchDir(row.path);
                return;
              }
              if (isDir) props.toggleDir(row);
              else openFile(row.path, event);
            },
            onKeyDown: (event) => {
              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect ? event.currentTarget.getBoundingClientRect() : null;
                if (typeof props.onRowMenu === "function") {
                  props.onRowMenu(row, rect ? rect.left + rect.width / 2 : 80, rect ? rect.top + rect.height / 2 : 80);
                }
                return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const container = event.currentTarget.closest('[role="tree"]');
                if (container !== null) {
                  const rows = Array.from(container.querySelectorAll('[role="treeitem"]'));
                  const index = rows.indexOf(event.currentTarget);
                  const next = event.key === "ArrowDown" ? rows[index + 1] : rows[index - 1];
                  if (next && typeof next.focus === "function") next.focus();
                }
                return;
              }
              if (event.key === "ArrowRight") {
                if (!row.leaf) {
                  event.preventDefault();
                  if (!row.open && typeof props.toggleDir === "function") props.toggleDir(row);
                }
                return;
              }
              if (event.key === "ArrowLeft") {
                if (!row.leaf) {
                  event.preventDefault();
                  if (row.open && typeof props.toggleDir === "function") props.toggleDir(row);
                }
                return;
              }
              if (event.key === "F2") {
                event.preventDefault();
                if (typeof props.onRename === "function") props.onRename(row.path, row.name, isDir);
                return;
              }
              if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                if (typeof props.onRemove === "function") props.onRemove(row.path, row.name, isDir);
                return;
              }
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              if (row.contentParent === true) {
                if (typeof props.onToggleFile === "function") props.onToggleFile(row.path);
                return;
              }
              if (row.search === true && isDir) {
                if (typeof props.onSearchDir === "function") props.onSearchDir(row.path);
                return;
              }
              if (isDir) props.toggleDir(row);
              else openFile(row.path);
            },
            onContextMenu: (event) => {
              event.preventDefault();
              event.stopPropagation();
              // VSCode semantics: right-click outside the selection collapses it
              // onto the row; right-click inside keeps the whole batch.
              if (tree.selected[row.path] !== true) {
                anchorRef.current = row.path;
                if (typeof props.setSelection === "function") props.setSelection([row.path]);
              }
              if (typeof props.onRowMenu === "function") {
                props.onRowMenu(row, event.clientX, event.clientY);
              }
            },
            title: row.path,
            // A tree file can be dragged straight into the content area to open
            // it in a new pane (the same gesture as dragging a tab).
            draggable: !isDir,
            onDragStart: (event) => {
              if (isDir) return;
              event.dataTransfer.effectAllowed = "copyMove";
              try {
                event.dataTransfer.setData("text/plain", row.path);
                event.dataTransfer.setData("application/x-wsr-path", row.path);
              } catch (_unavailable) {
                /* the drop handler can fall back to text/plain */
              }
            },
            "data-selected": tree.selected[row.path] === true || undefined,
            "data-revealed": isRevealed || undefined,
            "data-git": statusByPath[row.path] || undefined,
            "data-content": row.contentParent === true || undefined,
          },
          h(
            "button",
            {
              type: "button",
              className: "wsr-rowChevron",
              "data-open": row.open || undefined,
              "data-leaf": row.leaf && row.contentParent !== true ? true : undefined,
              tabIndex: -1,
              "aria-hidden": true,
              onClick: (event) => {
                event.stopPropagation();
                if (row.contentParent === true) {
                  if (typeof props.onToggleFile === "function") props.onToggleFile(row.path);
                  return;
                }
                if (isDir) props.toggleDir(row);
              },
            },
            h(WsrTriangle, { size: 10 }),
          ),
          h(
            "span",
            { className: "wsr-rowIcon" },
            isDir ? h(WsrFolderIcon, { size: 12 }) : h(WsrFileIcon, { size: 12 }),
          ),
          h(
            "span",
            { className: "wsr-rowName", "data-dir": isDir || undefined, "data-chain": row.chain || undefined },
            // A NAME search result marks the matching part of the file name,
            // with the case / regex options the run was started with.
            search !== null && search.mode !== "content"
              ? highlightSegments(
                  row.name,
                  literalRanges(row.name, search.query, { matchCase: search.matchCase === true, useRegex: search.useRegex === true }),
                  false,
                )
              : row.name,
          ),
          row.search === true && row.contentHunk !== true && parentPathOf(row.path) !== ""
            ? h("span", { className: "wsr-rowPath" }, parentPathOf(row.path))
            : null,
          row.contentParent === true && typeof row.hits === "number"
            ? h("span", { className: "wsr-hunkCount" }, String(row.hits))
            : null,
          statusByPath[row.path] !== undefined && row.contentParent !== true
            ? h(
                "span",
                {
                  className: "wsr-gitBadge",
                  title: statusByPath[row.path],
                  role: "button",
                  tabIndex: -1,
                  "aria-label": formatTemplate(localized(t, "file.git.badge", "查看改动：{path}", "View changes: {path}"), row.path),
                  onClick: (event) => {
                    event.stopPropagation();
                    if (typeof props.onViewChanges === "function") props.onViewChanges(row.path);
                  },
                },
                statusByPath[row.path].trim() || statusByPath[row.path],
              )
            : null,
          !isDir && typeof row.size === "number"
            ? h("span", { className: "wsr-rowMeta" }, formatSize(row.size))
            : null,
          h(
            "span",
            { className: "wsr-rowActions" },
            h(
              "button",
              {
                type: "button",
                className: "wsr-rowAction",
                "aria-label": localized(t, "file.rename", "重命名", "Rename"),
                title: localized(t, "file.rename", "重命名", "Rename"),
                onClick: (event) => {
                  event.stopPropagation();
                  if (typeof props.onRename === "function") props.onRename(row.path, row.name, isDir);
                },
              },
              h(WsrEditIcon, { size: 12 }),
            ),
            h(
              "button",
              {
                type: "button",
                className: "wsr-rowAction",
                "aria-label": localized(t, "file.remove", "删除", "Delete"),
                title: localized(t, "file.remove", "删除", "Delete"),
                onClick: (event) => {
                  event.stopPropagation();
                  if (typeof props.onRemove === "function") props.onRemove(row.path, row.name, isDir);
                },
              },
              h(WsrTrashIcon, { size: 12 }),
            ),
          ),
        );
      };

      // Resolve ONE inline-creation anchor before drawing the rows. Matching in
      // two places could still draw two editors for a compact chain whose head
      // and segment both name the target; this picks the first anchor only.
      const creating = props.creating;
      const creatingDir = creating !== null && creating !== undefined ? creating.dir : null;
      const creatingAtRoot = creatingDir === "";
      let creatingAfterPath = null;
      let creatingDepth = 0;
      if (creatingDir !== null && creatingDir !== "") {
        for (const row of rows) {
          if (row.type !== "directory") continue;
          if (row.path === creatingDir) {
            creatingAfterPath = row.path;
            creatingDepth = row.depth + 1;
            break;
          }
          const chain = Array.isArray(row.chainPaths) ? row.chainPaths : [];
          if (chain.includes(creatingDir)) {
            creatingAfterPath = row.path;
            // The compact row draws every chain segment at ONE depth; the
            // target's children (and this inline creator) sit directly under
            // it, so the old head+chainIndex+1 indent no longer applies.
            creatingDepth = row.depth + 1;
            break;
          }
        }
      }

      return h(
        "div",
        {
          className: "wsr-tree",
          ref: treeRef,
          role: "tree",
          onContextMenu: (event) => {
            // Right-clicking a ROW is handled and stopped by the row itself.
            // The empty part of the tree opens the ROOT menu (new file /
            // folder / reveal) at the pointer.
            const target = event.target;
            if (target && typeof target.closest === "function" && target.closest(".wsr-row") !== null) return;
            event.preventDefault();
            event.stopPropagation();
            if (typeof props.onRowMenu === "function") {
              props.onRowMenu({ path: "", type: "directory" }, event.clientX, event.clientY);
            }
          },
          onKeyDown: (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
              event.preventDefault();
              if (typeof props.setSelection === "function") props.setSelection(selectAllRef.current);
              return;
            }
            if (event.key === "Escape" && typeof props.clearSelection === "function") {
              props.clearSelection();
            }
          },
          onDragOver: (event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
          },
          onDrop: (event) => {
            event.preventDefault();
          },
        },
        // Creation is a SINGLE inline editor. It is rendered once at the top of
        // the target directory (or once at the top of the tree for the root):
        // the previous per-row loop pushed a creator row for EVERY row when the
        // target was the root, which is why a click produced a wall of pending
        // names.
        rows.length === 0
          ? h(
              React.Fragment,
              null,
              creatingAtRoot ? creatorRow(0) : null,
              renderEmpty(tree, t, search),
            )
          : h(
              React.Fragment,
              null,
              creatingAtRoot ? creatorRow(0) : null,
              rows.flatMap((row) => {
                const out = [renderRow(row)];
                if (creatingAfterPath !== null && row.path === creatingAfterPath) {
                  out.push(creatorRow(creatingDepth));
                }
                return out;
              }),
            ),
        // A search reports its own progress: a still-streaming search says so,
        // and a large finished result set reports how much is mounted.
        searching && (search.running === true || searchVisible < rowsRaw.length)
          ? h(
              "div",
              { className: "wsr-searchProgress", role: "status" },
              search.running === true
                ? formatTemplate(
                    localized(t, "file.search.streaming", "正在搜索… 已找到 {count} 条", "Searching… {count} found so far"),
                    { count: search.mode === "content" ? search.totalHits || 0 : rowsRaw.length },
                  )
                : formatTemplate(
                    localized(t, "file.search.progress", "正在显示 {shown}/{total}…", "Showing {shown}/{total}…"),
                    { shown: rows.length, total: rowsRaw.length },
                  ),
            )
          : null,
      );
    }

    /**
     * The empty state of the tree area. A search reports its OWN state here:
     * still running (with the mode and how many hits are already in), failed,
     * or genuinely empty.
     */
    function renderEmpty(tree, t, search) {
      const query = search !== undefined && search !== null && typeof search.query === "string" ? search.query.trim() : "";
      if (query !== "") {
        if (search.state === "loading") {
          return h(
            "div",
            { className: "wsr-empty" },
            search.mode === "content"
              ? localized(t, "file.search.workingContent", "正在搜索文件内容…", "Searching file contents…")
              : localized(t, "file.search.working", "正在搜索…", "Searching…"),
          );
        }
        if (search.state === "error") {
          return h(
            "div",
            { className: "wsr-empty" },
            formatTemplate(localized(t, "file.failed", "读取失败：{message}", "Read failed: {message}"), {
              message: search.error === undefined ? "request failed" : search.error,
            }),
          );
        }
        return h(
          "div",
          { className: "wsr-empty" },
          search.mode === "content"
            ? localized(t, "file.search.emptyContent", "没有匹配的文件内容。", "No matching file contents.")
            : localized(t, "file.search.empty", "没有匹配的文件。", "No matching files."),
        );
      }
      const root = tree.levels[""];
      if (root && root.error !== undefined) {
        return h(
          "div",
          { className: "wsr-empty" },
          formatTemplate(localized(t, "file.failed", "读取失败：{message}", "Read failed: {message}"), { message: root.error }),
        );
      }
      if (root && Array.isArray(root.entries) && root.entries.length === 0) {
        return h("div", { className: "wsr-empty" }, localized(t, "file.empty", "这个工作区还没有可列出的文件。", "This workspace has no listable files yet."));
      }
      return h("div", { className: "wsr-empty" }, localized(t, "file.loading", "正在读取目录…", "Loading directory…"));
    }

    function formatSize(bytes) {
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    /* ------------------------------------------------------------------ *
     * Components: file preview (B1 plain text; B2 upgrades the viewers)     *
     * ------------------------------------------------------------------ */

    /* ------------------------------------------------------------------ *
     * File viewers (B2): text + paging, markdown, html sandbox, jsonl      *
     * ------------------------------------------------------------------ */

    // NO allow-same-origin (opaque origin) and NO allow-top-navigation.
    const HTML_IFRAME_SANDBOX = "allow-scripts allow-popups allow-modals";

    /* ---- lazy chunks (host route /workspace-region/bundle/<name>) ------ */

    const CHUNK_BASE = "/workspace-region/bundle/";

    function loadChunkScript(src) {
      return new Promise((resolve, reject) => {
        // A non-browser environment (the render smoke harness) has no DOM to
        // inject into; reject instead of throwing out of the effect.
        if (
          typeof document === "undefined" ||
          document === null ||
          typeof document.createElement !== "function" ||
          document.head === undefined ||
          document.head === null ||
          typeof document.head.append !== "function"
        ) {
          reject(new Error("chunk environment unavailable: " + src));
          return;
        }
        const el = document.createElement("script");
        el.async = true;
        el.src = src;
        el.addEventListener("load", () => {
          el.remove();
          resolve();
        }, { once: true });
        el.addEventListener("error", () => {
          el.remove();
          reject(new Error("chunk load failed: " + src));
        }, { once: true });
        document.head.append(el);
      });
    }

    const chunkPromises = new Map();
    const chunkStyles = new Map();

    /** Inject a chunk script once and read its export off the plugin global. */
    function loadChunk(name, read) {
      if (chunkPromises.has(name)) return chunkPromises.get(name);
      const task = (async () => {
        await loadChunkScript(CHUNK_BASE + name);
        return read();
      })();
      chunkPromises.set(name, task);
      task.catch(() => chunkPromises.delete(name));
      return task;
    }

    /** Inject a chunk stylesheet once (the vendored xterm.css). */
    function loadChunkStyle(name) {
      if (chunkStyles.has(name)) return chunkStyles.get(name);
      const task = new Promise((resolve, reject) => {
        try {
          if (typeof document === "undefined" || document === null) {
            reject(new Error("stylesheet environment unavailable: " + name));
            return;
          }
          if (typeof document.querySelector === "function" && document.querySelector(`link[data-wsr-chunk="${name}"]`) !== null) {
            resolve();
            return;
          }
          if (typeof document.createElement !== "function" || document.head === undefined || document.head === null) {
            reject(new Error("stylesheet environment unavailable: " + name));
            return;
          }
          const el = document.createElement("link");
          el.rel = "stylesheet";
          el.href = CHUNK_BASE + name;
          el.setAttribute("data-wsr-chunk", name);
          el.addEventListener("load", () => resolve(), { once: true });
          el.addEventListener("error", () => {
            el.remove();
            reject(new Error("stylesheet load failed: " + name));
          }, { once: true });
          document.head.append(el);
        } catch (error) {
          reject(error);
        }
      });
      chunkStyles.set(name, task);
      task.catch(() => chunkStyles.delete(name));
      return task;
    }

    /** The vendored xterm runtime (UMD globals) + its stylesheet, loaded once. */
    function loadTerminalRuntime() {
      return Promise.all([
        loadChunk("xterm.js", () => (typeof window !== "undefined" ? window.Terminal : undefined)),
        loadChunk("addon-fit.js", () => (typeof window !== "undefined" ? window.FitAddon : undefined)),
        loadChunkStyle("xterm.css"),
      ]).then(([Terminal, FitAddon]) => {
        // The UMD globals differ: xterm's browser build exports the Terminal
        // class directly, while addon-fit exposes `{ FitAddon }`. Accept both
        // shapes so a vendor bump cannot silently disable the terminal.
        const TerminalCtor = typeof Terminal === "function" ? Terminal : Terminal && Terminal.Terminal;
        const FitAddonCtor = typeof FitAddon === "function" ? FitAddon : FitAddon && FitAddon.FitAddon;
        return typeof TerminalCtor === "function" && typeof FitAddonCtor === "function"
          ? { Terminal: TerminalCtor, FitAddon: FitAddonCtor }
          : undefined;
      });
    }

    function loadMarkdownRenderer() {
      return loadChunk(
        "markdown.js",
        () =>
          typeof window !== "undefined" && window.__wsrChunks__
            ? window.__wsrChunks__.markdown
            : undefined,
      );
    }

    function loadMermaidRuntime() {
      return loadChunk(
        "mermaid.min.js",
        () => (typeof window !== "undefined" ? window.mermaid : undefined),
      );
    }

    function extOf(path) {
      const base = baseName(path);
      const at = base.lastIndexOf(".");
      return at <= 0 ? "" : base.slice(at + 1).toLowerCase();
    }

    function readyWholeTextState(cached) {
      return { status: "ready", text: cached.text, lines: cached.lines, tooLarge: false, error: undefined };
    }

    /**
     * Read a WHOLE text file for the read-only preview. The host read is page
     * capped, so the read pages internally (readFullText) and the preview
     * scrolls; the old pager UI was removed by request. There is no line-count
     * refusal: large files rely on the preview's chunked / virtualized views.
     */
    function useWholeText(ctx, sessionId, path, reloadSeq, target) {
      const sessionRef = useRef(sessionId);
      sessionRef.current = sessionId;
      const workspaceId = regionSource.getSnapshot().workspaceId;
      const external = target !== null && target !== undefined && target.external === true;
      const hasCarrier = typeof sessionId === "string" && sessionId !== "";
      const carrierGate = external === true ? true : hasCarrier;
      // Cache-first initial state: a cached tab revisit paints its text on
      // the first commit instead of flashing "reading file…" for one frame.
      const [state, setState] = useState(() => {
        const cached = external || hasCarrier ? wholeTextCachePeek(wholeTextCacheKey(path, target, workspaceId)) : undefined;
        return cached !== undefined
          ? readyWholeTextState(cached)
          : { status: "loading", text: "", lines: 0, tooLarge: false, error: undefined };
      });
      useEffect(() => {
        let alive = true;
        const controller = new AbortController();
        const activeSession = sessionRef.current;
        const isExternal = target !== null && target !== undefined && target.external === true;
        const files = workspaceFilesOf(ctx);
        if (!isExternal && (files === undefined || activeSession === null || activeSession === undefined)) {
          setState({ status: "error", text: "", lines: 0, tooLarge: false, error: "no-carrier" });
          return () => controller.abort();
        }
        // Cache hit: a tab revisit / column remount paints instantly (the
        // cache is invalidated by save / reload / refresh / focus / rebind).
        const cacheKey = wholeTextCacheKey(path, target, workspaceId);
        const cached = wholeTextCacheGet(cacheKey);
        if (cached !== undefined) {
          setState((previous) =>
            previous.status === "ready" &&
            previous.text === cached.text &&
            previous.lines === cached.lines &&
            previous.tooLarge === false &&
            previous.error === undefined
              ? previous
              : readyWholeTextState(cached),
          );
          return () => {
            alive = false;
          };
        }
        setState({ status: "loading", text: "", lines: 0, tooLarge: false, error: undefined });
        // First-page fast paint (feedback #2): the preview shows page 1 the
        // moment it lands and the rest of the file streams in behind it.
        let paintedFirst = false;
        readFullText(ctx, activeSession, path, target, (page) => {
          if (paintedFirst || !alive || controller.signal.aborted) return;
          paintedFirst = true;
          setState({ status: "ready", text: page.text, lines: page.lines, tooLarge: false, error: undefined });
        })
          .then((full) => {
            if (!alive || controller.signal.aborted) return;
            if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
            if (full.ok !== true) {
              const tooLarge = full.error === "too-large";
              setState({ status: tooLarge ? "too-large" : "error", text: "", lines: 0, tooLarge, error: tooLarge ? undefined : full.error });
              return;
            }
            wholeTextCacheSet(cacheKey, { text: full.text, lines: full.lines });
            setState({ status: "ready", text: full.text, lines: full.lines, tooLarge: false, error: undefined });
          })
          .catch((error) => {
            if (!alive || controller.signal.aborted) return;
            if (regionSource.getSnapshot().workspaceId !== workspaceId) return;
            setState({ status: "error", text: "", lines: 0, tooLarge: false, error: errorMessage(error) });
          });
        return () => {
          alive = false;
          controller.abort();
        };
      }, [ctx, workspaceId, path, reloadSeq, target, carrierGate]);
      return state;
    }

    /**
     * One page of an EXTERNAL file through its host handle. The host resolves
     * the handle to the single absolute path it was minted for, so a workspace
     * file and an outside file are read with the same page shape and the same
     * eof semantics — which is what lets every viewer stay source-agnostic.
     */
    async function readExternalPage(token, offset, limit) {
      const response = await fetch("/workspace-region/res/read", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ token, offset, limit }),
      });
      let payload;
      try {
        payload = await response.json();
      } catch (_unavailable) {
        throw new Error("server returned a non-JSON response");
      }
      if (payload === null || typeof payload !== "object" || payload.ok !== true) {
        const message =
          payload && payload.error && typeof payload.error.message === "string"
            ? payload.error.message
            : `request failed (${response.status})`;
        const error = new Error(message);
        error.code = payload && payload.error && payload.error.code ? payload.error.code : String(response.status);
        throw error;
      }
      return payload;
    }

    /**
     * Fallback workspace page read through our own host route (same page
     * shape and containment checks): the host provider caps a page at 2 MiB,
     * which makes a single line/block larger than that unreadable through
     * `workspaceFiles.read`; our route reads the file directly and slices by
     * lines without a byte cap, so large files/single long lines still open.
     */
    async function readWorkspacePage(sessionId, path, offset, limit) {
      const response = await fetch("/workspace-region/res/read", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ sessionId, path: wirePath(path), offset, limit }),
      });
      let payload;
      try {
        payload = await response.json();
      } catch (_unavailable) {
        throw new Error("server returned a non-JSON response");
      }
      if (payload === null || typeof payload !== "object" || payload.ok !== true) {
        const message =
          payload && payload.error && typeof payload.error.message === "string"
            ? payload.error.message
            : `request failed (${response.status})`;
        const error = new Error(message);
        error.code = payload && payload.error && payload.error.code ? payload.error.code : String(response.status);
        throw error;
      }
      return payload;
    }

    /**
     * Save a text draft (workspace `{sessionId, path}` or external `{token}`):
     * small drafts keep the single `fs/save` JSON request; drafts over the
     * conservative JSON-safe threshold use the chunked save session
     * (`saveBegin → saveChunk* → saveCommit`) so each request body stays below
     * the shared 8 MiB JSON cap while the host still writes atomically and
     * preserves the CRLF / expectedMtimeMs conflict contract.
     */
    async function saveTextContent(targetFields, content, expectedMtimeMs) {
      if (typeof content !== "string") throw new Error("content must be a string");
      const payload = { ...targetFields };
      if (typeof expectedMtimeMs === "number") payload.expectedMtimeMs = expectedMtimeMs;
      if (content.length <= SAVE_CHUNK_CHARS) {
        payload.content = content;
        return fsApi("save", payload);
      }
      const begin = await fsApi("saveBegin", payload);
      const saveId = begin && typeof begin.saveId === "string" ? begin.saveId : "";
      if (saveId === "") throw new Error("server returned no save session id");
      let index = 0;
      try {
        for (let offset = 0; offset < content.length; offset += SAVE_CHUNK_CHARS) {
          await fsApi("saveChunk", {
            saveId,
            index,
            content: content.slice(offset, offset + SAVE_CHUNK_CHARS),
          });
          index += 1;
        }
        return await fsApi("saveCommit", { saveId });
      } catch (error) {
        try {
          await fsApi("saveAbort", { saveId });
        } catch (_ignored) {
          /* best-effort cleanup; the host also expires abandoned sessions */
        }
        throw error;
      }
    }

    /** Write an EXTERNAL file, with the same mtime-conflict contract as save. */
    async function saveExternal(token, content, expectedMtimeMs) {
      return saveTextContent({ token }, content, expectedMtimeMs);
    }

    /** The instance's read handle, when it is an external tab. */
    function externalTokenOf(row) {
      return row !== null && row !== undefined && row.external === true && typeof row.token === "string"
        ? row.token
        : undefined;
    }

    /**
     * Stable `{ external: true, token }` source object per host token. A fresh
     * object on every FileTabBody render used to make `useWholeText` (whose
     * effect depends on `target`) reload external tabs whenever git status or
     * window focus re-rendered the column.
     */
    const viewerSourceCache = new Map();
    function viewerSourceOf(row) {
      if (row === null || row === undefined || row.external !== true) return undefined;
      const token = row.token;
      let source = viewerSourceCache.get(token);
      if (source === undefined) {
        source = { external: true, token: token };
        viewerSourceCache.set(token, source);
        while (viewerSourceCache.size > 64) {
          const oldest = viewerSourceCache.keys().next();
          if (oldest.done === true) break;
          viewerSourceCache.delete(oldest.value);
        }
      }
      return source;
    }

    /**
     * Whole-text LRU (feedback #2/#6): switching back to a tab, or remounting
     * the whole column (collapse/expand of the fourth bar), re-serves the last
     * complete read instead of re-paging the file. Entries are invalidated on
     * save, manual reload, tree refresh, window focus and workspace switch —
     * the same moments the preview would re-read anyway.
     */
    const WHOLE_TEXT_CACHE_MAX = 8;
    const wholeTextCache = new Map();
    function wholeTextCacheKey(path, target, workspaceId) {
      const external = target !== null && target !== undefined && target.external === true;
      const token = external ? externalTokenOf(target) : undefined;
      if (external) return `token:${String(token)}`;
      // Keyed by the workbench workspace, never by the carrier session: a
      // session-list update that changes the carrier must not miss the cache
      // (or make the editor reset).
      const scope = typeof workspaceId === "string" && workspaceId !== "" ? workspaceId : "no-workspace";
      return `${scope}\u0000${String(path)}`;
    }
    function wholeTextCachePeek(key) {
      return wholeTextCache.get(key);
    }
    function wholeTextCacheGet(key) {
      const hit = wholeTextCache.get(key);
      if (hit === undefined) return undefined;
      // LRU touch: a re-read key becomes the most recent.
      wholeTextCache.delete(key);
      wholeTextCache.set(key, hit);
      return hit;
    }
    function wholeTextCacheSet(key, value) {
      wholeTextCache.delete(key);
      wholeTextCache.set(key, value);
      while (wholeTextCache.size > WHOLE_TEXT_CACHE_MAX) {
        const oldest = wholeTextCache.keys().next();
        if (oldest.done === true) break;
        wholeTextCache.delete(oldest.value);
      }
    }
    function invalidateWholeText(path, target, workspaceId) {
      wholeTextCache.delete(wholeTextCacheKey(path, target, workspaceId));
    }
    function clearWholeTextCache() {
      wholeTextCache.clear();
    }

    /**
     * Read a WHOLE text file, from EITHER source. `target` is
     * `{ external: true, token }` for a tab opened from a full path, or a
     * workspace-relative path. Both page the same way, so the viewers, the
     * editor and the size guard never need to know which one they were handed.
     * `onPage` (optional) is called after each page lands — the preview uses
     * it to paint the FIRST page immediately instead of waiting for the whole
     * file (a 50k-line file used to pay up to 25 sequential round trips
     * before its first frame).
     */
    async function readFullText(ctx, sessionId, path, target, onPage) {
      const external = target !== null && target !== undefined && target.external === true;
      const token = external ? externalTokenOf(target) : undefined;
      const files = workspaceFilesOf(ctx);
      if (!external && (files === undefined || sessionId === null || sessionId === undefined)) {
        return { ok: false, error: "no-carrier" };
      }
      if (external && token === undefined) return { ok: false, error: "unknown-token" };
      let offset = 1;
      let totalLines = 0;
      let fullText = "";
      let pageCount = 0;
      const limit = 2000;
      for (;;) {
        let unwrapped;
        if (external) {
          try {
            const page = await readExternalPage(token, offset, limit);
            unwrapped = { ok: true, value: page };
          } catch (error) {
            return { ok: false, error: errorMessage(error) };
          }
        } else {
          const result = await files.read(sessionId, wirePath(path), { offset, limit }, undefined);
          unwrapped = unwrapRemote(result);
          if (!unwrapped.ok && /\bbyte cap\b/i.test(errorMessage(unwrapped.error))) {
            try {
              const page = await readWorkspacePage(sessionId, path, offset, limit);
              unwrapped = { ok: true, value: page };
            } catch (fallbackError) {
              unwrapped = { ok: false, error: errorMessage(fallbackError) };
            }
          }
        }
        if (!unwrapped.ok) return { ok: false, error: unwrapped.error };
        const page = unwrapped.value || {};
        const text = typeof page.text === "string" ? page.text : "";
        const lines = typeof page.lines === "number" ? page.lines : 0;
        // One page carries its lines joined by "\n" WITHOUT a trailing newline
        // (`cutPage`), so a following page must be separated by one. Joining
        // pages with "" merged the last line of every 2000-line page into the
        // first line of the next one (and shifted every preview line number
        // after the first page boundary). If a provider already ended a page
        // with "\n", do not double it.
        if (pageCount > 0 && !fullText.endsWith("\n")) fullText += "\n";
        fullText += text;
        pageCount += 1;
        totalLines += lines;
        if (typeof onPage === "function") onPage({ text: fullText, lines: totalLines });
        if (page.eof === true || lines === 0) break;
        offset += lines;
      }
      return { ok: true, text: fullText, lines: totalLines };
    }

    /**
     * Full-document text for a PREVIEW (HTML today): the HTML sandbox must get
     * the whole document, not the first 500-line page (feedback #7).
     */
    function useFullTextPreview(ctx, sessionId, path, reloadSeq, target) {
      const sessionRef = useRef(sessionId);
      sessionRef.current = sessionId;
      const workspaceId = regionSource.getSnapshot().workspaceId;
      const external = target !== null && target !== undefined && target.external === true;
      const hasCarrier = typeof sessionId === "string" && sessionId !== "";
      const carrierGate = external === true ? true : hasCarrier;
      const [state, setState] = useState({ status: "loading", text: "", lines: 0, error: undefined });
      useEffect(() => {
        let alive = true;
        const currentWorkspaceId = regionSource.getSnapshot().workspaceId;
        const activeSession = sessionRef.current;
        setState({ status: "loading", text: "", lines: 0, error: undefined });
        const isExternal = target !== null && target !== undefined && target.external === true;
        const files = workspaceFilesOf(ctx);
        if (!isExternal && (files === undefined || activeSession === null || activeSession === undefined)) {
          setState({ status: "error", text: "", lines: 0, error: "no-carrier" });
          return () => {
            alive = false;
          };
        }
        readFullText(ctx, activeSession, path, target)
          .then((full) => {
            if (!alive || regionSource.getSnapshot().workspaceId !== currentWorkspaceId) return;
            if (full.ok !== true) {
              setState({ status: "error", text: "", lines: 0, error: full.error });
              return;
            }
            setState({
              status: "ready",
              text: full.text,
              lines: full.lines,
              error: undefined,
            });
          })
          .catch((error) => {
            if (!alive || regionSource.getSnapshot().workspaceId !== currentWorkspaceId) return;
            setState({ status: "error", text: "", lines: 0, error: errorMessage(error) });
          });
        return () => {
          alive = false;
        };
      }, [ctx, workspaceId, path, reloadSeq, target, carrierGate]);
      return state;
    }

    /**
     * Shared editor state for every editable viewer (text / markdown / html /
     * jsonl): a full-document draft, the mtime-baseline save, the conflict
     * banner, the dirty registration and the save handler the three-option
     * close uses. Saves of large drafts use the host's chunked atomic save
     * session, so no line-count cap is needed to protect saves.
     */
    function useFileEditor(ctx, sessionId, path, key, t, target) {
      const prefs = useSource(null, prefsSource, (value) => value);
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState("");
      const [baseline, setBaseline] = useState(undefined);
      const [baselineText, setBaselineText] = useState("");
      const [saving, setSaving] = useState(false);
      const [saveError, setSaveError] = useState(null);
      const [conflict, setConflict] = useState(false);
      // When the last automatic save landed. The editor bar shows it so "did
      // auto-save actually run?" is answerable at a glance.
      const [lastSavedAt, setLastSavedAt] = useState(null);
      // Bumped after a save / reload so the viewer's PREVIEW re-reads the file
      // (feedback #1: after saving, the preview used to keep the stale page).
      const [reloadSeq, setReloadSeq] = useState(0);
      // The editor's load state: "idle" | "loading" | "ready" | "failed".
      // It is what lets the FIRST render know whether a draft exists, so edit
      // mode is never drawn (or saved) with an empty document.
      const [phase, setPhase] = useState("idle");
      const dirty = useSource(null, editorDirtySource, (value) => value[key] === true);
      // Source dispatch: an external tab reads/writes through its host handle,
      // a workspace tab through the workspace fs route. Everything below is
      // written once for both.
      const external = target !== null && target !== undefined && target.external === true;
      const token = external ? externalTokenOf(target) : undefined;
      const workspaceId = regionSource.getSnapshot().workspaceId;
      const statTarget = async () => {
        if (!external) return fsApi("stat", { sessionId, path });
        const page = await readExternalPage(token, 1, 1);
        return { mtimeMs: page.mtimeMs, bytes: page.bytes };
      };

      // Switching to ANOTHER FILE resets this editor. Switching to another TAB
      // in the same column does NOT unmount the viewer (the component is kept
      // alive), so the mode survives — that is the fix for "an edited markdown
      // tab came back as a preview after visiting another tab". Only a real
      // file/workspace change starts over; a carrier session change inside the
      // same workspace must not discard the draft.
      useEffect(() => {
        setEditing(false);
        setDraft("");
        setBaseline(undefined);
        setBaselineText("");
        setPhase("idle");
        setSaveError(null);
        setConflict(false);
        setLastSavedAt(null);
        setEditorDirty(key, false);
      }, [workspaceId, path, key]);

      // A closed/unmounted editor must not leave a stale dirty mark behind.
      useEffect(() => () => setEditorDirty(key, false), [key]);

      useEffect(() => {
        if (!editing) return;
        setEditorDirty(key, draft !== baselineText);
      }, [draft, baselineText, editing, key]);

      /**
       * Automatic entry into edit mode ("open in the editor"). It runs once per
       * mounted file, only when the load succeeded, and never fights the user:
       * a cancelled/finished session is remembered so it cannot reopen itself.
       */
      const autoTried = useRef(false);
      useEffect(() => {
        if (autoTried.current || editing || phase !== "idle") return;
        if (!autoEditApplies(path, prefs)) return;
        autoTried.current = true;
        void startEditRef.current();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [path, phase, prefs.mdPreview, prefs.autoEdit]);

      /**
       * Auto save: after a pause in typing, save the draft. Off by default for
       * an explicit "not yet" (the setting is on by default and says so), a
       * conflict is never auto-resolved, and a save already in flight is never
       * doubled.
       */
      const saveRefLazy = useRef(null);
      useEffect(() => {
        if (!editing || prefs.autoSave !== true) return undefined;
        if (draft === baselineText || conflict === true || saving === true || saveError !== null) return undefined;
        const timer = window.setTimeout(() => {
          // Keep edit mode: an automatic save is a background write, not the
          // user's "I am done" signal. (The old call exited edit mode, and the
          // ref was never assigned, so auto-save never actually ran.)
          if (typeof saveRefLazy.current === "function") void saveRefLazy.current({ keepEditing: true });
        }, 800);
        return () => window.clearTimeout(timer);
      }, [draft, baselineText, editing, prefs.autoSave, conflict, saving, saveError]);

      const startEdit = async () => {
        setPhase("loading");
        try {
          const info = await statTarget();
          const full = await readFullText(ctx, sessionId, path, target);
          if (full.ok !== true) {
            setSaveError(
              full.error === "too-large"
                ? localized(t, "file.edit.tooLarge", "文件过大，仅可分页查看。", "This file is too large to edit; it stays read-only.")
                : errorMessage(full.error),
            );
            return false;
          }
          setBaseline(typeof info.mtimeMs === "number" ? info.mtimeMs : undefined);
          setBaselineText(full.text);
          setDraft(full.text);
          setEditing(true);
          setPhase("ready");
          setSaveError(null);
          setConflict(false);
          return true;
        } catch (error) {
          setSaveError(errorMessage(error));
          setPhase("failed");
          return false;
        }
      };
      // The auto-edit effect can fire before `startEdit` is in scope on the
      // very first render, so it reaches the latest one through a ref.
      const startEditRef = useRef(startEdit);
      startEditRef.current = startEdit;
      const reloadFromDisk = async () => {
        try {
          const info = await statTarget();
          const full = await readFullText(ctx, sessionId, path, target);
          if (full.ok !== true) {
            setSaveError(errorMessage(full.error));
            return;
          }
          setBaseline(typeof info.mtimeMs === "number" ? info.mtimeMs : undefined);
          setBaselineText(full.text);
          setDraft(full.text);
          setConflict(false);
          setEditorDirty(key, false);
          setSaveError(null);
          // Fresh bytes replace whatever the whole-text cache holds.
          wholeTextCacheSet(wholeTextCacheKey(path, target, workspaceId), { text: full.text, lines: full.lines });
          setReloadSeq((value) => value + 1);
        } catch (error) {
          setSaveError(errorMessage(error));
        }
      };

      const save = async (options) => {
        if (saving) return false;
        // Automatic saves keep the editor open; a manual save is the user's
        // "done" signal and returns to preview as before.
        const keepEditing =
          options === true ||
          (options !== null && typeof options === "object" && options.keepEditing === true);
        setSaving(true);
        try {
          const result = external
            ? await saveExternal(token, draft, baseline)
            : await saveTextContent({ sessionId, path }, draft, baseline);
          setBaseline(typeof result.mtimeMs === "number" ? result.mtimeMs : undefined);
          setBaselineText(draft);
          setEditorDirty(key, false);
          if (!keepEditing) setEditing(false);
          setLastSavedAt(Date.now());
          setSaveError(null);
          setConflict(false);
          // The preview re-reads (feedback #1) from the FRESH text, not the
          // pre-save cache entry.
          wholeTextCacheSet(wholeTextCacheKey(path, target, workspaceId), {
            text: draft,
            lines: physicalTextLines(draft).length,
          });
          setReloadSeq((value) => value + 1);
          // Refresh the tree's Git badges after a write (§6.7).
          try {
            reloadGit(ctx, sessionId);
          } catch (_unavailable) {
            /* git is optional */
          }
          return true;
        } catch (error) {
          if (error && error.code === "fs-conflict") {
            setConflict(true);
            setSaveError(null);
          } else {
            setSaveError(errorMessage(error));
          }
          return false;
        } finally {
          setSaving(false);
        }
      };

      // The auto-save timer reaches the latest `save` through this ref (it is
// declared before `save`, and assigning it during render keeps it fresh).
      saveRefLazy.current = save;

      const cancelEdit = () => {
        setEditorDirty(key, false);
        setEditing(false);
        setSaveError(null);
        setConflict(false);
      };

      /** A user edit clears a previous auto-save error and re-arms the timer. */
      const setDraftFromEditor = (next) => {
        if (saveError !== null) setSaveError(null);
        setDraft(next);
      };

      // The close-confirm dialog asks through this handler (ref-kept so the
      // registration itself does not churn every render).
      const saveRef = useRef(save);
      saveRef.current = save;
      useEffect(() => {
        const handler = () => saveRef.current();
        editorSaveHandlers.set(key, handler);
        return () => {
          if (editorSaveHandlers.get(key) === handler) editorSaveHandlers.delete(key);
        };
      }, [key]);

      return {
        editing,
        draft,
        setDraft: setDraftFromEditor,
        saving,
        saveError,
        conflict,
        lastSavedAt,
        dirty,
        startEdit,
        save,
        cancelEdit,
        reloadFromDisk,
        setConflict,
        reloadSeq,
        phase,
        prefs,
      };
    }

    /**
     * Auto-save edit bar: a STATUS, not a pair of buttons. With auto-save on
     * there is nothing for the user to press — the only useful question is
     * "did it run?" — so Save/Cancel are replaced by the current phase and the
     * time of the last successful write.
     */
    function AutoSaveBar(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      let phase = "on";
      let text;
      if (props.conflict === true) {
        phase = "paused";
        text = localized(t, "file.autosave.paused", "自动保存已暂停（磁盘上的文件已更改）", "Auto-save paused (the file changed on disk)");
      } else if (typeof props.saveError === "string" && props.saveError !== "") {
        phase = "error";
        text = localized(t, "file.autosave.failed", "自动保存失败", "Auto-save failed");
      } else if (props.saving === true) {
        phase = "saving";
        text = localized(t, "file.autosave.saving", "正在自动保存…", "Auto-saving…");
      } else if (props.dirty === true) {
        phase = "pending";
        text = localized(t, "file.autosave.pending", "等待自动保存…", "Waiting to auto-save…");
      } else if (typeof props.lastSavedAt === "number" && props.lastSavedAt > 0) {
        phase = "saved";
        let time = "";
        try {
          time = new Date(props.lastSavedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          });
        } catch (_unsupported) {
          time = new Date(props.lastSavedAt).toTimeString().slice(0, 8);
        }
        text = formatTemplate(
          localized(t, "file.autosave.saved", "已自动保存 {time}", "Auto-saved {time}"),
          { time: time },
        );
      } else {
        text = localized(t, "file.autosave.on", "自动保存已开启", "Auto-save is on");
      }
      return h(
        "div",
        {
          className: "wsr-pager wsr-autosaveBar",
          "data-state": phase,
          role: "status",
          "aria-live": "polite",
          title: localized(
            t,
            "file.autosave.hint",
            "自动保存已开启；按 Ctrl+S 立即保存并保持编辑。",
            "Auto-save is on; press Ctrl+S to save now and keep editing.",
          ),
        },
        h("span", { className: "wsr-autosaveDot", "aria-hidden": "true" }),
        h("span", { className: "wsr-autosaveText" }, text),
      );
    }

    /**
     * In-file find (and optional replace) bar shared across code preview,
     * Markdown preview, JSONL preview and SourceEditor.
     *
     * Match-case (`Aa`) and regex (`.*`) sit inside the bar like VSCode. The
     * replace row is rendered ONLY when `canReplace` is true (edit mode) —
     * read-only previews stay find-only.
     */
    function FindBar(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const canReplace = props.canReplace === true;
      const [replaceOpen, setReplaceOpen] = useState(false);
      const inputRef = useRef(null);
      const focusTick = typeof props.focusTick === "number" ? props.focusTick : 0;
      // `autoFocus` only fires on mount. Pressing Ctrl+F again while the bar is
      // already open must still put the caret in the box (a second press should
      // never feel dead), and selecting the existing query matches VSCode:
      // typing replaces it instead of appending. The ref guard keeps ordinary
      // re-renders (typing in the content, resizing) from stealing focus.
      const lastFocusTickRef = useRef(0);
      useEffect(() => {
        if (focusTick <= 0 || focusTick === lastFocusTickRef.current) return undefined;
        lastFocusTickRef.current = focusTick;
        const input = inputRef.current;
        if (input === null || input === undefined) return undefined;
        if (typeof input.focus === "function") input.focus();
        if (typeof input.select === "function") input.select();
        return undefined;
      }, [focusTick]);
      const hasError = typeof props.error === "string" && props.error !== "";
      const caseTitle = localized(t, "file.find.matchCase", "区分大小写", "Match case");
      const regexTitle = localized(t, "file.find.regex", "使用正则表达式", "Use regular expression");
      const canApplyReplace =
        canReplace && props.value !== "" && !hasError && props.count > 0;
      return h(
        "div",
        { className: "wsr-findBar" },
        h(
          "div",
          { className: "wsr-findRow" },
          canReplace
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-searchFilter",
                  "data-pressed": replaceOpen || undefined,
                  "aria-expanded": replaceOpen,
                  "aria-label": localized(t, "file.find.replaceToggle", "展开 / 收起替换", "Toggle replace"),
                  title: localized(t, "file.find.replaceToggle", "展开 / 收起替换", "Toggle replace"),
                  onClick: () => setReplaceOpen((value) => !value),
                },
                h(WsrChevron, { size: 11, direction: replaceOpen ? "down" : "right" }),
              )
            : h(WsrSearchIcon, { size: 12 }),
          h("input", {
            className: "wsr-findInput",
            ref: inputRef,
            // The native search clear is the only clear control here (no themed
            // twin), so type="search" stays; autoFocus makes the shortcut land
            // in the input instead of requiring a second click.
            type: "search",
            autoFocus: true,
            value: props.value,
            "data-error": hasError || undefined,
            placeholder: localized(t, "file.find.placeholder", "在文件中查找…", "Find in file…"),
            "aria-label": localized(t, "file.find.placeholder", "在文件中查找…", "Find in file…"),
            onChange: (event) => props.onChange(event.target.value),
            onKeyDown: (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (event.shiftKey) props.onPrev();
                else props.onNext();
              } else if (event.key === "Escape") {
                event.preventDefault();
                props.onClose();
              }
            },
          }),
          typeof props.onToggleMatchCase === "function"
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-findOpt",
                  "data-opt": "case",
                  "data-pressed": props.matchCase === true || undefined,
                  "aria-pressed": props.matchCase === true,
                  "aria-label": caseTitle,
                  title: caseTitle,
                  onClick: props.onToggleMatchCase,
                },
                "Aa",
              )
            : null,
          typeof props.onToggleRegex === "function"
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-findOpt",
                  "data-opt": "regex",
                  "data-pressed": props.useRegex === true || undefined,
                  "aria-pressed": props.useRegex === true,
                  "aria-label": regexTitle,
                  title: regexTitle,
                  onClick: props.onToggleRegex,
                },
                ".*",
              )
            : null,
          hasError
            ? h(
                "span",
                { className: "wsr-findErr", title: props.error },
                localized(t, "file.find.regexError", "正则无效", "Invalid regex"),
              )
            : props.value !== ""
              ? h("span", { className: "wsr-findCount" }, props.count === 0 ? "0/0" : `${String(props.index + 1)}/${String(props.count)}`)
              : null,
          h(
            "button",
            { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.find.prev", "上一个", "Previous match"), title: localized(t, "file.find.prev", "上一个", "Previous match"), onClick: props.onPrev },
            h(WsrChevron, { size: 11, direction: "up" }),
          ),
          h(
            "button",
            { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.find.next", "下一个", "Next match"), title: localized(t, "file.find.next", "下一个", "Next match"), onClick: props.onNext },
            h(WsrChevron, { size: 11, direction: "down" }),
          ),
          h(
            "button",
            { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.find.close", "关闭查找", "Close find"), title: localized(t, "file.find.close", "关闭查找", "Close find"), onClick: props.onClose },
            h(WsrCloseIcon, { size: 11 }),
          ),
        ),
        canReplace && replaceOpen
          ? h(
              "div",
              { className: "wsr-findRow" },
              h("input", {
                className: "wsr-replaceInput",
                type: "text",
                value: typeof props.replaceValue === "string" ? props.replaceValue : "",
                placeholder: localized(t, "file.find.replacePlaceholder", "替换为…", "Replace with…"),
                "aria-label": localized(t, "file.find.replacePlaceholder", "替换为…", "Replace with…"),
                onChange: (event) => {
                  if (typeof props.onReplaceChange === "function") props.onReplaceChange(event.target.value);
                },
                onKeyDown: (event) => {
                  if (event.key === "Enter" && canApplyReplace) {
                    event.preventDefault();
                    if ((event.ctrlKey || event.metaKey) && event.altKey) {
                      if (typeof props.onReplaceAll === "function") props.onReplaceAll();
                    } else if (typeof props.onReplaceOne === "function") {
                      props.onReplaceOne();
                    }
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    props.onClose();
                  }
                },
              }),
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-replaceBtn",
                  disabled: !canApplyReplace,
                  onClick: () => {
                    if (typeof props.onReplaceOne === "function") props.onReplaceOne();
                  },
                },
                localized(t, "file.find.replaceOne", "替换", "Replace"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-replaceBtn",
                  disabled: !canApplyReplace,
                  onClick: () => {
                    if (typeof props.onReplaceAll === "function") props.onReplaceAll();
                  },
                },
                localized(t, "file.find.replaceAll", "全部替换", "Replace all"),
              ),
            )
          : null,
      );
    }

    /**
     * Go-to-physical-line input bar: a small sibling of FindBar (own state;
     * the two never drive each other). Enter jumps, Esc / the close button
     * dismisses and returns focus to the pane.
     */
    function GoToLineBar(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const inputRef = useRef(null);
      const barRef = useRef(null);
      const focusTick = typeof props.focusTick === "number" ? props.focusTick : 0;
      const lastFocusTickRef = useRef(0);
      useEffect(() => {
        if (focusTick <= 0 || focusTick === lastFocusTickRef.current) return undefined;
        lastFocusTickRef.current = focusTick;
        const input = inputRef.current;
        if (input === null || input === undefined) return undefined;
        if (typeof input.focus === "function") input.focus();
        if (typeof input.select === "function") input.select();
        return undefined;
      }, [focusTick]);
      const lineCount = typeof props.lineCount === "number" && props.lineCount > 0 ? Math.floor(props.lineCount) : 1;
      const hasError = typeof props.error === "string" && props.error !== "";
      const label = localized(t, "file.goToLine.placeholder", "跳转到物理行…", "Go to physical line…");
      const dismiss = () => {
        focusPaneHost(barRef.current);
        if (typeof props.onClose === "function") props.onClose();
      };
      return h(
        "div",
        { className: "wsr-findBar wsr-goToLineBar", ref: barRef, "data-wsr-go-to-line": "true" },
        h(
          "div",
          { className: "wsr-findRow" },
          h("span", { className: "wsr-goToLineLabel", "aria-hidden": "true" }, "#"),
          h("input", {
            className: "wsr-findInput wsr-goToLineInput",
            ref: inputRef,
            type: "text",
            inputMode: "numeric",
            autoFocus: true,
            value: typeof props.value === "string" ? props.value : "",
            "data-error": hasError || undefined,
            placeholder: label,
            "aria-label": localized(t, "file.goToLine.inputLabel", "物理行号", "Physical line number"),
            onChange: (event) => {
              if (typeof props.onChange === "function") props.onChange(event.target.value);
            },
            onKeyDown: (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (typeof props.onSubmit === "function") props.onSubmit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                dismiss();
              }
            },
          }),
          h("span", { className: "wsr-goToLineRange", "aria-hidden": "true" }, `1–${lineCount}`),
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn",
              "aria-label": localized(t, "file.goToLine.close", "关闭行跳转", "Close go to line"),
              title: localized(t, "file.goToLine.close", "关闭行跳转", "Close go to line"),
              onClick: dismiss,
            },
            h(WsrCloseIcon, { size: 11 }),
          ),
        ),
        hasError
          ? h(
              "div",
              { className: "wsr-findRow" },
              h(
                "span",
                { className: "wsr-findErr" },
                formatTemplate(
                  localized(t, "file.goToLine.invalid", "请输入 1–{max} 的行号", "Enter a line from 1 to {max}"),
                  { max: lineCount },
                ),
              ),
            )
          : null,
      );
    }

    // ---- physical line jump (Ctrl+G) ------------------------------------
    // The number the user types is the 1-based PHYSICAL line in the source
    // file, not a wrapped visual row. Long-line soft wrap turns one line into
    // several rows, but the jump still targets the source line that owns them.

    /** Number of physical lines: empty text has none; a trailing \n adds one. */
    function lineCountOfText(text) {
      if (typeof text !== "string" || text.length === 0) return 0;
      // Counted in place: a 14k-line file would otherwise allocate a 14k-entry
      // array on every keystroke / render just to read its length.
      let count = 1;
      let at = text.indexOf("\n");
      while (at !== -1) {
        count += 1;
        at = text.indexOf("\n", at + 1);
      }
      return count;
    }

    /** 1-based physical line containing a 0-based character offset in `text`. */
    function lineOfTextOffset(text, offset) {
      if (typeof text !== "string" || text.length === 0) return 1;
      const limit = typeof offset === "number" && Number.isFinite(offset) ? Math.min(Math.max(0, offset), text.length) : 0;
      let line = 1;
      let at = text.indexOf("\n");
      while (at !== -1 && at < limit) {
        line += 1;
        at = text.indexOf("\n", at + 1);
      }
      return line;
    }

    /**
     * Physical lines of a preview as the file owns them: CRLF / CR / LF all
     * end a line without becoming line content, a trailing terminator ends
     * the last line instead of opening a new one, and the host's authoritative
     * `lines` count keeps a trailing empty physical line (which DSH encodes
     * as a trailing "\n" in the joined page text) from being dropped.
     */
    function physicalTextLines(text, authoritative) {
      const source = typeof text === "string" ? text : "";
      const target =
        typeof authoritative === "number" && Number.isFinite(authoritative) && authoritative >= 0
          ? Math.floor(authoritative)
          : undefined;
      if (source === "") {
        return target === undefined || target === 0 ? [] : Array.from({ length: target }, () => "");
      }
      const lines = source.split(/\r\n|\r|\n/);
      if (lines.length > 0 && (source.endsWith("\n") || source.endsWith("\r"))) lines.pop();
      if (target !== undefined) {
        while (lines.length < target) lines.push("");
      }
      return lines;
    }

    /**
     * Group physical lines for content-visibility chunks (the per-row source
     * of the large-preview renderer). Each chunk carries its own lines so the
     * gutter number and the wrapped text share one grid row.
     */
    function buildCodeRowChunks(lines, wrap) {
      const source = Array.isArray(lines) ? lines : [];
      const chunks = [];
      for (let start = 0; start < source.length; start += CODE_CHUNK_LINES) {
        const end = Math.min(source.length, start + CODE_CHUNK_LINES);
        const slice = source.slice(start, end);
        let estimate = 0;
        if (wrap === true) {
          for (const line of slice) estimate += Math.max(1, Math.ceil(line.length / 72)) * 18;
        } else {
          estimate = slice.length * 18;
        }
        chunks.push({
          startLine: start + 1,
          endLine: end,
          lines: slice,
          estimate: Math.max(18, estimate),
        });
      }
      return chunks;
    }

    /** The textarea's own LF-normalized view of a draft (CRLF / CR → LF). */
    function textareaDisplayText(text) {
      return typeof text === "string" ? text.replace(/\r\n?/g, "\n") : "";
    }

    /** Prefix sums of per-physical-line visual row counts: prefix[i] = rows before i. */
    function buildRowPrefix(rows) {
      const prefix = new Array(rows.length + 1);
      prefix[0] = 0;
      let total = 0;
      for (let index = 0; index < rows.length; index += 1) {
        const count = rows[index] > 0 ? rows[index] : 1;
        total += count;
        prefix[index + 1] = total;
      }
      return prefix;
    }

    /** Raw character offset where 1-based physical `line` starts (clamped). */
    function rawLineStartOffset(text, line) {
      if (typeof text !== "string" || text.length === 0) return 0;
      const total = lineCountOfText(text);
      const target = Math.max(1, Math.min(Math.floor(Number(line) || 1), total));
      let offset = 0;
      for (let current = 1; current < target; current += 1) {
        const next = text.indexOf("\n", offset);
        if (next === -1) return text.length;
        offset = next + 1;
      }
      return offset;
    }

    /** Parse the go-to-line box: positive integers only; null when invalid. */
    function parseLineNumberInput(value) {
      const raw = typeof value === "string" ? value.trim() : "";
      if (!/^\d+$/.test(raw)) return null;
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return null;
      return parsed;
    }

    function lineHeightOfElement(element) {
      try {
        if (
          element !== null &&
          element !== undefined &&
          typeof window !== "undefined" &&
          window !== null &&
          typeof window.getComputedStyle === "function"
        ) {
          const value = Number.parseFloat(window.getComputedStyle(element).lineHeight);
          if (Number.isFinite(value) && value > 0) return value;
        }
      } catch (_unavailable) {
        /* fall through to the CSS default */
      }
      return 18;
    }

    /** Move DOM focus to the pane host so the column shortcut stays reachable. */
    function focusPaneHost(node) {
      try {
        const host =
          node !== null && node !== undefined && typeof node.closest === "function"
            ? node.closest("[data-pane-index]")
            : null;
        if (host !== null && typeof host.focus === "function") host.focus({ preventScroll: true });
      } catch (_unavailable) {
        /* focusing is best effort */
      }
    }

    /** The text node + local offset containing a document offset under `root`. */
    function textNodeAtOffset(root, offset) {
      if (root === null || root === undefined) return null;
      const target = Math.max(0, offset);
      try {
        if (typeof document !== "undefined" && document !== null && typeof document.createTreeWalker === "function") {
          const walker = document.createTreeWalker(
            root,
            typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4,
            null,
          );
          let remaining = target;
          let last = null;
          let node = walker.nextNode();
          while (node !== null) {
            const value = typeof node.nodeValue === "string" ? node.nodeValue : "";
            if (remaining <= value.length) return { node: node, offset: remaining };
            remaining -= value.length;
            last = node;
            node = walker.nextNode();
          }
          if (last !== null) {
            return { node: last, offset: typeof last.nodeValue === "string" ? last.nodeValue.length : 0 };
          }
        }
      } catch (_unavailable) {
        /* DOM unavailable (smoke) */
      }
      return null;
    }

    /**
     * Scroll the read-only code pane to a physical line. A DOM Range anchored
     * at the line's first character gives the real visual row even when soft
     * wrap put the physical line several rows down (the old `(line - 1) * 18`
     * formula only worked with wrap off).
     */
    function scrollCodeToPhysicalLine(box, line) {
      if (box === null || box === undefined) return false;
      const number = Math.floor(Number(line));
      if (!Number.isFinite(number) || number < 1) return false;
      const lineHeight = lineHeightOfElement(box);
      const center = Math.max(0, (box.clientHeight - lineHeight) / 2);
      // Row-based preview: each physical line owns one row, so the row's
      // real box is the exact target however many visual rows soft wrap gave
      // it. Chunked previews may still be on their intrinsic-size hint until
      // measured; forcing the target chunk visible lays it out first, then the
      // next frames refine after neighbouring chunks swap hint for height.
      try {
        if (typeof box.querySelector === "function") {
          const row = box.querySelector(`.wsr-codeRow[data-line="${number}"]`);
          if (row !== null && row !== undefined) {
            const chunk = typeof row.closest === "function" ? row.closest(".wsr-codeChunk") : null;
            if (chunk !== null && chunk !== undefined && chunk.style) chunk.style.contentVisibility = "visible";
            const place = () => {
              try {
                const boxRect = box.getBoundingClientRect();
                const rowRect = row.getBoundingClientRect();
                const delta = rowRect.top - boxRect.top - center;
                if (Number.isFinite(delta)) box.scrollTop = Math.max(0, box.scrollTop + delta);
              } catch (_unavailable) {
                /* keep the first placement */
              }
            };
            place();
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => {
                place();
                requestAnimationFrame(place);
              });
            }
            return true;
          }
        }
      } catch (_unavailable) {
        /* fall through to the text-range path */
      }
      let chunked = null;
      try {
        chunked = typeof box.querySelector === "function" ? box.querySelector(".wsr-codeChunk") : null;
      } catch (_unavailable) {
        chunked = null;
      }
      if (chunked !== null) return scrollChunkedCodeToPhysicalLine(box, number, lineHeight, center);
      let textEl = null;
      try {
        textEl = typeof box.querySelector === "function" ? box.querySelector(".wsr-codeText") : null;
      } catch (_unavailable) {
        textEl = null;
      }
      const content = textEl !== null && typeof textEl.textContent === "string" ? textEl.textContent : "";
      if (
        content === "" ||
        typeof document === "undefined" ||
        document === null ||
        typeof document.createRange !== "function"
      ) {
        box.scrollTop = Math.max(0, (number - 1) * lineHeight - center);
        return true;
      }
      const target = Math.min(number, lineCountOfText(content));
      const start = rawLineStartOffset(content, target);
      try {
        const newlineAt = content.indexOf("\n", start);
        const lineEnd = newlineAt === -1 ? content.length : newlineAt;
        let rect = null;
        if (lineEnd > start) {
          const info = textNodeAtOffset(textEl, start);
          if (info !== null) {
            const range = document.createRange();
            range.setStart(info.node, info.offset);
            range.setEnd(info.node, Math.min(info.offset + 1, (info.node.nodeValue || "").length));
            const candidate = range.getBoundingClientRect();
            if (candidate !== null && candidate !== undefined && (candidate.height > 0 || candidate.width > 0)) {
              rect = candidate;
            }
          }
        }
        if (rect === null && start > 0) {
          // An empty physical line has no glyph: anchor to the previous line's
          // last visual row + one line height.
          const prevInfo = textNodeAtOffset(textEl, start - 1);
          if (prevInfo !== null) {
            const prevRange = document.createRange();
            prevRange.setStart(prevInfo.node, prevInfo.offset);
            prevRange.setEnd(prevInfo.node, Math.min(prevInfo.offset + 1, (prevInfo.node.nodeValue || "").length));
            const prevRect = prevRange.getBoundingClientRect();
            if (prevRect !== null && prevRect !== undefined && (prevRect.height > 0 || prevRect.width > 0)) {
              rect = { top: prevRect.top + lineHeight, height: lineHeight };
            }
          }
        }
        if (rect !== null && typeof box.getBoundingClientRect === "function") {
          const boxRect = box.getBoundingClientRect();
          const contentTop = box.scrollTop + (rect.top - boxRect.top);
          box.scrollTop = Math.max(0, contentTop - center);
          return true;
        }
      } catch (_unavailable) {
        /* fall through to the row-height approximation */
      }
      box.scrollTop = Math.max(0, (target - 1) * lineHeight - center);
      return true;
    }

    /**
     * Chunked-preview target for scrollCodeToPhysicalLine: locate the chunk
     * holding the physical line, force just that chunk to lay out (so the
     * Range has a real box), then scroll and refine over the next frames while
     * neighbouring chunks swap their height hint for measured heights.
     */
    function scrollChunkedCodeToPhysicalLine(box, number, lineHeight, center) {
      let chunks = null;
      try {
        chunks = typeof box.querySelectorAll === "function" ? box.querySelectorAll(".wsr-codeChunk") : null;
      } catch (_unavailable) {
        chunks = null;
      }
      if (chunks === null || chunks.length === 0) return false;
      let targetChunk = null;
      let startLine = 1;
      for (const chunk of chunks) {
        const startAttr = typeof chunk.getAttribute === "function" ? chunk.getAttribute("data-line-start") : null;
        const endAttr = typeof chunk.getAttribute === "function" ? chunk.getAttribute("data-line-end") : null;
        const start = Number.parseInt(startAttr === null || startAttr === undefined ? "" : startAttr, 10);
        const end = Number.parseInt(endAttr === null || endAttr === undefined ? "" : endAttr, 10);
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (number >= start && number <= end) {
          targetChunk = chunk;
          startLine = start;
          break;
        }
      }
      if (targetChunk === null) return false;
      const cell =
        typeof targetChunk.querySelector === "function" ? targetChunk.querySelector(".wsr-codeText") : null;
      try {
        targetChunk.style.contentVisibility = "visible";
      } catch (_unavailable) {
        /* older engine: chunk stays content-visibility:auto */
      }
      let relativeTop = Math.max(0, number - startLine) * lineHeight;
      try {
        if (
          cell !== null &&
          typeof document !== "undefined" &&
          document !== null &&
          typeof document.createRange === "function"
        ) {
          const content = typeof cell.textContent === "string" ? cell.textContent : "";
          const localStart = rawLineStartOffset(content, number - startLine + 1);
          const newlineAt = content.indexOf("\n", localStart);
          const lineEnd = newlineAt === -1 ? content.length : newlineAt;
          let rect = null;
          if (lineEnd > localStart) {
            const info = textNodeAtOffset(cell, localStart);
            if (info !== null) {
              const range = document.createRange();
              range.setStart(info.node, info.offset);
              range.setEnd(info.node, Math.min(info.offset + 1, (info.node.nodeValue || "").length));
              const candidate = range.getBoundingClientRect();
              if (candidate !== null && candidate !== undefined && (candidate.height > 0 || candidate.width > 0)) {
                rect = candidate;
              }
            }
          }
          if (rect === null && localStart > 0) {
            const prev = textNodeAtOffset(cell, localStart - 1);
            if (prev !== null) {
              const prevRange = document.createRange();
              prevRange.setStart(prev.node, prev.offset);
              prevRange.setEnd(prev.node, Math.min(prev.offset + 1, (prev.node.nodeValue || "").length));
              const candidate = prevRange.getBoundingClientRect();
              if (candidate !== null && candidate !== undefined && (candidate.height > 0 || candidate.width > 0)) {
                rect = { top: candidate.top + lineHeight, height: lineHeight };
              }
            }
          }
          if (rect !== null) {
            const chunkRect = targetChunk.getBoundingClientRect();
            relativeTop = rect.top - chunkRect.top;
          }
        }
      } catch (_unavailable) {
        /* keep the per-line approximation */
      }
      let chunkTop = 0;
      let boxTop = 0;
      try {
        chunkTop = targetChunk.getBoundingClientRect().top;
        boxTop = box.getBoundingClientRect().top;
      } catch (_unavailable) {
        chunkTop = 0;
        boxTop = 0;
      }
      box.scrollTop = Math.max(0, box.scrollTop + (chunkTop - boxTop) + relativeTop - center);
      const refine = () => {
        try {
          if (cell === null || typeof cell.getBoundingClientRect !== "function") return;
          const cellRect = cell.getBoundingClientRect();
          const boxRect = box.getBoundingClientRect();
          const delta = cellRect.top - boxRect.top + relativeTop - center;
          if (Number.isFinite(delta) && Math.abs(delta) > 1) {
            box.scrollTop = Math.max(0, box.scrollTop + delta);
          }
        } catch (_unavailable) {
          /* best effort: initial estimate already moved the view */
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          refine();
          requestAnimationFrame(refine);
        });
      }
      return true;
    }

    /** Offset of a textarea caret inside a hidden mirror with the same wrap. */
    function textareaValueOffsetTop(area, value, offset) {
      if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") {
        return null;
      }
      try {
        const view = typeof window !== "undefined" && window !== null ? window : null;
        const computed =
          view !== null && typeof view.getComputedStyle === "function" ? view.getComputedStyle(area) : null;
        if (computed === null) return null;
        const mirror = document.createElement("div");
        const style = mirror.style;
        style.position = "absolute";
        style.top = "0";
        style.left = "-99999px";
        style.visibility = "hidden";
        style.pointerEvents = "none";
        style.boxSizing = "border-box";
        style.width = `${Math.max(0, area.clientWidth)}px`;
        style.whiteSpace = area.wrap === "off" ? "pre" : "pre-wrap";
        style.overflowWrap = "anywhere";
        style.fontFamily = computed.fontFamily;
        style.fontSize = computed.fontSize;
        style.fontWeight = computed.fontWeight;
        style.fontStyle = computed.fontStyle;
        style.lineHeight = computed.lineHeight;
        style.letterSpacing = computed.letterSpacing;
        style.tabSize = computed.tabSize;
        style.paddingTop = computed.paddingTop;
        style.paddingRight = computed.paddingRight;
        style.paddingBottom = computed.paddingBottom;
        style.paddingLeft = computed.paddingLeft;
        mirror.textContent = value.slice(0, offset);
        const marker = document.createElement("span");
        marker.textContent = "\u200b";
        mirror.appendChild(marker);
        const parent = document.body || document.documentElement;
        if (parent === null || parent === undefined || typeof parent.appendChild !== "function") return null;
        parent.appendChild(mirror);
        const mirrorRect = mirror.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();
        parent.removeChild(mirror);
        const top = markerRect.top - mirrorRect.top;
        return Number.isFinite(top) ? top : null;
      } catch (_unavailable) {
        return null;
      }
    }

    /** Jump the editor textarea to a physical line: caret at col 1 + scroll. */
    function jumpTextareaToLine(area, rawText, line) {
      if (area === null || area === undefined) return false;
      const source = typeof rawText === "string" ? rawText : typeof area.value === "string" ? area.value : "";
      const total = lineCountOfText(source);
      const number = Math.floor(Number(line));
      const target = Math.max(1, Math.min(Number.isFinite(number) ? number : 1, Math.max(1, total)));
      const rawStart = rawLineStartOffset(source, target);
      const normalized = typeof area.value === "string" ? area.value : source.replace(/\r\n/g, "\n");
      const start = Math.max(0, Math.min(textareaOffsetOf(source, rawStart), normalized.length));
      const lineHeight = lineHeightOfElement(area);
      const measured = textareaValueOffsetTop(area, normalized, start);
      if (typeof area.focus === "function") area.focus();
      if (typeof area.setSelectionRange === "function") area.setSelectionRange(start, start);
      let paddingTop = 0;
      try {
        const view = typeof window !== "undefined" && window !== null ? window : null;
        if (view !== null && typeof view.getComputedStyle === "function") {
          paddingTop = Number.parseFloat(view.getComputedStyle(area).paddingTop) || 0;
        }
      } catch (_unavailable) {
        paddingTop = 0;
      }
      const top = measured !== null ? measured : paddingTop + (target - 1) * lineHeight;
      area.scrollTop = Math.max(0, top - Math.max(0, (area.clientHeight - lineHeight) / 2));
      return true;
    }

    /** Rendered markdown block containing a source physical line (chunk attrs). */
    function markdownBlockForPhysicalLine(root, line) {
      if (root === null || root === undefined || typeof root.querySelectorAll !== "function") return null;
      if (typeof line !== "number" || !Number.isFinite(line)) return null;
      const nodes = root.querySelectorAll("[data-src-line]");
      let before = null;
      let beforeLine = -Infinity;
      let after = null;
      let afterLine = Infinity;
      for (const node of nodes) {
        const attr = typeof node.getAttribute === "function" ? node.getAttribute("data-src-line") : null;
        const at = Number.parseInt(attr === null ? "" : attr, 10);
        if (!Number.isFinite(at)) continue;
        if (at <= line && at > beforeLine) {
          before = node;
          beforeLine = at;
        }
        if (at >= line && at < afterLine) {
          after = node;
          afterLine = at;
        }
      }
      return before !== null ? before : after;
    }

    function scrollMarkdownToPhysicalLine(root, line) {
      const block = markdownBlockForPhysicalLine(root, line);
      if (block === null) return false;
      try {
        if (typeof block.scrollIntoView === "function") {
          block.scrollIntoView({ block: "center", inline: "nearest" });
        }
        return true;
      } catch (_unavailable) {
        return false;
      }
    }

    function scrollJsonlToPhysicalLine(root, line) {
      if (root === null || root === undefined || typeof root.querySelectorAll !== "function") return false;
      if (typeof line !== "number" || !Number.isFinite(line)) return false;
      // Windowed list: only the rows near the viewport exist in the DOM, so
      // compute the scroll offset from the fixed row height directly.
      if (typeof root.getAttribute === "function" && root.getAttribute("data-virtual") === "true") {
        const totalAttr = root.getAttribute("data-line-count");
        const total = Number.parseInt(totalAttr === null || totalAttr === undefined ? "" : totalAttr, 10);
        const want = Math.floor(line);
        const target = Number.isFinite(total) && total > 0 ? Math.max(1, Math.min(want, total)) : Math.max(1, want);
        const viewport = typeof root.clientHeight === "number" ? root.clientHeight : 0;
        const center = Math.max(0, (viewport - JSONL_ROW_HEIGHT) / 2);
        root.scrollTop = Math.max(0, (target - 1) * JSONL_ROW_HEIGHT - center);
        return true;
      }
      const rows = Array.from(root.querySelectorAll("[data-jsonl-line]"));
      if (rows.length === 0) return false;
      let before = null;
      let beforeLine = -Infinity;
      let after = null;
      let afterLine = Infinity;
      let exact = null;
      for (const row of rows) {
        const attr = typeof row.getAttribute === "function" ? row.getAttribute("data-jsonl-line") : null;
        const at = Number.parseInt(attr === null ? "" : attr, 10);
        if (!Number.isFinite(at)) continue;
        if (at === line) {
          exact = row;
          break;
        }
        if (at < line && at > beforeLine) {
          before = row;
          beforeLine = at;
        }
        if (at > line && at < afterLine) {
          after = row;
          afterLine = at;
        }
      }
      const target = exact !== null ? exact : after !== null ? after : before !== null ? before : rows[0];
      try {
        if (typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "center", inline: "nearest" });
        }
        return true;
      } catch (_unavailable) {
        return false;
      }
    }

    /**
     * Per-viewer go-to-line state + the pane-scoped `wsr:go-to-line` event
     * listener. The column matches the shortcut and emits the event; only the
     * viewer in the focused pane handles it. Invalid input stays open with an
     * inline error; out-of-range numbers clamp to the first/last line.
     */
    function useGoToLine(options) {
      const opts = options !== null && typeof options === "object" ? options : {};
      const enabled = opts.enabled !== false;
      const paneIndex = opts.paneIndex;
      const lineCount = typeof opts.lineCount === "number" && opts.lineCount > 0 ? Math.floor(opts.lineCount) : 0;
      const [open, setOpen] = useState(false);
      const [value, setValue] = useState("");
      const [error, setError] = useState("");
      const [focusTick, setFocusTick] = useState(0);
      const onJumpRef = useRef(null);
      onJumpRef.current = typeof opts.onJump === "function" ? opts.onJump : null;
      useEffect(() => {
        if (!enabled) {
          setOpen(false);
          setValue("");
          setError("");
          return undefined;
        }
        const onGo = (event) => {
          const detail = event && event.detail;
          if (!detail || detail.paneIndex !== paneIndex) return;
          setOpen(true);
          setError("");
          setFocusTick((tick) => tick + 1);
          detail.handled = true;
        };
        window.addEventListener("wsr:go-to-line", onGo);
        return () => window.removeEventListener("wsr:go-to-line", onGo);
      }, [enabled, paneIndex]);
      return {
        open: open,
        value: value,
        error: error,
        focusTick: focusTick,
        lineCount: lineCount,
        change: (next) => {
          setValue(typeof next === "string" ? next : "");
          setError("");
        },
        close: () => {
          setOpen(false);
          setValue("");
          setError("");
        },
        submit: () => {
          if (lineCount <= 0) {
            setOpen(false);
            setValue("");
            setError("");
            return;
          }
          const parsed = parseLineNumberInput(value);
          if (parsed === null) {
            setError("invalid");
            return;
          }
          const line = Math.min(Math.max(1, parsed), lineCount);
          if (onJumpRef.current !== null) onJumpRef.current(line);
          setOpen(false);
          setValue("");
          setError("");
        },
      };
    }

    /**
     * Incremental match scanner behind every in-file finder. Stores offsets
     * compactly (`offsets` + only `lengths` for regex; literal matches share
     * one length) and can advance in bounded chunks so an arbitrary file size
     * never forces one unbounded pause while preserving the complete match
     * list / count. `finish()` completes synchronously when navigation needs
     * the exact final set.
     */
    function createTextMatchScanner(text, query, options) {
      const opts = options !== null && typeof options === "object" ? options : {};
      const subject = typeof text === "string" ? text : "";
      const rawQuery = typeof query === "string" ? query : "";
      const literal = opts.useRegex !== true;
      const matchCase = opts.matchCase === true;
      const offsets = [];
      const lengths = literal ? null : [];
      let literalLength = 0;
      let haystack = null;
      let needle = "";
      let regex = null;
      let cursor = 0;
      let complete = rawQuery === "" || subject === "";
      if (!complete && literal) {
        haystack = matchCase ? subject : subject.toLowerCase();
        needle = matchCase ? rawQuery : rawQuery.toLowerCase();
        literalLength = needle.length;
        complete = literalLength === 0;
      } else if (!complete) {
        try {
          regex = new RegExp(rawQuery, "g" + (matchCase ? "" : "i"));
        } catch (_invalid) {
          complete = true;
        }
      }
      const scanner = {
        get length() {
          return offsets.length;
        },
        get complete() {
          return complete;
        },
        get(index) {
          const at = Math.floor(Number(index));
          if (!Number.isFinite(at) || at < 0 || at >= offsets.length) return undefined;
          return { at: offsets[at], len: literal ? literalLength : lengths[at] };
        },
        /** Advance over at most `maxChars` source characters (Infinity = all). */
        scanChunk(maxChars) {
          if (complete) return true;
          const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : Infinity;
          if (literal) {
            const chunkEnd = limit === Infinity ? subject.length : Math.min(subject.length, cursor + limit);
            while (cursor < chunkEnd) {
              const at = haystack.indexOf(needle, cursor);
              if (at === -1) {
                complete = true;
                break;
              }
              offsets.push(at);
              cursor = at + literalLength;
            }
            if (cursor >= subject.length) complete = true;
            return complete;
          }
          const chunkEnd = limit === Infinity ? subject.length : Math.min(subject.length, cursor + limit);
          while (cursor < chunkEnd) {
            regex.lastIndex = cursor;
            const match = regex.exec(subject);
            if (match === null) {
              complete = true;
              break;
            }
            if (match[0].length === 0) {
              cursor = match.index + 1;
              continue;
            }
            offsets.push(match.index);
            lengths.push(match[0].length);
            cursor = regex.lastIndex;
          }
          if (cursor >= subject.length) complete = true;
          return complete;
        },
        finish() {
          let guard = 0;
          while (!complete && guard < 100000) {
            scanner.scanChunk(Infinity);
            guard += 1;
          }
          return scanner;
        },
      };
      return scanner;
    }

    /**
     * Materialize every match of `query` in `text`, honoring VSCode-style
     * toggles: literal substring (case-insensitive unless matchCase) or a
     * global regex. The result carries each match's LENGTH so replace can
     * splice it and reveal can select the exact range; a regex with
     * zero-length matches would loop forever, so empty matches are skipped.
     * An invalid regex yields [] — the UI surfaces `finderPatternError`.
     * There is no result cap; interactive callers stream through
     * `createTextMatchScanner` so a huge match set builds incrementally.
     */
    function findTextMatches(text, query, options) {
      const scanner = createTextMatchScanner(text, query, options);
      scanner.finish();
      const out = new Array(scanner.length);
      for (let index = 0; index < scanner.length; index += 1) out[index] = scanner.get(index);
      return out;
    }

    /**
     * The finder works on the RAW draft (what gets saved), but a textarea
     * normalizes CRLF / lone CR to LF in `.value`. setSelectionRange therefore
     * needs offsets in the normalized text: every `\r` before the match was
     * dropped by the browser, so the highlight drifts one character per line
     * before it (the reported "jump highlights the wrong text" defect on
     * CRLF files). Mapping only the selection keeps find/replace on raw
     * offsets, so saving never changes the file's line endings.
     */
    function textareaOffsetOf(rawText, offset) {
      if (typeof rawText !== "string" || typeof offset !== "number" || offset <= 0) return 0;
      let dropped = 0;
      let at = 0;
      while (at < offset) {
        const next = rawText.indexOf("\r", at);
        if (next === -1 || next >= offset) break;
        dropped += 1;
        at = next + 1;
      }
      return Math.max(0, offset - dropped);
    }

    /** Readable compile error for the regex toggle; null when the query is fine. */
    function finderPatternError(query, useRegex) {
      if (query === "" || useRegex !== true) return null;
      try {
        new RegExp(query, "g");
        return null;
      } catch (error) {
        return errorMessage(error);
      }
    }

    /** Escape regex metacharacters so a literal query can run with the `i` flag. */
    function escapeRegexLiteral(text) {
      return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    /**
     * Replace ALL matches in `text`. Literal mode treats `replacement` as plain
     * text (no `$1` expansion), honoring `matchCase`; regex mode expands
     * `$1`-style group references like VSCode.
     */
    function finderReplaceAll(text, query, replacement, matchCase, useRegex) {
      if (query === "") return text;
      if (useRegex === true) {
        try {
          return text.replace(new RegExp(query, "g" + (matchCase === true ? "" : "i")), replacement);
        } catch (_invalid) {
          return text;
        }
      }
      if (matchCase === true) return text.split(query).join(replacement);
      return text.replace(new RegExp(escapeRegexLiteral(query), "gi"), () => replacement);
    }

    // ---- selection → find / workspace-search prefill ----------------------
    // The in-file find bar and the workspace search box are single-line
    // inputs, so a selection is collapsed onto one line (runs of whitespace,
    // newlines included, become one space) and trimmed. No length cutoff:
    // whatever the user selected is the query they asked to search for.
    function findQueryFromSelection(raw) {
      if (typeof raw !== "string") return "";
      return raw.replace(/\s+/g, " ").trim();
    }

    /**
     * Text currently selected INSIDE a file pane (the content area):
     *  - a focused textarea inside it (the editor draft) uses its own
     *    selectionStart/End — window.getSelection() does not expose a field
     *    selection in every engine, and a selection inside a find-bar <input>
     *    is editing the query rather than selecting content;
     *  - otherwise the document selection, but only when its range lies inside
     *    the pane (selecting a tab title or another pane never prefills).
     * Returns the normalized query, or "" when nothing is selected.
     */
    function selectedTextInPane(paneElement, target) {
      if (paneElement === null || paneElement === undefined) return "";
      try {
        const inPane = (node) =>
          node !== null &&
          node !== undefined &&
          (typeof paneElement.contains !== "function" || paneElement.contains(node));
        const fieldText = (node) => {
          if (node === null || node === undefined) return "";
          // Only the editor draft is content: a selection inside a find-bar
          // input is editing the query, not selecting text to search for.
          if (node.tagName !== "TEXTAREA") return "";
          if (typeof node.selectionStart !== "number" || typeof node.selectionEnd !== "number") return "";
          if (node.selectionEnd <= node.selectionStart) return "";
          if (!inPane(node)) return "";
          return typeof node.value === "string" ? node.value.slice(node.selectionStart, node.selectionEnd) : "";
        };
        const doc = typeof document !== "undefined" && document !== null ? document : null;
        let raw = fieldText(doc !== null ? doc.activeElement : null);
        if (raw === "") raw = fieldText(target);
        if (raw !== "") return findQueryFromSelection(raw);
        if (typeof window === "undefined" || window === null || typeof window.getSelection !== "function") return "";
        const selection = window.getSelection();
        if (selection === null || selection === undefined) return "";
        if (selection.isCollapsed === true) return "";
        if (typeof selection.rangeCount === "number" && selection.rangeCount === 0) return "";
        raw = String(selection.toString() || "");
        if (raw === "") return "";
        if (typeof selection.getRangeAt === "function") {
          const range = selection.getRangeAt(0);
          const ancestor = range !== null && range !== undefined ? range.commonAncestorContainer : null;
          if (ancestor !== null && ancestor !== undefined && inPane(ancestor) !== true) return "";
        }
        return findQueryFromSelection(raw);
      } catch (_unavailable) {
        return "";
      }
    }

    /**
     * Text of the in-file find box inside a pane, when focus sits in it.
     * Ctrl+F moves focus into that box (and the browser drops the document
     * selection by then), so a Ctrl+Shift+F pressed right after must read the
     * query from the box instead of seeing "nothing selected". Only the find
     * query input qualifies: a replace value or any other control is not
     * content to search for.
     */
    function findInputTextInPane(paneElement, node) {
      if (paneElement === null || paneElement === undefined) return "";
      if (node === null || node === undefined) return "";
      try {
        if (node.tagName !== "INPUT") return "";
        if (typeof paneElement.contains === "function" && paneElement.contains(node) !== true) return "";
        const cls = typeof node.className === "string" ? node.className : "";
        const type = typeof node.type === "string" ? node.type : "";
        if (cls.split(/\s+/).indexOf("wsr-findInput") === -1 && type !== "search") return "";
        if (typeof node.value !== "string") return "";
        const start = node.selectionStart;
        const end = node.selectionEnd;
        const picked =
          typeof start === "number" && typeof end === "number" && end > start
            ? node.value.slice(start, end)
            : node.value;
        return findQueryFromSelection(picked);
      } catch (_unavailable) {
        return "";
      }
    }

    /**
     * String-backed in-file finder shared by the editor (mutable draft) and the
     * read-only code preview. Both search a string; only "reveal" differs —
     * selecting the range in a textarea vs scrolling the code pane. Markdown is
     * deliberately separate: its rendered DOM has no source offsets to map.
     *
     * The open state accepts a controlled `open`/`onOpenChange` pair so the
     * edit-mode toolbar button and Ctrl+F share one state (the preview finders
     * stay internal). Match options (case / regex) are session-local on
     * purpose: they are working toggles, not preferences.
     */
    function useTextFinder(options) {
      const enabled = options.enabled !== false;
      const paneIndex = options.paneIndex;
      const controlled = typeof options.open === "boolean";
      const [internalOpen, setInternalOpen] = useState(false);
      const findOpen = controlled ? options.open === true : internalOpen;
      const onOpenChangeRef = useRef(null);
      onOpenChangeRef.current = typeof options.onOpenChange === "function" ? options.onOpenChange : null;
      const setOpen = (value) => {
        if (controlled) {
          if (onOpenChangeRef.current !== null) onOpenChangeRef.current(value === true);
        } else {
          setInternalOpen(value === true);
        }
      };
      const [findQuery, setFindQuery] = useState("");
      const [findIndex, setFindIndex] = useState(0);
      // Bumped on every shortcut/`openBar` call so the already-mounted bar
      // re-focuses its input (autoFocus only handles the first mount).
      const [focusTick, setFocusTick] = useState(0);
      const [matchCase, setMatchCase] = useState(false);
      const [useRegex, setUseRegex] = useState(false);
      const [, setScanVersion] = useState(0);
      const scannerRef = useRef(null);
      // Scan the first bounded slice synchronously so opening a query has an
      // immediate first match; large files continue in small chunks on the
      // timer below instead of blocking a render for the whole document.
      const scanner = useMemo(() => {
        const next = createTextMatchScanner(options.subject, findQuery, { matchCase: matchCase, useRegex: useRegex });
        if (findQuery !== "") next.scanChunk(256 * 1024);
        scannerRef.current = next;
        return next;
      }, [options.subject, findQuery, matchCase, useRegex]);
      const patternError = useMemo(() => finderPatternError(findQuery, useRegex), [findQuery, useRegex]);
      useEffect(() => {
        const job = scanner;
        if (job === null || job === undefined || job.complete || findQuery === "") return undefined;
        let cancelled = false;
        let timer = null;
        const tick = () => {
          if (cancelled || scannerRef.current !== job) return;
          job.scanChunk(512 * 1024);
          setScanVersion((value) => value + 1);
          if (!job.complete) timer = window.setTimeout(tick, 0);
        };
        timer = window.setTimeout(tick, 0);
        return () => {
          cancelled = true;
          if (timer !== null && typeof window.clearTimeout === "function") window.clearTimeout(timer);
        };
      }, [scanner, findQuery]);
      // The reveal step closes over the current document (draft / preview
      // text); keep the latest one so navigation never targets stale text.
      const revealRef = useRef(null);
      revealRef.current = typeof options.onReveal === "function" ? options.onReveal : null;
      const gotoMatch = (index) => {
        const job = scannerRef.current;
        if (job === null || job === undefined) return;
        // Navigation must use the exact final match list: finish any pending
        // background scan before wrapping to the requested index.
        if (!job.complete) {
          job.finish();
          setScanVersion((value) => value + 1);
        }
        const total = job.length;
        if (total === 0) return;
        const next = ((index % total) + total) % total;
        setFindIndex(next);
        if (revealRef.current !== null) revealRef.current(job.get(next), findQuery);
      };
      // The column's configurable shortcut is delivered as a pane-scoped
      // window event, so a split's other viewer stays closed.
      useEffect(() => {
        if (!enabled) return undefined;
        const onFind = (event) => {
          const detail = event && event.detail;
          if (!detail || detail.paneIndex !== paneIndex) return;
          // A selection in the content area seeds the query (Ctrl+F on selected
          // text); without one the bar keeps whatever was searched last.
          if (typeof detail.selection === "string" && detail.selection !== "") {
            setFindQuery(detail.selection);
            setFindIndex(0);
          }
          setOpen(true);
          // Focus/select the input even when the bar is already open.
          setFocusTick((value) => value + 1);
          detail.handled = true;
        };
        window.addEventListener("wsr:find-in-file", onFind);
        return () => window.removeEventListener("wsr:find-in-file", onFind);
      }, [enabled, paneIndex]);
      const matchTotal = scanner !== null && scanner !== undefined ? scanner.length : 0;
      return {
        open: findOpen,
        query: findQuery,
        focusTick: focusTick,
        count: matchTotal,
        matchAt: (index) => (scannerRef.current !== null && scannerRef.current !== undefined ? scannerRef.current.get(index) : undefined),
        // Replaces can shrink the list between renders; clamp so the badge and
        // reveal never point past the end.
        index: matchTotal === 0 ? -1 : Math.min(findIndex, matchTotal - 1),
        matchCase: matchCase,
        useRegex: useRegex,
        patternError: patternError,
        openBar: (prefill) => {
          if (typeof prefill === "string" && prefill !== "") {
            setFindQuery(prefill);
            setFindIndex(0);
          }
          setOpen(true);
          setFocusTick((value) => value + 1);
        },
        toggleBar: () => setOpen(!findOpen),
        closeBar: () => {
          setOpen(false);
          setFindQuery("");
          setFindIndex(0);
        },
        changeQuery: (value) => {
          setFindQuery(value);
          setFindIndex(0);
        },
        toggleMatchCase: () => {
          setMatchCase((value) => !value);
          setFindIndex(0);
        },
        toggleRegex: () => {
          setUseRegex((value) => !value);
          setFindIndex(0);
        },
        next: () => gotoMatch(findIndex + 1),
        prev: () => gotoMatch(findIndex - 1),
      };
    }

    /**
     * The shared source editor: a synced line-number gutter, the textarea and an
     * in-file find bar (feedback #4/#5/#10). The textarea's height is bounded by
     * the editor body, so the whole document is visible — the old 2-row bug was
     * an unconstrained flex/textarea chain.
     */
    function SourceEditor(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const gutterRef = useRef(null);
      const gutterPadRef = useRef(null);
      const gutterLayerRef = useRef(null);
      const probeRef = useRef(null);
      const areaRef = useRef(null);
      const draft = props.draft;
      const lineCount = lineCountOfText(draft);
      const wrapOn = props.wrap !== false;
      // The textarea normalizes CRLF / CR to LF in its displayed value; the
      // gutter numbers must follow that exact displayed text, and a trailing
      // CR-only artifact the textarea turned into a newline is not a source
      // line. Keep the raw count too so a canonical trailing "\n" (a real
      // trailing empty physical line) is not dropped.
      const displayText = useMemo(() => (draft === "" ? "" : textareaDisplayText(draft)), [draft]);
      const displayRows = useMemo(() => (displayText === "" ? [] : displayText.split("\n")), [displayText]);
      const numberCount = useMemo(() => {
        if (draft === "") return 0;
        let count = displayRows.length;
        if (count > 1 && displayRows[count - 1] === "" && displayText.endsWith("\n") && !draft.endsWith("\n")) {
          count -= 1;
        }
        return Math.max(lineCount, count);
      }, [draft, lineCount, displayRows, displayText]);
      const gutterDigits = String(numberCount === 0 ? 0 : String(numberCount).length);
      const gutterLayoutRef = useRef({ rangeKey: "" });
      // Per-physical-line wrap layout: rows[i] is how many 18px visual rows
      // line i occupies under the current editor width, and prefix[i] is the
      // number of visual rows before it. Only edited lines are re-measured, so
      // typing in any size file never lays out the whole document.
      const wrapLayoutRef = useRef(null);
      const paintRef = useRef(null);
      const syncLayoutRef = useRef(null);
      const readAreaPadding = () => {
        const result = { top: 8, left: 0, right: 0 };
        try {
          if (typeof window !== "undefined" && window !== null && typeof window.getComputedStyle === "function") {
            const area = areaRef.current;
            if (area !== null && area !== undefined) {
              const cs = window.getComputedStyle(area);
              const top = Number.parseFloat(cs.paddingTop);
              const left = Number.parseFloat(cs.paddingLeft);
              const right = Number.parseFloat(cs.paddingRight);
              if (Number.isFinite(top)) result.top = top;
              if (Number.isFinite(left)) result.left = left;
              if (Number.isFinite(right)) result.right = right;
            }
          }
        } catch (_unavailable) {
          /* keep defaults */
        }
        return result;
      };
      const readAreaComputedStyle = () => {
        try {
          if (typeof window !== "undefined" && window !== null && typeof window.getComputedStyle === "function") {
            const area = areaRef.current;
            if (area !== null && area !== undefined) return window.getComputedStyle(area);
          }
        } catch (_unavailable) {
          /* no computed styles available */
        }
        return null;
      };
      const ensureProbe = () => {
        const area = areaRef.current;
        if (area === null || area === undefined || area.parentNode === null || area.parentNode === undefined) return null;
        if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") return null;
        const existing = probeRef.current;
        if (existing !== null && existing !== undefined && existing.parentNode === area.parentNode) return existing;
        let probe;
        try {
          probe = document.createElement("div");
          probe.className = "wsr-editorMirror";
          probe.setAttribute("aria-hidden", "true");
          area.parentNode.appendChild(probe);
        } catch (_unavailable) {
          return null;
        }
        probeRef.current = probe;
        return probe;
      };
      const syncProbeStyle = (probe, width, lineHeight) => {
        if (probe === null || probe === undefined || probe.style === null || probe.style === undefined) return;
        const cs = readAreaComputedStyle();
        const style = probe.style;
        if (cs !== null) {
          if (cs.fontFamily) style.fontFamily = cs.fontFamily;
          if (cs.fontSize) style.fontSize = cs.fontSize;
          if (cs.fontWeight) style.fontWeight = cs.fontWeight;
          if (cs.fontStyle) style.fontStyle = cs.fontStyle;
          if (cs.letterSpacing) style.letterSpacing = cs.letterSpacing;
          if (cs.wordSpacing) style.wordSpacing = cs.wordSpacing;
          if (cs.tabSize) style.tabSize = cs.tabSize;
        }
        style.lineHeight = `${lineHeight}px`;
        style.whiteSpace = "pre-wrap";
        style.overflowWrap = "anywhere";
        style.wordBreak = "normal";
        style.padding = "0";
        style.margin = "0";
        style.border = "0";
        style.boxSizing = "content-box";
        style.minHeight = "";
        style.width = `${Math.max(0, width)}px`;
      };
      // Measure wrapped row counts for a batch of physical lines through a
      // hidden probe styled exactly like the textarea's content box. A batch
      // uses one block child per line so a single layout pass yields every
      // height; a single changed line (typing) uses a one-line probe so the
      // browser only lays out that line.
      const measureRowCounts = (lines, width, lineHeight) => {
        const length = lines.length;
        const fallback = () => {
          const rows = new Array(length);
          for (let index = 0; index < length; index += 1) rows[index] = 1;
          return rows;
        };
        if (length === 0) return [];
        const area = areaRef.current;
        if (area === null || area === undefined || !Number.isFinite(width) || width <= 0 || !(lineHeight > 0)) {
          return fallback();
        }
        const probe = ensureProbe();
        if (probe === null || probe === undefined) return fallback();
        if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") {
          return fallback();
        }
        syncProbeStyle(probe, width, lineHeight);
        const measureHeight = (element) => {
          try {
            if (typeof element.getBoundingClientRect === "function") {
              const rect = element.getBoundingClientRect();
              if (rect !== null && rect !== undefined && Number.isFinite(rect.height) && rect.height > 0) return rect.height;
            }
            if (Number.isFinite(element.offsetHeight) && element.offsetHeight > 0) return element.offsetHeight;
          } catch (_unavailable) {
            /* fall through to one row */
          }
          return 0;
        };
        const rowsFromHeight = (height) => (height > 0 ? Math.max(1, Math.round(height / lineHeight)) : 1);
        if (length === 1) {
          const line = lines[0];
          if (line === "") return [1];
          try {
            probe.style.minHeight = `${lineHeight}px`;
            probe.textContent = line;
            const rows = rowsFromHeight(measureHeight(probe));
            probe.textContent = "";
            probe.style.minHeight = "";
            return [rows];
          } catch (_unavailable) {
            try {
              probe.textContent = "";
              probe.style.minHeight = "";
            } catch (_ignored) {
              /* ignore */
            }
            return [1];
          }
        }
        const children = new Array(length);
        try {
          probe.textContent = "";
          const fragment = document.createDocumentFragment();
          for (let index = 0; index < length; index += 1) {
            const child = document.createElement("div");
            child.className = "wsr-editorMirrorLine";
            if (child.style) child.style.minHeight = `${lineHeight}px`;
            child.textContent = lines[index];
            children[index] = child;
            fragment.appendChild(child);
          }
          probe.appendChild(fragment);
          const rows = new Array(length);
          for (let index = 0; index < length; index += 1) {
            rows[index] = rowsFromHeight(measureHeight(children[index]));
          }
          probe.textContent = "";
          return rows;
        } catch (_unavailable) {
          try {
            probe.textContent = "";
          } catch (_ignored) {
            /* ignore */
          }
          return fallback();
        }
      };
      // Lazily extend the measured prefix: rows before `amount` lines are
      // measured through the probe and their prefix sums appended.
      const measureRowsIntoCache = (layout, amount) => {
        const start = layout.measuredPrefix;
        const lines = layout.lines;
        const maxPrefix = Math.min(layout.maxPrefix, lines.length);
        const end = Math.min(maxPrefix, start + Math.max(1, Math.floor(Number(amount) || 0)));
        if (end <= start) return;
        const measured = measureRowCounts(lines.slice(start, end), layout.width, layout.lineHeight);
        let total = layout.prefix[start] > 0 ? layout.prefix[start] : 0;
        layout.prefix.length = start + 1;
        for (let index = start; index < end; index += 1) {
          const count = measured[index - start] > 0 ? measured[index - start] : 1;
          layout.rows[index] = count;
          total += count;
          layout.prefix[index + 1] = total;
        }
        layout.measuredPrefix = end;
      };
      const ensureWrapPrefix = (throughIndex) => {
        const layout = wrapLayoutRef.current;
        if (layout === null || layout === undefined) return null;
        if (!layout.wrapOn) return layout;
        const maxPrefix = Math.min(layout.maxPrefix, layout.lines.length);
        const goal = Math.max(0, Math.min(Math.floor(Number(throughIndex) || 0), maxPrefix));
        let guard = 0;
        while (layout.measuredPrefix < goal && guard < 1000) {
          measureRowsIntoCache(layout, Math.min(2500, goal - layout.measuredPrefix));
          guard += 1;
        }
        return layout;
      };
      // Grow the measured prefix until it reaches the viewport bottom (or all
      // line tops are known). Starts with the lines a viewport needs so the
      // first edit paint measures a screenful, not the whole document.
      const ensureWrapViewport = (layout, padding, scrollTop, viewport, overscan) => {
        if (layout === null || layout === undefined || !layout.wrapOn) return layout;
        const lines = layout.lines;
        const maxPrefix = Math.min(layout.maxPrefix, lines.length);
        const lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
        const bottom = scrollTop + viewport + overscan;
        const baseLines = Math.max(80, Math.ceil((viewport + overscan) / lineHeight) + 2);
        let guard = 0;
        while (
          layout.measuredPrefix < maxPrefix &&
          padding.top + layout.prefix[layout.measuredPrefix] * lineHeight <= bottom &&
          guard < 1000
        ) {
          const start = layout.measuredPrefix;
          let chunk = baseLines;
          if (start > 0) {
            const rowsBefore = layout.prefix[start] > 0 ? layout.prefix[start] : start;
            const averageRows = Math.max(1, rowsBefore / start);
            const currentBottom = padding.top + rowsBefore * lineHeight;
            const deficit = Math.max(0, bottom - currentBottom);
            chunk = Math.max(baseLines, Math.ceil(deficit / Math.max(1, lineHeight * averageRows)) + baseLines);
          }
          chunk = Math.min(2500, Math.max(1, Math.ceil(chunk)), Math.max(1, maxPrefix - start));
          measureRowsIntoCache(layout, chunk);
          guard += 1;
        }
        return layout;
      };
      const syncWrapLayout = () => {
        const area = areaRef.current;
        const padding = readAreaPadding();
        const width =
          area !== null && area !== undefined && typeof area.clientWidth === "number"
            ? Math.max(0, area.clientWidth - padding.left - padding.right)
            : 0;
        const lineHeight = area !== null && area !== undefined ? lineHeightOfElement(area) : 18;
        const cs = readAreaComputedStyle();
        const styleKey =
          cs === null
            ? ""
            : [cs.fontFamily, cs.fontSize, cs.fontWeight, cs.fontStyle, cs.letterSpacing, cs.wordSpacing, cs.tabSize, cs.lineHeight].join("|");
        const previous = wrapLayoutRef.current;
        const structural =
          previous === null ||
          previous === undefined ||
          previous.width !== width ||
          previous.wrapOn !== wrapOn ||
          previous.lineHeight !== lineHeight ||
          previous.styleKey !== styleKey ||
          !Array.isArray(previous.lines);
        if (structural) {
          const rows = wrapOn ? new Array(displayRows.length) : new Array(displayRows.length).fill(1);
          wrapLayoutRef.current = {
            width,
            wrapOn,
            lineHeight,
            styleKey,
            lines: displayRows,
            rows,
            prefix: wrapOn ? [0] : buildRowPrefix(rows),
            measuredPrefix: wrapOn ? 0 : displayRows.length,
            maxPrefix: Math.max(0, numberCount - 1),
          };
          return wrapLayoutRef.current;
        }
        if (previous.lines !== displayRows) {
          if (!wrapOn) {
            const rows = new Array(displayRows.length).fill(1);
            previous.lines = displayRows;
            previous.rows = rows;
            previous.prefix = buildRowPrefix(rows);
            previous.measuredPrefix = displayRows.length;
          } else {
            const oldLines = previous.lines;
            const newLines = displayRows;
            let start = 0;
            const minLength = Math.min(oldLines.length, newLines.length);
            while (start < minLength && oldLines[start] === newLines[start]) start += 1;
            let oldEnd = oldLines.length;
            let newEnd = newLines.length;
            while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
              oldEnd -= 1;
              newEnd -= 1;
            }
            if (start !== oldEnd || start !== newEnd) {
              const changedCount = newEnd - start;
              const oldMeasured = previous.measuredPrefix;
              if (start >= oldMeasured) {
                // The edit is past the measured prefix: known rows and their
                // prefix sums stay valid; only the line list/array length moves.
                const rows = new Array(newLines.length);
                const keep = Math.min(oldMeasured, oldLines.length);
                for (let index = 0; index < keep; index += 1) rows[index] = previous.rows[index];
                previous.rows = rows;
                previous.lines = newLines;
                if (previous.measuredPrefix > newLines.length) {
                  previous.measuredPrefix = newLines.length;
                  previous.prefix.length = previous.measuredPrefix + 1;
                }
              } else if (changedCount > 600) {
                // A huge paste/replace: keep the exact prefix before it and
                // let the next paint measure only the newly visible lines.
                const keep = Math.min(start, oldMeasured);
                const rows = new Array(newLines.length);
                for (let index = 0; index < keep; index += 1) rows[index] = previous.rows[index];
                previous.rows = rows;
                previous.prefix = previous.prefix.slice(0, keep + 1);
                previous.measuredPrefix = keep;
                previous.lines = newLines;
              } else {
                const afterOld = oldEnd < oldMeasured ? oldMeasured - oldEnd : 0;
                const replacement = measureRowCounts(newLines.slice(start, newEnd), previous.width, previous.lineHeight);
                const rows = new Array(newLines.length);
                for (let index = 0; index < start; index += 1) rows[index] = previous.rows[index];
                for (let index = 0; index < replacement.length; index += 1) rows[start + index] = replacement[index];
                for (let index = 0; index < afterOld; index += 1) rows[newEnd + index] = previous.rows[oldEnd + index];
                const newMeasured = newEnd + afterOld;
                const prefix = new Array(newMeasured + 1);
                prefix[0] = 0;
                let total = 0;
                for (let index = 0; index < newMeasured; index += 1) {
                  const count = rows[index] > 0 ? rows[index] : 1;
                  rows[index] = count;
                  total += count;
                  prefix[index + 1] = total;
                }
                previous.rows = rows;
                previous.prefix = prefix;
                previous.measuredPrefix = newMeasured;
                previous.lines = newLines;
              }
            } else {
              previous.lines = newLines;
            }
          }
        }
        previous.maxPrefix = Math.max(0, numberCount - 1);
        return previous;
      };
      syncLayoutRef.current = syncWrapLayout;
      const editorLineTop = (lineNumber) => {
        const area = areaRef.current;
        if (area === null || area === undefined) return null;
        if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
        const index = Math.max(0, Math.floor(Number(lineNumber) || 1) - 1);
        const layout = ensureWrapPrefix(index);
        if (layout === null || layout === undefined) return null;
        const padding = readAreaPadding();
        const prefix = layout.prefix;
        const lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
        const boundedIndex = Math.min(index, prefix.length - 1);
        return padding.top + (prefix[boundedIndex] || 0) * lineHeight;
      };
      // Virtualized gutter: only the line numbers intersecting the visible
      // range (plus two lines of overscan) exist in the DOM, positioned at
      // each physical line's exact wrap-adjusted top inside the synced scroll
      // content. Tops come from the prefix sums — no fixed line-height stride.
      const paintEditorNumbers = (force) => {
        const area = areaRef.current;
        const gutter = gutterRef.current;
        const layer = gutterLayerRef.current;
        if (area === null || area === undefined || gutter === null || gutter === undefined) return;
        if (layer === null || layer === undefined) return;
        if (typeof document === "undefined" || document === null || typeof document.createElement !== "function") return;
        if (typeof area.getBoundingClientRect !== "function") return;
        const layout = wrapLayoutRef.current;
        if (layout === null || layout === undefined) return;
        const padding = readAreaPadding();
        const gutterLayout = gutterLayoutRef.current;
        if (gutterPadRef.current !== null && gutterPadRef.current !== undefined) {
          const height = typeof area.scrollHeight === "number" ? area.scrollHeight : 0;
          gutterPadRef.current.style.height = `${Math.max(0, height)}px`;
        }
        gutter.scrollTop = typeof area.scrollTop === "number" ? area.scrollTop : 0;
        const count = numberCount;
        if (count <= 0) {
          if (gutterLayout.rangeKey !== "") {
            while (layer.firstChild !== null) layer.removeChild(layer.firstChild);
            gutterLayout.rangeKey = "";
          }
          return;
        }
        const lineHeight = layout.lineHeight > 0 ? layout.lineHeight : 18;
        const scrollTop = typeof area.scrollTop === "number" ? area.scrollTop : 0;
        const viewport = typeof area.clientHeight === "number" ? area.clientHeight : 0;
        const overscan = 36;
        ensureWrapViewport(layout, padding, scrollTop, viewport, overscan);
        const prefix = layout.prefix;
        const topOfRow = (index) => padding.top + prefix[index] * lineHeight;
        const maxPrefix = Math.min(layout.maxPrefix, layout.lines.length);
        const searchHi =
          layout.measuredPrefix < maxPrefix ? Math.min(count, layout.measuredPrefix + 1) : count;
        const upperBound = (targetY) => {
          let lo = 0;
          let hi = searchHi;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (topOfRow(mid) <= targetY) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        };
        const start = Math.max(0, upperBound(scrollTop - overscan) - 1);
        const end = Math.min(count, upperBound(scrollTop + viewport + overscan));
        const rangeKey = `${start}:${end}`;
        if (!force && gutterLayout.rangeKey === rangeKey) return;
        gutterLayout.rangeKey = rangeKey;
        const fragment = document.createDocumentFragment();
        for (let index = start; index < end; index += 1) {
          const span = document.createElement("span");
          span.className = "wsr-editorLineNo";
          span.setAttribute("data-line", String(index + 1));
          span.textContent = String(index + 1);
          span.style.top = `${topOfRow(index)}px`;
          fragment.appendChild(span);
        }
        while (layer.firstChild !== null) layer.removeChild(layer.firstChild);
        layer.appendChild(fragment);
      };
      paintRef.current = paintEditorNumbers;
      const syncScroll = () => {
        if (gutterRef.current !== null && areaRef.current !== null) {
          gutterRef.current.scrollTop = areaRef.current.scrollTop;
        }
        if (typeof paintRef.current === "function") paintRef.current();
      };
      useLayoutEffect(() => {
        if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
        if (typeof paintRef.current === "function") paintRef.current(true);
      }, [draft, wrapOn, numberCount]);
      useEffect(() => {
        const area = areaRef.current;
        if (area === null || area === undefined) return undefined;
        const refresh = () => {
          if (typeof syncLayoutRef.current === "function") syncLayoutRef.current();
          if (typeof paintRef.current === "function") paintRef.current(true);
        };
        if (typeof ResizeObserver === "function") {
          const observer = new ResizeObserver(refresh);
          observer.observe(area);
          return () => observer.disconnect();
        }
        if (
          typeof window !== "undefined" &&
          window !== null &&
          typeof window.addEventListener === "function" &&
          typeof window.removeEventListener === "function"
        ) {
          window.addEventListener("resize", refresh);
          return () => window.removeEventListener("resize", refresh);
        }
        return undefined;
      }, []);
      useEffect(() => {
        return () => {
          const probe = probeRef.current;
          if (probe !== null && probe !== undefined && probe.parentNode !== null && probe.parentNode !== undefined) {
            try {
              probe.parentNode.removeChild(probe);
            } catch (_unavailable) {
              /* already removed with the React subtree */
            }
          }
          probeRef.current = null;
        };
      }, []);
      // Same string finder as the read-only code preview; only the reveal step
      // differs: an editor moves the caret/selection, a preview only scrolls.
      // The open state is CONTROLLED when the viewer passes findOpen /
      // onFindOpenChange — the edit-mode toolbar button and Ctrl+F then share
      // one state instead of fighting over two.
      const find = useTextFinder({
        subject: draft,
        paneIndex: props.paneIndex,
        open: typeof props.findOpen === "boolean" ? props.findOpen : undefined,
        onOpenChange: props.onFindOpenChange,
        onReveal: (match) => {
          const area = areaRef.current;
          if (area === null) return;
          area.focus();
          // `draft` keeps CRLF; the textarea exposes LF only. Convert BOTH ends
          // so the blue selection covers the actual match instead of text a
          // few lines further down (CRLF files were visibly offset).
          area.setSelectionRange(
            textareaOffsetOf(draft, match.at),
            textareaOffsetOf(draft, match.at + match.len),
          );
          const line = lineOfTextOffset(draft, match.at);
          const top = editorLineTop(line);
          if (top !== null) area.scrollTop = Math.max(0, top - area.clientHeight / 2);
          syncScroll();
        },
      });
      // Physical-line jump (Ctrl+G) while this editor is mounted. It moves the
      // caret to column 1 of the requested source line and centers it,
      // honoring the same soft-wrap mode as the textarea.
      const goToLine = useGoToLine({
        paneIndex: props.paneIndex,
        lineCount: Math.max(1, lineCount),
        onJump: (line) => {
          const area = areaRef.current;
          if (area === null || area === undefined) return;
          const total = lineCountOfText(draft);
          const target = Math.max(1, Math.min(Math.floor(Number(line)) || 1, Math.max(1, total)));
          const rawStart = rawLineStartOffset(draft, target);
          const normalized = typeof area.value === "string" ? area.value : draft.replace(/\r\n/g, "\n");
          const start = Math.max(0, Math.min(textareaOffsetOf(draft, rawStart), normalized.length));
          if (typeof area.focus === "function") area.focus();
          if (typeof area.setSelectionRange === "function") area.setSelectionRange(start, start);
          // Use the same measured prefix as the gutter instead of a one-off
          // mirror layout: exact under soft wrap and no fallback stride.
          const top = editorLineTop(target);
          if (top !== null) {
            const lineHeight = lineHeightOfElement(area);
            area.scrollTop = Math.max(0, top - Math.max(0, (area.clientHeight - lineHeight) / 2));
          }
          syncScroll();
        },
      });
      const goToLineBar = goToLine.open
        ? h(GoToLineBar, {
            t: t,
            value: goToLine.value,
            lineCount: Math.max(1, lineCount),
            focusTick: goToLine.focusTick,
            error: goToLine.error,
            onChange: goToLine.change,
            onSubmit: goToLine.submit,
            onClose: goToLine.close,
          })
        : null;
      // Entering edit mode (or remounting for a tab that is already editing)
      // puts the caret in the textarea: without this the focus falls to <body>
      // right after the toolbar Edit button unmounts, and the pane-scoped
      // Ctrl+F dies at the focus gate — find was unreachable in edit mode.
      useEffect(() => {
        const area = areaRef.current;
        if (area === null) return;
        area.focus();
      }, []);
      // Replace (VSCode-style, edit mode only): literal replacement is plain
      // text; regex replacement expands `$1`-style groups against the match.
      const [replaceValue, setReplaceValue] = useState("");
      const replaceOne = () => {
        if (find.query === "" || find.patternError !== null) return;
        const match = typeof find.matchAt === "function" ? find.matchAt(find.index) : undefined;
        if (match === undefined) return;
        const hit = draft.slice(match.at, match.at + match.len);
        const replacement =
          find.useRegex === true
            ? hit.replace(new RegExp(find.query, find.matchCase === true ? "" : "i"), replaceValue)
            : replaceValue;
        props.onDraftChange(draft.slice(0, match.at) + replacement + draft.slice(match.at + match.len));
      };
      const replaceAll = () => {
        if (find.query === "" || find.patternError !== null) return;
        props.onDraftChange(finderReplaceAll(draft, find.query, replaceValue, find.matchCase, find.useRegex));
      };
      return h(
        "div",
        { className: "wsr-editor" },
        props.conflict
          ? h(
              "div",
              { className: "wsr-conflict", role: "alert" },
              h("span", { className: "wsr-conflictText" }, localized(t, "file.conflict.message", "文件已在磁盘上被其他来源修改。", "This file changed on disk since it was loaded.")),
              h("button", { type: "button", className: "wsr-inlineBtn", onClick: props.onReload }, localized(t, "file.conflict.reload", "重新载入磁盘内容", "Reload from disk")),
              h("button", { type: "button", className: "wsr-inlineBtnGhost", onClick: props.onKeepEditing }, localized(t, "file.conflict.keep", "继续编辑", "Keep editing")),
            )
          : null,
        // One placement rule for all three finders: the bar is a fixed strip
        // ABOVE the scrolling content. It used to sit below the textarea here,
        // so the same Ctrl+F looked like a different control depending on
        // whether the file was in preview or edit.
        find.open
          ? h(FindBar, {
              t: t,
              value: find.query,
              onChange: find.changeQuery,
              error: find.patternError,
              matchCase: find.matchCase,
              onToggleMatchCase: find.toggleMatchCase,
              useRegex: find.useRegex,
              onToggleRegex: find.toggleRegex,
              count: find.count,
              index: find.index,
              onNext: find.next,
              onPrev: find.prev,
              onClose: find.closeBar,
              focusTick: find.focusTick,
              // A draft exists here, so the replace row unlocks.
              canReplace: true,
              replaceValue: replaceValue,
              onReplaceChange: setReplaceValue,
              onReplaceOne: replaceOne,
              onReplaceAll: replaceAll,
            })
          : null,
        goToLineBar,
        h(
          "div",
          { className: "wsr-editorBody" },
          h(
            "div",
            {
              className: "wsr-editorGutter",
              ref: gutterRef,
              "aria-hidden": "true",
              style: { "--wsr-line-digits": gutterDigits },
            },
            h("div", { className: "wsr-editorGutterPad", ref: gutterPadRef }),
            h("div", { className: "wsr-editorGutterLayer", ref: gutterLayerRef }),
          ),
          h("textarea", {
            ref: areaRef,
            className: "wsr-editorArea",
            value: draft,
            spellCheck: false,
            // Soft wrap follows the same setting as the preview: one logical
            // line on several visual rows, no horizontal scrolling.
            wrap: props.wrap === false ? "off" : "soft",
            "aria-label": baseName(props.path),
            onChange: (event) => props.onDraftChange(event.target.value),
            onScroll: syncScroll,
            onKeyDown: (event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                // Ctrl+S is "save NOW", not "I am done": it keeps the editor
                // open (and auto-save untouched). Leaving edit mode stays with
                // the explicit toolbar buttons / the edit toggle.
                if (typeof props.onSave === "function") void props.onSave({ keepEditing: true });
              } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
                event.preventDefault();
                // Direct hits on the field (outside the column handler) still
                // seed the bar with the field's own selected text.
                const area = areaRef.current;
                const prefill =
                  area !== null && typeof area.selectionStart === "number" && typeof area.selectionEnd === "number"
                    ? findQueryFromSelection(area.value.slice(area.selectionStart, area.selectionEnd))
                    : "";
                find.openBar(prefill);
              }
            },
          }),
        ),
        props.saveError ? h("div", { className: "wsr-notice wsr-noticeError" }, props.saveError) : null,
      );
    }

    /** Shared viewer chrome: back-to-tree, title, optional actions, close, body. */
    function ViewerShell(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      return h(
        "div",
        { className: "wsr-preview" },
        h(
          "div",
          { className: "wsr-previewHead" },
          h("span", { className: "wsr-previewTitle", title: props.path }, props.path || baseName(props.path)),
          props.onReload
            ? h(
                "button",
                {
                  type: "button",
                  className: "wsr-iconBtn",
                  "aria-label": localized(t, "file.preview.refresh", "刷新预览", "Refresh preview"),
                  title: localized(t, "file.preview.refresh", "刷新预览", "Refresh preview"),
                  onClick: () => props.onReload(),
                },
                h(WsrRefreshIcon, { size: 13 }),
              )
            : null,
          props.actions || null,
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn",
              "aria-label": localized(t, "file.preview.close", "关闭", "Close"),
              title: localized(t, "file.preview.close", "关闭", "Close"),
              // Stop the bubble: the split pane's own onClick (focus) would
              // otherwise commit the pre-close snapshot and undo the close.
              onClick: (event) => {
                event.stopPropagation();
                props.closePreview();
              },
            },
            h(WsrCloseIcon, { size: 12 }),
          ),
        ),
        props.belowHead || null,
        h("div", { className: "wsr-previewBody", "data-md": props.mdShell === true ? "true" : undefined }, props.children),
      );
    }

    /** Loading / error / empty states shared by every viewer. */
    function ViewerState(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const state = props.state;
      if (state.status === "loading") {
        return h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"));
      }
      if (state.status === "too-large") {
        return h("div", { className: "wsr-empty" }, localized(t, "file.preview.tooLarge", "文件过大，无法预览。", "This file is too large to preview."));
      }
      if (state.status === "error") {
        return h(
          "div",
          { className: "wsr-empty" },
          state.error === "no-carrier"
            ? localized(t, "file.noCarrier", "该工作区没有可用会话，无法读取文件。请先在该工作区打开一个会话。", "This workspace has no usable session, so files cannot be read. Open a session in this workspace first.")
            : formatTemplate(localized(t, "file.preview.failed", "无法读取该文件：{message}", "Could not read this file: {message}"), { message: state.error }),
        );
      }
      if (state.lines === 0) {
        return h("div", { className: "wsr-empty" }, localized(t, "file.preview.empty", "该文件为空。", "This file is empty."));
      }
      return null;
    }

    /** Plain text / code: the whole file with line numbers, scrolling. */
    function TextViewer(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const key = fileInstanceKey(props.path);
      const {
        editing,
        draft,
        setDraft,
        saving,
        saveError,
        conflict,
        lastSavedAt,
        dirty,
        startEdit,
        save,
        cancelEdit,
        reloadFromDisk,
        setConflict,
        reloadSeq,
        phase,
        prefs,
      } = useFileEditor(props.ctx, props.sessionId, props.path, key, t, props.source);
      const state = useWholeText(props.ctx, props.sessionId, props.path, reloadSeq, props.source);
      // One row per physical source line: soft wrap may give a line several
      // visual rows, but its number stays on the row that owns the source line.
      const previewLines = useMemo(
        () => (state.status === "ready" ? physicalTextLines(state.text, state.lines) : []),
        [state.status, state.text, state.lines],
      );
      const lineCount = state.status === "ready" ? previewLines.length : 0;

      const editBar =
        prefs.autoSave === true
          ? h(AutoSaveBar, { t: t, saving: saving, saveError: saveError, conflict: conflict, dirty: dirty, lastSavedAt: lastSavedAt })
          : h(
              "div",
              { className: "wsr-pager" },
              h("button", { type: "button", className: "wsr-inlineBtn", disabled: saving || !dirty, onClick: save }, localized(t, "file.save", "保存", "Save")),
              h("button", { type: "button", className: "wsr-inlineBtnGhost", onClick: cancelEdit }, localized(t, "file.edit.cancel", "取消", "Cancel")),
            );
      // In-file find (feedback #10): preview mode searches the current page and
      // scrolls the code pane; edit mode is handled inside SourceEditor.
      const codeRef = useRef(null);
      const previewSubject = state.status === "ready" ? state.text : "";
      // Preview mode uses the same string finder as the editor; it only scrolls
      // the code pane instead of moving a selection. Disabled while the editor
      // is mounted — the editor owns its own finder.
      const find = useTextFinder({
        subject: previewSubject,
        enabled: !editing,
        paneIndex: props.paneIndex,
        onReveal: (match) => {
          const line = lineOfTextOffset(previewSubject, match.at);
          const box = codeRef.current;
          if (box !== null) scrollCodeToPhysicalLine(box, line);
        },
      });
      const goToLine = useGoToLine({
        enabled: !editing && state.status === "ready" && lineCount > 0,
        paneIndex: props.paneIndex,
        lineCount: lineCount,
        onJump: (line) => {
          const box = codeRef.current;
          scrollCodeToPhysicalLine(box, line);
          focusPaneHost(box);
        },
      });
      const goToLineBar = goToLine.open
        ? h(GoToLineBar, {
            t: t,
            value: goToLine.value,
            lineCount: Math.max(1, lineCount),
            focusTick: goToLine.focusTick,
            error: goToLine.error,
            onChange: goToLine.change,
            onSubmit: goToLine.submit,
            onClose: goToLine.close,
          })
        : null;
      const findBar = !editing && find.open
        ? h(FindBar, {
            t: t,
            value: find.query,
            onChange: find.changeQuery,
            error: find.patternError,
            matchCase: find.matchCase,
            onToggleMatchCase: find.toggleMatchCase,
            useRegex: find.useRegex,
            onToggleRegex: find.toggleRegex,
            count: find.count,
            index: find.index,
            onNext: find.next,
            onPrev: find.prev,
            onClose: find.closeBar,
            focusTick: find.focusTick,
            // Read-only preview: find only, no replace row.
            canReplace: false,
          })
        : null;

      // Edit mode: the find state lives HERE so the toolbar button and the
      // textarea's Ctrl+F share it (render-smoke keeps AutoSaveBar free of
      // buttons, so the find entry must be its sibling in the actions row).
      const [editFindOpen, setEditFindOpen] = useState(false);
      const editFindButton = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn",
          "data-pressed": editFindOpen || undefined,
          "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          onClick: () => setEditFindOpen((value) => !value),
        },
        h(WsrSearchIcon, { size: 13 }),
      );

      const actions = editing
        ? h("div", { className: "wsr-previewActions" }, editBar, editFindButton)
        : h(
            "div",
            { className: "wsr-previewActions" },
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "data-pressed": find.open || undefined,
                "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                onClick: find.toggleBar,
              },
              h(WsrSearchIcon, { size: 13 }),
            ),
            h(
              "button",
              { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.edit", "编辑", "Edit"), title: localized(t, "file.edit", "编辑", "Edit"), onClick: startEdit },
              h(WsrEditIcon, { size: 13 }),
            ),
          );

      // ---- long lines: wrap inside the width, or scroll horizontally -------
      // "Fold long lines" is the VSCode-style soft wrap: the line stays ONE
      // logical line (the gutter keeps its number and the editor keeps its
      // line numbers), it is only rendered on several visual rows. Turning it
      // off restores the horizontal scrollbar at the bottom of the file.
      const wrap = prefs.wrapLines !== false;
      // A content-search hit opens the tab at its line: scroll once per cursor
      // change, after the code pane exists.
      const cursorLine = typeof props.cursorLine === "number" && props.cursorLine > 1 ? props.cursorLine : 1;
      useEffect(() => {
        if (cursorLine <= 1 || editing) return;
        const box = codeRef.current;
        if (box === null) return;
        scrollCodeToPhysicalLine(box, cursorLine);
      }, [cursorLine, editing, lineCount]);
      const codeView = useMemo(() => {
        if (editing || state.status !== "ready") return null;
        if (lineCount <= 0) return null;
        const text = typeof state.text === "string" ? state.text : "";
        if (lineCount > LARGE_PREVIEW_LINES || text.length > LARGE_PREVIEW_BYTES) {
          return { chunked: true, chunks: buildCodeRowChunks(previewLines, wrap) };
        }
        return { chunked: false, lines: previewLines };
      }, [editing, state.status, state.text, lineCount, previewLines, wrap]);
      const codeRow = (lineNumber, lineText) =>
        h(
          "div",
          { key: lineNumber, className: "wsr-codeRow", "data-line": lineNumber },
          h("span", { className: "wsr-codeNo", "aria-hidden": "true" }, String(lineNumber)),
          h("span", { className: "wsr-codeText" }, lineText),
        );
      const body =
        state.status !== "ready" ? (
          h(ViewerState, { t: t, state: state })
        ) : editing ? (
          // While the draft is still loading the FIRST render must not draw an
          // empty textarea: the auto-save timer would then write "" to disk.
          // An EMPTY file also has an empty draft — that is the loaded state,
          // not a pending one (a new file starts at 0 bytes), so only the
          // phase may gate the editor. Gating on `draft === ""` kept every
          // empty file on "reading…" forever, with no editor to type into.
          phase !== "ready"
            ? h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"))
            : h(SourceEditor, {
                t: t,
                path: props.path,
                paneIndex: props.paneIndex,
                draft: draft,
                onDraftChange: setDraft,
                saving: saving,
                conflict: conflict,
                onReload: reloadFromDisk,
                onKeepEditing: () => setConflict(false),
                saveError: saveError,
                onSave: save,
                wrap: wrap,
                findOpen: editFindOpen,
                onFindOpenChange: setEditFindOpen,
              })
        ) : lineCount === 0 ? (
          h(ViewerState, { t: t, state: state })
        ) : h(
            "div",
            { className: "wsr-codePane" },
            findBar,
            goToLineBar,
            h(
              "div",
              {
                className: "wsr-code",
                ref: codeRef,
                "data-wrap": wrap ? "true" : "false",
                "data-chunked": codeView !== null && codeView.chunked ? "true" : undefined,
                style: { "--wsr-line-digits": String(Math.max(1, String(Math.max(1, lineCount)).length)) },
              },
              codeView !== null && codeView.chunked
                ? codeView.chunks.map((chunk) =>
                    h(
                      "div",
                      {
                        key: chunk.startLine,
                        className: "wsr-codeChunk",
                        "data-line-start": chunk.startLine,
                        "data-line-end": chunk.endLine,
                        style: { "--wsr-chunk-h": `${chunk.estimate}px` },
                      },
                      chunk.lines.map((lineText, offset) => codeRow(chunk.startLine + offset, lineText)),
                    ),
                  )
                : codeView !== null && Array.isArray(codeView.lines)
                  ? codeView.lines.map((lineText, index) => codeRow(index + 1, lineText))
                  : null,
            ),
          );
      return h(ViewerShell, { t: t, path: props.path, actions: h(React.Fragment, null, actions, props.actions), belowHead: props.belowHead, onReload: props.onReload, closePreview: props.closePreview }, body);
    }


    function MarkdownViewer(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const editor = useFileEditor(props.ctx, props.sessionId, props.path, fileInstanceKey(props.path), t, props.source);
      const state = useWholeText(props.ctx, props.sessionId, props.path, editor.reloadSeq, props.source);
      const [renderer, setRenderer] = useState(null);
      const bodyRef = useRef(null);
      // The TOC visibility is a GLOBAL, persisted switch (feedback #6): it must
      // not reset to open on every markdown tab. It is driven by the settings
      // sheet now, so the local toggle reads the same preference.
      const tocOpen = editor.prefs.mdToc === true;
      // The markdown renderer is a lazy chunk: first open injects it, later
      // opens reuse the in-memory promise.
      useEffect(() => {
        let alive = true;
        loadMarkdownRenderer()
          .then((loaded) => {
            if (alive && loaded !== undefined) setRenderer(loaded);
          })
          .catch(() => {
            /* the body stays in the rendering state; closing and reopening retries */
          });
        return () => {
          alive = false;
        };
      }, []);

      const ready = state.status === "ready";
      // Rendering the document and its TOC is linear in file size; memoize by
      // the loaded text so typing in the find box / toggling the TOC / any
      // column re-render never reparses a large markdown file.
      const html = useMemo(
        () => (ready && renderer !== null ? renderer.renderMarkdown(state.text) : ""),
        [ready, renderer, state.text],
      );
      const toc = useMemo(
        () => (ready && renderer !== null ? renderer.markdownToc(state.text) : []),
        [ready, renderer, state.text],
      );
      const rendering = ready && renderer === null;
      const markdownLineCount = useMemo(() => (ready ? lineCountOfText(state.text) : 0), [ready, state.text]);
      const goToLine = useGoToLine({
        enabled: !editor.editing && ready && renderer !== null && markdownLineCount > 0,
        paneIndex: props.paneIndex,
        lineCount: markdownLineCount,
        onJump: (line) => {
          scrollMarkdownToPhysicalLine(bodyRef.current, line);
          focusPaneHost(bodyRef.current);
        },
      });

      // ---- In-document find (markdown) -----------------------------------
      // Rendered markdown text nodes are searched without a hit cap. Modern
      // Chromium highlights every hit through the CSS Custom Highlight API
      // (ranges only — the rendered HTML is never mutated); environments
      // without it fall back to wrapping every hit in a tagged <mark>.
      const [findOpen, setFindOpen] = useState(false);
      const [findFocusTick, setFindFocusTick] = useState(0);
      const [findQuery, setFindQuery] = useState("");
      const [findIndex, setFindIndex] = useState(0);
      const [findCount, setFindCount] = useState(0);
      const [findMatchCase, setFindMatchCase] = useState(false);
      const [findUseRegex, setFindUseRegex] = useState(false);
      const [editFindOpen, setEditFindOpen] = useState(false);
      const findPatternError = useMemo(() => finderPatternError(findQuery, findUseRegex), [findQuery, findUseRegex]);
      const markdownMatchesRef = useRef([]);
      const supportsMarkdownHighlights = () => {
        try {
          return (
            typeof CSS !== "undefined" &&
            CSS !== null &&
            CSS.highlights !== undefined &&
            typeof Highlight === "function"
          );
        } catch (_unavailable) {
          return false;
        }
      };
      const clearMarkdownFind = (root) => {
        if (root !== null) {
          const marks = root.querySelectorAll("mark[data-wsr-find]");
          for (const mark of marks) {
            const parent = mark.parentNode;
            if (parent === null) continue;
            parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
            parent.normalize();
          }
        }
        try {
          if (
            typeof CSS !== "undefined" &&
            CSS !== null &&
            CSS.highlights !== undefined &&
            typeof CSS.highlights.delete === "function"
          ) {
            CSS.highlights.delete("wsr-md-find");
            CSS.highlights.delete("wsr-md-find-active");
          }
        } catch (_unavailable) {
          /* highlight registry unavailable */
        }
      };

      useEffect(() => {
        const root = bodyRef.current;
        clearMarkdownFind(root);
        markdownMatchesRef.current = [];
        if (root === null || html === "" || findQuery === "" || findPatternError !== null) {
          setFindCount(0);
          setFindIndex(0);
          return undefined;
        }
        // Snapshot the text nodes first: mutating fallback marks while walking
        // live NodeLists would skip nodes. Matches run per text node
        // (cross-element regexes do not span tags — documented limitation).
        const texts = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if (node.parentElement && node.parentElement.closest("[data-toc],mark[data-wsr-find]")) continue;
          texts.push(node);
        }
        const opts = { matchCase: findMatchCase, useRegex: findUseRegex };
        if (supportsMarkdownHighlights()) {
          const matches = [];
          const allHighlight = new Highlight();
          for (const node of texts) {
            const value = node.nodeValue || "";
            if (value === "") continue;
            const scanner = createTextMatchScanner(value, findQuery, opts);
            scanner.finish();
            for (let index = 0; index < scanner.length; index += 1) {
              const match = scanner.get(index);
              const range = document.createRange();
              range.setStart(node, match.at);
              range.setEnd(node, match.at + match.len);
              allHighlight.add(range);
              matches.push({ node, at: match.at, len: match.len });
            }
          }
          CSS.highlights.set("wsr-md-find", allHighlight);
          markdownMatchesRef.current = matches.map((entry) => ({ ...entry, api: true }));
          setFindCount(matches.length);
          setFindIndex(0);
          return () => clearMarkdownFind(root);
        }
        const marks = [];
        for (const node of texts) {
          const value = node.nodeValue || "";
          const found = findTextMatches(value, findQuery, opts);
          if (found.length === 0) continue;
          const frag = document.createDocumentFragment();
          let from = 0;
          for (const match of found) {
            if (match.at > from) frag.appendChild(document.createTextNode(value.slice(from, match.at)));
            const mark = document.createElement("mark");
            mark.setAttribute("data-wsr-find", String(marks.length));
            mark.className = "wsr-mdHit";
            mark.textContent = value.slice(match.at, match.at + match.len);
            frag.appendChild(mark);
            marks.push(mark);
            from = match.at + match.len;
          }
          if (from < value.length) frag.appendChild(document.createTextNode(value.slice(from)));
          node.parentNode.replaceChild(frag, node);
        }
        markdownMatchesRef.current = marks.map((mark) => ({ mark, api: false }));
        setFindCount(marks.length);
        setFindIndex(0);
        return () => clearMarkdownFind(root);
      }, [html, findQuery, findMatchCase, findUseRegex, findPatternError, editor.editing]);

      // Highlight the current hit and scroll it into view.
      useEffect(() => {
        const matches = markdownMatchesRef.current;
        const active = matches[findIndex];
        if (active === undefined) {
          try {
            if (
              typeof CSS !== "undefined" &&
              CSS !== null &&
              CSS.highlights !== undefined &&
              typeof CSS.highlights.delete === "function"
            ) {
              CSS.highlights.delete("wsr-md-find-active");
            }
          } catch (_unavailable) {
            /* ignore */
          }
          return;
        }
        if (active.api !== true) {
          matches.forEach((entry, at) => {
            if (entry.mark === undefined) return;
            if (at === findIndex) entry.mark.classList.add("wsr-mdHitActive");
            else entry.mark.classList.remove("wsr-mdHitActive");
          });
          if (active.mark !== undefined && typeof active.mark.scrollIntoView === "function") {
            active.mark.scrollIntoView({ block: "center", inline: "nearest" });
          }
          return;
        }
        try {
          if (
            typeof CSS === "undefined" ||
            CSS === null ||
            CSS.highlights === undefined ||
            typeof Highlight !== "function"
          ) {
            return;
          }
          const range = document.createRange();
          range.setStart(active.node, active.at);
          range.setEnd(active.node, active.at + active.len);
          const activeHighlight = new Highlight();
          activeHighlight.add(range);
          CSS.highlights.set("wsr-md-find-active", activeHighlight);
          const box = bodyRef.current;
          if (box !== null && typeof box.getBoundingClientRect === "function" && typeof range.getBoundingClientRect === "function") {
            const rect = range.getBoundingClientRect();
            if (rect !== null && rect !== undefined && (rect.height > 0 || rect.width > 0)) {
              const boxRect = box.getBoundingClientRect();
              const target = box.scrollTop + (rect.top - boxRect.top) + rect.height / 2 - box.clientHeight / 2;
              box.scrollTop = Math.max(0, target);
            }
          }
        } catch (_unavailable) {
          /* range may be detached by a render */
        }
      }, [findIndex, findCount]);

      const stepFind = (delta) => {
        if (findCount <= 0) return;
        setFindIndex((value) => ((value + delta) % findCount + findCount) % findCount);
      };
      const closeFind = () => {
        setFindOpen(false);
        setFindQuery("");
        setFindIndex(0);
      };
      // The column's configurable in-file shortcut opens the in-document finder
      // while the preview (not the editor) is mounted. The event names the
      // focused pane so a split's other markdown preview stays closed.
      useEffect(() => {
        const onFind = (event) => {
          const detail = event && event.detail;
          if (!detail || detail.paneIndex !== props.paneIndex) return;
          if (editor.editing || bodyRef.current === null) return;
          if (typeof detail.selection === "string" && detail.selection !== "") {
            setFindQuery(detail.selection);
            setFindIndex(0);
          }
          setFindOpen(true);
          // Focus/select the input even when the bar is already open.
          setFindFocusTick((value) => value + 1);
          detail.handled = true;
        };
        window.addEventListener("wsr:find-in-file", onFind);
        return () => window.removeEventListener("wsr:find-in-file", onFind);
      }, [editor.editing, props.paneIndex]);

      // Preview-only: edit mode has its own finder inside SourceEditor, and
      // leaving this one mounted would stack a second (stale) bar above the
      // editor after Find → Edit.
      const findBar = !editor.editing && findOpen
        ? h(FindBar, {
            t: t,
            value: findQuery,
            onChange: (value) => {
              setFindQuery(value);
              setFindIndex(0);
            },
            error: findPatternError,
            matchCase: findMatchCase,
            onToggleMatchCase: () => {
              setFindMatchCase((value) => !value);
              setFindIndex(0);
            },
            useRegex: findUseRegex,
            onToggleRegex: () => {
              setFindUseRegex((value) => !value);
              setFindIndex(0);
            },
            count: findCount,
            index: findCount === 0 ? -1 : findIndex,
            onNext: () => stepFind(1),
            onPrev: () => stepFind(-1),
            onClose: closeFind,
            focusTick: findFocusTick,
            canReplace: false,
          })
        : null;
      const goToLineBar = goToLine.open
        ? h(GoToLineBar, {
            t: t,
            value: goToLine.value,
            lineCount: Math.max(1, markdownLineCount),
            focusTick: goToLine.focusTick,
            error: goToLine.error,
            onChange: goToLine.change,
            onSubmit: goToLine.submit,
            onClose: goToLine.close,
          })
        : null;

      // Mermaid blocks load their runtime lazily on first use, then render.
      useEffect(() => {
        const root = bodyRef.current;
        if (root === null || html === "") return;
        const nodes = root.querySelectorAll("[data-mermaid]");
        if (nodes.length === 0) return;
        let alive = true;
        loadMermaidRuntime()
          .then((mermaid) => {
            if (!alive || mermaid === undefined || typeof mermaid.render !== "function") return;
            nodes.forEach((node) => {
              const source = node.getAttribute("data-mermaid") || "";
              const id = `wsr-mmd-${Math.random().toString(36).slice(2)}`;
              mermaid
                .render(id, source)
                .then((result) => {
                  node.innerHTML = (result && result.svg) || "";
                })
                .catch(() => {
                  /* keep the code block */
                });
            });
          })
          .catch(() => {
            /* no mermaid runtime: keep the code block */
          });
        return () => {
          alive = false;
        };
      }, [html]);

      // A content-search hit opens the markdown tab at its physical source
      // line: jump to the rendered block whose source span contains it.
      const markdownCursorLine = typeof props.cursorLine === "number" && props.cursorLine > 1 ? props.cursorLine : 1;
      useEffect(() => {
        if (markdownCursorLine <= 1 || editor.editing || !ready || renderer === null) return;
        const root = bodyRef.current;
        if (root === null) return;
        scrollMarkdownToPhysicalLine(root, markdownCursorLine);
      }, [markdownCursorLine, editor.editing, ready, renderer, html]);

      const editBar =
        editor.prefs.autoSave === true
          ? h(AutoSaveBar, {
              t: t,
              saving: editor.saving,
              saveError: editor.saveError,
              conflict: editor.conflict,
              dirty: editor.dirty,
              lastSavedAt: editor.lastSavedAt,
            })
          : h(
              "div",
              { className: "wsr-pager" },
              h("button", { type: "button", className: "wsr-inlineBtn", disabled: editor.saving || !editor.dirty, onClick: () => void editor.save() }, localized(t, "file.save", "保存", "Save")),
              h("button", { type: "button", className: "wsr-inlineBtnGhost", onClick: editor.cancelEdit }, localized(t, "file.edit.cancel", "取消", "Cancel")),
            );
      const editFindButton = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn",
          "data-pressed": editFindOpen || undefined,
          "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          onClick: () => setEditFindOpen((value) => !value),
        },
        h(WsrSearchIcon, { size: 13 }),
      );
      const actions = editor.editing
        ? h("div", { className: "wsr-previewActions" }, editBar, editFindButton)
        : h(
            "div",
            { className: "wsr-previewActions" },
            // In-document find. Its OWN button, independent of the file
            // toolbar's fold switch (they are unrelated controls).
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "data-pressed": findOpen || undefined,
                "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                onClick: () => {
                  if (findOpen) closeFind();
                  else setFindOpen(true);
                },
              },
              h(WsrSearchIcon, { size: 13 }),
            ),
            toc.length > 0
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-iconBtn",
                    "data-pressed": tocOpen || undefined,
                    "aria-label": localized(t, "file.toc", "目录", "Table of contents"),
                    title: localized(t, "file.toc", "目录", "Table of contents"),
                    onClick: () => commitPrefs({ mdToc: !tocOpen }),
                  },
                  h(WsrCaret, { size: 13 }),
                )
              : null,
            h(
              "button",
              { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.edit", "编辑", "Edit"), title: localized(t, "file.edit", "编辑", "Edit"), onClick: () => void editor.startEdit() },
              h(WsrEditIcon, { size: 13 }),
            ),
          );

      const body =
        editor.editing ? (
          h(SourceEditor, {
            t: t,
            path: props.path,
            paneIndex: props.paneIndex,
            draft: editor.draft,
            onDraftChange: editor.setDraft,
            saving: editor.saving,
            conflict: editor.conflict,
            onReload: editor.reloadFromDisk,
            onKeepEditing: () => editor.setConflict(false),
            saveError: editor.saveError,
            onSave: editor.save,
            wrap: editor.prefs.wrapLines !== false,
            findOpen: editFindOpen,
            onFindOpenChange: setEditFindOpen,
          })
        ) :state.status !== "ready" ? (
          h(ViewerState, { t: t, state: state })
        ) : rendering ? (
          h("div", { className: "wsr-empty" }, localized(t, "file.preview.rendering", "正在渲染…", "Rendering…"))
        ) : h(
            "div",
            { className: "wsr-markdown" },
            toc.length > 0 && tocOpen
              ? h(
                  "div",
                  { className: "wsr-toc" },
                  h("div", { className: "wsr-tocTitle" }, localized(t, "file.toc", "目录", "Table of contents")),
                  toc.map((item) =>
                    h(
                      "a",
                      {
                        key: item.id,
                        className: "wsr-tocRow",
                        style: { paddingLeft: `${(item.level - 1) * 8}px` },
                        href: `#${item.id}`,
                        title: item.label,
                      },
                      item.label,
                    ),
                  ),
                )
              : null,
            h("div", { className: "wsr-markdownBody", ref: bodyRef, dangerouslySetInnerHTML: { __html: html } }),
          );
      // The find bar sits ABOVE the scrolling body (not inside it), so it never
      // scrolls away and never corrupts the rendered HTML it searches.
      const shellBody = h(
        "div",
        { className: "wsr-mdShell" },
        findBar,
        goToLineBar,
        body,
      );
      return h(ViewerShell, { t: t, path: props.path, actions: h(React.Fragment, null, actions, props.actions), belowHead: props.belowHead, mdShell: true, onReload: props.onReload, closePreview: props.closePreview }, shellBody);
    }

    /* ---- jsonl ----------------------------------------------------- */

    function parseJsonlLine(line) {
      const trimmed = line.trim();
      if (trimmed === "") return { ok: false, error: "" };
      try {
        return { ok: true, value: JSON.parse(trimmed) };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }

    function summarizeJsonl(value) {
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${value.length} items]`;
      if (typeof value === "object") {
        const entries = Object.entries(value);
        if (entries.length === 0) return "{}";
        const parts = entries.map(
          ([key, item]) =>
            `${key}: ${typeof item === "object" && item !== null ? (Array.isArray(item) ? `[…${item.length}]` : "{…}") : JSON.stringify(item) ?? String(item)}`,
        );
        const text = `{${parts.join(", ")}}`;
        return text.length <= 200 ? text : `${text.slice(0, 199)}…`;
      }
      const literal = JSON.stringify(value) ?? String(value);
      return literal.length <= 200 ? literal : `${literal.slice(0, 199)}…`;
    }

    function JsonlViewer(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const editor = useFileEditor(props.ctx, props.sessionId, props.path, fileInstanceKey(props.path), t, props.source);
      const state = useWholeText(props.ctx, props.sessionId, props.path, editor.reloadSeq, props.source);
      const listRef = useRef(null);
      const previewSubject = state.status === "ready" ? state.text : "";
      const jsonlLineCount = state.status === "ready" ? lineCountOfText(state.text) : 0;
      // A 14k-line JSONL used to parse + render 14k cards up front; past the
      // threshold only the rows around the scroll viewport are parsed and
      // mounted, with fixed-height spacers carrying the rest of the list.
      const virtual = jsonlLineCount > JSONL_VIRTUAL_LINES;
      const [listScrollTop, setListScrollTop] = useState(0);
      const [listHeight, setListHeight] = useState(0);
      const rawLines = useMemo(
        () => (state.status === "ready" && !editor.editing ? state.text.split("\n") : []),
        [state.status, state.text, editor.editing],
      );
      const records = useMemo(
        () => (!virtual && !editor.editing ? rawLines.map(parseJsonlLine) : []),
        [rawLines, virtual, editor.editing],
      );
      useEffect(() => {
        if (!virtual || editor.editing || state.status !== "ready") return undefined;
        const list = listRef.current;
        if (list === null || list === undefined) return undefined;
        setListScrollTop(list.scrollTop);
        const measure = () => setListHeight(list.clientHeight);
        measure();
        let observer = null;
        if (typeof ResizeObserver === "function") {
          observer = new ResizeObserver(measure);
          observer.observe(list);
        }
        return () => {
          if (observer !== null) observer.disconnect();
        };
      }, [virtual, editor.editing, state.status, jsonlLineCount]);
      const onListScroll = (event) => {
        if (!virtual) return;
        const list = event.currentTarget;
        if (list !== null && list !== undefined) setListScrollTop(list.scrollTop);
      };
      const [editFindOpen, setEditFindOpen] = useState(false);
      const find = useTextFinder({
        subject: previewSubject,
        enabled: !editor.editing,
        paneIndex: props.paneIndex,
        onReveal: (match) => {
          const line = lineOfTextOffset(previewSubject, match.at);
          const root = listRef.current;
          if (root === null || typeof root.querySelector !== "function") return;
          if (virtual) {
            scrollJsonlToPhysicalLine(root, line);
            return;
          }
          const row = root.querySelector(`[data-jsonl-line="${String(line)}"]`);
          if (row !== null && typeof row.scrollIntoView === "function") {
            row.scrollIntoView({ block: "center", inline: "nearest" });
          }
        },
      });
      const goToLine = useGoToLine({
        enabled: !editor.editing && state.status === "ready" && jsonlLineCount > 0,
        paneIndex: props.paneIndex,
        lineCount: jsonlLineCount,
        onJump: (line) => {
          scrollJsonlToPhysicalLine(listRef.current, line);
          focusPaneHost(listRef.current);
        },
      });
      const goToLineBar = goToLine.open
        ? h(GoToLineBar, {
            t: t,
            value: goToLine.value,
            lineCount: Math.max(1, jsonlLineCount),
            focusTick: goToLine.focusTick,
            error: goToLine.error,
            onChange: goToLine.change,
            onSubmit: goToLine.submit,
            onClose: goToLine.close,
          })
        : null;
      const jsonlCursorLine = typeof props.cursorLine === "number" && props.cursorLine > 1 ? props.cursorLine : 1;
      useEffect(() => {
        if (jsonlCursorLine <= 1 || editor.editing || state.status !== "ready") return;
        scrollJsonlToPhysicalLine(listRef.current, jsonlCursorLine);
      }, [jsonlCursorLine, editor.editing, state.status, jsonlLineCount]);
      const findBar = !editor.editing && find.open
        ? h(FindBar, {
            t: t,
            value: find.query,
            onChange: find.changeQuery,
            error: find.patternError,
            matchCase: find.matchCase,
            onToggleMatchCase: find.toggleMatchCase,
            useRegex: find.useRegex,
            onToggleRegex: find.toggleRegex,
            count: find.count,
            index: find.index,
            onNext: find.next,
            onPrev: find.prev,
            onClose: find.closeBar,
            focusTick: find.focusTick,
            canReplace: false,
          })
        : null;
      const editBar =
        editor.prefs.autoSave === true
          ? h(AutoSaveBar, {
              t: t,
              saving: editor.saving,
              saveError: editor.saveError,
              conflict: editor.conflict,
              dirty: editor.dirty,
              lastSavedAt: editor.lastSavedAt,
            })
          : h(
              "div",
              { className: "wsr-pager" },
              h("button", { type: "button", className: "wsr-inlineBtn", disabled: editor.saving || !editor.dirty, onClick: () => void editor.save() }, localized(t, "file.save", "保存", "Save")),
              h("button", { type: "button", className: "wsr-inlineBtnGhost", onClick: editor.cancelEdit }, localized(t, "file.edit.cancel", "取消", "Cancel")),
            );
      const editFindButton = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn",
          "data-pressed": editFindOpen || undefined,
          "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          onClick: () => setEditFindOpen((value) => !value),
        },
        h(WsrSearchIcon, { size: 13 }),
      );
      const actions = editor.editing
        ? h("div", { className: "wsr-previewActions" }, editBar, editFindButton)
        : h(
            "div",
            { className: "wsr-previewActions" },
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "data-pressed": find.open || undefined,
                "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
                onClick: find.toggleBar,
              },
              h(WsrSearchIcon, { size: 13 }),
            ),
            h(
              "button",
              { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.edit", "编辑", "Edit"), title: localized(t, "file.edit", "编辑", "Edit"), onClick: () => void editor.startEdit() },
              h(WsrEditIcon, { size: 13 }),
            ),
          );
      // Windowed list geometry (only meaningful while `virtual` is true).
      const recordCount = virtual ? jsonlLineCount : records.length;
      const virtualOverscan = 8;
      const viewportHeight = listHeight > 0 ? listHeight : 600;
      const firstVisible = virtual
        ? Math.max(0, Math.floor(listScrollTop / JSONL_ROW_HEIGHT) - virtualOverscan)
        : 0;
      const lastVisible = virtual
        ? Math.min(jsonlLineCount, firstVisible + Math.ceil(viewportHeight / JSONL_ROW_HEIGHT) + virtualOverscan * 2)
        : 0;
      const virtualRows = [];
      if (virtual) {
        for (let index = firstVisible; index < lastVisible; index += 1) {
          const record = parseJsonlLine(rawLines[index] || "");
          if (record.ok === false) {
            virtualRows.push(
              record.error === ""
                ? h("div", { key: index, className: "wsr-jsonlRow", "data-jsonl-line": index + 1, style: { visibility: "hidden" }, "aria-hidden": "true" })
                : h("div", { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow wsr-jsonlRowError" }, `${index + 1}: ${record.error}`),
            );
          } else {
            virtualRows.push(
              h(
                "div",
                { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow" },
                h("div", { className: "wsr-jsonlIndex" }, String(index + 1)),
                h("div", { className: "wsr-jsonlSummary", title: JSON.stringify(record.value) }, summarizeJsonl(record.value)),
              ),
            );
          }
        }
      }
      const body =
        editor.editing ? (
          h(SourceEditor, {
            t: t,
            path: props.path,
            paneIndex: props.paneIndex,
            draft: editor.draft,
            onDraftChange: editor.setDraft,
            saving: editor.saving,
            conflict: editor.conflict,
            onReload: editor.reloadFromDisk,
            onKeepEditing: () => editor.setConflict(false),
            saveError: editor.saveError,
            onSave: editor.save,
            wrap: editor.prefs.wrapLines !== false,
            findOpen: editFindOpen,
            onFindOpenChange: setEditFindOpen,
          })
        ) :state.status !== "ready" ? (
          h(ViewerState, { t: t, state: state })
        ) : recordCount === 0 ? (
          h("div", { className: "wsr-empty" }, localized(t, "file.preview.empty", "该文件为空。", "This file is empty."))
        ) : h(
            "div",
            { className: "wsr-codePane" },
            findBar,
            goToLineBar,
            h(
              "div",
              virtual
                ? {
                    className: "wsr-jsonl",
                    ref: listRef,
                    "data-virtual": "true",
                    "data-line-count": String(jsonlLineCount),
                    onScroll: onListScroll,
                  }
                : { className: "wsr-jsonl", ref: listRef },
              virtual
                ? [
                    firstVisible > 0
                      ? h("div", {
                          key: "spacer-top",
                          className: "wsr-jsonlSpacer",
                          style: { height: `${firstVisible * JSONL_ROW_HEIGHT}px` },
                          "aria-hidden": "true",
                        })
                      : null,
                    ...virtualRows,
                    lastVisible < jsonlLineCount
                      ? h("div", {
                          key: "spacer-bottom",
                          className: "wsr-jsonlSpacer",
                          style: { height: `${(jsonlLineCount - lastVisible) * JSONL_ROW_HEIGHT}px` },
                          "aria-hidden": "true",
                        })
                      : null,
                  ]
                : records.map((record, index) =>
                    record.ok === false
                      ? record.error === ""
                        ? null
                        : h("div", { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow wsr-jsonlRowError" }, `${index + 1}: ${record.error}`)
                      : h(
                          "div",
                          { key: index, "data-jsonl-line": index + 1, className: "wsr-jsonlRow" },
                          h("div", { className: "wsr-jsonlIndex" }, String(index + 1)),
                          h("div", { className: "wsr-jsonlSummary", title: JSON.stringify(record.value) }, summarizeJsonl(record.value)),
                        ),
                  ),
            ),
          );
      return h(ViewerShell, { t: t, path: props.path, actions: h(React.Fragment, null, actions, props.actions), belowHead: props.belowHead, onReload: props.onReload, closePreview: props.closePreview }, body);
    }

    /* ---- html sandbox ---------------------------------------------- */

    function HtmlViewer(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      // The sandbox needs the WHOLE document, not one preview page (feedback #7).
      const editor = useFileEditor(props.ctx, props.sessionId, props.path, fileInstanceKey(props.path), t, props.source);
      const state = useFullTextPreview(props.ctx, props.sessionId, props.path, editor.reloadSeq, props.source);
      const [editFindOpen, setEditFindOpen] = useState(false);
      const editBar =
        editor.prefs.autoSave === true
          ? h(AutoSaveBar, {
              t: t,
              saving: editor.saving,
              saveError: editor.saveError,
              conflict: editor.conflict,
              dirty: editor.dirty,
              lastSavedAt: editor.lastSavedAt,
            })
          : h(
              "div",
              { className: "wsr-pager" },
              h("button", { type: "button", className: "wsr-inlineBtn", disabled: editor.saving || !editor.dirty, onClick: () => void editor.save() }, localized(t, "file.save", "保存", "Save")),
              h("button", { type: "button", className: "wsr-inlineBtnGhost", onClick: editor.cancelEdit }, localized(t, "file.edit.cancel", "取消", "Cancel")),
            );
      const editFindButton = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn",
          "data-pressed": editFindOpen || undefined,
          "aria-label": localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          title: localized(t, "file.find.toggle", "在文件中查找", "Find in file"),
          onClick: () => setEditFindOpen((value) => !value),
        },
        h(WsrSearchIcon, { size: 13 }),
      );
      const actions = editor.editing
        ? h("div", { className: "wsr-previewActions" }, editBar, editFindButton)
        : h(
            "div",
            { className: "wsr-previewActions" },
            h(
              "button",
              { type: "button", className: "wsr-iconBtn", "aria-label": localized(t, "file.edit", "编辑", "Edit"), title: localized(t, "file.edit", "编辑", "Edit"), onClick: () => void editor.startEdit() },
              h(WsrEditIcon, { size: 13 }),
            ),
          );
      const body =
        editor.editing ? (
          h(SourceEditor, {
            t: t,
            path: props.path,
            paneIndex: props.paneIndex,
            draft: editor.draft,
            onDraftChange: editor.setDraft,
            saving: editor.saving,
            conflict: editor.conflict,
            onReload: editor.reloadFromDisk,
            onKeepEditing: () => editor.setConflict(false),
            saveError: editor.saveError,
            onSave: editor.save,
            wrap: editor.prefs.wrapLines !== false,
            findOpen: editFindOpen,
            onFindOpenChange: setEditFindOpen,
          })
        ) :state.status !== "ready" ? (
          h(ViewerState, { t: t, state: state })
        ) : h("iframe", {
            className: "wsr-htmlFrame",
            title: baseName(props.path),
            sandbox: HTML_IFRAME_SANDBOX,
            srcDoc: state.text,
          });
      return h(ViewerShell, { t: t, path: props.path, actions: h(React.Fragment, null, actions, props.actions), belowHead: props.belowHead, onReload: props.onReload, closePreview: props.closePreview }, body);
    }

    /* ---- image ----------------------------------------------------- */

    const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"]);

    /**
     * Raster / vector image preview. The bytes come from the host's raw route
     * (same workspace containment + session fence as every other read route); the
     * <img> is a plain subresource, so the browser decodes and caches it.
     */
    function ImageViewer(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      // An external tab has no workspace-relative path, so it is served by its
      // host handle; a workspace tab keeps the containment-checked path route.
      const token = externalTokenOf(props.source);
      const src =
        token !== undefined
          ? `/workspace-region/res/raw?token=${encodeURIComponent(token)}`
          : `/workspace-region/raw?sessionId=${encodeURIComponent(props.sessionId)}&path=${encodeURIComponent(props.path)}`;
      const body = h(
        "div",
        { className: "wsr-imageBody" },
        h("img", { className: "wsr-image", src: src, alt: baseName(props.path), title: props.path }),
      );
      return h(ViewerShell, { t: t, path: props.path, actions: props.actions, belowHead: props.belowHead, onReload: props.onReload, closePreview: props.closePreview }, body);
    }

    /** Dispatch a file to its viewer by extension (ROADMAP B2). */
    function FileViewer(props) {
      const ext = extOf(props.path);
      if (ext === "html" || ext === "htm") return h(HtmlViewer, props);
      if (ext === "jsonl" || ext === "ndjson") return h(JsonlViewer, props);
      if (ext === "md" || ext === "markdown") return h(MarkdownViewer, props);
      if (IMAGE_EXTS.has(ext)) return h(ImageViewer, props);
      return h(TextViewer, props);
    }

    /** Whether a file's extension is one the in-place editor may open. */
    function isTextLikePath(path) {
      const ext = extOf(path);
      if (ext === "html" || ext === "htm" || ext === "jsonl" || ext === "ndjson") return true;
      if (ext === "md" || ext === "markdown") return true;
      if (IMAGE_EXTS.has(ext)) return false;
      return true;
    }

    /** Whether a file extension is markdown. */
    function isMarkdownPath(path) {
      const ext = extOf(path);
      return ext === "md" || ext === "markdown";
    }

    /** Whether a file extension is an HTML document (sandbox preview). */
    function isHtmlPath(path) {
      const ext = extOf(path);
      return ext === "html" || ext === "htm";
    }

    /**
     * Whether a viewer may ENTER edit mode on its own for this file.
     *
     * Two independent settings drive it: markdown and HTML are preview-first
     * (HTML is excluded from "open in the editor" like Markdown; it only
     * enters edit mode when the user clicks Edit), and everything else obeys
     * "open in the editor". Anything that is not text stays read-only.
     */
    function autoEditApplies(path, prefs) {
      if (!isTextLikePath(path)) return false;
      if (isMarkdownPath(path)) return prefs.mdPreview === false;
      if (isHtmlPath(path)) return false;
      return prefs.autoEdit === true;
    }

    /**
     * The smallest useful width/height of one split pane, in px. A drag never
     * pushes a pane below it (and shrinks the floor automatically when the
     * column is too narrow to give every pane that much).
     */
    const PANE_MIN_PX = 96;
    /**
     * Fit a ratio array to `count` entries without renormalizing the survivors
     * (normalizing is what silently resets a drag back to equal panes). Extra
     * entries are dropped and the remainder is rebalanced; missing entries
     * enter with an even share.
     */
    function fitPaneRatios(list, count) {
      if (!Array.isArray(list) || list.length === 0) {
        return Array.from({ length: count }, () => 1 / count);
      }
      const clean = list
        .slice(0, count)
        .map((value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0));
      if (clean.length < count) {
        const sum = clean.reduce((a, b) => a + b, 0);
        const even = sum > 0 ? sum / clean.length : 1;
        while (clean.length < count) clean.push(even);
      }
      const sum = clean.reduce((a, b) => a + b, 0);
      return sum > 0 ? clean.map((value) => value / sum) : Array.from({ length: count }, () => 1 / count);
    }

    /**
     * One drag step on the divider at `index`, moving it to `raw` (the pointer
     * position as a ratio of the container).
     *
     * Divider `index` separates pane `index-1` (left) from pane `index` (right);
     * those two form the movable PAIR and every other pane keeps its size. The
     * pair's total is FIXED, so the only real decision is how the pointer
     * divides it — which is why this clamps the pointer into the pair's own
     * window instead of moving widths and repairing them afterwards. (Repairing
     * afterwards is what made a 3-pane layout widen its left neighbour: the
     * floor moved the pane a second time without giving the width back.)
     */
    function dragPaneRatios(ratios, index, raw, spanPx) {
      const sizes = ratios.slice();
      const count = sizes.length;
      if (index < 1 || index >= count) return sizes;
      const minPx = Math.min(PANE_MIN_PX, spanPx / (count * 2));
      // Ratios sum to 1, so the floor is a plain fraction of the container.
      const floor = minPx / Math.max(1, spanPx);
      // Absolute position of the pair's left edge (panes 0 .. index-2).
      let leftOfPair = 0;
      for (let at = 0; at < index - 1; at += 1) leftOfPair += sizes[at];
      const pairTotal = sizes[index - 1] + sizes[index];
      // The divider may sit anywhere in [left+floor, left+pairTotal-floor], and
      // the window collapses to the middle if the pair cannot hold two floors.
      const lower = leftOfPair + Math.min(floor, pairTotal / 2);
      const upper = leftOfPair + pairTotal - Math.min(floor, pairTotal / 2);
      const pointer = Number.isFinite(raw) ? raw : lower;
      const divider = Math.min(upper, Math.max(lower, pointer));
      const nextLeft = divider - leftOfPair;
      const nextRight = pairTotal - nextLeft;
      // REPLACE the two positions of the pair — the array length must never
      // change here. (A previous version concatenated them, which grew a
      // 2-pane layout to 3 entries on the first drag; the extra entry then made
      // every later step target a phantom column and the layout stuck.)
      const merged = new Array(count);
      for (let at = 0; at < count; at += 1) {
        merged[at] = at === index - 1 ? nextLeft : at === index ? nextRight : sizes[at];
      }
      const sum = merged.reduce((a, b) => a + b, 0);
      return sum > 0 ? merged.map((value) => value / sum) : Array.from({ length: count }, () => 1 / count);
    }

    /** Number of panes a split currently shows (1 = not split). */
    function paneCountOf(tabs) {
      return Math.max(1, Array.isArray(tabs.panes) ? tabs.panes.length : 1);
    }

    /**
     * The content split: N equal-height columns plus the drag handles between
     * them. The ratios persisted on `tabs` are the single source of truth for
     * the layout — panes are sized by percentage (a custom property, because a
     * `flex` shorthand in a class rule beats an inline `flex-basis`), so a
     * pane's content can never inflate or collapse its track, and every drag
     * step continues from the committed split.
     */
    function SplitPanes(props) {
      const tabs = props.tabs;
      const wrapRef = useRef(null);
      const count = paneCountOf(tabs);
      const colRatios = fitPaneRatios(tabs.paneCols, count);
      // `tabs` is read at COMMIT time: a step is relative to the ratios the
      // last commit produced, so a stale snapshot can never win a race.
      const latest = useRef(null);
      latest.current = { tabs, col: colRatios };
      // One gesture at a time: a second pointerdown while the previous window
      // listeners live would otherwise commit two splits per frame.
      const dragCleanup = useRef(null);
      const endDrag = () => {
        if (dragCleanup.current !== null) {
          dragCleanup.current();
          dragCleanup.current = null;
        }
      };
      useEffect(() => endDrag, []);

      const startDrag = (index) => (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        endDrag();
        const el = wrapRef.current;
        if (el === null) return;
        const rect = el.getBoundingClientRect();
        const span = rect.width;
        const origin = rect.left;
        let commits = 0;
        const move = (pointer) => {
          const raw = (pointer.clientX - origin) / Math.max(1, span);
          const current = latest.current;
          const norm = dragPaneRatios(current.col, index, raw, span);
          if (Array.isArray(current.col) && norm.some((item, at) => item !== current.col[at])) {
            props.onCommit({ ...current.tabs, paneCols: norm });
            commits += 1;
          }
        };
        const onMove = (event) => {
          event.preventDefault();
          move(event);
        };
        const onPointerUp = () => {
          // A press without a move re-evenly distributes the panes — the
          // escape hatch if a split ever feels pinned.
          if (commits === 0) {
            const current = latest.current;
            props.onCommit({ ...current.tabs, paneCols: evenRatios(paneCountOf(current.tabs)) });
          }
          endDrag();
        };
        const onPointerCancel = () => endDrag();
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onPointerUp);
        window.addEventListener("pointercancel", onPointerCancel);
        dragCleanup.current = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerCancel);
        };
      };
      // Reads the split from the layout instead of tracking mousemove: the
      // browser's own event loop is enough, and keyboard users get the same
      // affordance (arrow keys on the separator).
      const nudge = (index) => (event) => {
        const step = event.shiftKey ? 0.05 : 0.02;
        let delta = 0;
        if (event.key === "ArrowLeft") delta = -step;
        else if (event.key === "ArrowRight") delta = step;
        else return;
        event.preventDefault();
        const el = wrapRef.current;
        const rect = el === null ? { width: 1 } : el.getBoundingClientRect();
        const current = latest.current;
        const base = current.col.reduce((a, b) => a + b, 0);
        const target = current.col.slice(0, index).reduce((a, b) => a + b, 0) + current.col[index] + delta;
        props.onCommit({
          ...current.tabs,
          paneCols: dragPaneRatios(current.col, index, target / Math.max(1, base), rect.width),
        });
      };
      const separators = [];
      for (let index = 1; index < count; index += 1) {
        const left = colRatios.slice(0, index).reduce((a, b) => a + b, 0);
        separators.push(
          h("div", {
            key: `handle-col-${index}`,
            className: "wsr-paneResizeCol",
            style: { left: `${left * 100}%` },
            role: "separator",
            tabIndex: 0,
            "aria-orientation": "vertical",
            "aria-valuenow": Math.round(left * 100),
            "aria-valuemin": 0,
            "aria-valuemax": 100,
            "aria-label":
              typeof props.t === "function"
                ? localized(
                    props.t,
                    "file.split.resize",
                    `调整第 ${index} 与第 ${index + 1} 个窗格的分隔线`,
                    `Resize the divider after pane ${index}`,
                  )
                : "resize",
            onPointerDown: startDrag(index),
            onKeyDown: nudge(index),
          }),
        );
      }
      return h(
        "div",
        { className: "wsr-panes", style: { display: "flex" }, ref: wrapRef },
        tabs.panes.map((key, index) =>
          props.renderPane(key, index, { "--wsr-pane-basis": `${colRatios[index] * 100}%` }),
        ),
        separators,
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: file page body                                           *
     * ------------------------------------------------------------------ */

    function FileTabBody(props) {
      const tree = useSource(null, treeSource, (value) => value);
      const tabs = useSource(null, tabsSource, (value) => value);
      const region = useSource(null, regionSource, (value) => value);
      const prefs = useSource(null, prefsSource, (value) => value);
      const gitFeed = useSource(null, gitSource, (value) => value);
      const vcsTools = useSource(null, vcsToolsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const carrier = carrierSessionId(region);
      const activeKey = tabs.active.file;
      const active = tabs.instances.find((row) => row.key === activeKey && row.type === "file") || null;
      // The saved search configuration (mode, filters, toggles) is global; the
      // live query and its results are the per-workspace `tabs.search`.
      const searchPrefs = prefs.search;
      const search = tabs.search;
      // The input mirrors the input as the user types and seeds from the
      // persisted query, so a reload resumes the same search.
      const [query, setQuery] = useState(tabs.search.query);
      const searchRequestRef = useRef(0);
      // Armed by the user typing/Enter: the first result of that search may
      // re-open the tree pane when the results would otherwise be invisible.
      const searchArmedRef = useRef(false);
      const searchInputRef = useRef(null);
      // A shortcut press expands the toolbar (if folded) and focuses the
      // search input after the commit has painted.
      const [focusSearchTick, setFocusSearchTick] = useState(0);
      const refreshAbortRef = useRef(null);
      const [creating, setCreating] = useState(null); // { kind:'file'|'folder', dir, name }
      const [renaming, setRenaming] = useState(null); // { path, name }
      const [removing, setRemoving] = useState(null); // { path, name, isDir }
      const [notice, setNotice] = useState(null); // { kind:'error'|'done', text }
      const [busy, setBusy] = useState(false);
      // The directory new entries land in: the last directory the user opened
      // or browsed (DESIGN-files-interaction §6 通用约定). Falls back to the
      // workspace root; the creator row shows the target in its title.
      const [targetDir, setTargetDir] = useState("");
      // A search DIRECTORY hit asks the tree to reveal that row (§6.1):
      // expand/load its ancestors, scroll it into view and flash a highlight.
      // `seq` retriggers the reveal when the same directory is picked twice.
      const [revealTarget, setRevealTarget] = useState(null); // { path, seq }
      const revealSeqRef = useRef(0);
      // Row/selection context menu (DESIGN-files-interaction §5.1):
      // { path, isDir, x, y } — null closes it.
      const [menu, setMenu] = useState(null);
      // Per-target VCS probe for the open menu: { path, vcs }. The workspace
      // root's VCS is only a fallback when the probe fails.
      const [menuVcs, setMenuVcs] = useState(null);
      const menuProbeRef = useRef(0);
      // Preview reload: a dirty editor is reloaded only after a confirm, since
      // a reload remounts the viewer and would drop the draft.
      const [reloadSeq, setReloadSeq] = useState(0);
      const [reloadConfirm, setReloadConfirm] = useState(false);
      const dirtyMapForViewer = useSource(null, editorDirtySource, (value) => value);
      // Side-by-side tree width (null = use the persisted value) and the sort menu.
      const [dragWidth, setDragWidth] = useState(null);
      const resizeRef = useRef(null);
      // Search UI: the advanced filter popover, the saved-setup menu, a manual
      // re-run counter (Enter), and a local name prompt for saving a setup.
      const [filterOpen, setFilterOpen] = useState(false);
      const [presetMenu, setPresetMenu] = useState(null); // { x, y }
      const [moreMenu, setMoreMenu] = useState(null); // { x, y } narrow toolbar menu
      const [presetDelete, setPresetDelete] = useState(null); // preset name pending confirm
      const [searchEpoch, setSearchEpoch] = useState(0);
      const [namePrompt, setNamePrompt] = useState(null); // { title, value, resolve }
      // Workspace replace (content mode only, feedback #5): the collapsible
      // replace row, its pending confirm, and a throttled progress label.
      const [replaceOpen, setReplaceOpen] = useState(false);
      const [replaceValue, setReplaceValue] = useState("");
      const [replaceBusy, setReplaceBusy] = useState(false);
      const [replaceConfirm, setReplaceConfirm] = useState(null); // { files, count, sample }
      const [replaceProgress, setReplaceProgress] = useState(null); // string | null
      const [replaceReport, setReplaceReport] = useState(null); // { files, count, skipped, failed, skips, errors }
      const replaceProgressAtRef = useRef(0);
      const replaceAbortRef = useRef(null);
      const askForName = (title, placeholder, initial) =>
        new Promise((resolve) => {
          setNamePrompt({
            title: title,
            placeholder: placeholder,
            value: typeof initial === "string" ? initial : "",
            resolve: resolve,
          });
        });
      /** Commit a patch to the live search state (query / results).
       *  This is the local alias of `commitSearch` bound to this component.
      */
      const patchTabsSearch = (patch) => {
        const current = tabsSource.getSnapshot();
        commitSearch({ ...current.search, ...patch });
      };
      // "Open with" applications for the menu's file (host-detected). Cached per
      // path; null = loading, [] = none available.
      const openAppsCacheRef = useRef(new Map());
      const [openApps, setOpenApps] = useState({ path: null, apps: null });

      // ---- The file toolbar (search / new file / layout / sort / …) --------
      // This row folds and unfolds as ONE unit, driven by its OWN button
      // (`tabs.fileBarCollapsed`, persisted per workspace). It is completely
      // independent of the in-file find box: `findOpen` lives inside each
      // viewer and has its own toggle, so folding the toolbar never touches
      // the find box and vice versa.
      const fileBarCollapsed = tabs.fileBarCollapsed === true;

      // The configurable "search files" shortcut is dispatched by the column
      // root (which knows the prefs); this body owns the actual input. Pressing
      // it with text selected in the content area seeds the box with that text
      // (content search): the shortcut then means "where else does this appear".
      useEffect(() => {
        const onFocusSearch = (event) => {
          const detail = event && event.detail;
          if (!detail) return;
          detail.handled = true;
          if (fileBarCollapsed) {
            props.commitTabs(setFileBarCollapsed(tabsSource.getSnapshot(), false));
          }
          const selected = typeof detail.selection === "string" ? detail.selection : "";
          if (selected !== "") {
            // A selection is file CONTENT, so a name-mode toolbar flips to
            // content mode first (the same global pref the mode button writes);
            // otherwise a code snippet would be looked up as a file name.
            const prefsNow = prefsSource.getSnapshot();
            if (prefsNow.search.mode !== "content") props.updateSearchPrefs({ mode: "content" });
            // Keep the live search state's mode in sync with the pref: the
            // renderer/count read `search.mode`, not the pref.
            patchTabsSearch({ mode: "content", matches: null, groups: [], totalHits: 0 });
            // Treat it like a hand-typed query: arm the tree auto-open and
            // re-run even when the selection equals the current query.
            searchArmedRef.current = true;
            setQuery(selected);
            searchRequestRef.current += 1;
            setSearchEpoch((value) => value + 1);
          }
          setFocusSearchTick((value) => value + 1);
        };
        window.addEventListener("wsr:focus-file-search", onFocusSearch);
        return () => window.removeEventListener("wsr:focus-file-search", onFocusSearch);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [fileBarCollapsed]);
      useEffect(() => {
        if (focusSearchTick === 0) return undefined;
        const timer = window.setTimeout(() => {
          const input = searchInputRef.current;
          if (input === null || input === undefined) return;
          if (typeof input.focus === "function") input.focus();
          if (typeof input.select === "function") input.select();
        }, 0);
        return () => window.clearTimeout(timer);
      }, [focusSearchTick, fileBarCollapsed]);

      const refreshTree = () => {
        vcsRepoCache.clear();
        // Refresh means "everything may have changed": drop cached file text
        // too, so a remounted preview re-reads from disk.
        clearWholeTextCache();
        if (refreshAbortRef.current !== null) refreshAbortRef.current.abort();
        const controller = new AbortController();
        refreshAbortRef.current = controller;
        const dirs = treeValue().expanded.includes("") ? [...treeValue().expanded] : ["", ...treeValue().expanded];
        for (const dir of dirs) loadDir(props.ctx, carrier, dir, controller.signal);
      };
      // A write settles the tree AND the Git badges (§6.7).
      const refreshAfterWrite = () => {
        // A write while a search is displayed must not stampede the tree:
        // the levels are only reloaded when the tree is actually on screen,
        // and the search re-runs on its own next query.
        vcsRepoCache.clear();
        const current = tabsSource.getSnapshot();
        if (current.search.query.trim() === "") refreshTree();
        try {
          reloadGit(props.ctx, carrier);
        } catch (_unavailable) {
          /* git is optional */
        }
      };

      // ---- Workspace replace (content search only, feedback #5) -----------
      // The host enumerates the same candidate set as the content search and
      // rewrites each file atomically; the client only opens ONE confirm
      // dialog up front (the operation is not undoable) and streams progress.
      const askReplaceConfirm = () => {
        const current = tabsSource.getSnapshot().search;
        const groups = Array.isArray(current.groups) ? current.groups : [];
        if (current.query.trim() === "" || groups.length === 0) {
          flash("error", localized(t, "file.search.replaceEmpty", "没有可替换的匹配项。", "No matches to replace."));
          return;
        }
        const totalHits =
          typeof current.totalHits === "number"
            ? current.totalHits
            : groups.reduce((sum, group) => sum + (typeof group.hits === "number" ? group.hits : 0), 0);
        const sample = groups
          .slice(0, 3)
          .map((group) => group.path)
          .join(", ");
        setReplaceConfirm({ files: groups.length, count: totalHits, sample: sample });
      };
      const runWorkspaceReplace = async () => {
        const current = tabsSource.getSnapshot().search;
        const groups = Array.isArray(current.groups) ? current.groups : [];
        if (current.query.trim() === "" || groups.length === 0) {
          flash("error", localized(t, "file.search.replaceEmpty", "没有可替换的匹配项。", "No matches to replace."));
          return;
        }
        setReplaceBusy(true);
        setReplaceProgress(localized(t, "file.search.replaceRunning", "正在替换…", "Replacing…"));
        setReplaceReport(null);
        const controller = new AbortController();
        replaceAbortRef.current = controller;
        let files = 0;
        let count = 0;
        let failed = 0;
        let skipped = 0;
        let failure = null;
        const replacedPaths = new Set();
        const skippedDetails = [];
        const failedDetails = [];
        try {
          const dirtyMapBefore = editorDirtySource.getSnapshot();
          const skipPaths = tabsSource
            .getSnapshot()
            .instances.filter(
              (row) =>
                row !== null &&
                row.type === "file" &&
                row.kind !== "tree" &&
                row.external !== true &&
                dirtyMapBefore[row.key] === true &&
                typeof row.path === "string" &&
                row.path !== "",
            )
            .map((row) => row.path);
          const response = await fetch("/workspace-region/fs/replace", {
            method: "POST",
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
            signal: controller.signal,
            body: JSON.stringify({
              sessionId: carrier,
              q: current.query,
              replacement: replaceValue,
              caseSensitive: searchPrefs.caseSensitive === true,
              wholeWord: searchPrefs.wholeWord === true,
              regex: searchPrefs.regex === true,
              excludeVcs: searchPrefs.excludeVcsDirs !== false,
              excludeNodeModules: searchPrefs.excludeNodeModules !== false,
              excludeBinary: searchPrefs.excludeBinary !== false,
              followSymlinks: searchPrefs.noFollowSymlinks === false,
              dotIgnore: searchPrefs.respectDotIgnore !== false,
              includeHidden: searchPrefs.includeHidden === true,
              gitignore: searchPrefs.respectGitignore !== false,
              include: searchPrefs.include || "",
              exclude: searchPrefs.exclude || "",
              skipPaths: skipPaths,
            }),
          });
          if (!response.ok || response.body === null) {
            throw new Error(`request failed (${String(response.status)})`);
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder("utf-8");
          let pending = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            let newline;
            while ((newline = pending.indexOf("\n")) !== -1) {
              const line = pending.slice(0, newline);
              pending = pending.slice(newline + 1);
              if (line === "") continue;
              let frame;
              try {
                frame = JSON.parse(line);
              } catch {
                continue;
              }
              if (frame.type === "replaced") {
                files += 1;
                count += typeof frame.count === "number" ? frame.count : 0;
                replacedPaths.add(typeof frame.path === "string" ? frame.path : "");
              } else if (frame.type === "skip") {
                skipped += 1;
                skippedDetails.push({
                  path: typeof frame.path === "string" ? frame.path : "",
                  reason: typeof frame.reason === "string" ? frame.reason : "",
                });
              } else if (frame.type === "error") {
                failed += 1;
                const message = typeof frame.message === "string" ? frame.message : null;
                if (failure === null) failure = message;
                failedDetails.push({
                  path: typeof frame.path === "string" ? frame.path : "",
                  message: message || "",
                });
              }
              // Progress repaints at most every 120ms — a big replace can emit
              // hundreds of frames per second.
              const now = Date.now();
              if (now - replaceProgressAtRef.current >= CONTENT_FLUSH_MS) {
                replaceProgressAtRef.current = now;
                setReplaceProgress(
                  formatTemplate(
                    localized(t, "file.search.replaceRunning", "正在替换（已改 {files} 个文件、{count} 处）…", "Replacing ({files} files, {count} matches)…"),
                    { files: files, count: count },
                  ),
                );
              }
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            failure = errorMessage(error);
          }
        } finally {
          setReplaceBusy(false);
          setReplaceProgress(null);
          replaceAbortRef.current = null;
        }
        if (replacedPaths.size > 0) {
          refreshAfterWrite();
          // Replaced files must not be served from the whole-text cache.
          clearWholeTextCache();
          // The active viewer re-reads a replaced file right away unless the
          // user has unsaved edits in it (those surface a conflict on their
          // next save instead of being silently overwritten).
          const live = tabsSource.getSnapshot();
          const activeKey = live.active !== null && typeof live.active === "object" ? live.active.file : null;
          const activeRow = live.instances.find((row) => row !== null && row.key === activeKey);
          const dirtyMap = editorDirtySource.getSnapshot();
          const isActiveDirty = activeRow !== undefined && activeRow !== null ? dirtyMap[activeRow.key] === true : false;
          if (
            activeRow !== undefined &&
            activeRow !== null &&
            typeof activeRow.path === "string" &&
            activeRow.external !== true &&
            replacedPaths.has(activeRow.path) &&
            isActiveDirty !== true
          ) {
            doReload();
          }
        }
        if (skippedDetails.length > 0 || failedDetails.length > 0) {
          setReplaceReport({
            files: files,
            count: count,
            skipped: skipped,
            failed: failed,
            skips: skippedDetails,
            errors: failedDetails,
          });
        }
        if (failure !== null && files === 0) {
          flash(
            "error",
            formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: failure }),
          );
          return;
        }
        flash(
          "done",
          files > 0
            ? formatTemplate(
                skipped + failed > 0
                  ? localized(
                      t,
                      "file.search.replaceDoneSkipped",
                      "已在 {files} 个文件中替换 {count} 处（跳过 {skipped} 个，失败 {failed} 个）",
                      "Replaced {count} matches in {files} files ({skipped} skipped, {failed} failed)",
                    )
                  : localized(t, "file.search.replaceDone", "已在 {files} 个文件中替换 {count} 处", "Replaced {count} matches in {files} files"),
                { files: files, count: count, skipped: skipped, failed: failed },
              )
            : localized(t, "file.search.replaceEmpty", "没有可替换的匹配项。", "No matches to replace."),
        );
      };
      const parentDir = () => targetDir;
      const startCreate = (kind, explicitDir) => {
        // An explicit target (right-click a row → New file/folder) must win
        // over the stale render-closure `targetDir`: setTargetDir and
        // startCreate run in the same event, so reading the state here would
        // create the entry in the directory that was selected BEFORE the click.
        const dir = typeof explicitDir === "string" ? explicitDir : targetDir;
        // The creator renders inside the target level, so make sure the level
        // and every ancestor is open (a deep target otherwise never draws its
        // inline editor).
        if (dir !== "") {
          const expanded = new Set(treeValue().expanded);
          let cursor = dir;
          while (typeof cursor === "string" && cursor !== "") {
            expanded.add(cursor);
            const at = cursor.lastIndexOf("/");
            cursor = at === -1 ? "" : cursor.slice(0, at);
          }
          if (expanded.size !== treeValue().expanded.length) {
            setExpanded(Array.from(expanded));
          }
        }
        setCreating({ kind, dir, name: "" });
        setRenaming(null);
        setRemoving(null);
      };
      // A search DIRECTORY hit: expand its ancestors and hand the user back to
      // the tree (a result row is not drawn at its tree position).
      const openSearchDir = (rel) => {
        const ancestors = [];
        let cursor = rel;
        while (typeof cursor === "string" && cursor !== "") {
          ancestors.unshift(cursor);
          const at = cursor.lastIndexOf("/");
          cursor = at === -1 ? "" : cursor.slice(0, at);
        }
        const set = new Set(treeValue().expanded);
        for (const dir of ancestors) set.add(dir);
        setExpanded(Array.from(set));
        setTargetDir(rel);
        setQuery("");
        // The tree may only learn the row after its level finishes loading;
        // the tree waits for it, then scrolls + highlights it (§6.1).
        revealSeqRef.current += 1;
        setRevealTarget({ path: rel, seq: revealSeqRef.current });
      };
      // Opening the tree beside an open FILE tab lands the tree on that file:
      // every ancestor directory opens so the file's own row is drawn, the
      // row scrolls into view and flashes (the same reveal a directory search
      // hit uses). External tabs live outside the workspace and have no tree
      // position, so they leave the tree untouched.
      const revealActiveFileInTree = () => {
        const current = tabsSource.getSnapshot();
        const key =
          current.active !== null && typeof current.active === "object" ? current.active.file : null;
        const row = current.instances.find(
          (item) => item !== null && item !== undefined && item.key === key && item.type === "file",
        );
        if (row === undefined || row.kind === "tree" || row.external === true) return;
        if (typeof row.path !== "string" || row.path === "") return;
        const dirs = ancestorDirsOf(row.path);
        if (dirs.length > 0) {
          const expanded = new Set(treeValue().expanded);
          const before = expanded.size;
          for (const dir of dirs) expanded.add(dir);
          if (expanded.size !== before) setExpanded(Array.from(expanded));
        }
        const parent = parentDirOf(row.path);
        if (parent !== "") setTargetDir(parent);
        // A live search replaces the tree rows with results, so a reveal
        // queued now would only fire later when the query is cleared.
        const liveSearch = current.search;
        const query =
          liveSearch !== null && liveSearch !== undefined && typeof liveSearch.query === "string"
            ? liveSearch.query.trim()
            : "";
        if (query !== "") return;
        revealSeqRef.current += 1;
        setRevealTarget({ path: row.path, seq: revealSeqRef.current });
      };
      const noticeTimerRef = useRef(null);
      const clearNotice = () => {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current);
          noticeTimerRef.current = null;
        }
        setNotice(null);
      };
      const flash = (kind, text) => {
        if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
        setNotice({ kind, text });
        // Success/info fade on their own; errors stay until the next action
        // (DESIGN-files-interaction §5.3: no notice may live forever).
        if (kind !== "error") {
          noticeTimerRef.current = setTimeout(() => setNotice(null), 3500);
        }
      };
      const copyText = async (text) => {
        try {
          if (
            typeof navigator !== "undefined" &&
            navigator.clipboard &&
            typeof navigator.clipboard.writeText === "function"
          ) {
            await navigator.clipboard.writeText(text);
            flash("done", localized(t, "file.copy.done", "已复制。", "Copied."));
            return;
          }
        } catch (_unavailable) {
          /* fall through to the failure notice */
        }
        flash("error", localized(t, "file.copy.failed", "复制失败。", "Copy failed."));
      };

      const submitCreate = async () => {
        if (creating === null || creating === undefined) return;
        const name = (creating.name || "").trim();
        if (name === "" || busy) return;
        setBusy(true);
        try {
          await fsApi(creating.kind === "folder" ? "mkdir" : "createFile", {
            sessionId: carrier,
            path: creating.dir,
            name,
            content: "",
          });
          setCreating(null);
          flash("done", localized(t, "file.action.done", "已完成。", "Done."));
          refreshAfterWrite();
        } catch (error) {
          flash("error", formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: errorMessage(error) }));
        } finally {
          setBusy(false);
        }
      };

      const startRename = (path, name) => {
        setRenaming({ path, name });
        setCreating(null);
        setRemoving(null);
      };
      const submitRename = async () => {
        if (renaming === null || renaming === undefined) return;
        const name = (renaming.name || "").trim();
        if (name === "" || busy) return;
        setBusy(true);
        try {
          const result = await fsApi("rename", { sessionId: carrier, path: renaming.path, name });
          // A rename retargets the open instances at/under the old path (a
          // directory rename carries its subtree), keeping their drafts and
          // landing later saves on the new path (DESIGN-files-interaction §6.3).
          props.commitTabs(retargetInstances(tabsSource.getSnapshot(), renaming.path, result.path));
          setRenaming(null);
          flash("done", localized(t, "file.action.done", "已完成。", "Done."));
          refreshAfterWrite();
        } catch (error) {
          flash("error", formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: errorMessage(error) }));
        } finally {
          setBusy(false);
        }
      };

      const confirmRemove = (path, name, isDir) => {
        setRemoving({ path, name, isDir });
        setCreating(null);
        setRenaming(null);
      };
      const submitRemove = async () => {
        if (busy) return;
        setBusy(true);
        try {
          await fsApi("remove", { sessionId: carrier, path: removing.path });
          // Close the instances at/under the removed path (a directory delete
          // takes its open files with it) instead of leaving dangling viewers.
          props.commitTabs(closeInstancesUnder(tabsSource.getSnapshot(), removing.path));
          setRemoving(null);
          flash("done", localized(t, "file.action.done", "已完成。", "Done."));
          refreshAfterWrite();
        } catch (error) {
          flash("error", formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: errorMessage(error) }));
        } finally {
          setBusy(false);
        }
      };

      // Multi-select batch actions (Ctrl/Cmd-click rows to select).
      const selectedPaths = Object.keys(tree.selected).filter((path) => typeof path === "string" && path !== "");
      const [bulkConfirm, setBulkConfirm] = useState(false);
      const [bulkBusy, setBulkBusy] = useState(false);
      const removeSelected = async () => {
        if (bulkBusy || selectedPaths.length === 0) return;
        setBulkBusy(true);
        let next = tabsSource.getSnapshot();
        const removed = [];
        let failedMessage = null;
        // One confirmation, then a serial walk that STOPS at the first failure
        // and keeps the not-yet-removed rows selected so a retry is one click
        // (DESIGN-files-interaction §6.3).
        for (const path of selectedPaths) {
          try {
            await fsApi("remove", { sessionId: carrier, path });
            removed.push(path);
            next = closeInstancesUnder(next, path);
          } catch (error) {
            failedMessage = errorMessage(error);
            break;
          }
        }
        props.commitTabs(next);
        const rest = { ...treeValue().selected };
        for (const path of removed) delete rest[path];
        setSelected(Object.keys(rest));
        setBulkConfirm(false);
        setBulkBusy(false);
        flash(
          failedMessage !== null ? "error" : "done",
          failedMessage !== null
            ? formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: failedMessage })
            : formatTemplate(localized(t, "file.removeMany.done", "已删除 {count} 项。", "Deleted {count} item(s)."), removed.length),
        );
        refreshAfterWrite();
      };
      // `desktopFiles.open` verifies a HOST path, so a workspace-relative path
      // must be resolved against the workspace root before the call.
      // DSH v0.2.3-alpha.3 moved these native file actions out of the `session`
      // Remote namespace into `desktopFiles` (openWorkspacePath → open,
      // workspacePathApplications → applications); old names are gone in 0.3.0.
      const absolutePath = (path) => {
        const workspacePath = typeof region.workspacePath === "string" ? region.workspacePath : "";
        return path === "" ? workspacePath : `${workspacePath}/${path}`;
      };
      const desktopFilesOf = () => {
        const remote = service(props.ctx, "remote");
        return remote && remote.desktopFiles ? remote.desktopFiles : undefined;
      };
      const openPaths = async (paths, options) => {
        const extra = options || {};
        const desktopFiles = desktopFilesOf();
        if (desktopFiles === undefined || typeof desktopFiles.open !== "function") {
          flash("error", localized(t, "file.openExternal.unavailable", "当前环境不支持用系统程序打开。", "Opening with the system app is unavailable here."));
          return;
        }
        let failed = 0;
        for (const path of paths) {
          try {
            const result = unwrapRemote(await desktopFiles.open({ path: absolutePath(path), ...extra }));
            if (!result.ok) failed += 1;
          } catch {
            failed += 1;
          }
        }
        flash(
          failed > 0 ? "error" : "done",
          failed > 0
            ? formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: String(failed) })
            : localized(t, "file.action.done", "已完成。", "Done."),
        );
      };
      const openSelected = () => openPaths(selectedPaths);
      const revealPath = (path) => openPaths([path], { action: "reveal" });
      const openWithApp = (path, application) => openPaths([path], { application });
      /**
       * Resolve a FULL path typed into the search box and open it as an
       * ordinary TAB.
       *
       * The previous behaviour handed the path to the system application
       * (`openWorkspacePath`), so a pasted `.txt` opened in Notepad instead of
       * the workbench — rejected. The host now registers the resolved file and
       * returns a read handle, which the viewer uses exactly like a workspace
       * path, which is also what makes a file OUTSIDE the workspace openable.
       *
       * A path that does not resolve to a real file reports that fact and
       * leaves the query alone; it never pretends to be a search hit.
       */
      const openPathAsTab = async (raw, requestId) => {
        const query = String(raw || "").trim();
        if (query === "") return;
        // A response that lands after its query was cleared or replaced must
        // not flash a stale error (or open a stale tab).
        const isStale = () => requestId !== undefined && requestId !== searchRequestRef.current;
        let payload;
        try {
          const response = await fetch("/workspace-region/res/open", {
            method: "POST",
            headers: { "content-type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({ sessionId: carrier, path: query }),
          });
          payload = await response.json();
        } catch (_unavailable) {
          if (isStale()) return;
          flash(
            "error",
            formatTemplate(localized(t, "file.path.openFailed", "无法打开该路径：{path}", "Could not open that path: {path}"), {
              path: query,
            }),
          );
          return;
        }
        if (isStale()) return;
        if (payload === null || typeof payload !== "object" || payload.ok !== true) {
          const code = payload && payload.error && payload.error.code ? payload.error.code : "";
          const message =
            code === "is-directory" || code === "not-a-file"
              ? localized(t, "file.path.notFile", "该路径不是文件（目录请用文件树打开）。", "That path is not a file; open directories from the tree.")
              : formatTemplate(
                  localized(t, "file.path.openFailed", "无法打开该路径：{path}", "Could not open that path: {path}"),
                  { path: query },
                );
          flash("error", message);
          return;
        }
        // Commit on the NEWEST tabs snapshot: the request may have outlived a
        // commit made while it was in flight. In a content split the tab lands
        // in the FOCUSED pane (the same rule as a tree click / search hit):
        // leaving the pane list alone made the file only an active strip tab
        // while every pane kept showing its old content.
        const current = tabsSource.getSnapshot();
        const next = openExternalInstance(current, payload);
        const key = next.active.file;
        props.commitTabs(
          next !== current && paneCountOf(current) >= 2 && typeof key === "string" && key !== ""
            ? assignPane(next, current.activePane, key)
            : next,
        );
        setQuery("");
      };

      /**
       * Open the row/root menu and probe the NEAREST repository for its target.
       * The probe is async, so the menu paints immediately and the Tortoise
       * entries appear a tick later; a stale probe is ignored by token.
       */
      const openRowMenu = (row, x, y) => {
        const isDir = row.type === "directory";
        const dir = isDir ? row.path : parentDirOf(row.path);
        const token = ++menuProbeRef.current;
        setMenu({ path: row.path, isDir: isDir, x: x, y: y });
        setMenuVcs(null);
        void probeVcsRepo(carrier, dir).then((result) => {
          if (menuProbeRef.current !== token) return;
          setMenuVcs({ path: row.path, vcs: result === null ? rootVcsOf(gitFeed) : result.vcs });
        });
      };

      /** Context-menu rows for the current target (§5.1). */
      const menuItems = () => {
        if (menu === null) return [];
        const isDir = menu.isDir === true;
        const multi = selectedPaths.length >= 2 && tree.selected[menu.path] === true;
        if (multi) {
          return [
            { id: "bulk:copy", label: formatTemplate(localized(t, "file.selected.copy", "复制路径（{count} 项）", "Copy paths ({count})"), selectedPaths.length) },
            { id: "bulk:copy-name", label: formatTemplate(localized(t, "file.copy.nameMany", "复制文件名（{count} 项）", "Copy file names ({count})"), selectedPaths.length) },
            { id: "bulk:open", label: localized(t, "file.openExternal", "打开方式", "Open with") },
            { id: "bulk:delete", label: localized(t, "file.removeSelected", "删除所选", "Delete selected"), danger: true },
            { id: "bulk:clear", label: localized(t, "file.select.clear", "清除", "Clear") },
          ];
        }
        const items = [{ id: "open", label: localized(t, "file.open", "打开", "Open") }];
        if (!isDir) {
          items.push({ id: "open-new", label: localized(t, "file.openNew", "在新页签中打开", "Open in new tab") });
        }
        if (isDir) {
          items.push({ id: "reveal", label: localized(t, "file.reveal", "在文件管理器中显示", "Reveal in file manager") });
          items.push({ id: "new-file", label: localized(t, "file.new.file", "新建文件", "New file") });
          items.push({ id: "new-folder", label: localized(t, "file.new.folder", "新建目录", "New folder") });
        } else {
          items.push({ id: "open-default", label: localized(t, "file.openDefault", "用默认应用打开", "Open with default app") });
          items.push({ id: "reveal", label: localized(t, "file.reveal", "在文件管理器中显示", "Reveal in file manager") });
          if (openApps.path === menu.path && openApps.apps !== null) {
            for (const app of openApps.apps) {
              items.push({ id: `app:${app.id}`, label: typeof app.name === "string" ? app.name : String(app.id) });
            }
          }
        }
        items.push({ id: "sep1", separator: true });
        items.push({ id: "copy-relative", label: localized(t, "file.copy.relative", "复制相对路径", "Copy relative path") });
        items.push({ id: "copy-absolute", label: localized(t, "file.copy.absolute", "复制绝对路径", "Copy absolute path") });
        if (menu.path !== "") {
          items.push({ id: "copy-name", label: localized(t, "file.copy.name", "复制文件名", "Copy file name") });
        }
        if (!isDir) {
          items.push({ id: "view-changes", label: localized(t, "file.viewChanges", "查看改动", "View changes") });
        }
        // TortoiseSVN / TortoiseGit: fixed tool entries with the native command
        // tree. `menuVcs` is the nearest repository for THIS target, not the
        // workspace root; it resolves asynchronously after the menu opens.
        const menuVcsValue = menuVcs !== null && menuVcs.path === menu.path ? menuVcs.vcs : null;
        const tortoise = tortoiseMenuEntries(t, menuVcsValue, vcsTools, prefs.tortoise, isDir);
        if (tortoise.length > 0) {
          items.push({ id: "sepTortoise", separator: true });
          for (const entry of tortoise) items.push(entry);
        }
        if (menu.path !== "") {
          items.push({ id: "sep2", separator: true });
          items.push({ id: "rename", label: localized(t, "file.rename", "重命名", "Rename") });
          items.push({ id: "delete", label: localized(t, "file.remove", "删除", "Delete"), danger: true });
        }
        return items;
      };

      /** Launch one Tortoise dialog for this menu's target and refresh badges. */
      const runTortoise = async (tool, command, path) => {
        if (carrier === null || carrier === undefined) {
          flash("error", localized(t, "tortoise.noSession", "当前会话不可用。", "The current session is unavailable."));
          return;
        }
        try {
          await launchTortoise(carrier, tool, command, path);
          reloadGit(props.ctx, carrier);
        } catch (error) {
          flash(
            "error",
            formatTemplate(
              localized(t, "tortoise.failed", "无法启动 {tool}：{message}", "Could not start {tool}: {message}"),
              { tool: tool === "svn" ? "TortoiseSVN" : "TortoiseGit", message: errorMessage(error) },
            ),
          );
        }
      };

      const onMenuSelect = (id) => {
        const target = menu;
        setMenu(null);
        if (target === null) return;
        const path = target.path;
        const isDir = target.isDir === true;
        const workspacePath = typeof region.workspacePath === "string" ? region.workspacePath : "";
        const absolute = path === "" ? workspacePath : `${workspacePath}/${path}`;
        const ensureDirOpen = (dir) => {
          setTargetDir(dir);
          if (dir !== "" && !treeValue().expanded.includes(dir)) {
            setExpanded([...treeValue().expanded, dir]);
          }
        };
        if (id.startsWith("tortoise:")) {
          const parts = id.split(":");
          if (parts.length === 3) void runTortoise(parts[1], parts[2], path);
          return;
        }
        if (id === "open") {
          if (isDir) {
            ensureDirOpen(path);
          } else {
            setTargetDir(parentDirOf(path));
            props.openFile(path);
          }
          return;
        }
        if (id === "open-new") {
          props.commitTabs(openFileInstance(tabsSource.getSnapshot(), path, { newInstance: true }));
          return;
        }
        if (id === "new-file" || id === "new-folder") {
          ensureDirOpen(path);
          startCreate(id === "new-folder" ? "folder" : "file", path);
          return;
        }
        if (id === "open-default") {
          void openPaths([path]);
          return;
        }
        if (id === "reveal") {
          void revealPath(path);
          return;
        }
        if (id.startsWith("app:")) {
          void openWithApp(path, id.slice(4));
          return;
        }
        if (id === "copy-relative") {
          void copyText(path);
          return;
        }
        if (id === "copy-absolute") {
          void copyText(absolute);
          return;
        }
        if (id === "copy-name") {
          void copyText(baseName(path));
          return;
        }
        if (id === "view-changes") {
          props.commitTabs(openChangesInstance(tabsSource.getSnapshot(), path));
          return;
        }
        if (id === "rename") {
          startRename(path, baseName(path));
          return;
        }
        if (id === "delete") {
          confirmRemove(path, baseName(path), isDir);
          return;
        }
        if (id === "bulk:copy") {
          void copyText(selectedPaths.join("\n"));
          return;
        }
        if (id === "bulk:copy-name") {
          void copyText(selectedPaths.map(baseName).join("\n"));
          return;
        }
        if (id === "bulk:open") {
          void openSelected();
          return;
        }
        if (id === "bulk:delete") {
          setBulkConfirm(true);
          return;
        }
        if (id === "bulk:clear") {
          setSelected([]);
          return;
        }
      };

      // Multi-selection actions live in the row context menu (the menu's
      // `bulk:*` branch). The batch delete asks in the shared dialog.
      const bulkConfirmBar = bulkConfirm
        ? h(ConfirmDialog, {
            t: t,
            tone: "danger",
            title: localized(t, "file.removeMany.title", "删除选中的项目？", "Delete selected items?"),
            message: formatTemplate(
              localized(t, "file.removeMany.message", "确定删除选中的 {count} 项吗？此操作不可撤销。", "Delete the {count} selected item(s)? This cannot be undone."),
              selectedPaths.length,
            ),
            busy: bulkBusy,
            onCancel: () => setBulkConfirm(false),
            actions: [
              {
                tone: "danger",
                label: localized(t, "file.remove.confirm", "删除", "Delete"),
                onClick: removeSelected,
              },
            ],
          })
        : null;

      // Cancel an in-flight manual refresh when the file page unmounts.
      useEffect(
        () => () => {
          if (refreshAbortRef.current !== null) refreshAbortRef.current.abort();
          if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current);
        },
        [],
      );

      // Clicking anywhere else is the explicit cancel gesture for inline
      // creation. The input's onBlur covers ordinary clicks; this window-level
      // guard also covers targets that swallow focus (menus, drag handles), so
      // no pending creator can survive a click outside it.
      useEffect(() => {
        if (creating === null || creating === undefined) return undefined;
        const onOutside = (event) => {
          const target = event.target;
          if (target && typeof target.closest === "function" && target.closest(".wsr-rowEditing") !== null) return;
          setCreating(null);
        };
        window.addEventListener("mousedown", onOutside, true);
        return () => window.removeEventListener("mousedown", onOutside, true);
      }, [creating]);

      // A workspace switch resets the local search box with the tree source.
      useEffect(() => {
        setQuery("");
      }, [region.workspaceId]);

      // Editing the query — in particular clearing the search — is a fresh
      // user action: a notice from the previous query (e.g. "that path is not
      // a file") must not outlive the query that produced it.
      useEffect(() => {
        clearNotice();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [query]);

      // The persisted compact flag is the source of truth across workspaces;
      // mirror it into the tree source (which the rows read).
      useEffect(() => {
        treeSource.set({ ...treeValue(), compact: tabs.tree.compact });
      }, [tabs.tree.compact, region.workspaceId]);

      // The file-tree tab is the 文件 type's home: with no open tabs at all,
      // open one automatically (feedback #1).
      const hasFileInstances = tabs.instances.some((row) => row.type === "file");
      useEffect(() => {
        if (tabs.activeType === "file" && !hasFileInstances && typeof props.openTree === "function") {
          props.openTree();
        }
      }, [tabs.activeType, hasFileInstances]);

      // Host-detected "open with" applications for the file under the menu.
      useEffect(() => {
        if (menu === null || menu.isDir !== false) return undefined;
        const cached = openAppsCacheRef.current.get(menu.path);
        if (cached !== undefined) {
          setOpenApps({ path: menu.path, apps: cached });
          return undefined;
        }
        let alive = true;
        setOpenApps({ path: menu.path, apps: null });
        const desktopFiles = desktopFilesOf();
        if (desktopFiles === undefined || typeof desktopFiles.applications !== "function") {
          setOpenApps({ path: menu.path, apps: [] });
          return undefined;
        }
        const workspacePath = typeof region.workspacePath === "string" ? region.workspacePath : "";
        const absolute = menu.path === "" ? workspacePath : `${workspacePath}/${menu.path}`;
        desktopFiles
          .applications({ path: absolute })
          .then((result) => {
            if (!alive) return;
            const unwrapped = unwrapRemote(result);
            const value = unwrapped.ok ? unwrapped.value : [];
            const list = Array.isArray(value) ? value : value && Array.isArray(value.value) ? value.value : [];
            openAppsCacheRef.current.set(menu.path, list);
            setOpenApps({ path: menu.path, apps: list });
          })
          .catch(() => {
            if (alive) setOpenApps({ path: menu.path, apps: [] });
          });
        return () => {
          alive = false;
        };
      }, [menu, props.ctx, region.workspacePath]);

      /**
       * One workspace search run, committing into `tabs.search`.
       *
       * Three modes collapse into this single path:
       *  - a FULL PATH (absolute / ~ / ./…) resolves to one target and opens it
       *    as a tab — it is not a filter at all;
       *  - a NAME search streams nothing it cannot batch-paint, so it uses the
       *    host's listing search and publishes the whole match set at once,
       *    which the tree then reveals progressively;
       *  - a CONTENT search streams ripgrep's matches as NDJSON and appends
       *    each hit to its file's group as it arrives, so results appear
       *    (and the list grows) instead of blocking on the whole scan.
       *
       * Every run owns a request id and an AbortController: a late frame from
       * a superseded query, or one that lands after the workspace changed, is
       * dropped instead of overwriting newer results.
       */
      const rootLevelReady = tree.levels[""] !== undefined;
      useEffect(() => {
        const term = query.trim();
        // A RESTORED search (the user did not type it in this mount) waits for
        // the tree root to land before spawning ripgrep, so switching
        // workspaces does not pit the background scan against the first tree
        // listing (feedback #2).
        if (term !== "" && searchArmedRef.current !== true && !rootLevelReady && !isDirectPathQuery(query)) {
          return undefined;
        }
        const requestId = ++searchRequestRef.current;
        const controller = new AbortController();
        const workspaceId = region.workspaceId;
        const patchSearch = (patch) => {
          const current = tabsSource.getSnapshot();
          commitSearch({ ...current.search, ...patch });
        };
        const timer = window.setTimeout(() => {
          // Drop the previous result immediately so the empty state reads the
          // current query (searching / no match) instead of a stale list.
          patchSearch({ query: query, matches: null, groups: [], totalHits: 0, state: "idle", running: false });
          if (term === "") {
            patchSearch({ state: "idle", error: undefined, running: false });
            return;
          }
          // A full path does not need a carrier session: an absolute path is
          // resolved and read through its own host handle. Check it BEFORE the
          // carrier gate so pasting a path works even in a workspace whose
          // session list has not settled yet.
          if (isDirectPathQuery(query)) {
            patchSearch({ state: "done", running: false, matches: [] });
            void openPathAsTab(query, requestId);
            return;
          }
          if (carrier === null || carrier === undefined) {
            patchSearch({ matches: [], groups: [], state: "error", error: "no-carrier" });
            return;
          }
          if (searchPrefs.mode === "content") {
            const files = workspaceFilesOf(props.ctx);
            void runContentSearch({
              files,
              carrier,
              term,
              requestId,
              controller,
              workspaceId,
              patchSearch,
              prefs: searchPrefs,
              // A superseded run stops painting the moment a newer query starts.
              isCurrent: (id) => id === searchRequestRef.current,
            });
            return;
          }
          void runNameSearch({
            carrier,
            term,
            requestId,
            controller,
            workspaceId,
            patchSearch,
            prefs: searchPrefs,
            isCurrent: (id) => id === searchRequestRef.current,
          });
        }, 250);
        return () => {
          window.clearTimeout(timer);
          controller.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [
        query,
        carrier,
        region.workspaceId,
        rootLevelReady,
        searchEpoch,
        searchPrefs.mode,
        searchPrefs.includeHidden,
        searchPrefs.respectGitignore,
        searchPrefs.caseSensitive,
        searchPrefs.wholeWord,
        searchPrefs.regex,
        searchPrefs.include,
        searchPrefs.exclude,
        searchPrefs.excludeVcsDirs,
        searchPrefs.excludeNodeModules,
        searchPrefs.excludeBinary,
        searchPrefs.noFollowSymlinks,
        searchPrefs.respectDotIgnore,
      ]);

      // Search results render INSIDE the tree pane. With the tree pane hidden
      // that pane is closed, so a query typed into the toolbar looked like it
      // did nothing even though the tree had the results (reported). The first
      // result of a user-started search therefore brings the tree back beside
      // the content. A content SPLIT is not a reason to skip this: the split
      // and the tree pane are independent, and results are hidden whenever the
      // tree is. Only a workspace search that yields results can trigger it: a
      // full-path query opens a tab and returns no matches, and a query with
      // no hits leaves the layout alone.
      useEffect(() => {
        if (!searchArmedRef.current) return;
        // A render caused by typing still carries the PREVIOUS run's results;
        // wait for the committed run to belong to what the input shows now.
        if (search.query.trim() !== query.trim()) return;
        const matches = Array.isArray(search.matches) ? search.matches : [];
        const hits =
          search.mode === "content"
            ? Math.max(matches.length, typeof search.totalHits === "number" ? search.totalHits : 0)
            : matches.length;
        if (hits === 0) return;
        const current = tabsSource.getSnapshot();
        if (current.activeType !== "file") return;
        const row = current.instances.find((item) => item.key === current.active.file);
        // The tree tab itself shows the results: nothing to re-open there.
        if (row === undefined || row === null || row.kind === "tree") {
          searchArmedRef.current = false;
          return;
        }
        if (current.layout === "side") {
          // Already visible; the next user query must arm a fresh open.
          searchArmedRef.current = false;
          return;
        }
        // Too narrow for side-by-side: keep the state as-is instead of
        // switching to a layout that would immediately fall back (and show
        // its warning bar for a search the user cannot see).
        if (typeof props.columnWidth === "number" && props.columnWidth < SIDE_MIN_COLUMN) return;
        searchArmedRef.current = false;
        props.setLayout("side");
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [search, query, tabs.active.file, tabs.activeType, tabs.layout, props.columnWidth]);

      // The toolbar row's OWN fold button (shown as the last item of the row
      // while expanded; re-shown in the content area by `collapsedBar`).
      const barToggle = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn wsr-filebarToggle",
          "data-pressed": fileBarCollapsed || undefined,
          "aria-expanded": !fileBarCollapsed,
          "aria-label": localized(t, "file.bar.collapse", "收起文件搜索栏", "Collapse the file toolbar"),
          title: localized(t, "file.bar.collapse", "收起文件搜索栏", "Collapse the file toolbar"),
          onClick: () => props.commitTabs(setFileBarCollapsed(tabs, true)),
        },
        h(WsrChevron, { size: 13, direction: "up" }),
      );

      // ---- search bar: mode switch, saved filters, advanced popover -------
      const modeLabel =
        searchPrefs.mode === "content"
          ? localized(t, "file.search.modeContent", "内容搜索", "Search contents")
          : localized(t, "file.search.modeName", "文件名搜索", "Search file names");
      const placeholder =
        searchPrefs.mode === "content"
          ? localized(t, "file.search.placeholderContent", "搜索工作区文件内容…", "Search workspace file contents…")
          : localized(t, "file.search.placeholder", "搜索工作区文件…", "Search workspace files…");
      const filterActive =
        searchPrefs.include.trim() !== "" ||
        searchPrefs.exclude.trim() !== "" ||
        searchPrefs.caseSensitive === true ||
        searchPrefs.wholeWord === true ||
        searchPrefs.regex === true ||
        searchPrefs.includeHidden === true ||
        searchPrefs.respectGitignore !== true ||
        searchPrefs.excludeVcsDirs === false ||
        searchPrefs.excludeNodeModules === false ||
        searchPrefs.excludeBinary === false ||
        searchPrefs.noFollowSymlinks === false ||
        searchPrefs.respectDotIgnore === false;

      const modeButton = h(
        "button",
        {
          type: "button",
          className: "wsr-searchMode",
          "data-mode": searchPrefs.mode,
          "aria-label": localized(t, "file.search.modeSwitch", "切换搜索模式", "Switch search mode"),
          title: localized(t, "file.search.modeSwitch", "切换搜索模式：文件名 / 内容", "Switch mode: file names / contents"),
          onClick: () => {
            const next = searchPrefs.mode === "content" ? "name" : "content";
            props.updateSearchPrefs({ mode: next });
            // The two modes answer different questions: re-run immediately so
            // the visible list matches the selected mode.
            patchTabsSearch({ mode: next, matches: null, groups: [], totalHits: 0 });
          },
        },
        searchPrefs.mode === "content" ? h(WsrContentIcon, { size: 12 }) : h(WsrFileIcon, { size: 12 }),
        h("span", { className: "wsr-searchModeText" }, modeLabel),
      );

      const presetList = Array.isArray(prefs.searchPresets) ? prefs.searchPresets : [];
      const activePreset =
        presetList.find((preset) => sameSearchPrefs(preset, searchPrefs)) || null;
      const searchIsDefault = sameSearchPrefs(searchPrefs, DEFAULT_SEARCH_PREFS);

      /** Persist the live search configuration under a (trimmed) name. */
      const saveCurrentPreset = (name) => {
        const trimmed = typeof name === "string" ? name.trim() : "";
        if (trimmed === "") return;
        const latestPrefs = prefsValue();
        const config = normalizeSearchPrefs(latestPrefs.search);
        const exists = latestPrefs.searchPresets.some((preset) => preset.name === trimmed);
        const entry = { name: trimmed, ...config };
        const nextPresets = exists
          ? latestPrefs.searchPresets.map((preset) => (preset.name === trimmed ? entry : preset))
          : [...latestPrefs.searchPresets, entry];
        props.setSearchPresets(nextPresets);
        flash(
          "done",
          formatTemplate(
            exists
              ? localized(t, "file.search.preset.updated", "已更新搜索配置：{name}", "Updated search setup: {name}")
              : localized(t, "file.search.preset.saved", "已保存搜索配置：{name}", "Saved search setup: {name}"),
            { name: trimmed },
          ),
        );
      };
      const promptSavePreset = () => {
        askForName(
          localized(t, "file.search.preset.name", "为当前搜索配置命名", "Name this search setup"),
          localized(t, "file.search.preset.placeholder", "例如：只看 TS 源码", "For example: TS sources only"),
          activePreset === null ? "" : activePreset.name,
        ).then((name) => {
          if (name === null) return;
          saveCurrentPreset(name);
        });
      };
      /**
       * Switch the live configuration to a saved setup (or the defaults).
       * The current query is KEPT and re-run with the new filters: switching
       * a setup changes how the search runs, it is not a new search.
       */
      const applySearchSetup = (setup, doneMessage) => {
        const config = normalizeSearchPrefs(setup);
        props.updateSearchPrefs(config);
        // Keep the query, drop the stale result set, and mirror the mode into
        // the per-workspace search state so the result list renders with the
        // mode it was actually run in.
        patchTabsSearch({
          mode: config.mode,
          matches: null,
          groups: [],
          totalHits: 0,
          state: "idle",
          running: false,
          error: undefined,
        });
        setFilterOpen(false);
        searchArmedRef.current = true;
        setSearchEpoch((value) => value + 1);
        if (typeof doneMessage === "string" && doneMessage !== "") flash("done", doneMessage);
      };
      const presetItems = () => {
        const rows = [
          { id: "preset:save", label: localized(t, "file.search.preset.save", "保存当前搜索配置…", "Save current search setup…") },
        ];
        if (presetList.length > 0) {
          rows.push({ id: "preset:sep1", separator: true });
          rows.push({
            id: "preset:listHeader",
            header: true,
            label: localized(t, "file.search.preset.switchHeader", "切换搜索配置", "Switch setup"),
          });
          for (const preset of presetList) {
            rows.push({
              id: `preset:apply:${preset.name}`,
              label: preset.name,
              checked: activePreset !== null && activePreset.name === preset.name,
            });
          }
          rows.push({ id: "preset:sep2", separator: true });
          rows.push({
            id: "preset:manageHeader",
            header: true,
            label: localized(t, "file.search.preset.manageHeader", "管理配置", "Manage setups"),
          });
          for (const preset of presetList) {
            rows.push({
              id: `preset:delete:${preset.name}`,
              label: formatTemplate(
                localized(t, "file.search.preset.delete", "删除配置：{name}", "Delete setup: {name}"),
                { name: preset.name },
              ),
              danger: true,
            });
          }
        }
        rows.push({ id: "preset:sep3", separator: true });
        rows.push({
          id: "preset:reset",
          label: localized(t, "file.search.preset.reset", "恢复默认搜索配置", "Reset to default search setup"),
          disabled: searchIsDefault,
        });
        return rows;
      };

      const searchField = h(
        "div",
        { className: "wsr-filebarSearch", "data-mode": searchPrefs.mode },
        modeButton,
        h(WsrSearchIcon, { size: 13 }),
        h("input", {
          className: "wsr-filebarInput",
          ref: searchInputRef,
          // Deliberately NOT type="search": the native WebKit cancel button
          // would be a second clear control next to the themed one below.
          type: "text",
          value: query,
          placeholder: placeholder,
          "aria-label": placeholder,
          onChange: (event) => {
            // A search the user starts may need the tree pane back (see the
            // auto-open effect): arm it here, at the only place the query is
            // edited by hand.
            searchArmedRef.current = true;
            setQuery(event.target.value);
          },
          onKeyDown: (event) => {
            if (event.key === "Enter" && query.trim() !== "") {
              // Enter retries immediately (no debounce), which is what makes
              // back-to-back searches feel responsive.
              event.preventDefault();
              searchArmedRef.current = true;
              searchRequestRef.current += 1;
              setSearchEpoch((value) => value + 1);
            }
          },
        }),
        query !== ""
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-searchClear",
                "aria-label": localized(t, "file.search.clear", "清除搜索", "Clear search"),
                title: localized(t, "file.search.clear", "清除搜索", "Clear search"),
                onClick: () => setQuery(""),
              },
              h(WsrCloseIcon, { size: 11 }),
            )
          : null,
        // Match-case / regex as IN-BAR toggles (VSCode interaction, feedback
        // #3). They write the same persisted prefs the filter panel exposes,
        // and both search modes honor them.
        h(
          "button",
          {
            type: "button",
            className: "wsr-findOpt",
            "data-pressed": searchPrefs.caseSensitive === true || undefined,
            "aria-pressed": searchPrefs.caseSensitive === true,
            "aria-label": localized(t, "file.find.matchCase", "区分大小写", "Match case"),
            title: localized(t, "file.find.matchCase", "区分大小写", "Match case"),
            onClick: () => props.updateSearchPrefs({ caseSensitive: searchPrefs.caseSensitive !== true }),
          },
          "Aa",
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-findOpt",
            "data-pressed": searchPrefs.regex === true || undefined,
            "aria-pressed": searchPrefs.regex === true,
            "aria-label": localized(t, "file.find.regex", "使用正则表达式", "Use regular expression"),
            title: localized(t, "file.find.regex", "使用正则表达式", "Use regular expression"),
            onClick: () => props.updateSearchPrefs({ regex: searchPrefs.regex !== true }),
          },
          ".*",
        ),
        // The workspace replace row exists for the CONTENT mode only (feedback
        // #5): name search has nothing to replace text in.
        searchPrefs.mode === "content"
          ? h(
              "button",
              {
                type: "button",
                className: "wsr-searchFilter",
                "data-pressed": replaceOpen || undefined,
                "aria-expanded": replaceOpen,
                "aria-label": localized(t, "file.search.replaceToggle", "展开 / 收起工作区替换", "Toggle workspace replace"),
                title: localized(t, "file.search.replaceToggle", "展开 / 收起工作区替换", "Toggle workspace replace"),
                onClick: () => setReplaceOpen((value) => !value),
              },
              h(WsrChevron, { size: 11, direction: replaceOpen ? "down" : "right" }),
            )
          : null,
        h(
          "button",
          {
            type: "button",
            className: "wsr-searchFilter",
            "data-pressed": filterActive || undefined,
            "aria-expanded": filterOpen,
            "aria-label": localized(t, "file.search.filter", "搜索过滤", "Search filters"),
            title: localized(t, "file.search.filterTitle", "搜索过滤（包含 / 排除 / 大小写 / 正则）", "Search filters (include / exclude / case / regex)"),
            onClick: () => setFilterOpen((value) => !value),
          },
          h(WsrFilterIcon, { size: 12 }),
        ),
        h(
          "button",
          {
            type: "button",
            className: "wsr-searchFilter",
            "data-pressed": activePreset !== null || undefined,
            "aria-expanded": presetMenu !== null,
            "aria-haspopup": "menu",
            "aria-label": localized(t, "file.search.presets", "搜索配置", "Saved search setups"),
            title:
              activePreset === null
                ? localized(t, "file.search.presetsTitle", "保存 / 切换搜索配置", "Save / switch search setups")
                : formatTemplate(
                    localized(t, "file.search.presetsActive", "搜索配置（当前：{name}）", "Search setups (current: {name})"),
                    { name: activePreset.name },
                  ),
            onClick: (event) => {
              const rect = event.currentTarget.getBoundingClientRect ? event.currentTarget.getBoundingClientRect() : null;
              setPresetMenu(rect ? { x: rect.left, y: rect.bottom + 2 } : { x: 80, y: 120 });
            },
          },
          h(WsrBookmarkIcon, { size: 12 }),
        ),
      );

      // ---- filter popover (include / exclude / flags) ---------------------
      const filterRow = (label, key, hint) =>
        h(
          "label",
          { className: "wsr-filterField" },
          h("span", { className: "wsr-filterLabel" }, label),
          h("textarea", {
            className: "wsr-filterInput",
            value: searchPrefs[key],
            rows: 1,
            spellCheck: false,
            placeholder: hint,
            onChange: (event) => props.updateSearchPrefs({ [key]: event.target.value }),
          }),
        );
      const flagRow = (label, key) =>
        h(
          "label",
          { className: "wsr-filterFlag" },
          h("input", {
            type: "checkbox",
            checked: searchPrefs[key] === true,
            onChange: (event) => props.updateSearchPrefs({ [key]: event.target.checked }),
          }),
          h("span", null, label),
        );
      const filterPanel = filterOpen
        ? h(
            "div",
            { className: "wsr-filterPanel", role: "dialog", "aria-label": localized(t, "file.search.filter", "搜索过滤", "Search filters") },
            h("div", { className: "wsr-filterHead" }, localized(t, "file.search.filter", "搜索过滤", "Search filters")),
            filterRow(
              localized(t, "file.search.include", "包含（每行一个 glob）", "Include (one glob per line)"),
              "include",
              "*.ts\nsrc/**",
            ),
            filterRow(
              localized(t, "file.search.exclude", "排除（每行一个 glob）", "Exclude (one glob per line)"),
              "exclude",
              "*.min.js\ndist/*",
            ),
            // All flags (search options + the formerly separate default filter
            // rules) share one wrapping row: checked = active, and the column
            // width decides how many fit per line instead of one per row.
            h(
              "div",
              { className: "wsr-filterFlags" },
              flagRow(localized(t, "file.search.case", "区分大小写", "Match case"), "caseSensitive"),
              flagRow(localized(t, "file.search.word", "全字匹配", "Whole word"), "wholeWord"),
              flagRow(localized(t, "file.search.regex", "使用正则表达式", "Use regex"), "regex"),
              flagRow(localized(t, "file.search.hidden", "包含隐藏文件", "Include hidden"), "includeHidden"),
              h(
                "label",
                { className: "wsr-filterFlag" },
                h("input", {
                  type: "checkbox",
                  checked: searchPrefs.respectGitignore !== false,
                  onChange: (event) => props.updateSearchPrefs({ respectGitignore: event.target.checked }),
                }),
                h("span", null, localized(t, "file.search.gitignore", "尊重 .gitignore", "Respect .gitignore")),
              ),
              flagRow(localized(t, "file.search.excludeVcs", "排除版本控制目录（.git / .svn / …）", "Exclude VCS metadata dirs (.git / .svn / …)"), "excludeVcsDirs"),
              flagRow(localized(t, "file.search.excludeNodeModules", "排除 node_modules 依赖目录", "Exclude node_modules dependency dirs"), "excludeNodeModules"),
              flagRow(localized(t, "file.search.excludeBinary", "排除二进制文件", "Exclude binary files"), "excludeBinary"),
              flagRow(localized(t, "file.search.noFollowSymlinks", "不跟随符号链接", "Do not follow symbolic links"), "noFollowSymlinks"),
              flagRow(localized(t, "file.search.respectDotIgnore", "尊重 .ignore / .rgignore", "Respect .ignore / .rgignore"), "respectDotIgnore"),
            ),
            h(
              "div",
              { className: "wsr-filterFoot" },
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-inlineBtnGhost",
                  onClick: () => promptSavePreset(),
                },
                localized(t, "file.search.preset.saveShort", "保存为配置…", "Save as setup…"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-inlineBtnGhost",
                  onClick: () => {
                    props.updateSearchPrefs({
                      include: "",
                      exclude: "",
                      caseSensitive: false,
                      wholeWord: false,
                      regex: false,
                      includeHidden: false,
                      respectGitignore: true,
                      excludeVcsDirs: true,
                      excludeNodeModules: true,
                      excludeBinary: true,
                      noFollowSymlinks: true,
                      respectDotIgnore: true,
                    });
                  },
                },
                localized(t, "file.search.filterReset", "重置过滤", "Reset filters"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "wsr-inlineBtnGhost",
                  onClick: () => setFilterOpen(false),
                },
                localized(t, "file.search.filterDone", "完成", "Done"),
              ),
            ),
          )
        : null;

      // ---- workspace replace row (content mode only, feedback #5) ----------
      const liveSearchGroups = Array.isArray(search.groups) ? search.groups : [];
      const canReplaceNow =
        replaceBusy !== true &&
        search.query.trim() !== "" &&
        search.mode === "content" &&
        liveSearchGroups.length > 0;
      const replaceRow = searchPrefs.mode === "content" && replaceOpen
        ? h(
            "div",
            { className: "wsr-replaceRow" },
            h("input", {
              className: "wsr-replaceInput",
              type: "text",
              value: replaceValue,
              placeholder: localized(t, "file.search.replacePlaceholder", "替换为…", "Replace with…"),
              "aria-label": localized(t, "file.search.replacePlaceholder", "替换为…", "Replace with…"),
              disabled: replaceBusy,
              onChange: (event) => setReplaceValue(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter" && canReplaceNow) {
                  event.preventDefault();
                  askReplaceConfirm();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setReplaceOpen(false);
                }
              },
            }),
            h(
              "button",
              {
                type: "button",
                className: "wsr-replaceBtn",
                disabled: !canReplaceNow,
                title: localized(t, "file.search.replaceAll", "全部替换", "Replace all"),
                onClick: askReplaceConfirm,
              },
              localized(t, "file.search.replaceAll", "全部替换", "Replace all"),
            ),
            typeof replaceProgress === "string" && replaceProgress !== ""
              ? h("span", { className: "wsr-findCount" }, replaceProgress)
              : null,
          )
        : null;

      // ---- saved setups menu actions --------------------------------------
      const onPresetSelect = (id) => {
        setPresetMenu(null);
        if (id === "preset:save") {
          promptSavePreset();
          return;
        }
        if (id.startsWith("preset:apply:")) {
          const name = id.slice("preset:apply:".length);
          const preset = prefs.searchPresets.find((item) => item.name === name);
          if (preset === undefined) return;
          applySearchSetup(
            preset,
            formatTemplate(
              localized(t, "file.search.preset.applied", "已切换搜索配置：{name}", "Switched to search setup: {name}"),
              { name },
            ),
          );
          return;
        }
        if (id.startsWith("preset:delete:")) {
          const name = id.slice("preset:delete:".length);
          if (!prefs.searchPresets.some((item) => item.name === name)) return;
          setPresetDelete(name);
          return;
        }
        if (id === "preset:reset") {
          applySearchSetup(
            DEFAULT_SEARCH_PREFS,
            localized(t, "file.search.preset.resetDone", "已恢复默认搜索配置", "Restored the default search setup"),
          );
        }
      };
      // Pane count / split flag are computed BEFORE the toolbar: the layout
      // button reflects them, and reading `split` earlier than its declaration
      // is a temporal-dead-zone error that crashed the whole column render.
      const paneCount = paneCountOf(tabs);
      const split = paneCount >= 2;
      // The toolbar switch owns the TREE PANE only. Its pressed state is the
      // tree-pane choice itself (`layout`), never the content split: a split
      // can be open with the tree hidden, and toggling the tree must not touch
      // the panes.
      const sideOn = tabs.layout === "side";
      // Wide layout and the narrow More menu call the same handlers so folding
      // a button never changes what it does.
      const toggleSidePane = () => {
        const current = tabsSource.getSnapshot();
        // One switch, one concern: flip the tree pane and leave the content
        // panes exactly as they are (a split stays a split).
        const next = current.layout === "side" ? "stacked" : "side";
        // Bringing the tree back while a file tab is open lands it on that
        // file: expand its directory chain and reveal the row.
        if (next === "side") revealActiveFileInTree();
        props.setLayout(next);
      };
      const moreItems = () => [
        { id: "more:new-folder", label: localized(t, "file.new.folder", "新建目录", "New folder") },
        {
          id: "more:toggle-tree",
          label: sideOn
            ? localized(t, "file.more.treeHide", "隐藏文件树侧栏", "Hide the file tree pane")
            : localized(t, "file.more.treeShow", "显示文件树侧栏", "Show the file tree pane"),
        },
        { id: "more:refresh", label: localized(t, "file.refresh", "刷新文件树", "Refresh the file tree") },
        { id: "more:sep1", separator: true },
        { id: "more:collapse", label: localized(t, "file.bar.collapse", "收起文件搜索栏", "Collapse the file toolbar") },
        { id: "more:sep2", separator: true },
        {
          id: "more:case",
          label: localized(t, "file.find.matchCase", "区分大小写", "Match case"),
          checked: searchPrefs.caseSensitive === true,
        },
        {
          id: "more:regex",
          label: localized(t, "file.find.regex", "使用正则表达式", "Use regular expression"),
          checked: searchPrefs.regex === true,
        },
      ];
      const onMoreSelect = (id) => {
        setMoreMenu(null);
        if (id === "more:new-folder") {
          startCreate("folder");
          return;
        }
        if (id === "more:toggle-tree") {
          toggleSidePane();
          return;
        }
        if (id === "more:refresh") {
          refreshTree();
          return;
        }
        if (id === "more:collapse") {
          props.commitTabs(setFileBarCollapsed(tabsSource.getSnapshot(), true));
          return;
        }
        if (id === "more:case") {
          props.updateSearchPrefs({ caseSensitive: searchPrefs.caseSensitive !== true });
          return;
        }
        if (id === "more:regex") {
          props.updateSearchPrefs({ regex: searchPrefs.regex !== true });
        }
      };
      const moreLabel = localized(t, "file.more.label", "更多文件操作", "More file actions");
      const moreButton = h(
        "button",
        {
          type: "button",
          className: "wsr-iconBtn wsr-filebarMore",
          "aria-label": moreLabel,
          title: moreLabel,
          "aria-haspopup": "menu",
          "aria-expanded": moreMenu !== null,
          onClick: (event) => {
            const rect =
              event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === "function"
                ? event.currentTarget.getBoundingClientRect()
                : null;
            setMoreMenu(rect ? { x: rect.left, y: rect.bottom + 2 } : { x: 80, y: 120 });
          },
        },
        h(WsrMoreIcon, { size: 13 }),
      );
      const toolbar = h(
        "div",
        { className: "wsr-filebar" },
        searchField,
        h(
          "div",
          { className: "wsr-filebarActions" },
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn",
              "aria-label": localized(t, "file.new.file", "新建文件", "New file"),
              title: localized(t, "file.new.file", "新建文件", "New file"),
              onClick: () => startCreate("file"),
            },
            h(WsrPlusIcon, { size: 13 }),
          ),
          // Compact mode and the tree sort order moved to the SETTINGS sheet
          // (feedback: they are preferences, not per-view actions).
          // Secondary buttons disappear in a narrow column; the same actions
          // stay one click away inside the More menu (CSS container query).
          h(
            "div",
            { className: "wsr-filebarSecondary" },
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "aria-label": localized(t, "file.new.folder", "新建目录", "New folder"),
                title: localized(t, "file.new.folder", "新建目录", "New folder"),
                onClick: () => startCreate("folder"),
              },
              h(WsrFolderIcon, { size: 13 }),
            ),
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "data-pressed": sideOn || undefined,
                "aria-pressed": sideOn,
                "aria-label": localized(t, "file.layout.toggle", "切换文件树侧栏", "Toggle the file tree pane"),
                title: sideOn
                  ? localized(t, "file.layout.toggleOff", "隐藏文件树侧栏", "Hide the file tree pane")
                  : localized(t, "file.layout.toggleOn", "显示文件树侧栏（≥520px）", "Show the file tree pane (>=520px)"),
                onClick: toggleSidePane,
              },
              h(WsrSideIcon, { size: 13 }),
            ),
            h(
              "button",
              {
                type: "button",
                className: "wsr-iconBtn",
                "aria-label": localized(t, "file.refresh", "刷新文件树", "Refresh the file tree"),
                title: localized(t, "file.refresh", "刷新文件树", "Refresh the file tree"),
                onClick: refreshTree,
              },
              h(WsrRefreshIcon, { size: 13 }),
            ),
            // The row's own fold switch, as its last item. It folds ONLY this row.
            barToggle,
          ),
          moreButton,
        ),
      );

      // When the row is folded it disappears completely (full height returned
      // to the content area). The only thing left is a slim, full-width strip
      // whose single button re-opens the row — so the fold is always
      // reversible without spending a toolbar-sized band on it.
      const collapsedBar = h(
        "button",
        {
          type: "button",
          className: "wsr-filebarHandle",
          "aria-expanded": false,
          "aria-label": localized(t, "file.bar.expand", "展开文件搜索栏", "Expand the file toolbar"),
          title: localized(t, "file.bar.expand", "展开文件搜索栏", "Expand the file toolbar"),
          onClick: () => props.commitTabs(setFileBarCollapsed(tabs, false)),
        },
        h(WsrChevron, { size: 12, direction: "down" }),
        h("span", null, localized(t, "file.bar.expandShort", "文件搜索", "Search")),
      );

      // The delete confirmation is the shared dialog; creation and rename stay
      // as row-inline editors inside the tree (DESIGN-files-interaction §6.3).
      const inline = removing
        ? h(ConfirmDialog, {
            t: t,
            tone: "danger",
            title: localized(t, "file.remove.title", "删除项目？", "Delete item?"),
            message: formatTemplate(
              localized(t, "file.remove.message", "确定删除 {name} 吗？此操作不可撤销。", "Delete {name}? This cannot be undone."),
              { name: removing.name },
            ),
            busy: busy,
            onCancel: () => setRemoving(null),
            actions: [
              {
                tone: "danger",
                label: localized(t, "file.remove.confirm", "删除", "Delete"),
                onClick: submitRemove,
              },
            ],
          })
        : null;
      const noticeRow = notice
        ? h("div", { className: notice.kind === "error" ? "wsr-notice wsr-noticeError" : "wsr-notice" }, notice.text)
        : null;
      const replaceSkipReason = (reason) => {
        if (reason === "dirty") return localized(t, "file.search.skip.dirty", "页签有未保存修改", "tab has unsaved edits");
        if (reason === "binary") return localized(t, "file.search.skip.binary", "二进制文件", "binary file");
        if (reason === "unmatched") return localized(t, "file.search.skip.unmatched", "匹配结果与搜索不一致", "ripgrep and matcher disagree");
        return reason === "" ? localized(t, "file.search.skip.unknown", "未知原因", "unknown reason") : reason;
      };
      const replaceReportRow =
        replaceReport === null
          ? null
          : h(
              "div",
              { className: "wsr-replaceReport", role: "status" },
              h(
                "div",
                { className: "wsr-replaceReportHead" },
                h(
                  "span",
                  { className: "wsr-replaceReportTitle" },
                  formatTemplate(
                    localized(
                      t,
                      "file.search.replaceReportSummary",
                      "上次替换结果：已改 {files} 个文件、{count} 处；跳过 {skipped} 个，失败 {failed} 个",
                      "Last replace: {count} matches in {files} files; {skipped} skipped, {failed} failed",
                    ),
                    {
                      files: String(replaceReport.files),
                      count: String(replaceReport.count),
                      skipped: String(replaceReport.skipped),
                      failed: String(replaceReport.failed),
                    },
                  ),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-rowAction",
                    title: localized(t, "file.search.replaceReportClose", "关闭替换结果", "Close replace report"),
                    "aria-label": localized(t, "file.search.replaceReportClose", "关闭替换结果", "Close replace report"),
                    onClick: () => setReplaceReport(null),
                  },
                  h(WsrCloseIcon, { size: 11 }),
                ),
              ),
              replaceReport.skips.length > 0
                ? h(
                    "div",
                    { className: "wsr-replaceReportList" },
                    h("div", { className: "wsr-replaceReportReason" }, localized(t, "file.search.replaceSkippedLabel", "跳过：", "Skipped:")),
                    replaceReport.skips.map((item, index) =>
                      h(
                        "div",
                        { key: `skip-${index}`, className: "wsr-replaceReportRow" },
                        h("span", { className: "wsr-replaceReportPath", title: item.path }, item.path),
                        h("span", { className: "wsr-replaceReportReason" }, replaceSkipReason(item.reason)),
                      ),
                    ),
                  )
                : null,
              replaceReport.errors.length > 0
                ? h(
                    "div",
                    { className: "wsr-replaceReportList" },
                    h("div", { className: "wsr-replaceReportReason" }, localized(t, "file.search.replaceFailedLabel", "失败：", "Failed:")),
                    replaceReport.errors.map((item, index) =>
                      h(
                        "div",
                        { key: `error-${index}`, className: "wsr-replaceReportRow" },
                        h("span", { className: "wsr-replaceReportPath", title: item.path }, item.path || "—"),
                        h("span", { className: "wsr-replaceReportReason", title: item.message }, item.message),
                      ),
                    ),
                  )
                : null,
            );
      const searchMeta =
        // The live query and results live on `tabs.search` (the tree source
        // only owns expansion/listings); reading the tree here was a leftover
        // from the old model and silently kept this count at 0.
        search.query.trim() !== "" && search.state === "done"
          ? h(
              "div",
              { className: "wsr-searchMeta" },
              formatTemplate(
                localized(t, "file.search.count", "{count} 个匹配", "{count} match(es)"),
                // Content search counts HITS (a file can have many); the name
                // search counts matching files. A reloaded content search
                // keeps the file-level `matches`, so take whichever survived.
                search.mode === "content"
                  ? Math.max(search.totalHits || 0, search.matches === null ? 0 : search.matches.length)
                  : search.matches === null ? 0 : search.matches.length,
              ),
              search.truncated === true
                ? h(
                    "span",
                    { className: "wsr-searchWarn" },
                    localized(t, "file.search.truncated", "结果过多，仅显示部分。", "Too many results; showing a part."),
                  )
                : null,
              search.partial === true && search.truncated !== true
                ? h(
                    "span",
                    { className: "wsr-searchWarn" },
                    localized(
                      t,
                      "file.search.partial",
                      "搜索可能不完整：部分文件或目录无法读取。",
                      "Search may be incomplete: some files or folders could not be read.",
                    ),
                  )
                : null,
            )
          : null;

      if (carrier === null || carrier === undefined) {
        return h(
          React.Fragment,
          null,
          toolbar,
          h("div", { className: "wsr-empty" }, localized(t, "file.noCarrier", "该工作区没有可用会话，无法读取文件。请先在该工作区打开一个会话。", "This workspace has no usable session, so files cannot be read. Open a session in this workspace first.")),
        );
      }
      // The active FILE tab decides the body: a `tree` instance shows the tree,
      // a `file` instance shows its viewer (feedback #1/#2). With
      // tabs.layout === "side" and a >=520px column the tree draws beside the
      // content. Content panes are orthogonal: a split may be open while the
      // tree pane is hidden.
      // --- layout ---------------------------------------------------------
      const showContent = active !== null && active.kind !== "tree";
      const sideAllowed =
        typeof props.columnWidth !== "number" || props.columnWidth >= SIDE_MIN_COLUMN;
      // Side-by-side is the TREE PANE choice (`layout` side) and nothing else.
      // A content split is not included: dragging a tab must not reveal the
      // tree, and hiding the tree must not close the panes (reported coupling).
      const showSide = sideAllowed && tabs.layout === "side";
      // The tree is visible in side-by-side and whenever the active tab is the
      // tree itself (a tree tab always owns the full body in stacked layout).
      const showTree = showSide || !showContent;
      // The full-width tree has no empty side pane, so it doubles as the drop
      // target for tab drags: dropping there opens the tab (or splits around an
      // existing hidden pane) exactly like the old empty content area did.
      const treeDropActive = showTree && !showSide && !showContent;
      // The user asked for the tree pane but the column cannot hold it, so the
      // tree is hidden FOR THIS RENDER (the state is kept).
      const sideWarn = tabs.layout === "side" && !sideAllowed;
      // The tree pane always stays mounted in the body; when the tree is not
      // wanted it is display:none via this flag (the previous code read an
      // undeclared `treeHidden`, a ReferenceError that blanked the column).
      const treeHidden = !showTree;
      const treeWidth = dragWidth === null ? tabs.layoutTreeWidth : dragWidth;
      /**
       * Resize the tree column. The handle sits BETWEEN the tree and the
       * content: dragging it RIGHT must WIDEN the tree, so the delta is
       * `clientX - startX` (the previous code subtracted it, which is why the
       * width moved opposite to the pointer).
       */
      const onResizeStart = (event) => {
        event.preventDefault();
        // Pointer capture keeps the drag alive when the pointer crosses an
        // <iframe> viewer (HTML previews would otherwise swallow the events).
        if (event.currentTarget.setPointerCapture) {
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch (_unavailable) {
            /* older engines */
          }
        }
        resizeRef.current = { startX: event.clientX, startWidth: treeWidth };
      };
      const onResizeMove = (event) => {
        const drag = resizeRef.current;
        if (drag === null) return;
        setDragWidth(clampTreeWidth(drag.startWidth + (event.clientX - drag.startX)));
      };
      const onResizeEnd = (event) => {
        if (event && event.currentTarget && event.currentTarget.hasPointerCapture && event.currentTarget.hasPointerCapture(event.pointerId)) {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId);
          } catch (_unavailable) {
            /* already released */
          }
        }
        if (resizeRef.current === null) return;
        resizeRef.current = null;
        const value = dragWidth;
        setDragWidth(null);
        if (typeof value === "number") props.setLayoutTreeWidth(value);
      };
      const treePane = h(
        "div",
        {
          className: "wsr-filetreePane",
          "data-hidden": treeHidden || undefined,
          style: showSide ? { width: `${treeWidth}px`, flex: "none" } : undefined,
        },
        h(FileTree, {
          ctx: props.ctx,
          sessionId: carrier,
          t: t,
          sort: tabs.tree.sort,
          search: search,
          reveal: revealTarget,
          onRevealed: () => setRevealTarget(null),
          // Opening a file from the tree never disturbs an existing split: it
          // fills the focused pane when one exists, otherwise it is a plain
          // tab open. A NEW pane only comes from dragging.
          openFile: (path, line) => {
            setTargetDir(parentDirOf(path));
            if (split) {
              const key = fileInstanceKey(path);
              const next = { ...openFileInstance(tabs, path), activePane: tabs.activePane };
              props.commitTabs(assignPane(next, tabs.activePane, key));
            } else {
              props.openFile(path, typeof line === "number" ? { cursorLine: line } : undefined);
            }
          },
          // A content hit opens the file AT its line, in the focused pane when
          // a split is open.
          onOpenHit: (path, line) => {
            setTargetDir(parentDirOf(path));
            if (split) {
              const key = fileInstanceKey(path);
              const withCursor = {
                ...openFileInstance(tabs, path),
                instances: openFileInstance(tabs, path).instances.map((row) =>
                  row.key === key ? { ...row, cursorLine: line } : row,
                ),
              };
              props.commitTabs(assignPane({ ...withCursor, activePane: tabs.activePane }, tabs.activePane, key));
            } else {
              props.openFile(path, { cursorLine: line });
            }
          },
          onToggleFile: (path) => {
            const collapsed = new Set(search.collapsedFiles || []);
            if (collapsed.has(path)) collapsed.delete(path);
            else collapsed.add(path);
            patchTabsSearch({ collapsedFiles: collapsed });
          },
          onToggleExpandFile: (path) => {
            const expandedFiles = new Set(search.expandedFiles || []);
            if (expandedFiles.has(path)) expandedFiles.delete(path);
            else expandedFiles.add(path);
            patchTabsSearch({ expandedFiles: expandedFiles });
          },
          onRename: (path, name) => startRename(path, name),
          onRemove: (path, name, isDir) => confirmRemove(path, name, isDir),
          toggleSelect: (path) => {
            // Ctrl/Cmd-clicking a directory makes it the creation target too.
            if (treeValue().levels[path] !== undefined) setTargetDir(path);
            toggleSelected(path);
          },
          onRowMenu: openRowMenu,
          onSearchDir: openSearchDir,
          onViewChanges: (path) => props.commitTabs(openChangesInstance(tabsSource.getSnapshot(), path)),
          setSelection: (paths) => setSelected(paths),
          clearSelection: () => setSelected([]),
          creating: creating,
          onCreatingChange: (name) => setCreating((value) => (value === null ? value : { ...value, name })),
          onSubmitCreate: submitCreate,
          onCancelCreate: () => setCreating(null),
          renaming: renaming,
          onRenamingChange: (name) => setRenaming((value) => (value === null ? value : { ...value, name })),
          onSubmitRename: submitRename,
          onCancelRename: () => setRenaming(null),
          toggleDir: (row) => {
            // A compact chain row represents every segment in `chainPaths`
            // (DESIGN-files-interaction §6.1): one click opens or closes the
            // whole chain. Opening adds every segment, so the tail's children
            // appear in one step. Closing removes the TAIL (and its deeper
            // levels) while the earlier segments stay expanded: that keeps the
            // chain row itself on screen, so the same row reopens it next click
            // (removing the head would replace the row with the head directory
            // and lose the one-click toggle).
            if (row.chain && Array.isArray(row.chainPaths) && row.chainPaths.length > 1) {
              if (row.open) {
                const tail = row.chainPaths[row.chainPaths.length - 1];
                const prefix = `${tail}/`;
                setExpanded(
                  treeValue().expanded.filter((path) => path !== tail && !path.startsWith(prefix)),
                );
              } else {
                const expanded = new Set(treeValue().expanded);
                for (const segment of row.chainPaths) expanded.add(segment);
                setExpanded(Array.from(expanded));
              }
              setTargetDir(row.chainPaths[row.chainPaths.length - 1]);
              return;
            }
            if (row.open) {
              // Collapse: also drop every descendant level so a re-expand
              // reloads fresh children.
              const prefix = `${row.path}/`;
              const expanded = treeValue().expanded.filter(
                (item) => item !== row.path && !item.startsWith(prefix),
              );
              setExpanded(expanded);
              return;
            }
            setExpanded([...treeValue().expanded, row.path]);
            setTargetDir(row.path);
          },
        }),
      );
      const resizeHandle = showSide
        ? h("div", {
            className: "wsr-filetreeResize",
            role: "separator",
            "aria-orientation": "vertical",
            "aria-label": localized(t, "file.tree.resize", "调整文件树宽度", "Resize the file tree"),
            onPointerDown: onResizeStart,
            onPointerMove: onResizeMove,
            onPointerUp: onResizeEnd,
            onPointerCancel: onResizeEnd,
          })
        : null;
      const sideWarnBar = sideWarn
        ? h(
            "div",
            { className: "wsr-sideWarn" },
            h(
              "span",
              { className: "wsr-sideWarnText" },
              localized(t, "file.side.warn", "窗口宽度不足：文件树侧栏需要 ≥520px，已临时收起。", "The column is under 520px: the file tree pane needs >=520px, so it is hidden."),
            ),
            h(
              "button",
              { type: "button", className: "wsr-inlineBtnGhost", onClick: () => props.setLayout("stacked") },
              localized(t, "file.side.back", "收起文件树", "Hide tree"),
            ),
          )
        : null;
      const doReload = () => {
        setReloadConfirm(false);
        setReloadSeq((value) => value + 1);
      };
      const requestReload = () => {
        const key = split ? tabs.panes[tabs.activePane] ?? null : active === null ? null : active.key;
        if (key === null) return;
        if (dirtyMapForViewer[key] === true) {
          setReloadConfirm(true);
          return;
        }
        doReload();
      };
      // Viewers get NOTHING toolbar-related. In particular the in-file find
      // box keeps its own toggle inside each viewer: folding the file toolbar
      // and opening the find box are two independent controls that never
      // drive each other.
      // ---- drag a tab into the content area -> create / fill a pane -------
      // This is the ONLY way a split is born now: there is no split-mode
      // switch. The strip publishes two payload types on the drag channel
      // (`application/x-wsr-*`), which keeps a file drag from the OS distinct
      // from an internal tab move.
      const TAB_DRAG_MIME = "application/x-wsr-tab";
      const PATH_DRAG_MIME = "application/x-wsr-path";
      const [dropTarget, setDropTarget] = useState(null); // index | null
      /**
       * Resolve a drag payload to a tab key. A tab drag already carries its key;
       * a file drag from the tree carries a PATH, so the instance is opened here
       * and the OPENED tabs are returned as the base — committing against the
       * old snapshot would place a key that has no instance row (an empty pane).
       */
      const resolveDrop = (dataTransfer) => {
        let raw = null;
        try {
          raw = dataTransfer.getData(TAB_DRAG_MIME) || dataTransfer.getData(PATH_DRAG_MIME);
        } catch (_unavailable) {
          raw = null;
        }
        if (raw === null || raw === "") {
          // Same-page fallbacks: some engines expose only text/plain to drop.
          const text = dataTransfer.getData("text/plain");
          if (typeof text === "string" && text !== "") raw = text.trim();
        }
        if (raw === null || raw === "") return null;
        // An OS file drag arrives as a `file://` URI, which this reader
        // cannot resolve; ignoring it is better than minting a tab that
        // cannot open. Internal file-tab keys are `file:<path>` (single
        // colon, no slashes) — a prefix check on `file:` also rejected every
        // file-tab drag, so dragging a tab into the content area did nothing.
        if (/^file:\/\//i.test(raw)) return null;
        const current = tabsSource.getSnapshot();
        if (current.instances.some((row) => row.key === raw)) return { tabs: current, key: raw };
        const next = openFileInstance(current, raw);
        const opened = next.instances[next.instances.length - 1];
        if (opened === undefined) return null;
        return { tabs: next, key: opened.key };
      };
      const handleDrop = (dataTransfer, index, side) => {
        if (dataTransfer === null || dataTransfer === undefined) return;
        // Capture what is on screen BEFORE a path drag opens its instance:
        // opening sets `active` to the dropped file, which would hide the tab
        // the split must preserve.
        const visible = displayedFileKey(tabsSource.getSnapshot());
        const resolved = resolveDrop(dataTransfer);
        if (resolved === null) return;
        props.commitTabs(
          dropIntoPane(activateInstance(resolved.tabs, resolved.key), index, resolved.key, {
            side: side,
            visible: visible,
          }),
        );
      };
      /**
       * Which third of a drop zone the pointer is over. Only the UNSPLIT
       * content pane uses it: dropping on the left edge creates the split on
       * the left instead of always putting the new pane on the right.
       */
      const dropSideOf = (event) => {
        const target = event !== null && event !== undefined ? event.currentTarget : null;
        if (target === null || target === undefined || typeof target.getBoundingClientRect !== "function") return null;
        if (typeof event.clientX !== "number") return null;
        const rect = target.getBoundingClientRect();
        if (rect === null || rect === undefined || !(rect.width > 0)) return null;
        const ratio = (event.clientX - rect.left) / rect.width;
        if (ratio < 0.3) return "left";
        if (ratio > 0.7) return "right";
        return null;
      };
      const viewerExtras = {};
      const hitKeyFor = (path, line) => `${fileInstanceKey(path)}#L${line}`;
      /**
       * The viewer for one instance. Shared by the single-pane body and every
       * split pane, so the two never drift apart (an external tab keeps its
       * read handle either way).
       */
      const viewerFor = (row, closePreview, paneIndex) =>
        h(FileViewer, {
          key: `${row.key}:${reloadSeq}:${row.cursorLine || 1}`,
          ctx: props.ctx,
          sessionId: carrier,
          path: row.path,
          source: viewerSourceOf(row),
          cursorLine: row.cursorLine || 1,
          t: t,
          onReload: requestReload,
          // The pane index scopes the configurable in-file find shortcut, so
          // a split's other viewers never open alongside the focused one.
          paneIndex: paneIndex,
          ...viewerExtras,
          closePreview: closePreview,
        });
      const renderPane = (key, index, style) => {
        const row = key === null ? null : tabs.instances.find((item) => item.key === key) ?? null;
        const closePane = () => {
          // Closing the LAST pane is closing the split: the tab stays open in
          // the strip and the body shows it alone. The tree pane keeps its own
          // visibility state (this must not toggle it).
          if (tabs.panes.length <= 1) {
            props.commitTabs({ ...tabs, panes: tabs.panes.map(() => null) });
            return;
          }
          // Otherwise this pane is removed outright and the remaining widths
          // are recalculated, which is what "close a pane" means.
          props.removePane(index);
        };
        return h(
          "div",
          {
            className: "wsr-pane",
            "data-pane-index": index,
            // Focusable so the column's Ctrl+F handler sees a target inside a
            // file pane. Without it, a preview (no inputs) leaves <body>
            // focused and the find shortcut is unreachable in the common case.
            tabIndex: 0,
            "data-focus": index === tabs.activePane || undefined,
            "data-drop": typeof dropTarget === "number" && dropTarget === index ? "true" : undefined,
            style: style,
            onClick: (event) => {
              // Clicks on the pane's buttons (close / refresh / edit / find)
              // must not fall through to the focus commit, which would
              // overwrite what the button just committed.
              const target = event.target;
              if (
                target !== null &&
                typeof target.closest === "function" &&
                target.closest("button, a, input, textarea, select, [role='menuitem']") !== null
              ) {
                return;
              }
              props.focusPane(index);
            },
            onDragOver: (event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              if (dropTarget !== index) setDropTarget(index);
            },
            onDragLeave: () => {
              if (dropTarget === index) setDropTarget(null);
            },
            onDrop: (event) => {
              event.preventDefault();
              event.stopPropagation();
              setDropTarget(null);
              handleDrop(event.dataTransfer, index);
            },
          },
          row === null
            ? h(
                "div",
                { className: "wsr-paneEmpty" },
                localized(
                  t,
                  "file.pane.empty",
                  "空窗格：点上方页签，或在文件树里打开文件（可把页签拖进来）",
                  "Empty pane: pick a tab above, open a file in the tree, or drag a tab here",
                ),
              )
            : viewerFor(row, closePane, index),
        );
      };
      // The content panes draw when a FILE tab is active (stacked) or the tree
      // sidebar is open (side). With the TREE tab active in stacked layout the
      // tree owns the FULL body — the split stays in state but is not rendered
      // (feedback #11: the old code drew tree and panes side by side at 50/50
      // with no resize handle while the toggle still showed OFF).
      const panesVisible = split && (showContent || showSide);
      const contentPane = panesVisible
        ? h(
            "div",
            { className: "wsr-filecontentPane", onDragLeave: (event) => {
              // Leaving the whole content area (not just a pane boundary)
              // clears the drop highlight.
              if (event.currentTarget.contains(event.relatedTarget)) return;
              setDropTarget(null);
            } },
            h(SplitPanes, { tabs: tabs, renderPane: renderPane, onCommit: props.commitTabs }),
          )
        : showContent
          ? h(
              "div",
              {
                className: "wsr-filecontentPane",
                "data-pane-index": 0,
                // Same reason as .wsr-pane: the preview must be able to hold
                // focus so Ctrl+F reaches the column handler.
                tabIndex: 0,
                "data-drop": dropTarget === 0 ? "true" : undefined,
                onDragOver: (event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropTarget !== 0) setDropTarget(0);
                },
                onDragLeave: (event) => {
                  if (event.currentTarget.contains(event.relatedTarget)) return;
                  setDropTarget(null);
                },
                onDrop: (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setDropTarget(null);
                  handleDrop(event.dataTransfer, 0, dropSideOf(event));
                },
              },
              viewerFor(active, () => props.closeInstance(active.key), 0),
            )
          : showSide
            ? h("div", {
                className: "wsr-filecontentPane wsr-filecontentEmpty",
                "data-drop": dropTarget === 0 ? "true" : undefined,
                // Dropping onto an EMPTY content area is the other way to start
                // a split: the tree is open and the user drags a tab to the
                // right. In the stacked layout there is no empty side pane to
                // drop onto, and the tree takes the whole body instead.
                onDragOver: (event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dropTarget !== 0) setDropTarget(0);
                },
                onDragLeave: (event) => {
                  if (event.currentTarget.contains(event.relatedTarget)) return;
                  setDropTarget(null);
                },
                onDrop: (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setDropTarget(null);
                  handleDrop(event.dataTransfer, 0);
                },
              })
            : null;
      const reloadConfirmBar = reloadConfirm
        ? h(ConfirmDialog, {
            t: t,
            tone: "danger",
            title: localized(t, "file.reload.title", "重新载入文件？", "Reload file?"),
            message: localized(t, "file.reload.confirm", "该文件有未保存的修改；刷新将丢弃这些修改。", "This file has unsaved changes; reloading discards them."),
            onCancel: () => setReloadConfirm(false),
            actions: [
              {
                tone: "danger",
                label: localized(t, "file.reload.apply", "重新载入", "Reload"),
                onClick: doReload,
              },
            ],
          })
        : null;

      // Workspace replace runs only behind the danger confirm (feedback #5):
      // it rewrites many disk files at once and cannot be undone.
      const replaceConfirmBar = replaceConfirm !== null
        ? h(ConfirmDialog, {
            t: t,
            tone: "danger",
            title: localized(t, "file.search.replaceTitle", "替换整个工作区的内容？", "Replace across the workspace?"),
            message:
              replaceConfirm.count > 0
                ? formatTemplate(
                    localized(
                      t,
                      "file.search.replaceMessage",
                      "将在 {files} 个文件中替换 {count} 处匹配（含 {sample}）。此操作直接改写磁盘文件且不可撤销；已有未保存修改的页签不会自动覆盖。",
                      "Replace {count} matches across {files} files (including {sample}). Disk files are overwritten immediately and this cannot be undone; tabs with unsaved edits will stay untouched.",
                    ),
                    { files: replaceConfirm.files, count: replaceConfirm.count, sample: replaceConfirm.sample },
                  )
                : formatTemplate(
                    localized(
                      t,
                      "file.search.replaceMessageNoCount",
                      "将按当前内容搜索条件把匹配项替换为「{replacement}」。此操作直接改写磁盘文件且不可撤销；已有未保存修改的页签不会自动覆盖。",
                      "Replace matches for the current content search with \"{replacement}\". Disk files are overwritten immediately and this cannot be undone; tabs with unsaved edits will stay untouched.",
                    ),
                    { replacement: replaceValue },
                  ),
            busy: replaceBusy,
            onCancel: () => setReplaceConfirm(null),
            actions: [
              {
                tone: "danger",
                label: localized(t, "file.search.replaceConfirm", "全部替换", "Replace all"),
                onClick: () => {
                  setReplaceConfirm(null);
                  void runWorkspaceReplace();
                },
              },
            ],
          })
        : null;

      // Deleting a saved search setup is permanent: confirm in the shared
      // centered dialog instead of removing it on a single menu click.
      const presetDeleteBar = presetDelete !== null
        ? h(ConfirmDialog, {
            t: t,
            tone: "danger",
            title: localized(t, "file.search.preset.deleteTitle", "删除搜索配置？", "Delete search setup?"),
            message: formatTemplate(
              localized(
                t,
                "file.search.preset.deleteMessage",
                "确定删除搜索配置「{name}」吗？此操作不可撤销。",
                "Delete the saved search setup \"{name}\"? This cannot be undone.",
              ),
              { name: presetDelete },
            ),
            onCancel: () => setPresetDelete(null),
            actions: [
              {
                tone: "danger",
                label: localized(t, "file.search.preset.deleteAction", "删除", "Delete"),
                onClick: () => {
                  const name = presetDelete;
                  const latest = prefsValue().searchPresets;
                  props.setSearchPresets(latest.filter((preset) => preset.name !== name));
                  setPresetDelete(null);
                  flash(
                    "done",
                    formatTemplate(
                      localized(t, "file.search.preset.deleted", "已删除搜索配置：{name}", "Deleted search setup: {name}"),
                      { name },
                    ),
                  );
                },
              },
            ],
          })
        : null;

      return h(
        React.Fragment,
        null,
        // The file toolbar: the WHOLE row folds as one unit via its own button
        // (the last item on the row). Collapsed, only a slim re-open handle
        // remains, so the row's height goes to the tree / viewer below.
        fileBarCollapsed ? collapsedBar : h(React.Fragment, null, toolbar, filterPanel, replaceRow, searchMeta, inline),
        sideWarnBar,
        noticeRow,
        replaceReportRow,
        h(
          "div",
          {
            className: "wsr-filebody",
            onDragOver: (event) => {
              if (!treeDropActive) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            },
            onDrop: (event) => {
              if (!treeDropActive) return;
              event.preventDefault();
              handleDrop(event.dataTransfer, 0);
            },
          },
          treePane,
          resizeHandle,
          contentPane,
        ),
        bulkConfirmBar,
        reloadConfirmBar,
        replaceConfirmBar,
        presetDeleteBar,
        // Row / selection context menu (right click). It was defined but never
        // mounted, so right-clicking a tree row produced no menu at all.
        h(WsrMenu, {
          open: menu !== null,
          x: menu === null ? 0 : menu.x,
          y: menu === null ? 0 : menu.y,
          items: menuItems(),
          onClose: () => setMenu(null),
          onSelect: onMenuSelect,
        }),
        h(WsrMenu, {
          open: presetMenu !== null,
          x: presetMenu === null ? 0 : presetMenu.x,
          y: presetMenu === null ? 0 : presetMenu.y,
          items: presetItems(),
          onClose: () => setPresetMenu(null),
          onSelect: onPresetSelect,
        }),
        h(WsrMenu, {
          open: moreMenu !== null,
          x: moreMenu === null ? 0 : moreMenu.x,
          y: moreMenu === null ? 0 : moreMenu.y,
          items: moreMenu === null ? [] : moreItems(),
          onClose: () => setMoreMenu(null),
          onSelect: onMoreSelect,
        }),
        // A local, dependency-free name prompt for saving a search setup.
        namePrompt !== null
          ? h(
              "div",
              {
                className: "wsr-overlay",
                role: "dialog",
                "aria-modal": "true",
                "aria-label": namePrompt.title,
                onMouseDown: (event) => {
                  if (event.target !== event.currentTarget) return;
                  namePrompt.resolve(null);
                  setNamePrompt(null);
                },
              },
              h(
                "div",
                { className: "wsr-overlayCard" },
                h("div", { className: "wsr-overlayTitle" }, namePrompt.title),
                h("input", {
                  className: "wsr-inlineInput",
                  autoFocus: true,
                  value: namePrompt.value,
                  placeholder: namePrompt.placeholder,
                  "aria-label": namePrompt.title,
                  onChange: (event) => setNamePrompt((current) => (current === null ? current : { ...current, value: event.target.value })),
                  onKeyDown: (event) => {
                    if (event.isComposing === true) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      const name = namePrompt.value.trim();
                      namePrompt.resolve(name === "" ? null : name);
                      setNamePrompt(null);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      namePrompt.resolve(null);
                      setNamePrompt(null);
                    }
                  },
                }),
                h(
                  "div",
                  { className: "wsr-filterFoot" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "wsr-inlineBtn",
                      onClick: () => {
                        const name = namePrompt.value.trim();
                        namePrompt.resolve(name === "" ? null : name);
                        setNamePrompt(null);
                      },
                    },
                    localized(t, "file.search.preset.saveAction", "保存", "Save"),
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "wsr-inlineBtnGhost",
                      onClick: () => {
                        namePrompt.resolve(null);
                        setNamePrompt(null);
                      },
                    },
                    localized(t, "cancel", "取消", "Cancel"),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: changes page (B4, git.status + git.diff)                 *
     * ------------------------------------------------------------------ */

    function ChangesTabBody(props) {
      const git = useSource(null, gitSource, (value) => value);
      const tabs = useSource(null, tabsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const [diff, setDiff] = useState({ loading: false, text: "", staged: "", error: undefined });
      const status = git.status;
      const entries = status && Array.isArray(status.entries) ? status.entries : [];
      // SVN working copies are read-only for this column: list the changed
      // files and show their diff, but hide git-only stage/discard/pull/push
      // and the commit box instead of offering actions svn cannot honor.
      const isSvn = status !== null && status !== undefined && (status.isSvn === true || status.vcs === "svn");
      const vcsLabel = isSvn ? localized(t, "tab.changes", "改动", "Changes") + " · SVN" : "";
      const activeKey = tabs.active.changes;
      const active = tabs.instances.find((row) => row.key === activeKey && row.type === "changes") || null;
      const activePath = active === null ? null : active.path;

      const [busy, setBusy] = useState(false);
      const [confirming, setConfirming] = useState(null); // { kind, path? }
      const [message, setMessage] = useState("");
      const [notice, setNotice] = useState(null);

      const runWrite = async (method, payload) => {
        if (busy) return;
        setBusy(true);
        try {
          await gitApi(method, { sessionId: props.sessionId, ...payload });
          setConfirming(null);
          setNotice({ kind: "done", text: localized(t, "git.done", "已完成。", "Done.") });
          reloadGit(props.ctx, props.sessionId);
        } catch (error) {
          setNotice({ kind: "error", text: formatTemplate(localized(t, "file.action.failed", "操作失败：{message}", "Action failed: {message}"), { message: errorMessage(error) }) });
        } finally {
          setBusy(false);
        }
      };
      const requestWrite = (kind, payload) => {
        // stage/unstage need no confirmation (ROADMAP §5); everything else does.
        if (kind === "stage" || kind === "unstage") {
          runWrite(kind, payload);
          return;
        }
        setConfirming({ kind, ...payload });
      };
      const confirmCopy =
        confirming === null
          ? null
          : confirming.kind === "discard"
            ? formatTemplate(localized(t, "git.confirm.discard", "确定丢弃 {name} 的改动吗？未提交的改动将丢失。", "Discard the changes in {name}? Uncommitted work will be lost."), { name: confirming.path })
            : confirming.kind === "commit"
              ? localized(t, "git.confirm.commit", "确定提交当前已暂存的改动吗？", "Commit the staged changes?")
              : confirming.kind === "pull"
                ? localized(t, "git.confirm.pull", "确定从上游拉取吗？（仅快进）", "Pull from upstream? (fast-forward only)")
                : localized(t, "git.confirm.push", "确定推送到上游吗？", "Push to upstream?");

      useEffect(() => {
        if (activePath === null || props.sessionId === null || props.sessionId === undefined) {
          setDiff({ loading: false, text: "", staged: "", error: undefined });
          return;
        }
        let alive = true;
        setDiff({ loading: true, text: "", staged: "", error: undefined });
        gitApi("diff", { sessionId: props.sessionId, path: activePath, vcs: isSvn ? "svn" : "git" })
          .then((result) => {
            if (alive) setDiff({ loading: false, text: typeof result.unstaged === "string" ? result.unstaged : "", staged: typeof result.staged === "string" ? result.staged : "", error: undefined });
          })
          .catch((error) => {
            if (alive) setDiff({ loading: false, text: "", staged: "", error: errorMessage(error) });
          });
        return () => {
          alive = false;
        };
      }, [activePath, props.sessionId, isSvn]);

      const isStaged = (entry) => entry.xy[0] !== " " && entry.xy[0] !== "?" && entry.xy[0] !== "!";
      const staged = entries.filter(isStaged);
      const unstaged = entries.filter((entry) => !isStaged(entry));
      const branch = status && status.branch ? status.branch : undefined;
      const ahead = status && typeof status.ahead === "number" ? status.ahead : undefined;
      const behind = status && typeof status.behind === "number" ? status.behind : undefined;

      const row = (entry) => {
        const stagedEntry = isStaged(entry);
        return h(
          "div",
          {
            key: entry.path,
            className: "wsr-changeRow",
            "data-active": activePath === entry.path || undefined,
            title: entry.path,
            onClick: () => props.openChanges(entry.path),
          },
          h("span", { className: "wsr-gitBadge", title: entry.xy }, entry.xy.trim() === "" ? entry.xy : entry.xy.trim()),
          h("span", { className: "wsr-changePath" }, entry.path),
          isSvn
            ? null
            : h(
                "span",
                { className: "wsr-changeActions" },
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-rowAction",
                    title: stagedEntry ? localized(t, "git.unstage", "取消暂存", "Unstage") : localized(t, "git.stage", "暂存", "Stage"),
                    onClick: (event) => {
                      event.stopPropagation();
                      requestWrite(stagedEntry ? "unstage" : "stage", { path: entry.path });
                    },
                  },
                  h(WsrPlusIcon, { size: 12 }),
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "wsr-rowAction",
                    title: localized(t, "git.discard", "丢弃", "Discard"),
                    onClick: (event) => {
                      event.stopPropagation();
                      requestWrite("discard", { path: entry.path });
                    },
                  },
                  h(WsrTrashIcon, { size: 12 }),
                ),
              ),
        );
      };

      const list =
        status === null
          ? h(
              "div",
              { className: "wsr-empty" },
              git.loading
                ? localized(t, "file.preview.loading", "正在读取文件…", "Reading file…")
                : git.error || localized(t, "changes.notRepo", "该工作区不是 Git / SVN 工作副本。", "This workspace is not a Git or SVN working copy."),
            )
          : isSvn === false && status.isRepo === false
            ? h("div", { className: "wsr-empty" }, localized(t, "changes.notRepo", "该工作区不是 Git / SVN 工作副本。", "This workspace is not a Git or SVN working copy."))
            : entries.length === 0
            ? h("div", { className: "wsr-empty" }, localized(t, "git.clean", "工作区没有改动。", "No changes in the working tree."))
            : isSvn
              ? h(
                  "div",
                  { className: "wsr-changeList" },
                  h(
                    "div",
                    { className: "wsr-changeGroup" },
                    localized(t, "changes.svn", "SVN 改动", "SVN changes"),
                  ),
                  entries.map(row),
                )
              : h(
                  "div",
                  { className: "wsr-changeList" },
                  staged.length > 0 ? h("div", { className: "wsr-changeGroup" }, localized(t, "git.staged", "已暂存", "Staged")) : null,
                  staged.map(row),
                  unstaged.length > 0 ? h("div", { className: "wsr-changeGroup" }, localized(t, "git.unstaged", "未暂存", "Unstaged")) : null,
                  unstaged.map(row),
                );

      const preview =
        activePath === null
          ? null
          : h(
              "div",
              { className: "wsr-diff" },
              h("div", { className: "wsr-diffTitle" }, activePath),
              diff.loading
                ? h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"))
                : diff.error
                  ? h("div", { className: "wsr-empty" }, diff.error)
                  : h(
                      "pre",
                      { className: "wsr-diffText" },
                      [diff.staged, diff.text].filter((part) => part !== "").join("\n") ||
                        localized(t, "git.noDiff", "该文件没有可显示的差异。", "No diff to show for this file."),
                    ),
            );

      return h(
        "div",
        { className: "wsr-changes" },
        h(
          "div",
          { className: "wsr-branchBar" },
          h("span", { className: "wsr-branchName", title: branch }, branch || "—"),
          isSvn ? h("span", { className: "wsr-vcsBadge", title: vcsLabel }, "SVN") : null,
          typeof ahead === "number" || typeof behind === "number"
            ? h("span", { className: "wsr-branchMeta" }, `↑${String(ahead ?? 0)} ↓${String(behind ?? 0)}`)
            : null,
          isSvn
            ? null
            : h(
                "span",
                { className: "wsr-branchActions" },
                h("button", { type: "button", className: "wsr-inlineBtnGhost", disabled: busy, onClick: () => requestWrite("pull") }, localized(t, "git.pull", "拉取", "Pull")),
                h("button", { type: "button", className: "wsr-inlineBtnGhost", disabled: busy, onClick: () => requestWrite("push") }, localized(t, "git.push", "推送", "Push")),
              ),
        ),
        notice === null
          ? null
          : h("div", { className: notice.kind === "error" ? "wsr-notice wsr-noticeError" : "wsr-notice" }, notice.text),
        confirming === null
          ? null
          : h(ConfirmDialog, {
              t: t,
              tone: confirming.kind === "discard" ? "danger" : undefined,
              title:
                confirming.kind === "discard"
                  ? localized(t, "git.confirm.title.discard", "丢弃改动？", "Discard changes?")
                  : confirming.kind === "commit"
                    ? localized(t, "git.confirm.title.commit", "提交改动？", "Commit changes?")
                    : confirming.kind === "pull"
                      ? localized(t, "git.confirm.title.pull", "拉取改动？", "Pull changes?")
                      : localized(t, "git.confirm.title.push", "推送改动？", "Push changes?"),
              message: confirmCopy,
              busy: busy,
              onCancel: () => setConfirming(null),
              actions: [
                {
                  tone: confirming.kind === "discard" ? "danger" : "primary",
                  label:
                    confirming.kind === "discard"
                      ? localized(t, "git.discard", "丢弃", "Discard")
                      : confirming.kind === "pull"
                        ? localized(t, "git.pull", "拉取", "Pull")
                        : confirming.kind === "push"
                          ? localized(t, "git.push", "推送", "Push")
                          : localized(t, "git.commit", "提交", "Commit"),
                  onClick: () => runWrite(confirming.kind, confirming),
                },
              ],
            }),
        isSvn
          ? null
          : h(
              "div",
              { className: "wsr-commitBar" },
              h("input", {
                className: "wsr-inlineInput",
                value: message,
                placeholder: localized(t, "git.commit.placeholder", "提交消息…", "Commit message…"),
                onChange: (event) => setMessage(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === "Enter" && message.trim() !== "") requestWrite("commit", { message });
                },
              }),
              h(
                "button",
                { type: "button", className: "wsr-inlineBtn", disabled: busy || message.trim() === "", onClick: () => requestWrite("commit", { message }) },
                localized(t, "git.commit", "提交", "Commit"),
              ),
            ),
        h(
          "div",
          { className: "wsr-changesBody" },
          h("div", { className: "wsr-changePane" }, list),
          h("div", { className: "wsr-diffPane" }, preview),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: Git page (B4b: changes / history / graph)                *
     * ------------------------------------------------------------------ */

    function GitTabBody(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const gitFeed = useSource(null, gitSource, (value) => value);
      const isSvn =
        gitFeed.status !== null &&
        gitFeed.status !== undefined &&
        (gitFeed.status.isSvn === true || gitFeed.status.vcs === "svn");
      const [view, setView] = useState("changes");
      const [log, setLog] = useState({ loading: false, loadingMore: false, entries: [], error: undefined, hasMore: false });
      const [graph, setGraph] = useState({ loading: false, loadingMore: false, text: "", error: undefined, hasMore: false, offset: 0, total: 0 });
      const [detail, setDetail] = useState({ loading: false, text: "", error: undefined, hash: undefined });
      const logSeqRef = useRef(0);
      const graphSeqRef = useRef(0);
      // History and the commit graph are Git-only. An SVN working copy keeps
      // the Changes view (which its diff route supports) and drops the other
      // two instead of offering commands that can only fail.
      const effectiveView = isSvn ? "changes" : view;

      const loadLogPage = (offset, append) => {
        if (props.sessionId === null || props.sessionId === undefined) return;
        const seq = ++logSeqRef.current;
        const sessionId = props.sessionId;
        if (append) setLog((previous) => ({ ...previous, loadingMore: true, error: undefined }));
        else setLog({ loading: true, loadingMore: false, entries: [], error: undefined, hasMore: false });
        gitApi("log", { sessionId, offset, limit: 50 })
          .then((result) => {
            if (logSeqRef.current !== seq) return;
            const page = Array.isArray(result.entries) ? result.entries : [];
            const hasMore = result.hasMore === true;
            setLog((previous) => {
              if (!append) return { loading: false, loadingMore: false, entries: page, error: undefined, hasMore };
              const seen = new Set(previous.entries.map((entry) => entry.hashFull));
              const added = page.filter((entry) => !seen.has(entry.hashFull));
              return {
                loading: false,
                loadingMore: false,
                entries: previous.entries.concat(added),
                error: undefined,
                hasMore,
              };
            });
          })
          .catch((error) => {
            if (logSeqRef.current !== seq) return;
            setLog((previous) =>
              append
                ? { ...previous, loadingMore: false, error: errorMessage(error) }
                : { loading: false, loadingMore: false, entries: [], error: errorMessage(error), hasMore: false },
            );
          });
      };

      const loadGraphPage = (offset, append) => {
        if (props.sessionId === null || props.sessionId === undefined) return;
        const seq = ++graphSeqRef.current;
        const sessionId = props.sessionId;
        if (append) setGraph((previous) => ({ ...previous, loadingMore: true, error: undefined }));
        else setGraph({ loading: true, loadingMore: false, text: "", error: undefined, hasMore: false, offset: 0, total: 0 });
        gitApi("graph", { sessionId, offset, limit: 60 })
          .then((result) => {
            if (graphSeqRef.current !== seq) return;
            const chunk = typeof result.text === "string" ? result.text : "";
            const nextOffset = typeof result.nextOffset === "number" ? result.nextOffset : offset + 60;
            const total = typeof result.total === "number" ? result.total : nextOffset;
            const hasMore = result.hasMore === true;
            setGraph((previous) => {
              if (!append) {
                return { loading: false, loadingMore: false, text: chunk, error: undefined, hasMore, offset: nextOffset, total };
              }
              const combined =
                previous.text === "" || chunk === ""
                  ? previous.text + chunk
                  : previous.text + (previous.text.endsWith("\n") ? "" : "\n") + chunk;
              return { loading: false, loadingMore: false, text: combined, error: undefined, hasMore, offset: nextOffset, total };
            });
          })
          .catch((error) => {
            if (graphSeqRef.current !== seq) return;
            setGraph((previous) =>
              append
                ? { ...previous, loadingMore: false, error: errorMessage(error) }
                : { loading: false, loadingMore: false, text: "", error: errorMessage(error), hasMore: false, offset: 0, total: 0 },
            );
          });
      };

      useEffect(() => {
        if (props.sessionId === null || props.sessionId === undefined || isSvn) return undefined;
        if (effectiveView === "history") loadLogPage(0, false);
        else if (effectiveView === "graph") loadGraphPage(0, false);
        return () => {
          logSeqRef.current += 1;
          graphSeqRef.current += 1;
        };
      }, [effectiveView, props.sessionId, isSvn]);

      const showCommit = (hash) => {
        if (props.sessionId === null || props.sessionId === undefined) return;
        setDetail({ loading: true, text: "", error: undefined, hash });
        gitApi("show", { sessionId: props.sessionId, hash })
          .then((result) => setDetail({ loading: false, text: typeof result.text === "string" ? result.text : "", error: undefined, hash }))
          .catch((error) => setDetail({ loading: false, text: "", error: errorMessage(error), hash }));
      };

      const tabBtn = (key, label) =>
        h(
          "button",
          { type: "button", className: "wsr-gitTab", "data-active": effectiveView === key || undefined, onClick: () => setView(key) },
          label,
        );

      const body =
        effectiveView === "changes"
          ? h(ChangesTabBody, { t: t, sessionId: props.sessionId, openChanges: props.openChanges })
          : effectiveView === "history"
            ? h(
                "div",
                { className: "wsr-gitPane" },
                h("div", { className: "wsr-gitPaneTitle" }, localized(t, "git.history.title", "提交历史", "Commit history")),
                log.loading
                  ? h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"))
                  : log.error && log.entries.length === 0
                    ? h("div", { className: "wsr-empty" }, log.error)
                    : h(
                        "div",
                        { className: "wsr-logList" },
                        log.entries.map((entry) =>
                          h(
                            "div",
                            { key: entry.hashFull, className: "wsr-logRow", title: entry.subject, onClick: () => showCommit(entry.hashFull) },
                            h("span", { className: "wsr-logHash" }, entry.hash),
                            h("span", { className: "wsr-logSubject" }, entry.subject),
                            h("span", { className: "wsr-logMeta" }, `${entry.author} · ${entry.date}`),
                          ),
                        ),
                        h(
                          "div",
                          { className: "wsr-loadFooter" },
                          log.error
                            ? h("div", { className: "wsr-notice wsr-noticeError" }, log.error)
                            : null,
                          log.hasMore
                            ? h(
                                "button",
                                {
                                  type: "button",
                                  className: "wsr-loadMore",
                                  disabled: log.loadingMore,
                                  onClick: () => loadLogPage(log.entries.length, true),
                                },
                                localized(
                                  t,
                                  log.loadingMore ? "git.loadingMore" : "git.loadMore",
                                  log.loadingMore ? "正在加载更多…" : "加载更多",
                                  log.loadingMore ? "Loading more…" : "Load more",
                                ),
                              )
                            : log.entries.length > 0
                              ? h(
                                  "div",
                                  { className: "wsr-loadEnd" },
                                  formatTemplate(
                                    localized(t, "git.loadedAll", "已加载全部 {count} 条", "All {count} loaded"),
                                    { count: String(log.entries.length) },
                                  ),
                                )
                              : null,
                        ),
                      ),
                detail.hash !== undefined
                  ? h(
                      "div",
                      { className: "wsr-logDetail" },
                      h("div", { className: "wsr-diffTitle" }, localized(t, "git.show.title", "提交详情", "Commit detail") + " " + detail.hash.slice(0, 8)),
                      detail.loading
                        ? h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"))
                        : h("pre", { className: "wsr-diffText" }, detail.text || detail.error || ""),
                    )
                  : null,
              )
            : h(
                "div",
                { className: "wsr-gitPane" },
                h("div", { className: "wsr-gitPaneTitle" }, localized(t, "git.graph.title", "提交图", "Commit graph")),
                graph.loading
                  ? h("div", { className: "wsr-empty" }, localized(t, "file.preview.loading", "正在读取文件…", "Reading file…"))
                  : graph.error && graph.text === ""
                    ? h("div", { className: "wsr-empty" }, graph.error)
                    : h(
                        React.Fragment,
                        null,
                        h("pre", { className: "wsr-diffText" }, graph.text || ""),
                        h(
                          "div",
                          { className: "wsr-loadFooter" },
                          graph.error
                            ? h("div", { className: "wsr-notice wsr-noticeError" }, graph.error)
                            : null,
                          graph.hasMore
                            ? h(
                                "button",
                                {
                                  type: "button",
                                  className: "wsr-loadMore",
                                  disabled: graph.loadingMore,
                                  onClick: () => loadGraphPage(graph.offset, true),
                                },
                                localized(
                                  t,
                                  graph.loadingMore ? "git.loadingMore" : "git.loadMore",
                                  graph.loadingMore ? "正在加载更多…" : "加载更多",
                                  graph.loadingMore ? "Loading more…" : "Load more",
                                ),
                              )
                            : graph.total > 0
                              ? h(
                                  "div",
                                  { className: "wsr-loadEnd" },
                                  formatTemplate(
                                    localized(t, "git.loadedAll", "已加载全部 {count} 条", "All {count} loaded"),
                                    { count: String(graph.total) },
                                  ),
                                )
                              : null,
                        ),
                      ),
              );

      return h(
        "div",
        { className: "wsr-git" },
        h(
          "div",
          { className: "wsr-gitTabs" },
          tabBtn("changes", localized(t, "git.view.changes", "变更", "Changes")),
          isSvn ? null : tabBtn("history", localized(t, "git.view.history", "历史", "History")),
          isSvn ? null : tabBtn("graph", localized(t, "git.view.graph", "提交图", "Graph")),
        ),
        body,
      );
    }

    /* ------------------------------------------------------------------ *
     * Terminal page (B5): host webTerminals service + vendored xterm       *
     * ------------------------------------------------------------------ */

    /** Read one theme token off the column; the vendored xterm only takes colors. */
    function terminalCssVar(node, name, fallback) {
      try {
        if (
          node !== null &&
          node !== undefined &&
          typeof getComputedStyle === "function"
        ) {
          const value = getComputedStyle(node).getPropertyValue(name);
          if (typeof value === "string" && value.trim() !== "") return value.trim();
        }
      } catch (_unavailable) {
        /* fall through */
      }
      return fallback;
    }

    function terminalTheme(node) {
      const background = terminalCssVar(node, "--dsw-alias-bg-base", "#1e1e1e");
      const foreground = terminalCssVar(node, "--dsw-alias-label-primary", "#e6e6e6");
      return {
        background,
        foreground,
        cursor: foreground,
        cursorAccent: background,
        selectionBackground: terminalCssVar(node, "--dsw-alias-interactive-bg-active", "rgba(255,255,255,0.22)"),
      };
    }

    function terminalFontStack(node) {
      const mono = terminalCssVar(node, "--dsw-font-mono", "");
      return (mono === "" ? "" : `${mono}, `) + "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    }

    /** Fit the emulator to the visible screen and tell the host its grid size. */
    function terminalFit(term, fit, model) {
      try {
        const state = model.state.getSnapshot();
        if (state === undefined || state === null || state.phase !== "connected" || state.writable !== true) return;
        const dimensions = fit.proposeDimensions();
        const environment = state.environment;
        if (dimensions === undefined || environment === undefined) return;
        const cols = Math.min(dimensions.cols, environment.maxCols);
        const rows = Math.min(dimensions.rows, environment.maxRows);
        if (cols < 2 || rows < 1) return;
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
        model.resize(cols, rows);
      } catch (_unavailable) {
        /* a detached or disposed emulator simply stops fitting */
      }
    }

    /** One localized status line for the host's terminal view state. */
    function terminalStatusText(t, state) {
      if (state === undefined || state === null) return localized(t, "terminal.status.loading", "正在加载终端…", "Loading terminal…");
      if (state.issue === "missingTerminal") return localized(t, "terminal.missing", "该终端已不存在。", "This terminal no longer exists.");
      if (state.phase === "idle" || state.phase === "loading") return localized(t, "terminal.status.loading", "正在加载终端…", "Loading terminal…");
      if (state.phase === "creating") return localized(t, "terminal.status.creating", "正在创建终端…", "Creating terminal…");
      if (state.phase === "connecting") return localized(t, "terminal.status.connecting", "正在连接…", "Connecting…");
      if (state.phase === "disconnected") return localized(t, "terminal.status.disconnected", "连接已断开", "Disconnected");
      if (state.phase === "closed") return localized(t, "terminal.status.closed", "终端已关闭", "Terminal closed");
      const info = state.info;
      if (info !== undefined && info.state === "exited") {
        return formatTemplate(
          localized(t, "terminal.status.exited", "进程已退出（{code}）", "Process exited ({code})"),
          { code: String(info.exitCode === null || info.exitCode === undefined ? "—" : info.exitCode) },
        );
      }
      if (info !== undefined && info.state === "failed") return localized(t, "terminal.status.failed", "终端不可用", "Terminal unavailable");
      if (state.phase === "failed") {
        return state.error !== undefined && state.error !== ""
          ? formatTemplate(localized(t, "terminal.failedDetail", "终端操作失败：{message}", "Terminal failed: {message}"), { message: state.error })
          : localized(t, "terminal.status.failed", "终端不可用", "Terminal unavailable");
      }
      if (state.phase === "connected" && info !== undefined && info.state === "running" && state.writable !== true) {
        return localized(t, "terminal.status.readonly", "只读（另一个视图持有输入）", "Read-only (another view holds input)");
      }
      return "";
    }

    /**
     * One terminal occurrence rendered in the fourth column.
     *
     * The host owns the process: mounting attaches a frame stream, unmounting
     * DETACHES but keeps the shell alive, and only the shell's confirmed close
     * (`webTerminals.close`) ends it. A snapshot frame is a complete screen, so
     * it resets the emulator; every frame is acknowledged after xterm parsed it.
     */
    function TerminalTabBody(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const row = props.row;
      const [hostState, setHostState] = useState(undefined);
      const [failure, setFailure] = useState(undefined);
      const [retrySeq, setRetrySeq] = useState(0);
      const screenRef = useRef(null);
      const termRef = useRef(null);
      const fitRef = useRef(null);
      const viewRef = useRef(null);
      const lastRevisionRef = useRef(0);
      const focusedRef = useRef(false);
      // A remount (HMR, tab switch back) can join a view whose snapshot was
      // already consumed by the previous emulator. The protocol only sends a
      // full screen at attach time, so a stream of `output` frames on a blank
      // emulator means we missed it: reconnect once to get a fresh snapshot.
      const wroteScreenRef = useRef(false);
      const resyncedRef = useRef(false);

      useEffect(() => {
        let alive = true;
        let detach = null;
        let unsubscribe = null;
        let observer = null;
        let fitRaf = 0;
        let term = null;
        setHostState(undefined);
        setFailure(undefined);
        focusedRef.current = false;
        wroteScreenRef.current = false;
        resyncedRef.current = false;
        const host = webTerminalsOf(props.ctx);
        if (host === undefined) {
          setFailure("unavailable");
          return undefined;
        }
        if (typeof row.sessionId !== "string" || row.sessionId === "") {
          setFailure("no-session");
          return undefined;
        }
        loadTerminalRuntime()
          .then((runtime) => {
            if (!alive) return;
            const screen = screenRef.current;
            if (runtime === undefined || screen === null || screen === undefined) {
              setFailure("runtime");
              return;
            }
            const model = host.view(row.sessionId, row.key, row.contentId, row.terminalId);
            viewRef.current = model;
            term = new runtime.Terminal({
              cursorBlink: true,
              fontFamily: terminalFontStack(screen),
              fontSize: 12,
              lineHeight: 1.2,
              scrollback: 1000,
              theme: terminalTheme(screen),
            });
            const fit = new runtime.FitAddon();
            term.loadAddon(fit);
            term.open(screen);
            termRef.current = term;
            fitRef.current = fit;
            lastRevisionRef.current = 0;
            // Publish a COPY of the model's current state. On a StrictMode/HMR effect
// re-run the state VALUE is unchanged, so a plain set would bail out and the
// frame effect would never write the retained snapshot into the new emulator.
            const initial = model.state.getSnapshot();
            setHostState(initial === undefined || initial === null ? initial : { ...initial });
            term.onData((data) => {
              try {
                model.write(data);
              } catch (error) {
                reportClientError("terminal-write", error);
              }
            });
            unsubscribe = model.state.subscribe(() => {
              if (!alive) return;
              const state = model.state.getSnapshot();
              setHostState(state);
              if (
                state !== undefined &&
                state !== null &&
                state.phase === "connected" &&
                state.render !== undefined &&
                state.render.frame.type === "output" &&
                wroteScreenRef.current !== true &&
                resyncedRef.current !== true
              ) {
                resyncedRef.current = true;
                model.connect();
              }
              if (
                state !== undefined &&
                state !== null &&
                state.phase === "connected" &&
                state.writable === true &&
                focusedRef.current !== true
              ) {
                focusedRef.current = true;
                try {
                  term.focus();
                } catch (_unavailable) {
                  /* focus is cosmetic */
                }
              }
            });
            if (typeof ResizeObserver === "function") {
              // During the column's width transition the pane box changes
              // EVERY frame; re-fitting the canvas per frame (xterm resize +
              // full re-render) was a large share of the toggle stutter. Fit
              // at most once per animation frame, and only when the box
              // really moved.
              let lastWidth = -1;
              let lastHeight = -1;
              observer = new ResizeObserver((entries) => {
                const rect = entries && entries[0] && entries[0].contentRect;
                const width = rect ? Math.round(rect.width) : -1;
                const height = rect ? Math.round(rect.height) : -1;
                if (width === lastWidth && height === lastHeight) return;
                lastWidth = width;
                lastHeight = height;
                if (fitRaf !== 0) return;
                fitRaf = requestAnimationFrame(() => {
                  fitRaf = 0;
                  terminalFit(term, fit, model);
                });
              });
              observer.observe(screen);
            }
            detach = model.mount();
            terminalFit(term, fit, model);
            // The view may already have been attached elsewhere (remount): an
            // output frame with no snapshot in this emulator means reconnect
            // once, now that mount() has made the view attachable.
            const mountedState = model.state.getSnapshot();
            if (
              mountedState !== undefined &&
              mountedState !== null &&
              mountedState.phase === "connected" &&
              mountedState.render !== undefined &&
              mountedState.render.frame.type === "output" &&
              wroteScreenRef.current !== true &&
              resyncedRef.current !== true
            ) {
              resyncedRef.current = true;
              model.connect();
            }
          })
          .catch((error) => {
            if (!alive) return;
            setFailure("runtime");
            reportClientError("terminal-runtime", error);
          });
        return () => {
          alive = false;
          if (unsubscribe !== null) {
            try {
              unsubscribe();
            } catch (_unavailable) {
              /* already detached */
            }
          }
          if (observer !== null) {
            try {
              observer.disconnect();
            } catch (_unavailable) {
              /* already disconnected */
            }
          }
          if (fitRaf !== 0 && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(fitRaf);
            fitRaf = 0;
          }
          if (detach !== null) {
            try {
              detach();
            } catch (_unavailable) {
              /* the host stream already ended */
            }
          }
          if (term !== null) {
            try {
              term.dispose();
            } catch (_unavailable) {
              /* already disposed */
            }
          }
          termRef.current = null;
          fitRef.current = null;
          viewRef.current = null;
        };
      }, [props.ctx, row.key, row.contentId, row.sessionId, row.terminalId, retrySeq]);

      // Apply one screen frame. Only the newest revision is written; the host
      // withholds the next frame until `acknowledge` releases this one.
      useEffect(() => {
        const term = termRef.current;
        const model = viewRef.current;
        const render = hostState !== undefined && hostState !== null ? hostState.render : undefined;
        if (term === null || model === null || render === undefined) return;
        if (render.revision <= lastRevisionRef.current) return;
        lastRevisionRef.current = render.revision;
        const frame = render.frame;
        try {
          if (frame.type === "snapshot") {
            wroteScreenRef.current = true;
            term.reset();
            term.resize(frame.info.cols, frame.info.rows);
          }
          term.write(frame.type === "snapshot" ? frame.screen : frame.data, () => {
            try {
              model.acknowledge(render.revision);
            } catch (error) {
              reportClientError("terminal-ack", error);
            }
          });
        } catch (error) {
          reportClientError("terminal-frame", error);
        }
      }, [hostState]);

      const writable = hostState !== undefined && hostState !== null && hostState.writable === true;
      const phase = hostState !== undefined && hostState !== null ? hostState.phase : undefined;
      const infoCols = hostState !== undefined && hostState !== null && hostState.info !== undefined ? hostState.info.cols : undefined;
      const infoRows = hostState !== undefined && hostState !== null && hostState.info !== undefined ? hostState.info.rows : undefined;

      useEffect(() => {
        const term = termRef.current;
        if (term !== null) term.options.disableStdin = writable !== true;
      }, [writable]);

      useEffect(() => {
        if (writable !== true || termRef.current === null || fitRef.current === null || viewRef.current === null) return;
        terminalFit(termRef.current, fitRef.current, viewRef.current);
      }, [writable, phase, infoCols, infoRows]);

      const statusText = terminalStatusText(t, hostState);
      const info = hostState !== undefined && hostState !== null ? hostState.info : undefined;
      const ended = info !== undefined && info.state === "exited";
      const missing = hostState !== undefined && hostState !== null && hostState.issue === "missingTerminal";
      const retry =
        hostState !== undefined && hostState !== null && (hostState.phase === "failed" || hostState.phase === "disconnected");
      const rowLabel = row.name || localized(t, "terminal.new", "终端", "Terminal");
      const reconnect = () => {
        const model = viewRef.current;
        if (model === null) {
          setRetrySeq((value) => value + 1);
          return;
        }
        if (hostState !== undefined && hostState !== null && hostState.phase === "disconnected") model.connect();
        else void model.refresh();
      };
      const notice =
        failure === "unavailable"
          ? localized(t, "terminal.unavailable", "宿主未提供终端服务，无法创建终端。", "The host does not provide a terminal service, so no terminal can be created.")
          : failure === "no-session"
            ? localized(t, "terminal.noSession", "当前工作区没有可用会话，无法创建终端。", "This workspace has no session available to host a terminal.")
            : failure !== undefined
              ? localized(t, "terminal.loadFailed", "终端运行库加载失败。", "Could not load the terminal runtime.")
              : undefined;
      return h(
        "div",
        { className: "wsr-term", "data-status": phase },
        h(
          "div",
          { className: "wsr-termBar" },
          h("span", { className: "wsr-termTitle", title: rowLabel }, rowLabel),
          statusText !== "" ? h("span", { className: "wsr-termStatus", title: statusText }, statusText) : null,
          (missing || ended) && typeof props.onNewTerminal === "function"
            ? h(
                "button",
                { type: "button", className: "wsr-inlineBtnGhost", onClick: props.onNewTerminal },
                localized(t, "terminal.new", "新建终端", "New terminal"),
              )
            : null,
          retry
            ? h(
                "button",
                { type: "button", className: "wsr-inlineBtnGhost", onClick: reconnect },
                hostState.phase === "disconnected"
                  ? localized(t, "terminal.reconnect", "重新连接", "Reconnect")
                  : localized(t, "terminal.retry", "重试", "Retry"),
              )
            : null,
          hostState !== undefined &&
          hostState !== null &&
          hostState.phase === "connected" &&
          info !== undefined &&
          info.state === "running" &&
          !writable
            ? h(
                "button",
                { type: "button", className: "wsr-inlineBtnGhost", onClick: () => viewRef.current !== null && viewRef.current.connect() },
                localized(t, "terminal.control", "接管输入", "Take control"),
              )
            : null,
        ),
        h("div", { className: "wsr-termScreen", ref: screenRef }),
        notice !== undefined ? h("div", { className: "wsr-termNotice", role: "alert" }, notice) : null,
      );
    }

    /**
     * The terminal page with no instance open: mint one, or adopt a terminal the
     * host still retains (a page reload detaches views but never kills them).
     */
    function TerminalLanding(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const [existing, setExisting] = useState(null);
      const [error, setError] = useState(undefined);
      const host = webTerminalsOf(props.ctx);
      const hasSession = typeof props.sessionId === "string" && props.sessionId !== "";
      const available = host !== undefined && hasSession;
      useEffect(() => {
        let alive = true;
        setExisting(null);
        setError(undefined);
        if (!available || typeof host.recover !== "function") {
          setExisting([]);
          return undefined;
        }
        host
          .recover(props.sessionId)
          .then((rows) => {
            if (alive) setExisting(Array.isArray(rows) ? rows : []);
          })
          .catch((reason) => {
            if (!alive) return;
            setExisting([]);
            setError(errorMessage(reason));
          });
        return () => {
          alive = false;
        };
      }, [props.ctx, props.sessionId, available]);
      const stateLabel = (state) =>
        state === "running"
          ? localized(t, "terminal.state.running", "运行中", "Running")
          : state === "exited"
            ? localized(t, "terminal.state.exited", "已退出", "Exited")
            : localized(t, "terminal.state.failed", "不可用", "Unavailable");
      return h(
        "div",
        { className: "wsr-termEmpty" },
        h("div", { className: "wsr-termEmptyTitle" }, localized(t, "tab.terminal", "终端", "Terminal")),
        h(
          "div",
          { className: "wsr-termEmptyText" },
          localized(
            t,
            "terminal.landing",
            "在第四栏内运行工作区终端；关闭页签会终止进程，切走页签时进程保留。",
            "Run workspace terminals inside the fourth column; closing a tab ends the process, switching away keeps it.",
          ),
        ),
        h(
          "div",
          { className: "wsr-termActions" },
          h(
            "button",
            {
              type: "button",
              className: "wsr-inlineBtn",
              disabled: !available,
              onClick: () => props.addTerminal(),
            },
            localized(t, "terminal.new", "新建终端", "New terminal"),
          ),
        ),
        host === undefined
          ? h(
              "div",
              { className: "wsr-termNotice", role: "alert" },
              localized(t, "terminal.unavailable", "宿主未提供终端服务，无法创建终端。", "The host does not provide a terminal service, so no terminal can be created."),
            )
          : hasSession
            ? null
            : h(
                "div",
                { className: "wsr-termNotice", role: "alert" },
                localized(t, "terminal.noSession", "当前工作区没有可用会话，无法创建终端。", "This workspace has no session available to host a terminal."),
              ),
        available && existing === null
          ? h("div", { className: "wsr-termEmptyText" }, localized(t, "terminal.loadingList", "正在读取终端…", "Reading terminals…"))
          : null,
        available && existing !== null && existing.length > 0
          ? h(
              "div",
              { className: "wsr-termList" },
              h("div", { className: "wsr-termListTitle" }, localized(t, "terminal.existing", "可接入的终端", "Unattached terminals")),
              existing.map((info) =>
                h(
                  "div",
                  { key: info.id, className: "wsr-termRow" },
                  h(
                    "div",
                    { className: "wsr-termRowMain" },
                    h(
                      "span",
                      { className: "wsr-termRowTitle", title: info.title || info.id },
                      info.title || info.id,
                    ),
                    h(
                      "span",
                      { className: "wsr-termRowMeta" },
                      [stateLabel(info.state), info.cwd].filter((part) => typeof part === "string" && part !== "").join(" · "),
                    ),
                  ),
                  h(
                    "button",
                    { type: "button", className: "wsr-inlineBtnGhost", onClick: () => props.attachTerminal(info) },
                    localized(t, "terminal.attach", "接入", "Attach"),
                  ),
                ),
              ),
            )
          : null,
        error !== undefined
          ? h(
              "div",
              { className: "wsr-termNotice", role: "alert" },
              formatTemplate(
                localized(t, "terminal.failedDetail", "终端操作失败：{message}", "Terminal failed: {message}"),
                { message: error },
              ),
            )
          : null,
      );
    }

    /**
     * The terminal close confirmation. A terminal tab IS a process, so every
     * close path must ask first (ROADMAP B5); the shared ConfirmDialog draws
     * it centered, with Cancel focused by default.
     */
    function TerminalCloseDialog(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const count = typeof props.count === "number" && props.count > 1 ? props.count : 1;
      const message =
        count > 1
          ? formatTemplate(
              localized(t, "terminal.close.confirmCount", "将终止 {count} 个终端进程。", "{count} terminal process(es) will be ended."),
              count,
            )
          : localized(t, "terminal.close.confirm", "关闭终端将终止其进程。", "Closing the terminal ends its process.");
      return h(ConfirmDialog, {
        t: t,
        tone: "danger",
        title: localized(t, "terminal.close.title", "关闭终端？", "Close terminal?"),
        message: message,
        busy: props.busy === true,
        onCancel: props.onCancel,
        actions: [
          {
            tone: "danger",
            label: localized(t, "terminal.close.terminate", "终止并关闭", "End and close"),
            onClick: props.onConfirm,
          },
        ],
      });
    }

    /* ------------------------------------------------------------------ *
     * Components: placeholder bodies for later batches                     *
     * ------------------------------------------------------------------ */

    function PlaceholderBody(props) {
      const tabs = useSource(null, tabsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const type = tabs.activeType;
      const key = `tab.empty.${type}`;
      const fallback = {
        changes: "changes.empty",
        git: "git.empty",
        tasks: "tasks.empty",
        terminal: "terminal.empty",
      }[type];
      const text = localized(t, key, "", "") || localized(t, fallback, "", "");
      const rows = tabs.instances.filter((row) => row.type === type);
      if (rows.length === 0) {
        return h("div", { className: "wsr-placeholder" }, text);
      }
      return h(
        "div",
        { className: "wsr-placeholder" },
        text || localized(t, "tab.empty.hint", "从文件树打开一个文件，或等待后续批次接入本类型的实例。", "Open a file from the tree, or wait for a later batch to fill this type."),
      );
    }

    /* ------------------------------------------------------------------ *
     * Components: the column occupant                                      *
     * ------------------------------------------------------------------ */

    /**
     * The `workspacebar` seat occupant: header + level-one type bar +
     * level-two instance bar + the active type's body.
     */
    /* ------------------------------------------------------------------ *
     * Diagnostics + failure surface                                         *
     * ------------------------------------------------------------------ */

    /**
     * Bounded diagnostics channel. The fourth column has failed as a SILENT
     * black rectangle more than once (render error, self-check false positive,
     * a closed gate). Nothing is written unless the state actually changes, so
     * this costs one comparison per render and gives a post-mortem trail that
     * survives a reload: `localStorage["dsh.workspace-region.diag.v1"]`.
     */
    const DIAG_KEY = "dsh.workspace-region.diag.v1";
    const DIAG_REV = "0.9.0";
    let diagLast = "";

    function diagWrite(patch) {
      try {
        if (typeof localStorage === "undefined" || localStorage === null) return;
        let current = {};
        const raw = localStorage.getItem(DIAG_KEY);
        if (typeof raw === "string" && raw !== "") {
          try {
            current = JSON.parse(raw) || {};
          } catch (_bad) {
            current = {};
          }
        }
        const errors = Array.isArray(current.errors) ? current.errors : [];
        if (patch !== null && typeof patch === "object" && typeof patch.error === "string") {
          errors.push({
            at: Date.now(),
            message: patch.error,
            stack: typeof patch.stack === "string" ? patch.stack.slice(0, 900) : undefined,
            componentStack:
              typeof patch.componentStack === "string" ? patch.componentStack.slice(0, 900) : undefined,
          });
        }
        // `rev` and `at` describe THIS build/write, so they go last: the previous
  // snapshot's values used to override them, which made "rev old = cached
  // bundle" diagnostics lie forever after the first boot.
  const next = { ...current, ...patch, rev: DIAG_REV, at: Date.now() };
        if (errors.length > 0) next.errors = errors.slice(-8);
        const serialized = JSON.stringify(next);
        if (serialized === diagLast) return;
        diagLast = serialized;
        localStorage.setItem(DIAG_KEY, serialized);
      } catch (_unavailable) {
        /* storage can be unavailable; diagnostics must never throw */
      }
    }

    let clientErrorCount = 0;
    /**
     * Record one client-side failure in BOTH places a post-mortem can reach:
     * localStorage (survives a reload, visible in the column) and the host's
     * persistent plugin log (survives a restart, readable without DevTools).
     * Bounded, because a render loop can throw thousands of times.
     */
    function reportClientError(scope, error, extra) {
      const message =
        error !== null && error !== undefined && typeof error.message === "string" && error.message !== ""
          ? error.message
          : error !== null && error !== undefined && typeof error === "object"
            ? String(error)
            : String(error ?? "unknown error");
      const stack =
        error !== null && error !== undefined && typeof error.stack === "string"
          ? String(error.stack).slice(0, 4000)
          : undefined;
      diagWrite({ error: `[${scope}] ${message}`, stack: stack, componentStack: extra });
      try {
        console.error(`dsh-workspace-extsidebar: ${scope}`, error !== null && error !== undefined ? error : message);
      } catch (_noConsole) {
        /* console may be unavailable */
      }
      if (clientErrorCount >= 30) return;
      clientErrorCount += 1;
      try {
        if (typeof fetch !== "function") return;
        const request = fetch("/workspace-region/clientlog", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          keepalive: true,
          body: JSON.stringify({ scope: scope, message: message, stack: stack }),
        });
        if (request !== null && request !== undefined && typeof request.catch === "function") {
          request.catch(() => {});
        }
      } catch (_unavailable) {
        /* logging must never cascade */
      }
    }

    /** The reason the column has no body, in the user's language. */
    function regionStatusReason(t, region) {
      if (region.broken === true) {
        return localized(
          t,
          "region.status.broken",
          "自检失败：本插件未占用第四栏座位，整栏已停用（详见控制台）。",
          "Self-check failed: this plugin does not hold the fourth-region seat, so the column is disabled.",
        );
      }
      if (region.forkPresent !== true) {
        return localized(
          t,
          "region.status.noFork",
          "四栏布局 fork 未加载（dsh-client-ui-layout-4col），第四栏没有座位。",
          "The four-column fork (dsh-client-ui-layout-4col) is not loaded, so there is no seat.",
        );
      }
      return localized(t, "region.status.unknown", "第四栏暂时没有可绘制的内容。", "The column has nothing to draw right now.");
    }

    /**
     * Rendered instead of `null` whenever a gate closes: a black rectangle with
     * no explanation is the worst failure mode this column has produced.
     */
    /**
     * The combo script URL is megabytes of package list; only its trailing
     * `:line:column` locates code. Collapse every frame to `(:line:column)`
     * so a post-mortem can be rendered inside the column (900-char slices in
     * localStorage truncate the long URL before the numbers).
     */
    function compactStack(stack) {
      return String(stack || "")
        .replace(/\(dsh-app:\/\/[^()]*?:(\d+):(\d+)\)/g, "(:$1:$2)")
        .replace(/\(https?:\/\/[^()]*?:(\d+):(\d+)\)/g, "(:$1:$2)");
    }

    /** One readable line with the gate's real state, not a guessed one. */
    function regionSummary(region, canShow) {
      const value = region !== null && typeof region === "object" ? region : {};
      return [
        "forkPresent=" + (value.forkPresent === true),
        "broken=" + (value.broken === true),
        "shown=" + (value.shown === true),
        "canShow=" + (canShow === true),
        "phase=" + (typeof value.phase === "string" ? value.phase : "null"),
        "workspaceId=" + (typeof value.workspaceId === "string" ? "set" : "null"),
        "rev=" + DIAG_REV,
      ].join(" ");
    }

    function RegionStatus(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const region = props.region !== null && typeof props.region === "object" ? props.region : {};
      const error = props.error;
      const reason =
        error !== undefined && error !== null
          ? localized(
              t,
              "region.status.renderError",
              "第四栏渲染失败，已停用本次绘制（React 错误）。",
              "The fourth region failed to render and is disabled for this draw (React error).",
            )
          : regionStatusReason(t, region);
      const stack =
        props.stack !== undefined && props.stack !== null
          ? compactStack(props.stack)
          : error !== undefined && error !== null
            ? compactStack(error && error.stack)
            : "";
      return h(
        "div",
        { className: "wsr-panel", "data-wsr-status": "true" },
        h("style", null, regionStyle()),
        h(
          "div",
          { className: "wsr-header" },
          h("span", { className: "wsr-title" }, localized(t, "region.defaultName", "默认工作区", "Default workspace")),
        ),
        h(
          "div",
          { className: "wsr-placeholder", style: { flexDirection: "column", gap: "8px" } },
          h("span", null, reason),
          h(
            "code",
            { style: { fontSize: "11px", opacity: 0.8, wordBreak: "break-all" } },
            regionSummary(region, props.canShow),
          ),
          error !== undefined && error !== null
            ? h(
                "code",
                { style: { fontSize: "11px", opacity: 0.8, wordBreak: "break-all" } },
                String(error && error.message ? error.message : error),
              )
            : null,
          stack !== ""
            ? h(
                "pre",
                {
                  style: {
                    fontSize: "10px",
                    opacity: 0.75,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                    margin: 0,
                    maxHeight: "60%",
                    overflow: "auto",
                  },
                },
                stack.slice(0, 2400),
              )
            : null,
        ),
      );
    }

    /**
     * Error boundary: a throw anywhere below this point used to unmount the
     * whole column (React drops the subtree), which is exactly the silent black
     * rectangle. Now the error is shown and recorded.
     */
    class RegionBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null, attempt: 0 };
        this.retryTimer = null;
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      componentDidCatch(error, info) {
        reportClientError("render", error, info && info.componentStack);
        // A failure during the boot-time first pass used to leave the column
        // dead until the module happened to remount (a hot update). Re-mount
        // the occupant twice with a short backoff: a fresh fiber starts with a
        // clean hook chain — the same recovery a module remount provides.
        if (this.state.attempt < 2) {
          const attempt = this.state.attempt + 1;
          if (this.retryTimer !== null) clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            try {
              this.setState({ error: null, attempt });
            } catch (_unmounted) {
              /* the seat was disposed while waiting */
            }
          }, 350 * attempt);
        }
      }

      /**
       * The retry budget stops after two attempts, so an error captured while
       * the column was conceded (zero-width track) would stay latched after
       * the width returned — the column kept showing the old failure even
       * though its gate was healthy again. `canShow` is the seat's own gate,
       * so a flip means the layout gave/took the column back: start over.
       */
      componentDidUpdate(prevProps) {
        if (this.state === null || this.state === undefined) return;
        if (!this.state.error) {
          // A draw that got through proves the hook chain is sane again, so
          // give the NEXT error a fresh retry budget. Without this the two
          // attempts were spent once per column lifetime, not per episode.
          if (this.state.attempt !== 0) this.setState({ attempt: 0 });
          return;
        }
        if (prevProps === null || prevProps === undefined || prevProps.canShow === this.props.canShow) return;
        if (this.retryTimer !== null) {
          clearTimeout(this.retryTimer);
          this.retryTimer = null;
        }
        this.setState({ error: null, attempt: 0 });
      }

      componentWillUnmount() {
        if (this.retryTimer !== null) {
          clearTimeout(this.retryTimer);
          this.retryTimer = null;
        }
      }

      render() {
        if (this.state !== null && this.state !== undefined && this.state.error) {
          return h(RegionStatus, {
            ...this.props,
            // The boundary sits above the component that subscribes, so the
            // region reachable here is the module source's live snapshot —
            // never guess the gate from absent props.
            region: regionSource.getSnapshot(),
            stack: compactStack(this.state.error && this.state.error.stack),
            error: this.state.error,
          });
        }
        return this.props.children;
      }
    }

    /** The registered occupant: boundary + column. */
    /**
     * Duration of the host's slow transition token (the one the fork uses for
     * its track easing) in milliseconds, clamped for timer use. Falls back to
     * 280 when the frame or the computed style is unavailable (headless runs).
     */
    function animatedDurationMs() {
      let raw = null;
      try {
        if (
          typeof document !== "undefined" &&
          typeof document.querySelector === "function" &&
          typeof window !== "undefined" &&
          typeof window.getComputedStyle === "function"
        ) {
          const frame = document.querySelector(".dsh4col-frame");
          if (frame !== null) raw = window.getComputedStyle(frame).getPropertyValue("--ds-transition-duration-slow");
        }
      } catch (_unavailable) {
        raw = null;
      }
      let ms = 280;
      if (typeof raw === "string") {
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed) && parsed > 0) ms = raw.trim().endsWith("ms") ? parsed : parsed * 1000;
      }
      return Math.min(Math.max(ms, 120), 700);
    }

    function WorkspaceBarShell(props) {
      return h(RegionBoundary, props, h(WorkspaceBarRoot, props));
    }

    function WorkspaceBarRoot(props) {
      const region = useSource(null, regionSource, (value) => value);
      const tabs = useSource(null, tabsSource, (value) => value);
      const t = typeof props.t === "function" ? props.t : (key) => key;
      // Concession state: the column is logically open (shown) but the solve
      // granted it a zero-width track. Surfaced on the footer row and the
      // settings status so "both columns are open but cannot sit side by
      // side" is visible instead of a silently missing column.
      const conceded = region.shown === true && props.canShow !== true;
      useEffect(() => {
        if (conceded !== (regionSource.getSnapshot().conceded === true)) {
          regionSource.set({ ...regionSource.getSnapshot(), conceded });
        }
      }, [conceded]);
      // Width persistence: the raw stored bid (the user's drag) flows through
      // `preference`; the solved `width` must NOT be persisted, because it
      // shrinks transiently whenever the right column competes for the same
      // frame, and replaying that snapshot pins the column at its minimum.
      const preference = typeof props.preference === "number" ? props.preference : undefined;
      useEffect(
        () => {
          if (region.shown !== true) return;
          if (typeof preference === "number" && typeof region.workspaceId === "string") {
            writePersisted(region.workspaceId, { width: preference });
          }
        },
        [preference, region.shown, region.workspaceId],
      );
      const [closeConfirmKey, setCloseConfirmKey] = useState(null);
      const [closeBusy, setCloseBusy] = useState(false);
      const [closeTypeConfirm, setCloseTypeConfirm] = useState(null);
      // Tab context menu state: hooks must be unconditional, so these live
      // above the early returns (the closed/conceded render calls them too).
      const [closeKeysConfirm, setCloseKeysConfirm] = useState(null);
      // A terminal tab IS a process: every close path confirms first, then the
      // host's own close releases the shell (ROADMAP §3.3e).
      const [terminalClose, setTerminalClose] = useState(null); // { keys: string[] }
      const [tabNotice, setTabNotice] = useState(null);
      // The settings sheet is a column-level surface: it replaces the body
      // while open and never becomes a tab of its own.
      const [settingsOpen, setSettingsOpen] = useState(false);
      const dirtyMap = useSource(null, editorDirtySource, (value) => value);
      // Shortcut prefs are read by the keydown handler below; subscribe here,
      // above the closed/conceded early returns, so opening the column cannot
      // change the hook count (React #310).
      const prefs = useSource(null, prefsSource, (value) => value);
      const carrier = carrierSessionId(region);
      // A global shortcut can be delivered with <body> as its target even
      // while the editor still owns focus. Keep the live handler in a ref so a
      // window-capture listener can see the keystroke before any host handler,
      // and remember the last selection made inside a file pane as a fallback.
      const shortcutHandledRef = useRef(false);
      const keyHandlerRef = useRef(null);
      const lastPaneSelectionRef = useRef({ pane: null, text: "", at: 0 });
      useEffect(() => {
        const onWindowKeyDown = (event) => {
          shortcutHandledRef.current = false;
          const handler = keyHandlerRef.current;
          if (typeof handler === "function") handler(event, true);
        };
        window.addEventListener("keydown", onWindowKeyDown, true);
        return () => window.removeEventListener("keydown", onWindowKeyDown, true);
      }, []);
      // One boot probe per workspace/carrier: the test harness runs effects on
      // every render, and a real focus handler owns retries after failures.
      const vcsBootKeyRef = useRef(undefined);
      // Load the Git status and Tortoise availability when the workspace (or
      // carrier) changes while shown. Returning focus re-reads both: a Tortoise
      // commit/revert happened outside DSH and its badges are now stale.
      // The first boot is deferred one tick (feedback #6): the column has just
      // remounted into a width animation, and the git/vcs child processes must
      // not compete with those frames.
      useEffect(() => {
        if (region.shown !== true) return undefined;
        let timer = null;
        const boot = () => {
          const bootKey = `${region.workspaceId}|${carrier}`;
          if (vcsBootKeyRef.current !== bootKey) {
            vcsBootKeyRef.current = bootKey;
            vcsRepoCache.clear();
            loadVcsTools();
          }
          reloadGit(props.ctx, carrier);
        };
        if (presenceRef.current.animatedOpen === true) {
          // Animated open (including the re-open case): the git/vcs child
          // processes and their subscriber re-renders must not compete with
          // the slide-in frames. Non-animated opens keep the legacy timing.
          timer = window.setTimeout(boot, animatedDurationMs() + 50);
        } else if (vcsBootKeyRef.current === undefined) {
          timer = window.setTimeout(boot, 0);
        } else {
          boot();
        }
        const onFocus = () => {
          vcsRepoCache.clear();
          reloadGit(props.ctx, carrier);
          // Coming back from outside means files may have changed too: drop
          // the whole-text cache so previews re-read on their next mount.
          clearWholeTextCache();
          if (vcsToolsSource.getSnapshot().loaded !== true) loadVcsTools();
        };
        window.addEventListener("focus", onFocus);
        return () => {
          window.removeEventListener("focus", onFocus);
          if (timer !== null) window.clearTimeout(timer);
        };
      }, [region.workspaceId, region.shown, carrier]);

      // One snapshot per state change: the single artifact to read when the
      // column is blank and the console is not at hand.
      useEffect(() => {
        diagWrite({
          gate: {
            broken: region.broken === true,
            forkPresent: region.forkPresent === true,
            forkLayout: forkLayoutPresent(props.ctx),
            shown: region.shown === true,
            canShow: props.canShow === true,
            conceded: region.conceded === true,
            phase: typeof region.phase === "string" ? region.phase : null,
            workspaceId: typeof region.workspaceId === "string" ? region.workspaceId : null,
            columnWidth: typeof props.columnWidth === "number" ? props.columnWidth : null,
            preference: typeof props.preference === "number" ? props.preference : null,
            carrier: carrier === null || carrier === undefined ? null : String(carrier),
          },
        });
      }, [
        region.broken,
        region.forkPresent,
        region.shown,
        region.conceded,
        region.phase,
        region.workspaceId,
        props.canShow,
        props.columnWidth,
        props.preference,
        carrier,
      ]);

      /* ---------------------------------------------------------------- *
       * Open/close presentation                                            *
       *                                                                    *
       * The occupant mounts fresh on every gate flip, so the fork's width  *
       * transition (fork CSS needs a previously computed value) cannot     *
       * play: the panel pops in at full width while only the grid track    *
       * eases, and on close the content vanishes instantly. When a gate    *
       * flip mirrors an ANIMATED track toggle — viewport unchanged and a   *
       * real fork frame present, mirroring the fork's data-animating rule  *
       * — the panel rides the track instead: `wsr-panelEnter` slides it    *
       * in on open (with the heavy body staged a couple of frames later), *
       * and on close a short-lived ghost keeps the panel mounted for the   *
       * slide-out before the steady null. Everything is props-derived and  *
       * guarded by a real-DOM probe, so headless harnesses (stubbed        *
       * document without querySelector) keep the exact legacy behavior.    *
       * ---------------------------------------------------------------- */
      const [bodyReady, setBodyReady] = useState(true);
      const [enterAnim, setEnterAnim] = useState(false);
      const [closeGhost, setCloseGhost] = useState(null); // { width } while sliding out
      const frameElRef = useRef(null);
      const presenceRef = useRef({
        gate: null,
        viewport: undefined,
        workspaceId: undefined,
        width: 0,
        animatedOpen: false,
      });
      const gateOpen = region.shown === true && props.canShow === true;
      const viewportWidth = typeof props.viewportWidth === "number" ? props.viewportWidth : undefined;
      // One guarded DOM probe per render; the ref caches the frame for effects.
      let presenceFrame = null;
      try {
        if (typeof document !== "undefined" && typeof document.querySelector === "function") {
          presenceFrame = document.querySelector(".dsh4col-frame");
        }
      } catch (_noDom) {
        presenceFrame = null;
      }
      if (presenceFrame !== null) frameElRef.current = presenceFrame;
      // Track the last non-zero solved width for the ghost (on a conceded or
      // closing render the solve already reports 0).
      if (gateOpen === true && typeof props.width === "number" && props.width > 0) {
        presenceRef.current.width = props.width;
      }
      // Render-phase transition detection (the official "adjust state when
      // props change" pattern): setting state here re-renders in the SAME
      // commit, so a closing panel reconciles into the ghost instead of
      // unmounting, and an opening panel is committed with its enter class
      // already applied (no first-paint flash).
      const presence = presenceRef.current;
      if (
        presence.gate !== gateOpen ||
        presence.viewport !== viewportWidth ||
        presence.workspaceId !== region.workspaceId
      ) {
        const viewportStable = presence.viewport === viewportWidth;
        const framePresent = frameElRef.current !== null;
        // The fork's media query neutralizes its own transitions under
        // reduced motion; skip the presentation here too, so a close stays an
        // instant null instead of a ghost that animates nothing but still
        // lingers for one timer tick.
        let motionOk = true;
        try {
          if (typeof window.matchMedia === "function") {
            motionOk = window.matchMedia("(prefers-reduced-motion: reduce)").matches !== true;
          }
        } catch (_unavailable) {
          motionOk = true;
        }
        const animatedFlip = viewportStable && framePresent && motionOk;
        if (presence.gate === true && gateOpen === false) {
          // Closing. A resize-driven concession (viewport moved) stays an
          // instant null — the fork skips its animation in that case too.
          if (animatedFlip && presence.width > 0 && region.broken !== true) {
            setCloseGhost({ width: presence.width });
          } else {
            setCloseGhost(null);
          }
          setEnterAnim(false);
          presence.animatedOpen = false;
        } else if (presence.gate === false && gateOpen === true) {
          if (closeGhost !== null) {
            // Reopened while the ghost still slides out: cancel the exit and
            // keep the already-mounted body (no restage, no re-entry).
            setCloseGhost(null);
            presence.animatedOpen = false;
          } else if (animatedFlip) {
            setEnterAnim(true);
            setBodyReady(false);
            presence.animatedOpen = true;
          } else {
            setEnterAnim(false);
            setBodyReady(true);
            presence.animatedOpen = false;
          }
        } else {
          // First render of this component instance: no transition to play
          // (a freshly loaded page never animates, same as the fork).
          presence.animatedOpen = false;
        }
        // A workspace switch mid-ghost must not perform: drop the exit.
        if (closeGhost !== null && presence.workspaceId !== region.workspaceId) {
          setCloseGhost(null);
        }
        presence.gate = gateOpen;
        presence.viewport = viewportWidth;
        presence.workspaceId = region.workspaceId;
      }
      // Stage the body until the shell has painted once (double rAF, with a
      // timeout fallback for hidden or throttled windows).
      useEffect(() => {
        if (enterAnim !== true) return undefined;
        let raf1 = null;
        let raf2 = null;
        let fallback = null;
        let cancelled = false;
        const finish = () => {
          if (cancelled) return;
          cancelled = true;
          if (raf1 !== null) window.cancelAnimationFrame(raf1);
          if (raf2 !== null) window.cancelAnimationFrame(raf2);
          if (fallback !== null) window.clearTimeout(fallback);
          setBodyReady(true);
        };
        if (typeof window.requestAnimationFrame === "function") {
          raf1 = window.requestAnimationFrame(() => {
            raf2 = window.requestAnimationFrame(finish);
          });
        }
        fallback = window.setTimeout(finish, 150);
        return () => {
          cancelled = true;
          if (raf1 !== null) window.cancelAnimationFrame(raf1);
          if (raf2 !== null) window.cancelAnimationFrame(raf2);
          if (fallback !== null) window.clearTimeout(fallback);
        };
      }, [enterAnim]);
      // The animation classes must not outlive their animation: fill-mode both
      // would keep an (identity) transform forever, and a transform makes the
      // panel a containing block for fixed-position descendants (confirm
      // overlays). animationend clears them (see the panel below); these
      // timers are the fallback for missed events.
      useEffect(() => {
        if (enterAnim !== true && closeGhost === null) return undefined;
        const timer = window.setTimeout(
          () => {
            if (closeGhost !== null) setCloseGhost(null);
            setEnterAnim(false);
          },
          animatedDurationMs() + 150,
        );
        return () => window.clearTimeout(timer);
      }, [enterAnim, closeGhost]);

      // A closed gate renders the REASON, never a silent null — with two
      // legitimate nulls:
      //   - collapsed: the fork gives the column no track, nothing to draw;
      //   - conceded (open, but the solve granted a zero-width track): the
      //     track has no visible surface, and the reason is already carried by
      //     the footer toggle (amber glyph + tooltip) and the settings row, so
      //     an in-column status panel would only flash during the
      //     concede/restore width animation (2026-12-15 product decision).
      // `broken` keeps the in-column status: the footer glyph cannot describe
      // a self-check failure.
      // `forkPresent` is deliberately NOT part of this gate: this component
      // can only render because the seat exists — the registration that mounts
      // it runs in the same callback that sets forkPresent, so a stale `false`
      // would blank a perfectly healthy column (the reported defect).
      if (region.broken === true) {
        if (region.shown !== true) return null;
        return h(RegionStatus, { t: t, region: region, canShow: props.canShow });
      }
      // Steady closed/conceded renders nothing into the track (product
      // decision). With a slide-out ghost pending, fall through to the panel
      // below: the identical structure reconciles into the exit class without
      // unmounting, and the ghost timer / animationend clears it to null.
      if ((region.shown !== true || props.canShow !== true) && closeGhost === null) return null;

      const commit = (next) => props.commitTabs(next);

      /** Close one instance, confirming first when its editor is dirty. */
      const requestClose = (key) => {
        const row = tabs.instances.find((item) => item.key === key);
        if (row !== undefined && row.type === "terminal") {
          setTerminalClose({ keys: [key] });
          return;
        }
        if (dirtyMap[key] === true) {
          setCloseConfirmKey(key);
          return;
        }
        commit(closeInstance(tabs, key));
      };
      const discardAndClose = () => {
        const key = closeConfirmKey;
        setEditorDirty(key, false);
        setCloseConfirmKey(null);
        commit(closeInstance(tabs, key));
      };
      /** Three-option close: ask the mounted editor to save, then close. A
       *  refused/failed save keeps the tab so the user can resolve it. */
      const saveAndClose = async () => {
        if (closeBusy || closeConfirmKey === null) return;
        setCloseBusy(true);
        const ok = await requestEditorSave(closeConfirmKey);
        const key = closeConfirmKey;
        setCloseBusy(false);
        setCloseConfirmKey(null);
        if (ok === false) return;
        commit(closeInstance(tabs, key));
      };

      /**
       * Close every instance of one type, confirming first when any of them is
       * dirty (DESIGN-files-interaction §4.3: "关闭全部" must never discard a
       * live draft silently).
       */
      const requestCloseType = (type) => {
        if (type === "terminal") {
          const rows = tabs.instances.filter((row) => row.type === "terminal");
          if (rows.length > 0) {
            setTerminalClose({ keys: rows.map((row) => row.key) });
            return;
          }
        }
        const dirtyCount = tabs.instances.filter(
          (row) => row.type === type && dirtyMap[row.key] === true,
        ).length;
        if (dirtyCount > 0) {
          setCloseTypeConfirm({ type, count: dirtyCount });
          return;
        }
        commit(closeType(tabs, type));
      };
      const discardAndCloseType = () => {
        const pending = closeTypeConfirm;
        if (pending === null) return;
        for (const row of tabs.instances) {
          if (row.type === pending.type) setEditorDirty(row.key, false);
        }
        setCloseTypeConfirm(null);
        commit(closeType(tabs, pending.type));
      };

      // Tab context menu: close others / close to the right (dirty-aware), plus
      // a small notice line for copy/reveal outcomes (feedback #1).
      const notify = (kind, text) => {
        setTabNotice({ kind, text });
        if (kind !== "error") {
          window.setTimeout(() => setTabNotice(null), 3000);
        }
      };
      /**
       * A terminal belongs to a Host Session, so a new fourth-column terminal is
       * minted on the workspace's carrier Session (the same one file reads use).
       */
      const addTerminal = () => {
        if (carrier === null || carrier === undefined) {
          notify("error", localized(t, "terminal.noSession", "当前工作区没有可用会话，无法创建终端。", "This workspace has no session available to host a terminal."));
          return;
        }
        commit(
          openTerminalInstance(tabs, {
            sessionId: carrier,
            name: localized(t, "tab.terminal", "终端", "Terminal"),
          }),
        );
      };
      /** Confirmed terminal close: release the host process, then drop the rows. */
      const terminateTerminals = (keys) => {
        const host = webTerminalsOf(props.ctx);
        for (const key of keys) {
          const row = tabs.instances.find((item) => item.key === key);
          if (row === undefined || row.type !== "terminal") continue;
          try {
            if (host !== undefined) host.close(row.sessionId, row.key, row.contentId, row.terminalId);
          } catch (error) {
            reportClientError("terminal-close", error);
          }
        }
        setTerminalClose(null);
        commit(closeMany(tabs, keys));
      };
      const requestCloseKeys = (keys) => {
        if (keys.length === 0) return;
        const hasTerminal = keys.some((key) => {
          const row = tabs.instances.find((item) => item.key === key);
          return row !== undefined && row.type === "terminal";
        });
        if (hasTerminal) {
          setTerminalClose({ keys: keys.slice() });
          return;
        }
        const dirtyCount = keys.filter((key) => dirtyMap[key] === true).length;
        if (dirtyCount > 0) {
          setCloseKeysConfirm({ keys, count: dirtyCount });
          return;
        }
        commit(closeMany(tabs, keys));
      };
      const discardAndCloseKeys = () => {
        const pending = closeKeysConfirm;
        if (pending === null) return;
        for (const key of pending.keys) setEditorDirty(key, false);
        setCloseKeysConfirm(null);
        commit(closeMany(tabs, pending.keys));
      };
      const closeOthers = (key) => {
        requestCloseKeys(
          tabs.instances
            .filter((row) => row.type === tabs.activeType && row.key !== key)
            .map((row) => row.key),
        );
      };
      const closeRight = (key) => {
        const same = tabs.instances.filter((row) => row.type === tabs.activeType);
        const index = same.findIndex((row) => row.key === key);
        requestCloseKeys(index === -1 ? [] : same.slice(index + 1).map((row) => row.key));
      };
      /** Hand a workspace-relative path to the host's opener (reveal / open). */
      const openSystemPath = (path, extra) => {
        const remote = service(props.ctx, "remote");
        const desktopFiles = remote && remote.desktopFiles;
        const workspacePath = typeof region.workspacePath === "string" ? region.workspacePath : "";
        const fail = () => notify("error", localized(t, "tab.actionFailed", "打开失败。", "Open failed."));
        // Native file actions moved to desktopFiles in DSH v0.2.3-alpha.3;
        // remote.session.openWorkspacePath no longer exists from 0.3.0 on.
        if (desktopFiles === undefined || typeof desktopFiles.open !== "function") {
          notify("error", localized(t, "tab.openUnavailable", "当前环境不支持用系统程序打开。", "Opening with the system app is unavailable here."));
          return;
        }
        void desktopFiles
          .open({
            path: path === "" ? workspacePath : `${workspacePath}/${path}`,
            ...(extra || {}),
          })
          .then((result) => {
            if (!unwrapRemote(result).ok) fail();
          })
          .catch(fail);
      };
      const revealPath = (path) => openSystemPath(path, { action: "reveal" });
      const openWithSystem = (path) => openSystemPath(path, {});

      /**
       * "Split this file" (tab menu). The explicit path to the same result as
       * dropping the tab: put the file in the first EMPTY pane, else in the
       * pane after the focused one — which creates the split when none exists
       * yet, because `assignPane` grows the pane list.
       */
      const splitOpen = (path) => {
        const key = fileInstanceKey(path);
        const next = tabs.instances.some((row) => row.key === key) ? tabs : openFileInstance(tabs, path);
        const empty = next.panes.indexOf(null);
        const target = empty !== -1 ? empty : paneCountOf(next);
        commit(assignPane(activateInstance(next, key), target, key));
      };

      // Plain function (not a component type): the live panel and the
      // slide-out ghost both render through it without adding a component to
      // the tree, so harness component counts stay untouched.
      const renderBody = () =>
        region.phase === "waiting"
          ? h("div", { className: "wsr-placeholder" }, localized(t, "region.waiting", "正在读取工作区…", "Loading workspaces…"))
          : region.workspaceId === undefined
            ? h("div", { className: "wsr-placeholder" }, localized(t, "region.noWorkspace", "当前会话不属于任何工作区；第四栏仅在打开属于某工作区的会话时显示内容。", "The current session belongs to no workspace; the column shows content only while a session of some workspace is open."))
            : tabs.activeType === "git"
              ? h(GitTabBody, { t: t, sessionId: carrier, openChanges: (path) => commit(openChangesInstance(tabs, path)) })
              : tabs.activeType === "changes"
              ? h(ChangesTabBody, {
                  t: t,
                  sessionId: carrier,
                  openChanges: (path) => commit(openChangesInstance(tabs, path)),
                })
              : tabs.activeType === "file"
              ? h(FileTabBody, {
                  ctx: props.ctx,
                  t: t,
                  columnWidth:
                    typeof props.columnWidth === "number"
                      ? props.columnWidth
                      : typeof props.width === "number"
                        ? props.width
                        : undefined,
                  openFile: (path, options) => commit(openFileInstance(tabs, path, options)),
                  closeInstance: (key) => requestClose(key),
                  openTree: () => commit(openTreeInstance(tabs)),
                  setLayout: (layout) => commit(setLayout(tabs, layout)),
                  setLayoutTreeWidth: (width) => commit(setLayoutTreeWidth(tabs, width)),
                  setTreeSort: (patch) => commit(setTreeSort(tabs, patch)),
                  setTreeCompact: (compact) => commit(setTreeCompact(tabs, compact)),
                  focusPane: (index) => commit(focusPane(tabs, index)),
                  // Removing a pane recalculates the remaining widths; the
                  // tab itself stays open in the strip.
                  removePane: (index) => commit(removePane(tabs, index)),
                  // Search configuration is GLOBAL (the prefs model), so it
                  // bypasses the per-workspace tabs commit.
                  updateSearchPrefs: (patch) => commitPrefs({ search: { ...prefsValue().search, ...patch } }),
                  setSearchPresets: (presets) => commitPrefs({ searchPresets: presets }),
                  commitTabs: commit,
                })
              : tabs.activeType === "terminal"
              ? (() => {
                  const activeKey = tabs.active.terminal;
                  const activeRow = tabs.instances.find((row) => row.key === activeKey && row.type === "terminal");
                  if (activeRow !== undefined) {
                    return h(TerminalTabBody, {
                      ctx: props.ctx,
                      t: t,
                      row: activeRow,
                      onNewTerminal: addTerminal,
                    });
                  }
                  return h(TerminalLanding, {
                    ctx: props.ctx,
                    t: t,
                    sessionId: carrier,
                    addTerminal: addTerminal,
                    attachTerminal: (info) => commit(attachTerminalInstance(tabs, carrier, info)),
                  });
                })()
              : h(PlaceholderBody, { t: t });
      /**
       * The column's two configurable shortcuts. They are matched HERE, not in
       * the host shortcut registry, because Ctrl+F/Ctrl+Shift+F already belong
       * to host commands and a second global default would collide. Focus must
       * be inside the column, so the rest of the app keeps its own bindings.
       */
      /** Remember a real content selection for the global shortcut fallback. */
      const rememberPaneSelection = (event) => {
        const target = event !== null && event !== undefined ? event.target : null;
        let paneElement = null;
        try {
          paneElement =
            target !== null && typeof target.closest === "function" ? target.closest("[data-pane-index]") : null;
        } catch (_unavailable) {
          paneElement = null;
        }
        if (paneElement === null) {
          try {
            const active = typeof document !== "undefined" && document !== null ? document.activeElement : null;
            paneElement =
              active !== null && typeof active.closest === "function" ? active.closest("[data-pane-index]") : null;
          } catch (_unavailable) {
            paneElement = null;
          }
        }
        if (paneElement === null) return;
        const text = selectedTextInPane(paneElement, target);
        if (text !== "") lastPaneSelectionRef.current = { pane: paneElement, text, at: Date.now() };
      };
      /**
       * The column's two configurable shortcuts. They are matched HERE, not in
       * the host shortcut registry, because Ctrl+F/Ctrl+Shift+F already belong
       * to host commands and a second global default would collide. A window
       * capture listener calls this first: Electron can deliver a shortcut
       * with <body> as its target while the editor still owns focus, which
       * made the old target-only lookup miss the selection entirely.
       */
      const handleColumnKeyDown = (event, fromWindow) => {
        if (event.defaultPrevented || event.isComposing) return;
        if (shortcutHandledRef.current === true) return;
        const target = event.target;
        try {
          if (
            target !== null &&
            typeof target.closest === "function" &&
            target.closest("[data-wsr-recording='true']") !== null
          ) {
            return;
          }
        } catch (_unavailable) {
          /* a non-DOM target: keep going */
        }
        if (tabs.activeType !== "file") return;
        const matchesSearchFiles = shortcutMatches(event, prefs.shortcuts.searchFiles);
        const matchesFindInFile = !matchesSearchFiles && shortcutMatches(event, prefs.shortcuts.findInFile);
        const matchesGoToLine =
          !matchesSearchFiles && !matchesFindInFile && shortcutMatches(event, prefs.shortcuts.goToLine);
        if (!matchesSearchFiles && !matchesFindInFile && !matchesGoToLine) return;
        let activeElement = null;
        try {
          activeElement = typeof document !== "undefined" && document !== null ? document.activeElement : null;
        } catch (_unavailable) {
          activeElement = null;
        }
        let paneElement = null;
        try {
          paneElement =
            target !== null && typeof target.closest === "function" ? target.closest("[data-pane-index]") : null;
        } catch (_unavailable) {
          paneElement = null;
        }
        if (paneElement === null) {
          try {
            paneElement =
              activeElement !== null && typeof activeElement.closest === "function"
                ? activeElement.closest("[data-pane-index]")
                : null;
          } catch (_unavailable) {
            paneElement = null;
          }
        }
        // A window-capture hit with focus in an editable OUTSIDE the column
        // belongs to that field (chat composer, settings input, …).
        if (fromWindow === true && paneElement === null) {
          try {
            if (
              activeElement !== null &&
              typeof activeElement.closest === "function" &&
              activeElement.closest("[data-workspace-region]") === null
            ) {
              const tag = typeof activeElement.tagName === "string" ? activeElement.tagName.toUpperCase() : "";
              if (tag === "INPUT" || tag === "TEXTAREA" || activeElement.isContentEditable === true) return;
            }
          } catch (_unavailable) {
            /* keep the column's own shortcut */
          }
        }
        // Ctrl+F only means "find in this file" when focus is in a file pane;
        // elsewhere the browser/host find keeps working.
        if (matchesFindInFile && paneElement === null) return;
        // Ctrl+G is the pane's physical-line jump: only the viewer in the
        // focused pane handles it, so a split's other viewer stays put. When
        // the click that opened a file unmounts the tree row, focus falls to
        // <body>; a fresh column interaction (tree row, tab strip) therefore
        // falls back to the active pane instead of requiring a second click
        // inside the content.
        if (matchesGoToLine) {
          let targetPane = paneElement;
          if (targetPane === null) {
            const tagOf = (node) =>
              node !== null && node !== undefined && typeof node.tagName === "string"
                ? node.tagName.toUpperCase()
                : "";
            const editable = (node) => {
              const tag = tagOf(node);
              return (
                tag === "INPUT" ||
                tag === "TEXTAREA" ||
                tag === "SELECT" ||
                (node !== null && node !== undefined && node.isContentEditable === true)
              );
            };
            if (editable(activeElement) || editable(target)) return;
            let insideColumn = false;
            try {
              insideColumn =
                (target !== null &&
                  typeof target.closest === "function" &&
                  target.closest("[data-workspace-region]") !== null) ||
                (activeElement !== null &&
                  typeof activeElement.closest === "function" &&
                  activeElement.closest("[data-workspace-region]") !== null);
            } catch (_unavailable) {
              insideColumn = false;
            }
            const bodyFocus =
              activeElement === null ||
              activeElement === undefined ||
              (typeof document !== "undefined" &&
                document !== null &&
                (activeElement === document.body || activeElement === document.documentElement));
            if (!insideColumn && !bodyFocus) return;
          }
          const parsedPane =
            targetPane !== null && typeof targetPane.getAttribute === "function"
              ? Number(targetPane.getAttribute("data-pane-index"))
              : NaN;
          const detail = {
            paneIndex: Number.isFinite(parsedPane) ? parsedPane : tabs.activePane,
            handled: false,
          };
          if (emitColumnEvent("wsr:go-to-line", detail) && detail.handled) {
            event.preventDefault();
            event.stopPropagation();
            shortcutHandledRef.current = true;
          }
          return;
        }
        // Text selected inside the content pane seeds the box the shortcut
        // opens (VSCode-style): Ctrl+F → in-file find, Ctrl+Shift+F → workspace
        // search. Outside a pane (toolbar, tree) there is no selection to take.
        let selection = selectedTextInPane(paneElement, target);
        if (matchesSearchFiles && selection === "") {
          // Ctrl+F first moves focus into the in-file find box and the browser
          // drops the old content selection, so the find query is the selected
          // text to seed the workspace search with.
          selection =
            findInputTextInPane(paneElement, target) || findInputTextInPane(paneElement, activeElement);
        }
        if (matchesSearchFiles && selection === "") {
          // Last resort: a selection made in a file pane moments ago, even if
          // the keystroke was retargeted to <body> and focus was dropped too.
          const remembered = lastPaneSelectionRef.current;
          if (
            typeof remembered.text === "string" &&
            remembered.text !== "" &&
            typeof remembered.at === "number" &&
            Date.now() - remembered.at < 3000 &&
            remembered.pane !== null &&
            (typeof document === "undefined" ||
              document === null ||
              typeof document.contains !== "function" ||
              document.contains(remembered.pane) !== false)
          ) {
            selection = remembered.text;
          }
        }
        if (matchesSearchFiles) {
          const detail = { handled: false, selection: selection };
          if (emitColumnEvent("wsr:focus-file-search", detail) && detail.handled) {
            event.preventDefault();
            event.stopPropagation();
            shortcutHandledRef.current = true;
          }
          return;
        }
        const parsed = Number(paneElement.getAttribute("data-pane-index"));
        const detail = {
          paneIndex: Number.isFinite(parsed) ? parsed : tabs.activePane,
          handled: false,
          selection: selection,
        };
        if (emitColumnEvent("wsr:find-in-file", detail) && detail.handled) {
          event.preventDefault();
          event.stopPropagation();
          shortcutHandledRef.current = true;
        }
      };
      keyHandlerRef.current = handleColumnKeyDown;
      // AnimationEnd on the panel root (target-checked: descendant animations
      // bubble) retires the enter/exit classes promptly.
      const onPanelAnimationEnd = (event) => {
        if (event && event.target !== event.currentTarget) return;
        if (closeGhost !== null) setCloseGhost(null);
        if (enterAnim === true) setEnterAnim(false);
      };
      const panelClassName =
        "wsr-panel" +
        (enterAnim === true && closeGhost === null ? " wsr-panelEnter" : "") +
        (closeGhost !== null ? " wsr-panelExit" : "");
      const panelWidth =
        closeGhost !== null ? closeGhost.width : typeof props.width === "number" ? props.width : undefined;
      return h(
        "div",
        {
          className: panelClassName,
          "data-workspace-region": true,
          onKeyDownCapture: (event) => handleColumnKeyDown(event, false),
          onMouseUpCapture: rememberPaneSelection,
          onKeyUpCapture: rememberPaneSelection,
          onAnimationEnd: onPanelAnimationEnd,
          style: { width: panelWidth },
        },
        h("style", null, regionStyle()),
        h(WorkspaceHeader, {
          t: t,
          toggle: (next) => props.toggle(next),
          setTypeBarCollapsed: (collapsed) => commit(setTypeBarCollapsed(tabs, collapsed)),
          settingsOpen: settingsOpen,
          onToggleSettings: () => setSettingsOpen((value) => !value),
        }),
        // The settings sheet REPLACES the workbench body while it is open: it is
        // a column-level surface, not a tab, so it never competes with an open
        // file for space and closing it restores the workbench untouched.
        settingsOpen
          ? h(SettingsSheet, {
              t: t,
              prefs: prefs,
              onClose: () => setSettingsOpen(false),
              setPrefs: commitPrefs,
              setActiveType: (type) => commit(setActiveType(tabs, type)),
            })
          : h(
              React.Fragment,
              null,
              // Collapsed = the row is GONE (not a slimmer variant): its full
              // height goes back to the content area. The fold switch lives in
              // the title row, and a single enabled type hides the row by itself.
              tabs.typeBarCollapsed === true || visibleTypes(prefs).length <= 1
                ? null
                : h(TypeBar, {
                    t: t,
                    setActiveType: (type) => commit(setActiveType(tabs, type)),
                  }),
              h(InstanceBar, {
                t: t,
                close: (key) => requestClose(key),
                closeType: (type) => requestCloseType(type),
                move: (key, offset) => commit(moveInstance(tabs, key, offset)),
                addTree: () => commit(openTreeInstance(tabs)),
                addTerminal: addTerminal,
                activate: (key) => {
                  const next = activateInstance(tabs, key);
                  commit(paneCountOf(tabs) >= 2 ? focusPaneWithKey(next, key) : next);
                },
                onSplitOpen: splitOpen,
                onDuplicate: (key) => {
                  const row = tabs.instances.find((item) => item.key === key);
                  if (row !== undefined && row.type === "file" && row.kind !== "tree") {
                    commit(openFileInstance(tabs, row.path, { newInstance: true }));
                  }
                },
                workspacePath: typeof region.workspacePath === "string" ? region.workspacePath : "",
                closeOthers,
                closeRight,
                onReveal: revealPath,
                onOpenWith: openWithSystem,
                onViewChanges: (path) => commit(openChangesInstance(tabs, path)),
                notify,
                tortoise: prefs.tortoise,
                sessionId: carrier,
                onVcsChanged: () => reloadGit(props.ctx, carrier),
                setInstRows: (rows) => commitPrefs({ instRows: rows === 2 ? 2 : 1 }),
              }),
              // The ghost keeps its already-mounted body through the exit
              // animation even if a restage was still pending.
              h("div", { className: "wsr-body" }, bodyReady === true || closeGhost !== null ? renderBody() : null),
              tabNotice !== null
                ? h(
                    "div",
                    { className: tabNotice.kind === "error" ? "wsr-notice wsr-noticeError" : "wsr-notice" },
                    tabNotice.text,
                  )
                : null,
            ),
        terminalClose !== null
          ? h(TerminalCloseDialog, {
              t: t,
              count: terminalClose.keys.length,
              onCancel: () => setTerminalClose(null),
              onConfirm: () => terminateTerminals(terminalClose.keys),
            })
          : null,
        closeKeysConfirm !== null
          ? h(ConfirmDialog, {
              t: t,
              tone: "danger",
              title: localized(t, "file.close.titleMany", "关闭文件？", "Close files?"),
              message: formatTemplate(
                localized(t, "file.close.all.dirty", "{count} 个文件有未保存的修改。", "{count} file(s) have unsaved changes."),
                closeKeysConfirm.count,
              ),
              onCancel: () => setCloseKeysConfirm(null),
              actions: [
                {
                  tone: "danger",
                  label: localized(t, "file.close.all.discard", "丢弃并关闭", "Discard and close"),
                  onClick: discardAndCloseKeys,
                },
              ],
            })
          : null,
        closeConfirmKey !== null
          ? h(ConfirmDialog, {
              t: t,
              tone: "danger",
              title: localized(t, "file.close.title", "关闭文件？", "Close file?"),
              message: localized(t, "file.close.dirty", "该文件有未保存的修改。", "This file has unsaved changes."),
              busy: closeBusy,
              onCancel: () => setCloseConfirmKey(null),
              actions: [
                {
                  tone: "danger",
                  label: localized(t, "file.close.discard", "丢弃并关闭", "Discard and close"),
                  onClick: discardAndClose,
                },
                {
                  tone: "primary",
                  label: localized(t, "file.close.save", "保存并关闭", "Save and close"),
                  onClick: () => void saveAndClose(),
                },
              ],
            })
          : null,
        closeTypeConfirm !== null
          ? h(ConfirmDialog, {
              t: t,
              tone: "danger",
              title: localized(t, "file.close.titleMany", "关闭文件？", "Close files?"),
              message: formatTemplate(
                localized(t, "file.close.all.dirty", "{count} 个文件有未保存的修改。", "{count} file(s) have unsaved changes."),
                closeTypeConfirm.count,
              ),
              onCancel: () => setCloseTypeConfirm(null),
              actions: [
                {
                  tone: "danger",
                  label: localized(t, "file.close.all.discard", "丢弃并关闭全部", "Discard and close all"),
                  onClick: discardAndCloseType,
                },
              ],
            })
          : null,
      );
    }

    /* ------------------------------------------------------------------ *
     * Settings sheet (the column's own settings surface)                   *
     * ------------------------------------------------------------------ */

    /** One label / switch row of the settings sheet. */
    function SettingsRow(props) {
      return h(
        "label",
        { className: "wsr-setRow", "data-disabled": props.disabled === true || undefined },
        h(
          "span",
          { className: "wsr-setText" },
          h("span", { className: "wsr-setTitle" }, props.title),
          props.hint !== undefined && props.hint !== null ? h("span", { className: "wsr-setHint" }, props.hint) : null,
        ),
        h("input", {
          type: "checkbox",
          className: "wsr-setSwitch",
          checked: props.checked === true,
          disabled: props.disabled === true,
          onChange: (event) => props.onChange(event.target.checked),
        }),
      );
    }

    /**
     * A click-to-record shortcut field. The next non-modifier key press becomes
     * the binding; Escape cancels. `data-wsr-recording` tells the column root
     * to keep its hands off the key events while recording.
     */
    function ShortcutField(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const [recording, setRecording] = useState(false);
      return h(
        "button",
        {
          type: "button",
          className: "wsr-setShortcut",
          "data-recording": recording || undefined,
          "data-wsr-recording": recording ? "true" : undefined,
          title: localized(t, "settings.shortcut.hint", "点击后按下组合键；Esc 取消。", "Click, then press the shortcut; Esc cancels."),
          onClick: (event) => {
            // A mouse click focuses the button in most engines; focusing it
            // explicitly keeps key capture working when it does not.
            const target = event && event.currentTarget;
            if (target !== null && target !== undefined && typeof target.focus === "function") target.focus();
            setRecording(true);
          },
          onBlur: () => setRecording(false),
          onKeyDown: (event) => {
            if (!recording) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.isComposing === true) return;
            if (event.key === "Escape") {
              setRecording(false);
              return;
            }
            if (MODIFIER_KEYS.has(event.key)) return;
            const next = shortcutFromEvent(event);
            if (next === "") return;
            props.onChange(next);
            setRecording(false);
          },
        },
        recording
          ? localized(t, "settings.shortcut.recording", "按下组合键…", "Press a shortcut…")
          : props.value,
      );
    }

    /** Every leaf command of one tool's catalog, in display order. */
    function tortoiseLeaves(nodes) {
      const out = [];
      for (const node of nodes) {
        if (node.separator === true) continue;
        if (Array.isArray(node.children)) out.push(...tortoiseLeaves(node.children));
        else out.push(node);
      }
      return out;
    }

    /**
     * One tool's command visibility checklist. Hidden ids are subtractive, so
     * a command added to the catalog in a later version starts visible.
     */
    function TortoiseCommandSettings(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const tool = props.tool;
      const hidden = new Set(Array.isArray(props.hidden) ? props.hidden : []);
      const nodes = TORTOISE_MENU[tool] || [];
      const leaves = tortoiseLeaves(nodes);
      const labelOf = (node) => localized(t, `tortoise.${tool}.${node.id}`, node.zh, node.en);
      const toggle = (id, visible) => {
        const next = new Set(hidden);
        if (visible) next.delete(id);
        else next.add(id);
        props.onChange(Array.from(next));
      };
      const row = (node) =>
        h(SettingsRow, {
          key: node.id,
          title: labelOf(node),
          checked: !hidden.has(node.id),
          onChange: (next) => toggle(node.id, next),
        });
      return h(
        "div",
        { className: "wsr-setTortoise" },
        h(
          "div",
          { className: "wsr-setToolBar" },
          h("span", { className: "wsr-setTitle" }, tool === "svn" ? "TortoiseSVN" : "TortoiseGit"),
          props.installed === true
            ? null
            : h(
                "span",
                { className: "wsr-setHint" },
                localized(t, "settings.tortoise.notInstalled", "未检测到安装", "Not installed"),
              ),
          h(
            "button",
            { type: "button", className: "wsr-setLinkBtn", onClick: () => props.onChange([]) },
            localized(t, "settings.tortoise.all", "全选", "All"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "wsr-setLinkBtn",
              onClick: () => props.onChange(leaves.map((node) => node.id)),
            },
            localized(t, "settings.tortoise.none", "全不选", "None"),
          ),
        ),
        nodes
          .filter((node) => node.separator !== true)
          .map((node) => {
            if (!Array.isArray(node.children)) return row(node);
            return h(
              "details",
              { key: node.id, className: "wsr-setDetails" },
              h("summary", { className: "wsr-setSummary" }, labelOf(node)),
              node.children.filter((child) => child.separator !== true).map(row),
            );
          }),
      );
    }

    function SettingsSheet(props) {
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const prefs = props.prefs;
      const vcsTools = useSource(null, vcsToolsSource, (value) => value);
      const set = (patch) => props.setPrefs(patch);
      const shown = visibleTypes(prefs);
      const tortoiseInstalled = (tool) =>
        vcsTools !== null &&
        vcsTools !== undefined &&
        vcsTools.loaded === true &&
        vcsTools[tool] !== null &&
        vcsTools[tool] !== undefined &&
        vcsTools[tool].available === true;
      /** Toggle one type tab's visibility, refusing to hide the last one. */
      const toggleType = (type) => {
        const hidden = new Set(prefs.hiddenTypes);
        if (hidden.has(type)) hidden.delete(type);
        else hidden.add(type);
        const hiddenTypes = Array.from(hidden);
        // At least one type must remain: hiding the last one would leave a bar
        // with nothing to switch to and no way back through it.
        if (TAB_TYPES.every((candidate) => hiddenTypes.includes(candidate))) return;
        set({ hiddenTypes: hiddenTypes });
        // The workbench must never stay on a type it no longer shows: fall back
        // to the first one that is still enabled.
        const nextVisible = TAB_TYPES.filter((candidate) => !hiddenTypes.includes(candidate));
        const current = tabsSource.getSnapshot().activeType;
        if (typeof props.setActiveType === "function" && hiddenTypes.includes(current) && nextVisible.length > 0) {
          props.setActiveType(nextVisible[0]);
        }
      };
      return h(
        "div",
        { className: "wsr-settings", role: "dialog", "aria-label": localized(t, "region.settings", "设置", "Settings") },
        h(
          "div",
          { className: "wsr-setHead" },
          h("span", { className: "wsr-setHeading" }, localized(t, "settings.title", "第四栏设置", "Column settings")),
          h(
            "button",
            {
              type: "button",
              className: "wsr-iconBtn",
              "aria-label": localized(t, "settings.close", "关闭设置", "Close settings"),
              title: localized(t, "settings.close", "关闭设置", "Close settings"),
              onClick: () => props.onClose(),
            },
            h(WsrCloseIcon, { size: 12 }),
          ),
        ),
        // ---- which feature tabs exist --------------------------------
        h("div", { className: "wsr-setGroup" }, localized(t, "settings.groupTabs", "功能页签", "Feature tabs")),
        h(
          "div",
          { className: "wsr-setGroupHint" },
          localized(
            t,
            "settings.groupTabsHint",
            "只勾选一个时会自动收起功能页签行。",
            "With a single tab enabled the type row collapses by itself.",
          ),
        ),
        TAB_TYPES.map((type) =>
          h(SettingsRow, {
            key: type,
            title: localized(t, `tab.${type}`, type, type),
            checked: shown.includes(type),
            // Refuse to hide the last visible type (the row above explains why).
            disabled: shown.length <= 1 && shown.includes(type),
            onChange: () => toggleType(type),
          }),
        ),
        // ---- instance strip (the open-file tab row) ---------------------
        h("div", { className: "wsr-setGroup" }, localized(t, "settings.groupStrip", "页签条", "Tab strip")),
        h(
          "div",
          { className: "wsr-setRow" },
          h(
            "span",
            { className: "wsr-setText" },
            h("span", { className: "wsr-setTitle" }, localized(t, "settings.instRows", "页签条行数", "Tab strip rows")),
            h("span", { className: "wsr-setHint" }, localized(t, "settings.instRowsHint", "两行时页签条换行显示，窄栏也能同时看到更多已打开的文件；也可在页签条「更多」下拉里切换。", "With two rows the tab strip wraps, so a narrow column shows more open files at once; you can also switch from the strip's More menu.")),
          ),
          h(
            "select",
            {
              className: "wsr-setSelect",
              value: prefs.instRows === 2 ? "2" : "1",
              onChange: (event) => {
                set({ instRows: String(event.target.value) === "2" ? 2 : 1 });
              },
            },
            h("option", { value: "1" }, localized(t, "settings.instRowsOne", "一行", "One row")),
            h("option", { value: "2" }, localized(t, "settings.instRowsTwo", "两行", "Two rows")),
          ),
        ),
        // ---- files ---------------------------------------------------
        h("div", { className: "wsr-setGroup" }, localized(t, "settings.groupFiles", "文件", "Files")),
        h(SettingsRow, {
          title: localized(t, "file.compact", "紧凑模式", "Compact mode"),
          hint: localized(t, "file.compact.on", "紧凑模式已开启：目录链折叠为单行。", "Compact mode on: directory chains fold into one row."),
          checked: prefs.treeCompact === true,
          onChange: (next) => set({ treeCompact: next }),
        }),
        h(
          "div",
          { className: "wsr-setRow" },
          h(
            "span",
            { className: "wsr-setText" },
            h("span", { className: "wsr-setTitle" }, localized(t, "settings.sort", "文件树排序", "File tree sort")),
            h("span", { className: "wsr-setHint" }, localized(t, "file.sort", "排序", "Sort")),
          ),
          h(
            "select",
            {
              className: "wsr-setSelect",
              value: `${prefs.treeSort.key}:${prefs.treeSort.dirsFirst === true ? "1" : "0"}`,
              onChange: (event) => {
                const [key, dirs] = String(event.target.value).split(":");
                set({ treeSort: { key: key === "type" ? "type" : "name", dirsFirst: dirs === "1" } });
              },
            },
            h("option", { value: "name:1" }, localized(t, "file.sort.name", "按名称排序", "Sort by name")),
            h("option", { value: "type:1" }, localized(t, "file.sort.type", "按类型排序", "Sort by type")),
            h("option", { value: "name:0" }, localized(t, "settings.sort.plainName", "按名称（不分组）", "By name (no grouping)")),
            h("option", { value: "type:0" }, localized(t, "settings.sort.plainType", "按类型（不分组）", "By type (no grouping)")),
          ),
        ),
        h(SettingsRow, {
          title: localized(t, "settings.autoEdit", "打开即编辑（非 Markdown / HTML）", "Open files in the editor (except Markdown / HTML)"),
          hint: localized(
            t,
            "settings.autoEditHint",
            "开启后，普通文本文件直接进入编辑模式；Markdown 由下面的预览开关决定，HTML 始终先以沙箱预览打开（仍可手动点编辑）。",
            "When on, plain text opens straight in the editor; markdown follows the preview switch below, and HTML always opens as a sandboxed preview first (Edit still works).",
          ),
          checked: prefs.autoEdit === true,
          onChange: (next) => set({ autoEdit: next }),
        }),
        h(SettingsRow, {
          title: localized(t, "settings.autoSave", "自动保存", "Auto save"),
          hint: localized(
            t,
            "settings.autoSaveHint",
            "编辑停止片刻后自动保存；关闭后需要手动保存。",
            "Save shortly after typing stops; off means you save manually.",
          ),
          checked: prefs.autoSave !== false,
          onChange: (next) => set({ autoSave: next }),
        }),
        h(SettingsRow, {
          title: localized(t, "settings.mdPreview", "Markdown 打开为预览", "Open markdown as preview"),
          hint: localized(
            t,
            "settings.mdPreviewHint",
            "关闭后 Markdown 页签直接进入编辑模式，不再重置为预览。",
            "Off opens markdown tabs directly in the editor instead of resetting to preview.",
          ),
          checked: prefs.mdPreview !== false,
          onChange: (next) => set({ mdPreview: next }),
        }),
        h(SettingsRow, {
          title: localized(t, "settings.mdToc", "Markdown 显示目录", "Show the markdown outline"),
          checked: prefs.mdToc === true,
          onChange: (next) => set({ mdToc: next }),
        }),
        // ---- reading -------------------------------------------------
        h("div", { className: "wsr-setGroup" }, localized(t, "settings.groupView", "阅读", "Reading")),
        h(SettingsRow, {
          title: localized(t, "settings.wrapLines", "长行折行显示", "Wrap long lines"),
          hint: localized(
            t,
            "settings.wrapLinesHint",
            "开启时长行在宽度内折行；关闭时在文件底部出现横向滚动条。",
            "On: long lines fold inside the width. Off: a horizontal scrollbar appears at the bottom.",
          ),
          checked: prefs.wrapLines !== false,
          onChange: (next) => set({ wrapLines: next }),
        }),
        // ---- TortoiseSVN / TortoiseGit --------------------------------
        h(
          "div",
          { className: "wsr-setGroup" },
          localized(t, "settings.groupTortoise", "Tortoise 右键菜单", "Tortoise context menu"),
        ),
        h(
          "div",
          { className: "wsr-setGroupHint" },
          localized(
            t,
            "settings.tortoiseHint",
            "工作区是 Git/SVN 仓库且本机安装了对应 Tortoise 时，文件树与文件页签的右键菜单出现工具子菜单。这里控制子菜单内的指令显隐；两个工具入口固定保留。",
            "When the workspace is a Git/SVN working copy and the matching Tortoise client is installed, the file-tree and file-tab context menus gain its submenu. Choose which commands it contains; the two tool entries stay fixed.",
          ),
        ),
        h(SettingsRow, {
          title: localized(t, "settings.tortoiseEnable", "启用 Tortoise 子菜单", "Enable Tortoise submenus"),
          checked: prefs.tortoise.enabled !== false,
          onChange: (next) => set({ tortoise: { ...prefs.tortoise, enabled: next } }),
        }),
        h(TortoiseCommandSettings, {
          t: t,
          tool: "svn",
          hidden: prefs.tortoise.hidden.svn,
          installed: tortoiseInstalled("svn"),
          onChange: (hidden) =>
            set({ tortoise: { ...prefs.tortoise, hidden: { ...prefs.tortoise.hidden, svn: hidden } } }),
        }),
        h(TortoiseCommandSettings, {
          t: t,
          tool: "git",
          hidden: prefs.tortoise.hidden.git,
          installed: tortoiseInstalled("git"),
          onChange: (hidden) =>
            set({ tortoise: { ...prefs.tortoise, hidden: { ...prefs.tortoise.hidden, git: hidden } } }),
        }),
        // ---- shortcuts ------------------------------------------------
        h("div", { className: "wsr-setGroup" }, localized(t, "settings.groupShortcuts", "快捷键", "Shortcuts")),
        h(
          "div",
          { className: "wsr-setGroupHint" },
          localized(
            t,
            "settings.groupShortcutsHint",
            "仅在焦点位于第四栏时生效。点击按钮后按下组合键；Esc 取消。",
            "Active only while focus is inside the fourth region. Click a field and press the shortcut; Esc cancels.",
          ),
        ),
        h(
          "div",
          { className: "wsr-setRow" },
          h(
            "span",
            { className: "wsr-setText" },
            h("span", { className: "wsr-setTitle" }, localized(t, "settings.shortcut.findInFile", "文件内搜索", "Find in file")),
            h("span", { className: "wsr-setHint" }, localized(t, "settings.shortcut.findInFileHint", "在正在查看/编辑的文件中查找。", "Find inside the file being viewed or edited.")),
          ),
          h(ShortcutField, {
            t: t,
            value: prefs.shortcuts.findInFile,
            onChange: (value) => set({ shortcuts: { ...prefs.shortcuts, findInFile: value } }),
          }),
        ),
        h(
          "div",
          { className: "wsr-setRow" },
          h(
            "span",
            { className: "wsr-setText" },
            h("span", { className: "wsr-setTitle" }, localized(t, "settings.shortcut.searchFiles", "文件树搜索", "Search files")),
            h("span", { className: "wsr-setHint" }, localized(t, "settings.shortcut.searchFilesHint", "展开搜索栏并聚焦输入框。", "Expand the search bar and focus its input.")),
          ),
          h(ShortcutField, {
            t: t,
            value: prefs.shortcuts.searchFiles,
            onChange: (value) => set({ shortcuts: { ...prefs.shortcuts, searchFiles: value } }),
          }),
        ),
        h(
          "div",
          { className: "wsr-setRow" },
          h(
            "span",
            { className: "wsr-setText" },
            h("span", { className: "wsr-setTitle" }, localized(t, "settings.shortcut.goToLine", "跳转到行（物理行）", "Go to line (physical)")),
            h(
              "span",
              { className: "wsr-setHint" },
              localized(
                t,
                "settings.shortcut.goToLineHint",
                "输入物理行号并跳转到文件对应行（长行折行时仍按源文件行号）。",
                "Type a physical line number to jump to that source line (even when long lines wrap).",
              ),
            ),
          ),
          h(ShortcutField, {
            t: t,
            value: prefs.shortcuts.goToLine,
            onChange: (value) => set({ shortcuts: { ...prefs.shortcuts, goToLine: value } }),
          }),
        ),
        h(
          "div",
          { className: "wsr-filterFoot" },
          h(
            "button",
            {
              type: "button",
              className: "wsr-inlineBtnGhost",
              onClick: () => set({ shortcuts: { ...DEFAULT_SHORTCUTS } }),
            },
            localized(t, "settings.shortcut.reset", "恢复默认快捷键", "Reset to default shortcuts"),
          ),
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Footer row (sidebar.footer.action)                                   *
     * ------------------------------------------------------------------ */

    // Static sheet, cached: the footer row re-renders on every region change
    // and this keeps the join off those renders.
    let footerStyleCache = null;
    function footerStyle() {
      if (footerStyleCache !== null) return footerStyleCache;
      footerStyleCache = [
        ".wsr-foot{display:flex;align-items:center;gap:8px;box-sizing:border-box;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;border-radius:var(--dsw-radius-sm);min-width:0}",
        ".wsr-foot[data-wide='true']{margin:0 4px;padding:0 8px;height:30px;text-align:left}",
        ".wsr-foot[data-wide='false']{width:28px;height:28px;padding:0;justify-content:center;flex:none}",
        ".wsr-foot:hover{background:var(--dsw-alias-interactive-bg-hover)}",
        ".wsr-foot:active{background:var(--dsw-alias-interactive-bg-active)}",
        ".wsr-foot:focus{outline:none}",
        ".wsr-foot:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}",
        ".wsr-footGlyph{display:flex;align-items:center;flex:none;color:var(--dsw-alias-label-secondary)}",
        ".wsr-foot[data-pressed='true'] .wsr-footGlyph{color:var(--dsw-alias-state-business-primary,#2563eb)}",
        ".wsr-foot[data-conceded='true'] .wsr-footGlyph{color:var(--dsw-alias-state-warn-primary,#d97706)}",
        ".wsr-footLabel{font-size:13px;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        ".wsr-foot svg{width:15px;height:15px}",
      ].join("\n");
      return footerStyleCache;
    }

    /**
     * The primary toggle entry: one additive row beside Settings at the sidebar
     * foot. The expanded sidebar renders icon + label; the 56px rail renders
     * the glyph alone (label visually hidden, still announced).
     */
    function FooterToggleRow(props) {
      const region = useSource(null, regionSource, (value) => value);
      const useShortcuts =
        typeof props.useShortcuts === "function" ? props.useShortcuts : () => [];
      const shortcut = useShortcuts((rows) =>
        Array.isArray(rows) ? rows.find((row) => row && row.id === SHORTCUT_ID) : undefined,
      );
      const t = typeof props.t === "function" ? props.t : (key) => key;
      // Without the fork there is nothing to toggle: the row stays absent.
      if (region.forkPresent !== true || region.broken === true) return null;

      const wide = props.wide !== false;
      const conceded = region.conceded === true;
      const label = localized(t, "footer.label", "工作区侧边栏", "Workspace Sidebar");
      const aria = localized(t, "footer.aria", "切换工作区侧边栏（第四栏）", "Toggle the workspace sidebar (fourth region)");
      const concededTitle = localized(
        t,
        "footer.concededTitle",
        "第四栏已打开，但窗口过窄暂时让位；点击可将其收起",
        "The fourth region is open but conceded for width; click to collapse it",
      );
      const pressed = region.shown === true;
      const row = h(
        "button",
        {
          type: "button",
          className: "wsr-foot",
          "data-wide": wide ? "true" : "false",
          "data-pressed": pressed || undefined,
          "data-conceded": conceded || undefined,
          "aria-pressed": pressed,
          "aria-label": wide ? undefined : aria,
          "aria-keyshortcuts": shortcut && shortcut.aria,
          "data-workspace-region-toggle": true,
          title: conceded ? concededTitle : undefined,
          onClick: () => {
            if (typeof props.toggle === "function") props.toggle();
          },
        },
        h("span", { className: "wsr-footGlyph" }, h(WsrGlyph, { size: 15 })),
        wide
          ? h("span", { className: "wsr-footLabel" }, label)
          : h("span", { className: "wsr-srOnly" }, label),
      );
      const Tooltip = primitives && primitives.Tooltip;
      if (Tooltip == null) return h(React.Fragment, null, h("style", null, footerStyle()), row);
      return h(
        React.Fragment,
        null,
        h("style", null, footerStyle()),
        h(
          Tooltip,
          {
            label: conceded ? concededTitle : aria,
            shortcutKeys: shortcut && shortcut.keys,
            side: "right",
            delayMs: 500,
          },
          row,
        ),
      );
    }

    /* ------------------------------------------------------------------ *
     * Settings row (settings.general.item)                                  *
     * ------------------------------------------------------------------ */

    function settingsStyle() {
      return [
        ".wsr-setting-row{border-bottom:.5px solid var(--dsw-alias-border-l2);justify-content:space-between;align-items:center;gap:24px;padding:16px 0;display:flex}",
        ".wsr-setting-title{font-size:14px;line-height:20px}",
        ".wsr-setting-desc{color:var(--dsw-alias-label-secondary);margin-top:4px;font-size:12px;line-height:18px}",
        ".wsr-setting-status{color:var(--dsw-alias-label-secondary);margin-top:6px;font-size:12px;line-height:18px}",
        ".wsr-setting-hint{color:var(--dsw-alias-state-danger,#dc2626);margin-top:6px;font-size:12px;line-height:18px}",
      ].join("\n");
    }

    function RegionSettingsRow(props) {
      const region = useSource(null, regionSource, (value) => value);
      const setShown = typeof props.setShown === "function" ? props.setShown : () => {};
      const t = typeof props.t === "function" ? props.t : (key) => key;
      const forkPresent = region.forkPresent === true;
      const enabled = forkPresent && region.shown === true;

      const title = localized(t, "setting.title", "工作区侧边栏（第四栏）", "Workspace sidebar (fourth region)");
      const description = localized(
        t,
        "setting.description",
        "在会话区域右侧显示独立的第四栏：绑定当前工作区的工作台（文件 / 改动 / Git / 任务 / 终端），宽度按工作区记忆。需要四栏布局 fork（dsh-client-ui-layout-4col）。",
        "Show an independent fourth region to the right of the conversation area: the current workspace's workbench (files / changes / Git / tasks / terminals), with per-workspace width memory. Requires the four-column layout fork (dsh-client-ui-layout-4col).",
      );
      let statusText;
      if (!forkPresent) {
        statusText = localized(
          t,
          "setting.hintFork",
          "未检测到四栏布局 fork：请安装 dsh-client-ui-layout-4col 后刷新客户端。",
          "Four-column layout fork not detected: install dsh-client-ui-layout-4col and refresh the client.",
        );
      } else if (!enabled) {
        statusText = localized(t, "setting.status.off", "已收起：第四栏不占用布局空间", "Collapsed: the fourth region reserves no layout space");
      } else if (region.conceded === true) {
        statusText = localized(t, "setting.status.conceded", "已展开，但窗口宽度不足，第四栏暂时让位给会话侧边栏", "Expanded, but the frame is too narrow for both columns; the fourth region is conceded");
      } else if (region.workspaceId === undefined) {
        statusText = localized(t, "setting.status.none", "当前会话不属于任何工作区", "The current session belongs to no workspace");
      } else {
        statusText = localized(t, "setting.status.on", "已展开：显示当前工作区的工作台", "Expanded: shows the current workspace's workbench");
      }

      const Switch = primitives && primitives.Switch;
      const control =
        Switch != null
          ? h(Switch, {
              checked: enabled,
              disabled: !forkPresent,
              label: title,
              onChange: (next) => setShown(next === true),
            })
          : h(
              "button",
              {
                type: "button",
                "aria-pressed": enabled,
                disabled: !forkPresent,
                onClick: () => setShown(!enabled),
              },
              enabled ? "On" : "Off",
            );

      return h(
        "div",
        { className: "wsr-setting-row", "data-workspace-region-setting": true },
        h("style", null, settingsStyle()),
        h(
          "div",
          null,
          h("div", { className: "wsr-setting-title" }, title),
          h("div", { className: "wsr-setting-desc" }, description),
          h(
            "div",
            { className: forkPresent ? "wsr-setting-status" : "wsr-setting-hint" },
            statusText,
          ),
        ),
        control,
      );
    }

    /* ------------------------------------------------------------------ *
     * Plugin body                                                           *
     * ------------------------------------------------------------------ */

    /**
     * Required services (cordis fiber inject — the loader passes all module
     * exports as an object plugin). workspaces / uiSession / sessions / layout
     * are late-bound through ctx.get: they may be provided after this fiber
     * activates. `remote` + `remote.workspaceFiles` are declared so the guarded
     * facade admits the nested property access the file page performs.
     * Native open/reveal moved from `remote.session` to `remote.desktopFiles`
     * in DSH v0.2.3-alpha.3 (openWorkspacePath → desktopFiles.open).
     */
    const inject = ["slots", "locale", "shortcuts", "remote", "remote.workspaceFiles", "remote.desktopFiles"];

    let globalErrorHooksInstalled = false;
    /**
     * Uncaught errors outside a React boundary still must leave a trail. This
     * runs BEFORE any registration so an early failure is captured too.
     */
    function installGlobalErrorHooks() {
      if (globalErrorHooksInstalled) return;
      globalErrorHooksInstalled = true;
      try {
        if (typeof window !== "undefined" && window !== null && typeof window.addEventListener === "function") {
          window.addEventListener("error", (event) => {
            reportClientError("window.error", (event && event.error) || (event && event.message) || "window error");
          });
          window.addEventListener("unhandledrejection", (event) => {
            reportClientError("window.unhandledrejection", event && event.reason);
          });
        }
      } catch (_unavailable) {
        /* non-browser host: diagnostics are optional */
      }
    }

    /**
     * The registered entry point. Every initialization step below runs inside
     * this safety net: a failure is logged (localStorage + host log + console)
     * and the rest of the application keeps booting. The plugin is additive —
     * it must never be the reason the tool cannot start.
     */
    function apply(ctx) {
      diagWrite({ boot: true, bootAt: Date.now() });
      installGlobalErrorHooks();
      try {
        return applyUnsafe(ctx);
      } catch (error) {
        reportClientError("apply", error);
        return undefined;
      }
    }

    /** Register one slot seat without letting it abort the others. */
    function safeInject(ctx, seat, callback) {
      try {
        ctx.slots.inject(seat, callback);
      } catch (error) {
        reportClientError(`slots.inject:${seat}`, error);
      }
    }

    function applyUnsafe(ctx) {
      // Dictionaries for the locale-bound `t` prop every registered component receives.
      let localeRegistered = false;
      function registerLocale() {
        if (localeRegistered) return;
        const locale = service(ctx, "locale");
        if (locale === undefined || typeof locale.register !== "function") return;
        localeRegistered = true;
        try {
          ctx.effect(() => locale.register(NS, { zh, en }), "dsh-workspace-extsidebar: dictionaries");
        } catch (error) {
          reportClientError("locale", error);
        }
      }
      registerLocale();

      /**
       * The occupant's inject face: the region/tabs/tree sources (→ hooks),
       * the presentation toggle, the tabs committer, and the session opener.
       */
      const occupantFace = () => ({
        hooks: { region: regionSource, tabs: tabsSource, tree: treeSource },
        ctx,
        toggle: (next) => toggleRegion(ctx, next),
        commitTabs: (next) => commitTabs(ctx, next),
        openSession: (sessionId) => {
          const uiWorkspace = service(ctx, "uiWorkspace");
          if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
            try {
              uiWorkspace.openSession(sessionId);
            } catch (error) {
              reportClientError("open-session", error);
            }
            return;
          }
          reportClientError("open-session", new Error("uiWorkspace.openSession is unavailable"));
        },
      });

      /**
       * Fork probe + occupancy: ctx.slots.inject defers this callback until the
       * `workspacebar` seat is declared — which only the four-column fork does.
       * The callback never running IS the fork-absent signal (forkPresent stays
       * false and every surface degrades to nothing).
       */
      safeInject(ctx, "workspacebar", () => {
        try {
          regionSource.set({ ...regionSource.getSnapshot(), forkPresent: true });
          const dispose = ctx.slots.register(
            { name: "workspacebar", locale: NS, inject: occupantFace },
            WorkspaceBarShell,
          );
          checkIntegrity(ctx);
          return dispose;
        } catch (error) {
          reportClientError("workspacebar", error);
          regionSource.set({ ...regionSource.getSnapshot(), broken: true });
          return () => {};
        }
      });

      // Primary toggle entry: the additive footer seat beside Settings.
      safeInject(ctx, "sidebar.footer.action", () => {
        try {
          const shortcuts = service(ctx, "shortcuts");
          const catalog = shortcuts && shortcuts.catalog;
          return ctx.slots.register(
            {
              name: "sidebar.footer.action",
              id: "workspace-extsidebar.toggle",
              order: 10,
              locale: NS,
              inject: () => ({
                hooks: { region: regionSource, ...(catalog ? { shortcuts: catalog } : {}) },
                toggle: () => toggleRegion(ctx),
              }),
            },
            FooterToggleRow,
          );
        } catch (error) {
          reportClientError("footer-entry", error);
          return () => {};
        }
      });

      // Settings row: the enable/disable switch with the fork-required hint.
      safeInject(ctx, "settings.general.item", () => {
        try {
          return ctx.slots.register(
            {
              name: "settings.general.item",
              id: "workspace-extsidebar",
              order: 30,
              locale: NS,
              inject: () => ({
                hooks: { region: regionSource },
                setShown: (next) => toggleRegion(ctx, next),
              }),
            },
            RegionSettingsRow,
          );
        } catch (error) {
          reportClientError("settings-row", error);
          return () => {};
        }
      });

      // Keyboard command: the column's circuit belongs to its occupant (the
      // sidebar.left.toggle / sidebar.right.toggle precedent).
      try {
        const shortcuts = service(ctx, "shortcuts");
        if (shortcuts && typeof shortcuts.register === "function") {
          ctx.effect(
            () =>
              shortcuts.register({
                id: SHORTCUT_ID,
                label: () => {
                  const bound = typeof ctx.locale.bind === "function" ? ctx.locale.bind(NS) : undefined;
                  return localized(bound, "footer.label", "工作区侧边栏", "Workspace Sidebar");
                },
                aliases: ["workspace sidebar", "toggle workspace sidebar"],
                defaults: {
                  "desktop:macos": { code: "KeyW", modifiers: ["primary", "alt"] },
                  "desktop:windows": { code: "KeyW", modifiers: ["primary", "alt"] },
                  "desktop:linux": { code: "KeyW", modifiers: ["primary", "alt"] },
                  "web:macos": { code: "KeyW", modifiers: ["primary", "shift"] },
                  "web:windows": { code: "KeyW", modifiers: ["primary", "shift"] },
                },
                regions: ["page", "editable", "terminal"],
                modals: ["sidebar"],
                resolve: (p) =>
                  p.modal !== null && p.modal !== "sidebar"
                    ? { status: "pass" }
                    : { status: "handled", run: () => toggleRegion(ctx) },
              }),
            "dsh-workspace-extsidebar: toggle command",
          );
        }
      } catch (error) {
        reportClientError("shortcut-register", error);
      }

      // Workspace binding: subscribe the three read-only sources once the late
      // services arrive (width persistence is prop-driven, inside the column).
      let bound = false;
      function setupBinding() {
        if (bound) return true;
        const workspaces = service(ctx, "workspaces");
        const uiSession = service(ctx, "uiSession");
        const sessions = service(ctx, "sessions");
        if (
          workspaces === undefined ||
          workspaces.list === undefined ||
          uiSession === undefined ||
          uiSession.adapter === undefined ||
          uiSession.adapter.current === undefined ||
          sessions === undefined
        ) {
          return false;
        }
        const current = uiSession.adapter.current;
        if (typeof current.getSnapshot !== "function" || typeof current.subscribe !== "function") return false;
        bound = true;

        const stopWorkspaces = workspaces.list.subscribe(() => rebind(ctx));
        const stopCurrent = current.subscribe(() => rebind(ctx));
        const stopSessions = sessions.list.subscribe(() => rebind(ctx));
        ctx.effect(
          () => () => {
            stopWorkspaces();
            stopCurrent();
            stopSessions();
          },
          "dsh-workspace-extsidebar: workspace binding",
        );

        rebind(ctx);
        return true;
      }

      if (!setupBinding()) {
        let attempts = 0;
        const timer = setInterval(() => {
          attempts += 1;
          try {
            if (setupBinding() || attempts > 100) clearInterval(timer);
          } catch (error) {
            clearInterval(timer);
            reportClientError("binding", error);
          }
        }, 100);
        ctx.effect(() => () => clearInterval(timer), "dsh-workspace-extsidebar: binding wait");
      }

      // Re-run integrity once the binding sources exist (the first pass ran at
      // occupancy time, before workspaces/uiSession/sessions were consulted).
      let integrityAttempts = 0;
      const integrityTimer = setInterval(() => {
        integrityAttempts += 1;
        try {
          if (bound || integrityAttempts > 50) {
            clearInterval(integrityTimer);
            if (regionSource.getSnapshot().forkPresent) checkIntegrity(ctx, { assertOwnership: true });
          }
        } catch (error) {
          clearInterval(integrityTimer);
        }
      }, 100);
      ctx.effect(() => () => clearInterval(integrityTimer), "dsh-workspace-extsidebar: integrity wait");
    }

    return {
      inject: inject,
      apply: apply,
    };
  },
});
