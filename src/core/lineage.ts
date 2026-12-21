export interface LineageEntryLike {
  id?: string;
}

export interface LineageSessionManagerLike {
  getBranch?: () => readonly LineageEntryLike[];
  getEntries?: () => readonly LineageEntryLike[];
  getSessionFile?: () => string | undefined;
  getSessionId?: () => string;
}

export const getActiveLineageEntryIds = (sessionManager: LineageSessionManagerLike | undefined): Set<string> => {
  if (!sessionManager) return new Set();
  try {
    const branch = sessionManager.getBranch?.() ?? [];
    if (branch.length > 0) {
      return new Set(branch.map((e) => e.id).filter((id): id is string => Boolean(id)));
    }
  } catch {
    // defensive fallback
  }

  try {
    const all = sessionManager.getEntries?.() ?? [];
    return new Set(all.map((e) => e.id).filter((id): id is string => Boolean(id)));
  } catch {
    return new Set();
  }
};
