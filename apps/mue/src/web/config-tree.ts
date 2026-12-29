/** The configuration file list as a folder tree, the way an editor's explorer shows it. */

export type TreeFolder = { name: string; path: string; folders: TreeFolder[]; files: string[] };

export function fileTree(files: string[]): TreeFolder {
  const root: TreeFolder = { name: "", path: "", folders: [], files: [] };
  for (const file of files) {
    const parts = file.split("/");
    let at = root;
    for (const part of parts.slice(0, -1)) {
      const path = at.path ? `${at.path}/${part}` : part;
      let next = at.folders.find((f) => f.path === path);
      if (!next) at.folders.push(next = { name: part, path, folders: [], files: [] });
      at = next;
    }
    at.files.push(file);
  }
  const tidy = (f: TreeFolder): TreeFolder => {
    // A folder holding only one folder shows as one row, "a/b", like VS Code's compact folders.
    while (f.path && !f.files.length && f.folders.length === 1) {
      const only = f.folders[0]!;
      f = { ...only, name: `${f.name}/${only.name}` };
    }
    return { ...f, folders: f.folders.map(tidy).sort((a, b) => a.name.localeCompare(b.name)), files: [...f.files].sort((a, b) => a.localeCompare(b)) };
  };
  return tidy(root);
}

/** Every folder path a file sits under, nearest last: what to expand to reveal it. */
export function ancestors(file: string): string[] {
  const parts = file.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}
