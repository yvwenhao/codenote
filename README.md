# CodeNote

CodeNote 给 C 源码加一层独立的阅读笔记。VS Code、CLI 和 MCP 使用同一套源码定位、笔记库与写入规则。

## 在 VS Code 里使用

1. 安装本项目构建的 VSIX，打开本地或 Remote SSH 的 C 工作区。Remote SSH 窗口中需要把扩展安装到对应的远端工作区。
2. 打开一个 C 文件，运行「CodeNote: 打开源码阅读视图」。原生编辑器里的 CodeNote 标记和笔记右键命令也会打开对应源码的阅读视图。
3. 源码区使用 Monaco，可以选择、编辑、查找和保存同一份文件。字体、字号、主题颜色、缩进和折行跟随 VS Code 设置。工具栏的「原生编辑器」可以带着光标回到常规源码编辑。
4. 可以同时打开多张笔记，拖动每张卡片的标题栏即可挪位置。箭头指向关联代码，点击卡片时会淡淡高亮那一段。源码区可以按住 Ctrl+F 查找，按 Ctrl+S 保存。
5. 在卡片里切换 Markdown 编辑与阅读，可以粘贴截图。「插入函数引用」只列出当前笔记选区里出现的函数，选好后从正文入口展开或编辑函数笔记。
6. 卡片工具栏的「删除笔记」可以删除一篇选区或函数笔记。函数笔记删除前会列出已检查的库与引用。
7. 需要复核时可以从活动栏的 CodeNote 打开笔记，对照源码快照、确认候选或重新选区。保存冲突会列出草稿及磁盘中最新的内容，用户手动合并后保存。

CodeNote 源码视图会调用 VS Code 提供的定义、引用、悬停、补全与诊断。某些调试操作和其他扩展的编辑器界面仍从原生编辑器使用。

所有 .code_note/ 都使用同一种格式。右击你要管理的目录，选择「初始化 CodeNote 库」。新笔记从源码所在目录向工作区根查找最近的库。已有笔记和引用按原来的 ID 打开。首个笔记保存时如果还没有库，将在工作区根初始化。

将 .code_note/ 作为一个普通目录复制或随仓库管理。CodeNote 比较的是上次确认的源码快照和当前文件内容。删除正文引用只解除该处引用。删除函数笔记时，会先显示扫描过的库和可跳转的引用位置。

## 开发和打包

需要 Node.js 20.19+ 及 pnpm。下列命令在项目根运行。

~~~powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:extension
pnpm exec vsce package --no-dependencies --out dist/codenote-0.2.0.vsix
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
