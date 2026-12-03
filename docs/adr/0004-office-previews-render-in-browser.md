# Office 预览在浏览器侧渲染

首版在浏览器中直接渲染 DOCX 和 XLSX，不为旧版 DOC/XLS、PPTX 或其他 Office 格式引入服务端 LibreOffice。这样安装环境不依赖额外系统软件，也避免把用户文件交给外部转换服务；代价是旧版 Office 格式和不支持的格式只能下载后查看。

## Consequences

- 预览组件按文件类型懒加载，避免把大型 Office 解析器放进首屏包。
- 所有 HTML、Markdown 和 SVG 类预览必须先做安全清理，不允许执行文件中的脚本。
