# quick-pwsh-mcp

给 AWS Quick 的 **Snow Quick** 代理用的本地 PowerShell 执行器（MCP stdio 服务）。零依赖，只需要 Node.js（>= 18）和 PowerShell 7。

## 为什么需要它

Quick 在你电脑上运行代码时用的是受限沙箱，不能启动外部进程，所以 `git`、`npm`、`pwsh` 都跑不了。这个服务以本地连接器的形式由 Quick 桌面端启动，不在那个沙箱里，代理通过它提供的 `run_pwsh` 工具来执行命令。

## 特性

- 固定以 `pwsh -NoProfile -NonInteractive -NoLogo -ExecutionPolicy Bypass` 启动，不加载个人配置（oh-my-posh 之类不会干扰输出）
- 强制 UTF-8：`[Console]::OutputEncoding`、`$OutputEncoding`、`chcp 65001`、`PYTHONUTF8` 全部统一成 UTF-8，中文不乱码
- 命令通过 `-EncodedCommand` 传入，没有引号转义问题，多行脚本也能直接传
- 关闭分页器和交互提示（`GIT_PAGER=cat`、`GIT_TERMINAL_PROMPT=0`），去掉颜色转义码，避免卡住或输出乱码
- 工作目录限制在 `QUICK_PWSH_ROOTS` 指定的根目录内（默认 `D:\snow-cli`）
- 沿用 Snow CLI 的敏感命令规则：命中就拦截，必须带 `confirmed=true` 才会执行
- 支持超时（超时会用 `taskkill /T` 结束整个进程树）和输出截断（保留开头和结尾）
- 返回退出码、耗时、stdout、stderr；退出码非 0 或超时会标记为错误

## 1. 自检

在 PowerShell 里运行：

```powershell
cd D:\snow-cli\tools\quick-pwsh-mcp
node selftest.mjs
```

预期结果：

- 能看到 pwsh、git、node 的版本，中文那一行显示正常
- 「退出码透传」那一项显示 `exit_code: 3`
- `git reset --hard` 显示「已拦截」
- `C:\Windows` 显示「已拒绝」

如果提示没找到 pwsh，把 `QUICK_PWSH_EXE` 设成 pwsh.exe 的完整路径，比如 `C:\Program Files\PowerShell\7\pwsh.exe`。

## 2. 在 Quick 里添加为本地连接器

打开 Quick 桌面端 → Customize → Connectors，添加一个本地 MCP 连接器（stdio），参数这样填：

| 项 | 值 |
|---|---|
| 名称 | `quick-pwsh` |
| 命令 | `node`（找不到的话填完整路径，如 `C:\Program Files\nodejs\node.exe`） |
| 参数 | `D:\snow-cli\tools\quick-pwsh-mcp\server.mjs` |
| 环境变量（可选） | `QUICK_PWSH_ROOTS=D:\snow-cli`，多个目录用 `;` 分隔 |

如果界面要求填 JSON 配置，用这段：

```json
{
  "mcpServers": {
    "quick-pwsh": {
      "command": "node",
      "args": ["D:\\snow-cli\\tools\\quick-pwsh-mcp\\server.mjs"],
      "env": {
        "QUICK_PWSH_ROOTS": "D:\\snow-cli",
        "QUICK_PWSH_TIMEOUT_MS": "120000"
      }
    }
  }
}
```

保存时可能会弹出系统对话框，让你确认这条本地命令，同意即可。连接器状态变成可用后，再到 Snow Quick 代理的能力里把这个连接器勾上。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `QUICK_PWSH_EXE` | `pwsh`（找不到时回退到 `powershell.exe`） | pwsh 可执行文件 |
| `QUICK_PWSH_ROOTS` | `D:\snow-cli` | 允许的工作目录根，多个用 `;` 分隔 |
| `QUICK_PWSH_TIMEOUT_MS` | `120000` | 默认超时，单次调用最多可以设到 600000 |
| `QUICK_PWSH_MAX_OUTPUT` | `60000` | stdout、stderr 各自最多返回的字符数 |

## 安全提示

- 这个服务能以你的用户权限执行任意命令。只有 `QUICK_PWSH_ROOTS` 和敏感命令规则这两层限制，算不上真正的隔离。
- 敏感规则是基于正则匹配的，可以被绕过（比如用变量拼接命令）。建议在 Quick 里给这个连接器的工具保留执行审批，或者打开 Smart approvals。
- `git rebase`（包括 `--continue` 和 `--abort`）和 `git rm -r` 也会被拦截，这是有意保留的保守规则。
- 仓库的 `npm test` 会对整个目录跑 prettier，可能会检查到这个文件夹。不想被检查的话，把 `tools/` 加到 `.prettierignore`，或者把这个文件夹移到仓库外面（记得同时改连接器里的参数）。
