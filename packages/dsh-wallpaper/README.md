# dsh-wallpaper

DSH 壁纸透出插件：把加在 `body` 层的壁纸从主题不透明表面下透出来，可选配置壁纸图与暗纱浓度。纯 CSS 声明式注入——零脚本、零监听器、零 `backdrop-filter`，不引入任何滚动开销。

## 原理

DSH 的 body 壁纸被三层不透明表面盖住：应用框架层、左侧栏列（含内根）与聊天主面板根。它们全部引用两个主题 token 上色，因此只要在 `body` 上覆盖这两个 token 即可一次透出：

```css
body {
  --dsw-alias-bg-base: transparent !important;         /* 框架层 / 聊天面板根 */
  --dsw-specific-sidebar-fill: transparent !important; /* 侧栏列 / 侧栏内根 */
}
```

`!important` 用于压过主题展示器写在 `body.style` 上的内联 token 副本。内容表面（弹窗、输入卡、菜单、按钮）用独立的 elevated/specific token，保持原色不受影响，文字可读性不变。

## 使用

安装并启用后默认即为「只透出」状态（不加图）。两种配置入口：

**第四栏设置页**（推荐，需同时安装本仓主插件 ≥0.9.0）：设置 › 「壁纸」组——「透出页面壁纸」开关与「暗纱浓度」滑条，改动即时生效并随 localStorage 持久化。

**DevTools Console**：

```js
__dshWallpaper.set({ image: 'https:// 或 data: 的壁纸图' }) // 加壁纸（file:// 在桌面端可能被跨源拦截）
__dshWallpaper.set({ veil: 0.4 })      // 暗纱浓度 0..1，压暗壁纸提升文字对比
__dshWallpaper.set({ veil: 0 })        // 全透
__dshWallpaper.set({ enabled: false }) // 暂时恢复官方外观（配置保留）
__dshWallpaper.get()                   // 查看当前配置
```

配置持久化在页面 origin 的 `localStorage`（键 `dsh.wallpaper.v1`），刷新与重启后保留；插件卸载即整体移除样式，不残留。

说明：

- 壁纸图建议用与屏幕分辨率相当的 JPEG/WebP（如 1920×1080、几百 KB），避免超大 PNG 的解码与显存开销；`file://` 图在桌面端可能被跨源策略拦截，`data:` 与 `https:` 最稳。
- 想要「暗纱」护眼效果时调 `veil`（如 0.35–0.5）；它是 `z-index:-1` 的静态固定层，只压暗壁纸、不压暗文字。不要用 `backdrop-filter` 毛玻璃方案——大面积模糊随滚动逐帧重算，是卡顿大户。
- 浅色主题下正文是深色文字，建议配浅色调壁纸或适当加 `veil`。

## 安装（手动）

`tools/install.ps1` 目前只管理主插件与四栏 fork，本 bundle 按既有安装形态手动登记（`<profile>` 即 `~/.dsh/profiles/<名字>`）：

1. bundle 目录就位（复制或 junction）：`<profile>\bundles\dsh-wallpaper` → 仓库 `packages/dsh-wallpaper`；
2. `<profile>\node_modules\dsh-wallpaper` junction 到同一目录；
3. `<profile>\package.json`：`dependencies` 加 `"dsh-wallpaper": "link:./bundles/dsh-wallpaper"`，`dsh.profile.bundles` 数组加 `"dsh-wallpaper"`；
4. 完全退出 DSH 后启动，设置 › 插件 应出现「壁纸透出」。

卸载：删除上述两处 junction、移除 package.json 两处登记即可；localStorage 键可在页面 Console 执行 `localStorage.removeItem('dsh.wallpaper.v1')` 清掉。

## 兼容性

token 名是宿主主题系统的公共面（0.2.x–0.3.x 一致），不依赖任何构建哈希类名；裸布局与本仓四栏 fork 布局均已在 DSH 0.3.0-rc.4 隔离实例实测。若未来宿主改主题变量名，最坏退化为「透出不生效」，不产生其他影响。

## 第四栏

第四栏（工作区扩展侧边栏）是跨源 iframe/webview——独立合成表面带不透明底，主文档的透明化天然穿不进去。插件会把壁纸状态经 `dsh-wallpaper-change` 事件告知薄壳，薄壳将壁纸图与几何参数转发给独立 UI，由第四栏文档**自绘同一张图的对应切片**（无缝续接），面板转 62% 半透明。该能力需要本仓主插件 ≥0.9.0（含 `wallpaper` context）与 dsh-wallpaper 同时安装；只装其一则第四栏维持原外观。
