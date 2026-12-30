# UniAI · Windows 预览版

适合 Windows 10 或 11 的 x64 电脑。请使用个人电脑上的本地磁盘。

1. 把整个 ZIP 解压到一个新文件夹，例如 D:\UniAI。保留 app 和 UniAI-Runtime。
2. 双击 UniAI.exe。无需安装 Node.js、Git 或 Codex。不需要管理员权限。
3. 初次试用可以选「离线试用」，输入“创建一个名为「海边」的网页”。看到改动后，先预览，再按提示确认写入。离线演练通过固定规则工作，不会调用 AI。
4. 使用真实模型时打开「订阅登录」，选择对应客户端的「获取并登录」。首次使用会从官方来源下载和校验该客户端，可能需要数百 MB。请在系统浏览器登录自己的账号。服务可用性和额度由订阅方决定。
5. 选择一个单独的本地项目文件夹，输入框下方选择已连接的模型。建议先使用空白测试目录，写入前检查差异。默认需要自己确认写入。

## 窗口和文件

- 任务或登录正在运行时，点关闭会收进托盘。双击托盘图标或再打开一次 UniAI.exe 即可返回。空闲时关闭即退出。
- 应用只监听本机 127.0.0.1 的 4397 端口。请使用独立窗口访问，不需要把端口开放到局域网。
- 在资源管理器地址栏输入 %LOCALAPPDATA%\UniAIWebUI-Next 即可打开本机数据目录。UniAI-Data\projects 存放可读的项目档案。正式工程成果在自己选的目录内。「离线试用」使用 UniAI-Data\practice 下的独立目录。
- 账号、对话、组件与窗口缓存保存在这台电脑上，不通过 GitHub 同步。不要把账号目录或数据目录发给别人。升级时先退出程序，再将新版本解压到新的文件夹。
- 不会扫描或复制 Mac 的资料。Windows 预览版使用独立的账号目录，没有开启复用日常 Codex 登录和查询 Grok 余量。

## 限制与排查

- 预览版没有商业代码签名。请从 https://github.com/Unimend/UniAIWebUI-Next/releases 获取并比对同一版本的 SHA-256。若系统阻止运行，请勿关闭系统安全保护。
- 需要 .NET Framework 4.8 和 Microsoft Edge WebView2 Runtime。如提示缺少 WebView2，请安装微软的 Evergreen Runtime 后重试。
  https://developer.microsoft.com/microsoft-edge/webview2/#download-section
- 项目支持本地文本修改、核对副本、JSON 和 JavaScript 语法检查、HTML 初检与对话内预览。当前不运行工程构建、安装脚本或自定义命令。Windows 客户端使用独立目录与工具限制，不具备 macOS 版的同等进程沙箱。请只用可信的测试工程。
- 如出现端口占用，请先确认是否有其他 UniAI 进程在运行。请勿删改账号和数据库文件来解决启动问题。
