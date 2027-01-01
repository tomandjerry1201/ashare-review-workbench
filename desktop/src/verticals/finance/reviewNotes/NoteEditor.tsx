/**
 * 兼容旧导出：复盘笔记编辑已改为独立页面 `/review-notes/new` 与 `/review-notes/:id/edit`。
 *
 * 旧的弹框实现与 modal/overlay 已移除；`NoteEditor` 现在就是独立编辑页组件，
 * 由 router 直接挂载，不再是列表页里的弹窗入口。
 */
export { ReviewNoteEditor as NoteEditor } from "@/pages/ReviewNoteEditor";
