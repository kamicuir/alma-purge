# Alma Purge（规则集管理器）

参考 GitHub 上 [dsh-purge](https://github.com/HimLeoing/dsh-purge)（原作者
[@YuJunZhiXue](https://github.com/YuJunZhiXue)，1.6.0 起由
[@HimLeoing](https://github.com/HimLeoing) 维护，MIT）的**提示词层架构**，
用 Alma 官方插件 API 重新实现的一份 Alma 插件。

## 与 dsh-purge 的功能对照

| dsh-purge (DSH) | Alma Purge |
| --- | --- |
| 自定义系统提示词挂到每个会话 | ✅ 规则集提示词经 `chat.message.willSend` 注入（默认每会话首条注入一次，可改为每条） |
| 按模型替换人设/限制句 | ✅ 按模型 ID 精确匹配或 `prefix*` 前缀模式替换提示词，空字符串 = 该模型不注入 |
| Apply / Revert / Save / Uninstall 四个动作 | ✅ 应用 / 还原 / 保存 / 清理（清理清空插件数据；彻底卸载在 Alma 设置中移除，插件 API 不提供自卸载） |
| 多个规则集（AGENTS.md / CLAUDE.md sets） | ✅ 多规则集：新建、切换、删除、JSON 导入/导出 |
| `/purge`、`/rules` 命令 | ✅ 14 个命令面板命令（`Alma Purge: …`） |
| MCP 工具 `purge_status/apply/revert` | ✅ 模型工具 `purge_status`、`purge_apply`、`purge_revert`、`purge_save_prompt`、`purge_rules`、`purge_reset_injection` |
| 状态展示（分组补丁状态） | ✅ 状态栏 `Purge: ON/OFF · 规则集名` + 状态命令/工具（注入次数、未保存修改、覆盖配置是否合法） |
| 重启后自动复查/重应用 | ✅ 状态持久化在插件存储，Alma 重启后自动恢复应用状态 |
| 引擎层补丁：沙箱升级放行、审批自动授予、文件观察策略放行、关闭重复调用守卫 | ❌ **不做**。Alma 插件 API 没有受支持的宿主源码补丁面；本插件不修改 Alma 宿主、不自动批准、不提升沙箱权限。重复调用守卫反而是**开启**的：连续完全相同的工具调用超过上限会被拦截（可在设置中关闭） |
| 红队模式预设（19 个插件） | ❌ 不做。不内置任何破甲/越狱提示词，默认规则集只是一段普通的严谨工作要求；注入的文本完全由用户自己编写 |

## 安装

把整个 `alma-purge` 文件夹复制到 Alma 的插件目录：

- **macOS**：`~/Library/Application Support/Alma/plugins/alma-purge/`
- **Windows**：`%APPDATA%/Alma/plugins/alma-purge/`
- **Linux**：`~/.config/Alma/plugins/alma-purge/`

然后打开 Alma → **设置 → 插件**，启用 **Alma Purge**（或点 Refresh 后启用）。
必需文件只有 `manifest.json` 与 `main.js`，其余为源码与文档。

> 注意：Alma 插件运行在 Alma 进程内、拥有与你相同的访问权限，权限声明不是沙箱。
> 只安装你信任来源的插件。本插件不访问网络、不执行 shell、不读写工作区文件。

## 用法

1. **设置 → Alma Purge** 里编辑「提示词」；需要按模型区分时，编辑
   「模型覆盖」JSON，例如：

   ```json
   {
     "gpt-5": "面向 GPT-5 的规则……",
     "deepseek-*": "面向 DeepSeek 系列的规则……",
     "some-model": ""
   }
   ```

2. 命令面板运行 **Alma Purge: 应用规则集** —— 保存当前提示词并启用注入，
   同时拍下应用前快照。
3. 之后每个新会话的首条消息前会自动加上：

   ```
   [Alma Purge · 用户规则集「默认规则集」]
   <你的提示词>
   [/Alma Purge]

   <你的原消息>
   ```

   注入是可见的（它改的是首条用户消息），不是隐藏的系统提示词。
   想让已有会话重新注入，运行 **重置注入记录**。
4. **保存**只把设置里的提示词落盘到当前规则集，不改变启用状态；
   **还原**恢复应用前的设置与规则集内容并停止注入；
   **清理**清空全部规则集、设置与统计（需二次确认）。

### 命令一览

应用规则集 / 还原到应用前 / 保存提示词 / 切换应用·还原 / 查看状态 /
编辑提示词 / 规则集管理 / 新建规则集 / 切换规则集 / 删除规则集 /
重置注入记录 / 导出规则集 (JSON) / 导入规则集 (JSON) / 清理全部数据

导入不会自动应用：导入后先检查内容，再手动「应用」。

### 模型工具

模型可调用 `purge_status`、`purge_apply`、`purge_revert`、
`purge_save_prompt`、`purge_rules`（list/create/activate/delete）、
`purge_reset_injection`。这些工具只影响本插件的规则注入，
不改变 Alma 的审批、沙箱或宿主策略。

## 设置项

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `almaPurge.enabled` | `false` | 是否启用注入（应用/还原会自动开关） |
| `almaPurge.prompt` | 空（首次启动填入默认规则集） | 当前规则集提示词 |
| `almaPurge.modelOverrides` | `{}` | 按模型覆盖的 JSON |
| `almaPurge.injectionMode` | `first` | `first` 每会话一次 / `every` 每条消息 |
| `almaPurge.repeatGuard` | `true` | 重复工具调用守卫 |
| `almaPurge.repeatLimit` | `3` | 连续相同调用上限（1–20） |
| `almaPurge.auditTools` | `true` | 本地审计日志（工具名+时间，最多 100 条） |

## 开发

```bash
bun build main.ts --target=node --format=esm --external zod --external electron --outfile main.js
node test/plugin.test.mjs
```

`main.ts` 是源码，`main.js` 是随包分发的编译产物（与 Alma 自带 Bun 编译方式一致）。
测试用 mock 的 PluginContext 直接驱动编译产物，覆盖应用/注入/按模型覆盖/
保存/还原/规则集增删切换/重复守卫/导入导出/清理。

## 许可

MIT。架构灵感与署名见 [NOTICE.md](NOTICE.md)；本插件未包含 dsh-purge 的
任何源码、补丁表或内置提示词文本。
