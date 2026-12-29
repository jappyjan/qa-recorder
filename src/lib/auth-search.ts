/** Accepts the different truthy shapes `?problem=` can arrive in (e.g. 1, "1", "true"). */
export function normalizeAuthSearch(search: Record<string, unknown>): { problem?: true } {
  const value = search["problem"];
  const problem = value === true || value === 1 || value === "1" || value === "true";
  return problem ? { problem: true } : {};
}
