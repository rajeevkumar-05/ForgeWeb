type SourceFile = { path: string; content: string; digest: string; requirementIds: string[] };

/** The combined Files-tab entry ("Frontend"/"Backend") that contains a stored path, if any. */
export function workspaceFileGroup(path: string): string | undefined {
  return path.startsWith("frontend/") ? "Frontend" : path.startsWith("backend/") ? "Backend" : undefined;
}

/**
 * Resolves the Files-tab selection. A listed entry wins; otherwise an exact stored file
 * path (for example one opened from the Visual Code Map) shows that file's own source.
 */
export function resolveSourceSelection(entries: SourceFile[], files: SourceFile[], path: string): SourceFile | undefined {
  return entries.find((file) => file.path === path) ?? files.find((file) => file.path === path);
}

/** Presentation-only groups: never write these combined views back to storage. */
export function workspaceFileEntries(files: SourceFile[]): SourceFile[] {
  const entries: SourceFile[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const group = file.path.startsWith("frontend/") ? "Frontend" : file.path.startsWith("backend/") ? "Backend" : undefined;
    if (!group) { entries.push(file); continue; }
    if (seen.has(group)) continue;
    seen.add(group);
    const prefix = group.toLowerCase() + "/";
    const members = files.filter((item) => item.path.startsWith(prefix));
    entries.push({
      path: group,
      content: members.map((item) => `===== ${item.path} =====\n${item.content}`).join("\n\n"),
      digest: "Combined view",
      requirementIds: [...new Set(members.flatMap((item) => item.requirementIds))],
    });
  }
  return entries;
}
