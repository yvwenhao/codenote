# CodeNote 开发交接

交接日期为 **2026-11-30**。代码仓库在 `D:\CodeNote`，分支为 `main`。最近的版本是 **0.6.0**。0.5.0 重做了笔记界面，0.6.0 把浮窗的系统标题栏换成自绘标题栏，并增强了 Markdown 渲染（见下文“0.5.0 与 0.6.0 界面”）。窗口归属和层级逻辑仍是 **0.4.6**（提交 `a272cc2`）的实现。用户做这个工具，是为了在阅读别人的 C 工程时，把查到的函数用法和对具体代码的理解写在源码旁边，下次读到同一处就能找回来。

**接手后第一件事是完成真实 SSH 窗口的浮窗验收。** 本机 Windows 浮窗扩展和 `yunji` 工作区扩展目前都装的是 0.4.6，0.6.0 的两个 VSIX 已打包，尚未安装。11 月 27 日的自动化回归已通过，当天的桌面操作在新版现场点击前由用户停止。目前还缺用户日常窗口中实际看见笔记正文的确认。

版本提交沿用 @AGENTS.md 中的约定。每次完成一个版本并验证后，使用已配置的 `ywh <2227158009@qq.com>` 提交到本地 Git。当前仓库没有配置 Git 远端。日常操作和安装说明见仓库的 [README.md](README.md)。

## 在 yunji 验收浮窗

1. 在 VS Code 的 **SSH: yunji** 窗口打开工作区 `/home/xinje/ywh/code`，进入 `Component/App/XJ_HBUS/XJ_HBUS.c`。搜索 `HbusIolinkReadHandle` 的定义，交接时位于第 1539 行。这篇函数笔记的源码状态已核对为 `ok`。
2. 点击函数上方带“工作区库”的 CodeNote 入口。应直接看到浮窗正文。拖动并调整窗口大小，再点击同一个入口，应调出同一个窗口。点击浮窗时，对应函数应轻微高亮，彩色连线应接到首行代码末尾的同色箭头。
3. 切到另一个普通应用，用它盖住笔记，再切回 VS Code。浮窗应回到对应编辑器上方。这个场景可以同时检出“全局置顶”和“浮窗被编辑器盖住”两种回归。
4. 左侧 **CodeNote → 浮窗模式 → 选区滚出时隐藏浮窗** 默认开启，按工作区保存。只要任一分屏还能看见选区的一部分，浮窗就保留。让整段代码离开所有可见分屏，再滚回来，应在原位置、原尺寸恢复。关闭开关应立即显示已隐藏的笔记。源码位置有待确认时，浮窗保留以便复核。测试草稿时用临时工程，检查文字、编辑状态和撤销历史。

用户确认 **0.4.4 点击入口后看不到浮窗，退回 0.4.3 即可打开**。0.4.4（`8d03eea`）取消全局置顶后，另一个进程里的编辑器重新排列窗口时可以把已创建的笔记盖住。随选区滚动隐藏是在 0.4.5（`9230f7a`）引入的。0.4.6 通过 Win32 的 `GWLP_HWNDPARENT` 把笔记和连线各自归到对应的 VS Code 顶层窗口，显式点击会重新显示并抬起原浮窗。

如果现场仍然看不到正文，先记录用户点的是哪个源码入口、是否出现箭头或侧边笔记面板，以及两个宿主加载的版本。Windows 侧看“输出 → CodeNote Windows”和 `CodeNote.Float.exe` 的实际路径。SSH 侧看 `~/.vscode-server/data/logs/` 下对应会话的 `exthost*/remoteexthost.log`。只有箭头时，重点检查 `ShowNote`、窗口归属和 `windowVisible`。侧边面板是 Windows 浮窗不可用时的内置后备入口。

## 用户已经定下的行为

