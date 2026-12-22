# P2-05 独立笔记页交接

`GET /v1/notes` 返回全库或按 `bookId` 筛选的笔记，支持 `noteKind`、`category`（含 `uncategorized`）、`hasBody`、`anchorStatus` 和 `q`。结果含书名、章节信息、`chapterStartPage`、匹配片段及 P2-04 `NOTE_SELECT` 映射出的 `aiDraft`，按书、章和书内位置排序。搜索仅在本地 SQLite FTS 与本地安全回退执行，正文和引文均参与匹配，不触发联网或 AI 服务。

前端复用 `ReaderNoteCard` 及其编辑、分类、草稿折叠、删除撤销和重定位行为。`notesClient.listNotes(query)` 用于过滤列表。应用或笔记页切换到离线只读时，取消所有尚未发出的笔记写入并释放对应的删除占用。重新连线只接受新操作，已经发出的请求仍可确认。HTTP 状态错误不会切换成离线模式。

同源窗口分别跟踪登录和缓存会话。手动清空离线缓存时，已入队的在线编辑继续保存，当前页面仍显示删除结果、五秒撤销入口和操作错误。退出登录会使待发写入和旧页面回调失效。清空和登出均先移除缓存会话标记，再销毁 IndexedDB。写入触发的整书读取和页面自动刷新沿用操作开始时的缓存会话，清空后无法回填旧数据，主动重新浏览可重新缓存。

独立笔记页通过同源 `BroadcastChannel` 和独立的空 IndexedDB 数据库监听登出。登出时删除该空库，持有连接的窗口通过 `versionchange` 取消原登录的队列、刷新与回调。空库不存放用户内容，手动清理离线缓存不会触发此通知。`localStorage` 读写能力变化只影响缓存。原页面收到登出通知后收起编辑器，点击「重新加载笔记」会在原路由重新检查登录并读取最新正文。

排队写入或无法接收广播时，保存和删除在发送前检查服务端登录状态，检查返回后仍须通过原登录的取消信号。检查失败或两种登出通知都不可用时停止写入并提示操作未确认。删除成功立即更新卡片和撤销入口，撤销沿用原登录信号和删除令牌，无需等待会话查询或快照。`DELETE` 的 HTTP `Date` 与 `undoExpiresAt` 使用同一服务端时钟，客户端以五秒为上限，并扣除从请求开始到展示的耗时。最终是否过期由服务端裁决。

保存成功后，`notesClient.listBookNotes` 独立读取整书快照，撤销无需等待快照返回。页面刷新可单独取消。笔记页和阅读器在发起整书读取时通过 Web Locks 串行递增同源 `localStorage` 计数器，取号后立即释放锁。计数器不含书籍标识或笔记内容。每本书的快照与序号在同一 IndexedDB 读写事务中比较和写入，只有成功提交的较新快照才会淘汰较早的响应。浏览器无法校验会话或取得共享序号时跳过笔记快照写入，在线阅读和保存仍可用。

阅读器的新增、编辑、重绑、删除和撤销成功后，沿用进入该书时的缓存会话异步读取整书。局部 `setNotes` 仅更新页面，不再复用首次读取的票据提交数组。分类轮询同样提交带原始读取票据的完整服务端结果。`notesClient.readNoteSnapshot` 统一负责申请票据、等待共享序号和发起读取，各页面继续分别校验页面归属及响应时序。

P2-07 的笔记定位可使用 `buildBookReadHashUrl(bookId, page, noteId)`，例如 `#/books/book_123/read?page=8&noteId=note_456`。引用范围定位可使用 `buildBookReadHashUrl(bookId, page, undefined, { startOffset, endOffset, layerType })`。定位目标经过当前书籍、页码、笔记和锚点校验，只有读取器确认文本范围后才显示约 2.5 秒脉冲。失效锚点回退章节起始页并提供侧栏重绑入口。

共享契约定义位于 `packages/shared/src/note-contracts.ts` 与 `packages/shared/src/reflective-contracts.ts`，API 参数序列化由 `buildNotesRoute` 负责。`packages/shared/src/retrieval-domain.ts` 提供命中范围和片段。无 AI 回复筛选或标记，符合 D39。
