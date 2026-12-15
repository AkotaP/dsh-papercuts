# dsh-papercuts

个人风格的 dsh 补丁集合插件。功能可单独开关，改完立即生效。

设置位于 **设置 → 插件 → dsh-papercuts**：页面顶部按「界面 / 工具与对话 / 宿主与系统」三个标签切换，同系列的选项收在可折叠的分组里。

## 界面

**记住布局宽度**：拖动两侧后记下宽度，刷新、重启、收起再展开时恢复。

## 工具与对话

### PTC 等待时限

PTC 下，`run_code` 的预算默认 120 秒（上限 600 秒），到期会中止整段程序，包括提问/提权这些在其他模式下会一直阻塞的行为。
因此插件摘掉了 PTC 多出来的那道时限，保留工具自己的时限。
可用项：

| 选项 | 对应调用 |
| --- | --- |
| 提问 | `ask_user_question` |
| 提权审批 | `sandbox_permissions` |
| 后台任务等待 | `job_output` |
| Agent 等待 | `wait_agent` |
| 终端等待 | `terminal_send` |

判定靠程序文本里有没有出现这个工具名，代价：

- 用别名或动态拼出的工具名会漏判；
- 任意一项命中，整段程序都不设期限，所以含这些调用的程序里如果有死循环，也不会再被预算掐断；
- 不含这些调用的程序行为不变，仍受 120 秒 / 600 秒预算。

### 输入框按键（默认关闭）

**自定义回车键位**：打开后启用三个回车组合的自定义行为，关闭时完全保持 DSH 原有行为。默认配置为：回车 = 发送，Ctrl+回车 = 换行，Shift+回车 = 插话；每项都可以在「发送 / 换行 / 插话 / 排队」之间选择。

- 发送：普通发送；代理忙碌时沿用 DSH 的「忙碌时回车行为」设置（默认排队）。
- 换行：在输入框当前位置插入换行。
- 插话：代理忙碌时直接插话，空闲时等同发送。
- 排队：代理忙碌时排队到下一轮，空闲时等同发送。
- Ctrl 与 Cmd 视为同一组合；触发菜单（/ 命令、@ 引用等）打开、输入法组词期间、以及带 Alt 或 Ctrl+Shift 的组合仍交给 DSH 原逻辑。
- 换行通过合成 Shift+Enter 走编辑器原生换行，发送/插话/排队通过合成 Enter 走 DSH 自己的提交逻辑，不修改 DSH 本体。

## 宿主与系统

### Windows 沙箱权限修复

**工作区 ACL 修复**：windows-acl 沙箱用一次系统调用同时写目录权限和完整性标签，标签需要 `WRITE_OWNER`。当 workspace-write 的工作区准备失败时，插件会给当前用户在该工作区根补上 `(WO)` 并重试一次。

- 每个工作区每个进程最多一次。
- 修复前把原 ACL 文本存到 `%DSH_HOME%\dsh-papercuts\acl-backups\`。
- 修不了就原样报错。

**Temp 目录修复（默认关闭）**：`%TEMP%` 只给“修改”权限时，沙箱建的私有临时目录也会缺 `WRITE_OWNER`（`WO`），同样会导致工作区准备失败。
打开后插件会给 Temp 根补可继承的 `(OI)(CI)(WO)` 并重试一次；这会作用到整棵 Temp 树，所以默认不打开。

## 健康检查

```
GET http://127.0.0.1:<端口>/dsh-papercuts/health
{"loaded":true,"features":{"layoutMemory":{"half":"client","enabled":true},"aclRepair":{"armed":true,"enabled":true,"repaired":[]},"tempRepair":{"enabled":false,"repaired":[]},"ptc":{"patched":true,"options":{"ask":true,"approval":true,"jobs":true,"agent":true,"terminal":true}},"keymap":{"half":"client","enabled":false,"enter":"send","ctrlEnter":"newline","shiftEnter":"steer"}}}
```

## 安装

> 安装会改 `%USERPROFILE%\.dsh`，确认后再做；装完通常自动重组，不用重启。

仓库：[https://github.com/AkotaP/dsh-papercuts](https://github.com/AkotaP/dsh-papercuts)

**插件页安装**：设置 → 插件 → 添加插件，填仓库地址 `https://github.com/AkotaP/dsh-papercuts`；装完确认 `dsh-papercuts` 为启用状态。

**命令行安装**（非 Desktop profile；Desktop profile 由 Electron 独占，CLI 会拒绝）：

```powershell
dsh plugin --profile <名称> add https://github.com/AkotaP/dsh-papercuts
```

## 本地开发

把仓库目录 link 进 profile：`dependencies` 加 `"dsh-papercuts": "link:<仓库目录>"`，`dsh.profile.bundles` 加 `dsh-papercuts`。包内 `cordis.patch.yml` 已带 insert 行，不要再往 profile patch 里重复加。

```powershell
$repo = "<仓库目录>"
New-Item -ItemType Junction -Path "$env:DSH_PROFILE_DIR\node_modules\dsh-papercuts" -Target $repo
```

改完宿主半（`lib/index.js`）要在 profile patch 里改一下 HMR 标记注释触发热重组，再刷新页面确认。

## 测试

```powershell
node --test --test-isolation=none
```

## 兼容性

- Node.js `>=20`，DSH `>=0.2.3-alpha.2`（`engines.dsh` 会被真实校验）
- 无运行时依赖：宿主半只补丁已挂载的服务，客户端半只用基线模块

## 许可

MIT，见 [LICENSE](LICENSE)。