- **首版服务于 C 工程的 `.c` 和 `.h` 文件。** 源码保留在 VS Code 原生编辑器中。选中几行可写选区笔记，选中函数名后右击可写函数笔记。长正文支持 Markdown 表格、C 代码高亮和粘贴截图。可多开浮窗，拖标题栏移动，拖边框缩放。标题栏省去关闭按钮，双击标题栏或普通正文关闭，有未保存的草稿时先确认。
- **函数笔记可在多个调用处复用。** 写选区笔记时，作者在正文光标处插入函数引用，候选来自这段选区里的函数。点开即可读写同一份函数笔记。删除正文入口只解除这一处引用。删除整篇函数笔记前展示可访问库中的引用位置，确认后清空正文并保留函数身份。整体讲解路线已有实例，见下文的 HBUS 总览。
- **编辑模式和专注阅读模式对已打开的所有浮窗即时生效。** 专注模式只显示渲染后的正文，切回后恢复各自的编辑状态和草稿。Markdown 编辑支持 Ctrl+Z 和 Ctrl+Y。
- **每个 `.code_note/` 都按同一规则管理。** 在目标目录执行 `codenote init` 可建库，重复初始化返回原库。新笔记默认就近保存，首次保存且沿途没有库时可在工作区根建库。后加嵌套库时，已有笔记和引用继续按原库 ID 打开。各个 C 子工程可以独立使用 Git，CodeNote 自行检测源码变化。
- **源码变化和笔记写入冲突分别处理。** 锚点保存相对路径、原选区、原文、前后文和源码摘要。位置移动且匹配可靠时跟随原片段，内容变动、歧义或文件缺失时提供源码差异及手动重新关联。多个候选 C 实现由用户选择。笔记在浮窗编辑期间被另一个客户端更新时，先并排对比磁盘最新版与草稿，再手动合并。

## 0.5.0 与 0.6.0 界面

用户觉得 0.4.x 的界面难看，0.5.0 在不改消息协议和窗口层级的前提下重做了界面。两个扩展分别升级都能互相配合。

- 浮窗和侧边面板共用一套界面。头部第一行显示笔记类型、源码位置和所在库，点击位置跳回源码，第二行是标题。正文如果以和标题相同的 `# 标题` 开头，阅读模式下只在头部显示一次，专注阅读模式照常显示。
- 工具栏有「阅读 / 编辑」分段切换、编辑时的「插入函数引用」、未保存提示和保存按钮。迁移和删除收进右侧「⋯」菜单。主文档的工具栏在滚动时吸顶。
- 待复核、写入冲突、删除确认和无法展开的引用都显示为带图标的提示卡片。保存结果和错误改成底部 Toast，点击即可关闭。
- 每个浮窗用自己的主题色标出类型圆点、函数引用标签和展开的函数笔记边框，和窗框、行尾箭头同色。侧边面板用 VS Code 的焦点色。
- 侧栏「笔记库」按库 → 源文件 → 笔记分组，显示篇数、行号和待复核数量。CodeLens 保留「工作区库」字样，函数笔记换成函数图标。
- 行尾箭头只改了头部，改为圆角，箭身 `M9 5h17v6H9Z` 和深蓝凹槽没动。新旧两种造型都在 Edge 里按 1×、1.25×、1.5×、1.75×、2× 缩放和四种编辑器排版栅格化，再交给 `ArrowMarker.FindIn` 识别，两者结果一致。

用户随后指出，想美化的是窗口本身。0.6.0 因此只改了窗口外观，窗口样式和归属代码没有动。

