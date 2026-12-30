import {join} from 'node:path'
import {check} from '../src/common.js'

// A closed list. No repository traversal, client files, conversation DB,
// practice project, Finder output, sample ledger, tests or installation state.
const group=(base,names,ext='')=>names.trim().split(/\s+/).map(name=>base+'/'+name+ext)
export const top='UniAIWebUI-Next'
export const component='UniAI-Runtime'
export const managed='codex/darwin-arm64/CodexCLI.app/Contents'
export const binary=managed+'/MacOS/codex'
export const files=Object.freeze([
  'scripts/setup-grok.js','scripts/grok-download.js','scripts/migrate-layout.js',
  ...group('src','web daemon common installation managed-codex native-paths night-viewer verify-bundle','.js'),
  ...group('src/runtime','store audit','.js'),
  ...group('src/desk',`activity attachments global-search auto-approval project-jobs broker client-roots context decision delivery finder-render finder handoff
    http input layout ledger lookup manager-actions manager-loop outputs plan project-history project-memory replay report result-record return-materials
    run runtime stage-service stage-summary-plan stage-summary task-pool transcript transport views`,'.js'),
  ...group('src/executor','approval-proof page-check project-dev project-tools project-sandbox project-preview project-snapshot project-unity assets build codex-home codex command commit files manager-proof publish workspace','.js'),
  'src/executor/build-runner.mjs','src/executor/page-check.swift','src/executor/vite-runner.mjs',
  ...group('src/providers','acp codex codex-existing grok-ipc grok-launch grok-protocol grok-runtime grok-usage local-memory local native-isolation native-host login subscriptions subscription-session official options peer','.js'),
  ...group('web','app.js index.html style.css'),
  ...group('web/desk',`archive-ui.js global-search.js global-search.css attachments.js attachments.css project-ui.js project-ui.css client-ui.js subscriptions.js commands.js desk-extra.css desk.css desk.js handoff-ui.js
    index.html live.js markdown.js memory-ui.js outputs.js preview.js ui.js`),
].sort())
export const runtimeFiles=Object.freeze([
  'codex/LICENSE','codex/NOTICE',
  ...group(managed,'CodeResources Info.plist MacOS/codex _CodeSignature/CodeResources embedded.provisionprofile')
].sort())
export const generated=Object.freeze({
  'package.json':JSON.stringify({name:'uniai-webui-next',private:true,type:'module',engines:{node:'>=24'},
    scripts:{web:'node src/web.js',runtime:'node src/daemon.js','verify:bundle':'node src/verify-bundle.js','setup:grok':'node scripts/setup-grok.js','migrate:layout':'node scripts/migrate-layout.js'}},null,2)+'\n',
  'Start.command':`#!/bin/zsh -f
set -eu
cd -- "\${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
if ! command -v node >/dev/null || ! /usr/bin/env -i PATH="$PATH" node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo '请先安装 Node.js 24 或更高版本，或在有相应 Node 的终端中运行 node src/web.js。'
  exit 1
fi
echo '启动完成后请打开 http://127.0.0.1:4397/'
exec /usr/bin/env -i HOME="$HOME" TMPDIR="\${TMPDIR:-/private/tmp}" PATH="$PATH" LANG=en_US.UTF-8 node src/web.js
`,
  'README.txt':`UniAI 本地工作台 · Apple 芯片 Mac

使用 Node.js 24 或更高版本。在自己的专用父目录解压，保持文件夹并排。
UniAIWebUI-Next 放软件，UniAI-Runtime 放受管程序，UniAI-Data 由工作台首次启动时创建。不要将数据打包给他人。
软件包可以单独启动。若要修改工程、进行程序检查或使用 GPT，另解压配套 Codex 运行组件包到同一父目录。
已有分离版数据时，停止 Web 和后台服务后仅更新软件文件夹，保留另外两个目录。
从未分离的 Next 升级时，请先停止旧服务、备份目录、保留原有 .local、vendor、dist 和 UniAI 档案。
将软件包文件更新到原软件目录，在其中运行 npm run migrate:layout -- --check，再运行 npm run migrate:layout。
不要预先解压运行组件包或合并两套数据。迁移成功后再启动工作台。
先打开 Start.command 或进入解压目录运行 node src/web.js，再访问 http://127.0.0.1:4397/ 。
已有工作台使用此端口时，另一个实例不会替换它。不要把新包覆盖到正在使用的目录。
可执行 node src/verify-bundle.js 复核同级运行组件的完整性和签名。

安装运行组件后，无需登录即可使用离线演练。点「离线试用」创建练习项目，发送“创建一个名为「山间小屋」的网页”。
先查看差异，再决定是否批准。管家和助手由本机模拟，工程执行器实际运行，批准后会改动当前工程。
可以再发送“把标题改为「晚风」”，也可以讨论“给出一个配色方案”和“以后统一按这个方案做”。

在左侧「订阅登录」连接账号，完成后选择对应客户端。发送会使用该客户端的订阅。
Codex 可选「复用现有登录」，由官方程序核对本机 ChatGPT 账号。只开临时线程，Next 保存对话。
临时线程退出后从本机记录交接。选「停用复用」不会退出原账号。需要持久原生线程时用独立登录。
Gemini 需要已核签的 Antigravity CLI 1.6.3。可选 Grok 需在本解压目录执行 npm run setup:grok。
Grok 安装在同级 UniAI-Runtime/grok，使用 Grok Build 官方登录。两者都不用打开桌面应用。
已连接的 Grok 可在「订阅登录」里点击「查余量」核对套餐和超额计费状态。此包不复制个人客户端的登录。
工作成果放在所选工程。原文和项目记忆从本机记录生成，点「访达档案」查看。
每个项目一份项目记忆，按本地日期和对话查看管家与助手回执。不要把口令发进对话。
浏览器断开不影响已受理的任务。终端结束 Web 网关后，独立 Runtime 仍可保留。
本地数据保存在 UniAI-Data。projects 是访达项目档案，database 是工作台记录，accounts 和 sessions 分开保存原生登录及会话。
在项目设置选择是否让独立 AI 审批写入，以及是否允许管家在工程副本中运行测试。联网安装始终需要你单独确认。
工程工具的浏览器验收需要 Xcode 命令行工具及图形桌面，C# 检查需要兼容的 Unity 编辑器。可用 ⌘ K 搜索对话。
实际交付文件仍在你选择的工程目录。程序包和运行组件包均不含工作台数据。
官方程序授权文件见 UniAI-Runtime/codex/LICENSE 和 UniAI-Runtime/codex/NOTICE。
`
})
export const manifest=Object.freeze([...files,...Object.keys(generated)].sort())
export function member(name,scope=top) {
  check((scope===top ? manifest : scope===component ? runtimeFiles : []).includes(name) && !name.split('/').some(part=>!part || part[0]==='.' || !/^[a-z0-9_.-]+$/i.test(part)),
    '未获准的发布文件')
  return join(scope,name)
}
