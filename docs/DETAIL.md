# 任务栏重启按钮

给 DeepSeek Harness 的托盘图标右键菜单加一条 **重启**，一键重启整个桌面应用。

## 用法

1. 装好插件后重启一次 DeepSeek Harness（托盘菜单在应用启动时构建，必须重启才会读到新菜单）。
2. 在任务栏右下角的托盘区找到 DeepSeek Harness 图标，右键。
3. 菜单变成：**打开应用 / 重启 DeepSeek Harness / 退出应用**。点「重启」即完整重启（保留 DSH 的退出流程，不会弹出退出确认）。

窗口最小化到任务栏后，托盘图标依旧可用；点它右键即可重启，不必先切回窗口。

## 为什么需要打补丁

托盘菜单是 Electron 主进程里的静态代码（`app.asar` 内 `lib/main.js` 的 `DesktopTray#relabel`），而 DSH 插件运行在 Host 子进程里——那是一个纯 Node 进程，拿不到 Electron 的 `Tray` / `Menu` / `app.relaunch` 接口，也没有向主进程请求重启的 IPC 通道。所以插件无法在运行期"扩大"菜单，只能改写那段菜单模板本身。

改写方式是**等长就地替换**：`app.asar` 的文件头按 offset/size 索引每个文件，改变 `lib/main.js` 的字节数就要重写整个约 200 MB 归档；替换成等长字节则所有偏移保持有效，写入是一次性的、可逆的定点写。补丁只改托盘菜单模板，不触碰其他逻辑。

插件在每次 Host 启动时检查一次：菜单里已有「重启 DeepSeek Harness」就什么都不做；DSH 升级把 `app.asar` 换成原版后，下一次启动会自动补回。

## 限制

- 仅 Windows：补丁对象是 DSH 桌面版的托盘实现。
- 首次安装或 DSH 升级后的第一次启动，菜单里仍看不到「重启 DeepSeek Harness」，因为当前进程已构建好菜单；**再重启一次**即可。
- 只改托盘图标的右键菜单。任务栏上那个窗口按钮的右键菜单属于 Windows 自己的跳转列表，DSH 未注册 AppUserModelID，插件无法往里面加条目。
- 「重启 DeepSeek Harness」走的是 DSH 自己的重启路径（`app.relaunch()` + 无确认退出），正在进行的会话会随进程一起结束，和手动退出再打开等价。

## 回滚

插件目录里的 `scripts/tray-restart-patch.cjs` 支持三种模式：

- `node scripts/tray-restart-patch.cjs check`：只读检查，输出是否已打补丁、区域字节数、asar 内偏移。
- `node scripts/tray-restart-patch.cjs apply`：打补丁（幂等）。
- `node scripts/tray-restart-patch.cjs restore`：用 `backup/tray-relabel.orig.bin` 里的原始字节还原托盘菜单。

卸载插件不会自动还原补丁；需要恢复原状时手动执行一次 `restore`，再重启 DSH。DSH 升级本身也会覆盖掉补丁。

## 排错

- 插件日志出现「托盘补丁未生效」：多半是 DSH 版本变化导致菜单模板区域定位失败，用 `check` 看 `reason` 字段（`start-mark-not-found` / `end-mark-not-found` 表示模板已改，需要更新补丁脚本的定位标记）。
- 报「找不到可用的独立 Node 运行时」：设置环境变量 `DSH_PLAIN_NODE` 指向一个独立 `node.exe`；Electron 自带的 fs 层不允许把 `app.asar` 当普通文件打开，必须由独立 Node 写入。
