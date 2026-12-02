/** Static route policy without loading worker adapters, including during module initialization. */
export const PREPAID_ROUTE_PREFERENCE = { primary: 'openai-api', fallback: 'codex' } as const;

/** Give Antigravity the Gemini API's place when it can serve the requested selection. */
export function preferAntigravity<T extends { id: string; selectionFallback: number }>(ranked: T[]): T[] {
  const antigravityIndex = ranked.findIndex(route => route.id === 'antigravity');
  const apiIndex = ranked.findIndex(route => route.id === 'gemini-api');
  if (apiIndex !== -1 && antigravityIndex > apiIndex
    && ranked[antigravityIndex].selectionFallback <= ranked[apiIndex].selectionFallback) {
    ranked.splice(apiIndex, 0, ...ranked.splice(antigravityIndex, 1));
  }
  return ranked;
}
