/**
 * Stores view state per project, editor group, and file. A file can be shown
 * in multiple groups without the groups overwriting each other's cursor/scroll.
 */
export class EditorGroupViewStateStore<T> {
  private readonly projects = new Map<string, Map<string, Map<string, T>>>();

  get(projectId: string, groupId: string, path: string): T | undefined {
    return this.projects.get(projectId)?.get(groupId)?.get(path);
  }

  set(
    projectId: string,
    groupId: string,
    path: string,
    value: T | undefined,
  ): void {
    let groups = this.projects.get(projectId);
    if (!groups) {
      if (value === undefined) return;
      groups = new Map();
      this.projects.set(projectId, groups);
    }
    let files = groups.get(groupId);
    if (!files) {
      if (value === undefined) return;
      files = new Map();
      groups.set(groupId, files);
    }

    if (value === undefined) files.delete(path);
    else files.set(path, value);

    if (files.size === 0) groups.delete(groupId);
    if (groups.size === 0) this.projects.delete(projectId);
  }

  deleteFile(projectId: string, path: string): void {
    const groups = this.projects.get(projectId);
    if (!groups) return;
    for (const [groupId, files] of groups) {
      files.delete(path);
      if (files.size === 0) groups.delete(groupId);
    }
    if (groups.size === 0) this.projects.delete(projectId);
  }

  deleteGroup(projectId: string, groupId: string): void {
    const groups = this.projects.get(projectId);
    if (!groups) return;
    groups.delete(groupId);
    if (groups.size === 0) this.projects.delete(projectId);
  }

  deleteProject(projectId: string): void {
    this.projects.delete(projectId);
  }
}