- 浮窗仍用 `SizableToolWindow` 样式，所以工具窗口、Alt+Tab 和窗口归属的行为都不变。`WM_NCCALCSIZE` 让整个窗口都成为客户区，`NoteWindow.OnPaint` 自己画 30px 标题栏、主题色圆点、标题和 1px 主题色边框。标题栏底色是主题色按 15% 混入底色，窗口激活时加深到 24%。`DwmExtendFrameIntoClientArea` 只向底边扩展 1px，用来保住系统阴影。Win11 上由 DWM 自动画圆角。
- `WM_NCHITTEST` 把标题栏判为拖动区域，四边各 5px 判为缩放区域。双击标题栏照旧关闭；双击边缘的消息被吞掉，避免 Windows 把窗口纵向拉满。
- 页面会把当前标题回传给宿主：`desktop-client.js` 在状态变化时发送 `{type:'title'}`，宿主据此更新标题栏，编辑 `# 标题` 后标题栏也会跟着变。只在浮窗里加载的 `desktop/window.css` 会隐藏网页头部的大标题，侧边面板照常显示。
- Markdown 渲染新增 GitHub 风格提示块（`markdown.cjs` 的 core rule `codenote_alerts`）、代码块的语言标签和复制按钮、二级标题前的主题色竖条、无序列表的主题色圆点、外链后的 ↗ 标记，以及中英文自动间距（`text-autospace`）。
- 动手前在本机 Win10 上比较过 7 种无边框做法。去掉系统边框后，只要不做 1px 的 DWM 扩展，阴影就会消失。最后用一个改名为 `Code.exe` 的模拟编辑器驱动真实的 `CodeNote.Float.exe`，做了端到端截图，并检查了命中测试和双击行为。

## 代码从哪里读

下表路径相对于 `D:\CodeNote`。Windows 浮窗扩展的 ID 是 `codenote-local.codenote-windows`（本机 UI），工作区扩展是 `codenote-local.codenote`（Remote SSH 时运行在云机）。Windows 本地配置还登记了 0.4.0 的通用工作区扩展，核对 SSH 工程时应查看 **SSH: yunji** 一栏。

| 要改的行为 | 源码入口与关键关系 |
| --- | --- |
| 点击源码标记、右键操作、侧栏开关 | `src/extension.cjs` 中的 `Controller`。从 `codeLenses` → `codenote.open` → `openRef` → `openNote` → `openInWindow` 跟踪。命令和视图在根目录 `package.json` 注册。 |
| 多窗、高亮、选区和分屏 | `src/desktop-notes.cjs` 的 `DesktopNotes.open`、`findPlacements`、`syncViewport`。发给 Windows 的 `anchor` 消息中，`visible` 表示箭头可见，`windowVisible` 表示笔记应显示。选区部分可见时两者可以不同。 |
| 本机进程与窗口层级 | `desktop/extension.cjs` 接收 `codenote.windows.*` 命令，经标准输入输出传逐行 JSON。`desktop/NativeHost.cs` 管理 WinForms、WebView2 预热和浮窗复用。窗口层级看 `FloatHost.ShowNote`、`Native.SetEditorOwner` 和 `Native.SetViewportVisibility`。自绘标题栏和边框看 `NoteWindow.OnPaint`、`HitTest` 和 `Native.UseDrawnFrame`。 |
| 箭头与连线 | `src/note-markers.cjs` 生成带识别特征的彩色 SVG。`desktop/CodeConnector.cs` 中的 `ArrowMarker` 识别行尾箭头，`CodeConnector` 为多个浮窗分别绘线，并尝试绕开其他卡片。修改箭头造型时需要一起核对识别逻辑。 |
| 草稿、Markdown、引用和复核界面 | `src/panel.cjs` 管理笔记与草稿，`src/markdown.cjs` 用 markdown-it 和 Prism 渲染。`media/panel.js` 处理编辑与撤销，`desktop/desktop-client.js` 对接 WebView2。 |
| 笔记界面的样式 | `media/panel.css` 由侧边面板和浮窗共用，颜色全部取自 `--cn-*` 变量，侧边面板从 VS Code 主题变量派生。`desktop/window.css` 为浮窗覆盖深浅两套 `--cn-*` 取值。`NativeHost.cs` 的 `SendTheme` 把窗口主题色作为 `accent` 发给页面，写入 `--cn-accent`。 |
| 存储、C 函数身份与源码锚点 | `src/core/workspace.cjs` 管选库、引用、迁移、写入和删除。`src/core/storage.cjs` 管格式、库锁与原子写入，`src/core/anchors.cjs` 管源码匹配，`src/core/c-source.cjs` 用 Tree-sitter 解析 C。解析结果按文件和源码摘要复用。 |
| AI 接口 | `src/automation.cjs` 定义共享操作与参数校验，`src/cli.cjs` 和 `src/mcp.cjs` 是 CLI 和 stdio MCP 的入口。VS Code、CLI 和 MCP 共用 `Workspace`。 |

