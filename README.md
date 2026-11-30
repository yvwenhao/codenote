# CodeNote

CodeNote 给 C 源码加一层独立的阅读笔记。VS Code、CLI 和 MCP 使用同一套源码定位、笔记库与写入规则。

## 在 VS Code 里使用

1. 在 Windows 的本地 VS Code 窗口安装 CodeNote Windows 浮窗 VSIX。它使用本机的 Microsoft Edge WebView2 Runtime。
2. 在打开 C 工程的 VS Code 窗口安装 CodeNote 工作区 VSIX。使用 Remote SSH 时，在对应 SSH 窗口安装工作区包。
3. 从原生 C 源码上的笔记标记或右键菜单打开笔记。每篇笔记是一个独立的 Windows 窗口，顶部是和笔记同色的标题栏，显示当前标题，可以拖标题栏移动，拉四边和四角调整尺寸。浮窗和连线显示在打开它们的 VS Code 窗口上方，切到其他应用时可以被覆盖。最小化编辑器时，已显示的浮窗保持打开。再次点击同一标记可调出原浮窗。双击标题栏或正文关闭，有未保存的草稿时会先确认。
4. 每个浮窗的边框、标题栏圆点与原生编辑器里的行尾箭头用同一种颜色。点击浮窗会高亮它的关联选区。多个浮窗可以同时连到各自的箭头，连线遇到其他浮窗会尝试绕行。箭头被遮住或窗口移到箭头左侧而没有可用路径时，仍可通过颜色辨认位置。
5. 浮窗正文上方显示笔记类型、源码位置和所在库，点击位置可以跳回源码。用工具栏的「阅读 / 编辑」切换 Markdown 编辑与阅读，可以粘贴截图，Ctrl+S 保存。编辑框支持 Ctrl+Z 撤销和 Ctrl+Y 重做。正文以与标题相同的一级标题开头时，阅读时只在顶部显示一次。表格可横向滚动，带 c 标记的代码块有 C 语法高亮，鼠标移到代码块上可以一键复制。以 `> [!NOTE]`、`> [!TIP]`、`> [!IMPORTANT]`、`> [!WARNING]` 或 `> [!CAUTION]` 开头的引用显示为带图标的说明、提示、重要、警告或当心框。「插入函数引用」只列出当前笔记选区内的函数。
6. 在 VS Code 左侧打开 CodeNote 的「浮窗模式」，点击「专注阅读模式」时，所有浮窗正文都切到 Markdown 预览。点回「编辑模式」会恢复各窗口原来的状态和草稿。
7. 「浮窗模式」里的「选区滚出时隐藏浮窗」默认开启。只要一个分屏里还看得到关联选区的一部分，笔记就保持显示。整段滚出或切走源码标签页后，浮窗会隐藏，回到选区时恢复原位置、尺寸和草稿。关闭开关会立即显示已隐藏的浮窗。开关按工作区记忆。源码位置需要重新确认时，浮窗会保留，方便复核。
8. 工具栏右侧的「⋯」菜单可以把笔记迁移到其他库或删除笔记。删除函数笔记前会列出已检查的库与引用。左侧「笔记库」按库和源文件分组列出笔记，标出行号，需要复核的笔记带警告标记。

工作区扩展会在 Windows 浮窗不可用时用侧边笔记编辑器打开，VS Code 的 C 文件保持原生打开方式。

所有 .code_note/ 都使用同一种格式。右击你要管理的目录，选择「初始化 CodeNote 库」。新笔记从源码所在目录向工作区根查找最近的库。已有笔记和引用按原来的 ID 打开。首个笔记保存时如果还没有库，将在工作区根初始化。

将 .code_note/ 作为一个普通目录复制或随仓库管理。CodeNote 比较的是上次确认的源码快照和当前文件内容。删除正文引用只解除该处引用。删除函数笔记时，会先显示扫描过的库和可跳转的引用位置。

## 开发和打包

需要 Node.js 20.19+ 及 pnpm。下列命令在项目根运行。

~~~powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm package:windows
pnpm test:extension
pnpm exec vsce package --no-dependencies --out dist/codenote-0.6.0.vsix
node scripts/package-cli.cjs
~~~

用 VS Code 打开源码目录后可按 F5，在扩展开发宿主中打开一个 C 工程。编译后的扩展及 CLI 都带有 C 解析器和 Markdown 渲染的运行时依赖。

## CLI

CLI 包解压后，Windows 使用 bin/codenote.cmd。Linux 可以执行 sh /安装目录/bin/codenote，或者赋予该文件执行权限并将解压后的 bin 加入 PATH。Linux 启动器先查找 Node.js，也可使用 VS Code Server 自带的 Node。设置 CODENOTE_NODE 可以显式指定兼容的运行时。

在要建库的目录执行 codenote init。对同一目录重复执行会返回已有库。用 --workspace 指定其他操作的工作区根。输出是 JSON，可供脚本和 AI 读取。

~~~text
codenote init
codenote sources --query spi.c
codenote source --file component/spi.c --start-line 19 --end-line 20
codenote locate --file component/spi.c --line 19 --name fcntl
codenote list --status review
~~~

创建时把 source 返回的 sourceRevision 一起提交。更新前用 show 读取笔记，传入该结果的 revision 和 source.sourceRevision。如果源码或笔记已被改动，命令会返回冲突原因或最新版。

~~~text
codenote add-range --file component/spi.c --start-line 19 --end-line 20 --source-revision <源码版本> --body-file note.md
codenote show --library-id <库ID> --note-id <笔记ID>
codenote update --library-id <库ID> --note-id <笔记ID> --expected-revision <笔记版本> --expected-source-revision <源码版本> --body-file note.md
~~~

## MCP 和 SSH

在一个可访问工程的环境中启动 stdio MCP：

~~~shell
codenote mcp --workspace /path/to/code
~~~

桌面 AI 客户端也可以用非交互 SSH 启动远端进程，把安装目录和 C 工作区路径替换为实际路径。下面是通用 stdio 配置的命令和参数，请放入客户端对应的 MCP 配置位置。

~~~json
{
  "command": "ssh",
  "args": ["-T", "yunji", "sh", "/path/to/codenote/bin/codenote", "mcp", "--workspace", "/path/to/code"]
}
~~~

AI 可以先 list_sources 和 read_source，再用 locate_function 查已有函数笔记。get_note 会返回可插到选区 Markdown 中的 inlineReference。同一 C 函数存在多个定义或身份无法确定时，请用户选择目标，然后用 bind_function 建立关联，或用指定候选新建函数笔记。

首版识别 C 源文件、头文件、定义、声明和直接调用。依赖编译配置、函数指针或宏的调用可能需要手动选目标。项目中的 .code_note 可以在可访问的笔记库范围内独立使用，跨库引用暂时找不到目标时会显示相应状态。

## 验证

pnpm test 验证库归属、源码移动和复核、函数身份、迁移、引用删除、写入冲突和真实 stdio MCP。pnpm test:extension 启动隔离的 VS Code 扩展宿主，用测试 C 工程验证界面与存储交互。

node scripts/test-ssh.cjs 可运行 yunji 的接入验收。它读取真实工程中指定的 C 文件，把文件复制到远端临时工程，然后在那里用 CLI 和 MCP 创建和读回笔记。
