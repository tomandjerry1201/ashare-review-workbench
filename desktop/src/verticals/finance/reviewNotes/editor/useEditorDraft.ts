/**
 * 草稿自动保存 hook：输入防抖约 700ms 后把快照写进 localStorage。
 * 写入失败（隐私模式 / 配额满 / 无 storage）时通过 onError 告知页面，绝不静默假装已保存。
 */
import { useEffect, useRef } from "react";
import {
  createDraft,
  writeDraft,
  type DraftStorage,
  type EditorDraft,
  type EditorSnapshot,
} from "./draft.ts";

export const DEFAULT_DRAFT_DELAY_MS = 700;

export interface UseEditorDraftOptions {
  draftKey: string;
  noteId?: string | null;
  snapshot: EditorSnapshot;
  /** 仅当需要自动落草稿时开启（已改动、没有待处理的恢复条、未在保存中） */
  enabled: boolean;
  delayMs?: number;
  storage?: DraftStorage | null;
  onSaved?: (draft: EditorDraft) => void;
  onError?: (reason: string) => void;
}

export function useEditorDraft({
  draftKey,
  noteId = null,
  snapshot,
  enabled,
  delayMs = DEFAULT_DRAFT_DELAY_MS,
  storage = null,
  onSaved,
  onError,
}: UseEditorDraftOptions): void {
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const storageRef = useRef(storage);
  storageRef.current = storage;

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => {
      const draft = createDraft(snapshotRef.current, noteId, Date.now());
      const result = writeDraft(storageRef.current, draftKey, draft);
      if (result.ok) onSavedRef.current?.(result.draft);
      else onErrorRef.current?.(result.reason);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [draftKey, delayMs, enabled, noteId, snapshot]);
}
