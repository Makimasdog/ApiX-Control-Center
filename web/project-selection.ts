import type { ProjectFilesController } from './project-files.js';

type Choice = 'save' | 'discard' | 'cancel';

export function askToLeave(paths: string[]): Promise<Choice> {
  const dialog = document.querySelector<HTMLDialogElement>('#project-leave-dialog')!;
  dialog.querySelector('p')!.textContent = `当前项目有 ${paths.length} 个文件尚未保存。保存仅写入磁盘，不会暂存或提交。`;
  dialog.querySelector('pre')!.textContent = paths.join('\n');
  dialog.returnValue = 'cancel';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const action = dialog.returnValue;
      resolve(action === 'save' || action === 'discard' ? action : 'cancel');
    }, { once: true });
    dialog.showModal();
  });
}

export function createProjectSelection(options: {
  files: Pick<ProjectFilesController, 'dirtyPaths' | 'saveDirty' | 'setProject'>;
  current: () => string | null;
  available: (id: string) => boolean;
  refresh: () => Promise<boolean>;
  choose: (paths: string[]) => Promise<Choice>;
  apply: (id: string) => void;
  toast: (message: string) => void;
}) {
  let busy = false;
  const { files, current, available, refresh, choose, apply, toast } = options;
  return async function selectProject(id: string, automatic = false): Promise<boolean> {
    if (!id || busy) return false;
    busy = true;
    try {
      const from = current();
      if (!await refresh()) return false;
      if (id === current()) return true;
      if (from !== current() || !available(id)) {
        toast('该请求的项目已不可用。');
        return false;
      }
      const paths = files.dirtyPaths();
      let discard = false;
      if (paths.length) {
        if (automatic) return false;
        const action = await choose(paths);
        if (action === 'cancel' || !available(id) || current() !== from) return false;
        discard = action === 'discard';
        if (!discard && !await files.saveDirty()) {
          toast('未能保存全部文件，已留在当前项目。请检查只读文件、版本冲突或保存错误。');
          return false;
        }
      }
      // 确认与保存期间仍会收到快照。通过最后一次检查后同步提交选择。
      if (current() !== from || !available(id) || !files.setProject(id, discard)) return false;
      apply(id);
      return true;
    } finally {
      busy = false;
    }
  };
}
