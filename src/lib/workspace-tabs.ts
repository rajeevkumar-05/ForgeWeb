export type WorkspaceTab = "files" | "map" | "preview" | "database" | "versions";

/** Workspace navigation order. The Visual Code Map sits beside Files; existing tabs are unchanged. */
export const WORKSPACE_TABS: ReadonlyArray<{ id: WorkspaceTab; label: string; secondary: boolean }> = [
  { id: "files", label: "Files", secondary: false },
  { id: "map", label: "Visual Code Map", secondary: false },
  { id: "preview", label: "Preview", secondary: false },
  { id: "database", label: "Database", secondary: true },
  { id: "versions", label: "Versions", secondary: true },
];
