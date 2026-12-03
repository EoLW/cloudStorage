# 09: 提供文件预览与流媒体体验

**What to build:** 管理员可以预览常见图片、PDF、媒体、文本、Markdown、DOCX 和 XLSX。视频和音频支持 Range；缩略图异步生成；旧版 Office 和其他格式提供下载回退。

**Blocked by:** 07（实现多文件与文件夹上传控制）

**Status:** resolved

- [ ] 指定支持格式可打开预览，旧版 DOC/XLS、PPTX 等回退为下载。
- [ ] 视频和音频支持 Range、拖动和中断后继续播放。
- [ ] DOCX/XLSX 解析器懒加载，解析失败显示错误且不导致页面崩溃。
- [ ] 图片、视频封面和 PDF 首页通过后台任务生成缩略图，失败时回退到类型图标。
- [ ] Markdown、SVG 和 HTML 类内容经过安全清理，不能执行不受信任脚本。