库内 `library.json` 存格式版本和库 UUID，`notes/<UUID>.md` 用两行 `---` 包住 JSON 元数据，后面是 Markdown 正文。附件按需存入 `assets/`。函数链接格式为 `[函数名()](codenote:fn/<库ID>/<笔记ID>)`。迁移可以留下 `redirect` 记录，手动选择函数可生成 `binding` 记录。AI 经 CLI 或 MCP 修改正文，可以沿用锁、版本检查和引用处理。

## 构建与回归

本机核对过 Node.js 24.22.3、pnpm 11.25.0。项目运行时要求 Node.js 20.19 及以上。Windows 打包脚本使用 64 位 .NET Framework C# 编译器，WebView2 SDK 缓存在 `.vscode-test/`。本机安装的 VS Code 为 1.146.0，另有 1.100.3 用于隔离回归。

~~~powershell
Set-Location D:\CodeNote
pnpm install --frozen-lockfile
pnpm build
pnpm test
node scripts/package-windows.cjs --test-connectors
pnpm package:windows
$env:CODENOTE_VSCODE = (Resolve-Path '.\.vscode-test\portable-minimum\Code.exe').Path
pnpm test:extension
$release = (Get-Content -Raw package.json | ConvertFrom-Json).version
pnpm exec vsce package --no-dependencies --out "dist/codenote-$release.vsix"
node scripts/package-cli.cjs
~~~

新机器可省略 `CODENOTE_VSCODE` 那一行，用已安装的 VS Code。集成测试使用临时 C 工程和独立的用户配置。

| 产物 | 使用位置 |
| --- | --- |
| `dist/codenote-windows-0.6.0.vsix` | Windows 本地 VS Code，安装后使用本机 WebView2 Runtime |
| `dist/codenote-0.6.0.vsix` | 打开 C 工程的 VS Code 工作区，当前是 SSH: yunji |
| `dist/codenote-cli-0.6.0.tar.gz` | 运行上面最后一条命令生成，解包到能读取 C 工程的机器，包含 CLI、MCP 和 C 解析器 |

11 月 30 日为 0.6.0 重跑了 19 项 Node 测试、`node scripts/package-windows.cjs --test-connectors`（连线、滚动隐藏和跨进程窗口层级）以及隔离 VS Code 集成测试（`test/vscode.cjs`，新增侧栏分组断言），全部通过。11 月 27 日已通过跨进程窗口层级测试（`test/windows-stacking.cs`）、连线测试（`test/windows-connectors.cs`）和隔离 VS Code 集成测试（`test/vscode.cjs`，覆盖从入口打开、多窗、滚动隐藏和未保存草稿）。集成测试输出应出现 `Two native notes kept their windows and drafts across both panel modes.`。另有 `node scripts/test-ssh.cjs`，会读取真实工程的 C 文件，将写入测试放在云机临时工程内。

## yunji 上的工程笔记

SSH 别名为 `yunji`，工作区根是 `/home/xinje/ywh/code`。`Component`、`HBUS_PLC`、`rootfs`、`SDK`、`Toolkits` 各有自己的 Git 仓库。下面的笔记在根目录 `.code_note/`，库 ID 为 `b86f5a63-c4f6-4d80-b66f-56b49a5ea6e6`。顶层 `code` 目录本身没有 Git 仓库，单独提交某个子工程不会带上根库。

11 月 30 日从实际工程读取到 **44 篇可见笔记，41 篇正常，3 篇待复核**。根库落盘 48 条记录，含 30 条选区、16 条函数（其中 2 条正文为空）及 2 条函数绑定。下表行号是当日的阅读入口，后续按源码匹配结果定位。

