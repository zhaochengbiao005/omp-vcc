import type { SearchHit, TouchedFile } from "./search-entries";

/**
 * Shorten an absolute file path for display (Windows & POSIX compatible):
 * - If within `cwd`, return `./relative/path`
 * - Otherwise show last 3 path components with `.../` prefix
 */
export function shortPath(fullPath: string, cwd?: string): string {
  const normalized = fullPath.replace(/\\/g, "/");
  const cwdNormalized = (cwd ?? process.cwd()).replace(/\\/g, "/").replace(/\/+$/, "");
  const isWin = /^[A-Za-z]:\//.test(cwdNormalized);
  const withinCwd = isWin
    ? normalized.toLowerCase().startsWith(`${cwdNormalized.toLowerCase()}/`)
    : normalized.startsWith(`${cwdNormalized}/`);
  if (withinCwd) {
    return "." + normalized.slice(cwdNormalized.length);
  }
  const parts = normalized.split("/");
  if (parts.length > 3) {
    return ".../" + parts.slice(-3).join("/");
  }
  return normalized;
}

export const TOUCHED_PAGE_SIZE = 5;

export function formatTouchedOutput(
  touched: TouchedFile[],
  page?: number,
  pageSize?: number,
  cwd?: string,
): string {
  if (touched.length === 0) {
    return "No file operations found in session history.";
  }

  const ps = pageSize ?? TOUCHED_PAGE_SIZE;
  const totalPages = Math.ceil(touched.length / ps);
  const currentPage = Math.max(1, page ?? 1);
  if (currentPage > totalPages) {
    return `Page ${currentPage} is outside the available range 1-${totalPages} (${touched.length} files touched). Use a page between 1 and ${totalPages}.`;
  }
  const start = (currentPage - 1) * ps;
  const pageFiles = touched.slice(start, start + ps);

  const header =
    totalPages > 1
      ? `Page ${currentPage}/${totalPages} (${touched.length} total files)`
      : `${touched.length} files touched`;

  const lines = pageFiles.map((tf) => {
    const displayPath = shortPath(tf.path, cwd);
    const indices = tf.entries.map((e) => `#${e.index} (${e.toolName})`).join(", ");
    return `  ${displayPath}    ${indices}`;
  });

  let result = `${header}:\n\n${lines.join("\n")}`;

  if (currentPage < totalPages) {
    result += `\n\n--- Use page:${currentPage + 1} for more results ---`;
  }

  return result;
}

export const formatRecallOutput = (
  entries: SearchHit[],
  query?: string,
  headerOverride?: string,
): string => {
  if (entries.length === 0) {
    return query
      ? `No matches for "${query}" in session history.`
      : "No entries in session history.";
  }

  const header = headerOverride
    ? `${headerOverride}${query ? ` for "${query}"` : ""}:`
    : query
      ? `Found ${entries.length} matches for "${query}":`
      : `Session history (${entries.length} entries):`;

  const lines = entries.map((e) => {
    const fileSuffix = e.files?.length ? ` files:[${e.files.join(", ")}]` : "";
    const body = query && e.snippet ? e.snippet : e.summary;
    return `#${e.index} [${e.role}]${fileSuffix} ${body}`;
  });

  return `${header}\n\n${lines.join("\n\n")}`;
};