| 阅读入口 | 当前源码位置 | 笔记 ID |
| --- | --- | --- |
| HBUS 主站走读，正文含 12 个函数引用，串起 IEC 应用初始化、I/O 配置和 RUN 周期 | `Component/App/XJ_HBUS/XJ_HBUS.c` 第 3092–3098 行 | `ad192a6e-2ee5-4be4-95a0-e234241281b5` |
| `HbusIolinkReadHandle()`，复现浮窗问题的函数入口 | 同文件第 1539–1604 行 | `24e61522-88b3-40bf-8149-162b7571f0b9` |
| 同一物理站先下发参数，再绑定 I/O 地址，正文引用 `WriteModuleCfgParameter` 和 `ConfigCycleDataChannel2` | 同文件第 3334–3350 行 | `2e3664b2-ee38-4f62-bad7-690f1182b500` |
| `AWQSpiOpen()`，早期函数笔记样例 | `HBUS_PLC/hbus/adaptions/platforms/XSF5P/aw_qspi.c` 第 62–102 行 | `29c857fc-7f61-48c3-8ed7-5d5916ba8f23` |

目前待复核的是 `xj_hbus_master__initialize()`、《ModuleVersion 的四个字节在这里交给 IEC》和《把模块描述中的四字节版本带入物理列表》。可以从侧栏“查看待复核笔记”或 CLI 的 `list --status review` 找到它们，查看差异后由用户确认新的关联位置。

## 用 Claude 读写远端笔记

只开发插件时，直接在 `D:\CodeNote` 工作。需要 Claude 读写现场笔记时，把 stdio MCP 运行在能读取工程的 `yunji` 上。本次检查中，非交互 SSH 的 `PATH` 未找到 `codenote`。下面给出一个**可选的版本化安装目录**，已有可用启动器时直接使用其绝对路径。以下命令在本机 PowerShell 运行。

~~~powershell
Set-Location D:\CodeNote
$release = '0.6.0'
$noteInstall = "/home/xinje/ywh/tools/codenote/$release"
$noteCli = "$noteInstall/bin/codenote"
$projectRoot = '/home/xinje/ywh/code'

pnpm build
node scripts/package-cli.cjs
ssh -T yunji mkdir -p $noteInstall
scp ".\dist\codenote-cli-$release.tar.gz" "yunji:$noteInstall/"
ssh -T yunji tar -xzf "$noteInstall/codenote-cli-$release.tar.gz" -C $noteInstall
ssh -T yunji sh $noteCli --version
ssh -T yunji sh $noteCli list --workspace $projectRoot --query AWQSpiOpen
~~~

在装有 Claude Code 的同一个 PowerShell、同一个项目目录中，可登记下列项目私有连接。Linux 启动器会查找 Node 或 VS Code Server 自带的 Node。连接后先调用 `list_libraries`，用上面的根库 ID 核对目标工程。[Claude Code 的 MCP 配置说明](https://code.claude.com/docs/en/mcp)

~~~powershell
claude mcp add --transport stdio --scope local codenote-yunji -- ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes yunji sh $noteCli mcp --workspace $projectRoot
claude mcp get codenote-yunji
~~~

首次读回可调用 `get_note`，预期标题为 `AWQSpiOpen()`。

~~~json
{"libraryId":"b86f5a63-c4f6-4d80-b66f-56b49a5ea6e6","noteId":"29c857fc-7f61-48c3-8ed7-5d5916ba8f23"}
~~~

- **新笔记**先用 `read_source` 取当前源码与 `sourceRevision`。CLI 和 MCP 的输入行号从 1 起，选区两端都包含，单次读取最多 400 行。写选区用 `create_range_note`。写函数先用 `locate_function` 查已有对象，歧义时让用户选候选，再创建或绑定。
- **已有笔记**用 `get_note({libraryId, noteId})` 读取。函数笔记返回的 `inlineReference` 可原样插入选区正文。`update_note` 需要上一次读取的 `revision` 和 `source.sourceRevision`，分别传为 `expectedRevision` 和 `expectedSourceRevision`。遇到冲突先取最新版对比。处理完可再用 `get_note` 回读，并用 `list_references` 核对引用。
