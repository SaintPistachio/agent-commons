export const SAVED_DIFF_LIMIT = 4 * 1024 * 1024;

export function diffSections(patch: string): string[] {
  return patch.split(/(?=^diff --git )/m).filter(Boolean);
}

export function diffSectionLabel(section: string): string {
  const header = section.split('\n', 1)[0] ?? '';
  return (header.startsWith('diff --git ') ? header.slice(11) : 'Patch excerpt').slice(0, 300);
}

/** The input is UTF-8, so back up over continuation bytes before decoding a clipped prefix. */
export function utf8Prefix(bytes: Buffer, limit: number): string {
  let end = Math.max(0, Math.min(limit, bytes.length));
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

export function prepareSavedDiff(patch: string) {
  const originalBytes = Buffer.byteLength(patch);
  if (originalBytes <= SAVED_DIFF_LIMIT)
    return { patch, originalBytes, truncated: false, omittedCount: 0, omitted: [] as string[] };
  const sections = diffSections(patch);
  let included = 0, used = 0;
  for (const section of sections) {
    const bytes = Buffer.byteLength(section);
    if (used + bytes > SAVED_DIFF_LIMIT) break;
    used += bytes;
    included++;
  }
  return {
    patch: included ? sections.slice(0, included).join('') : utf8Prefix(Buffer.from(sections[0]), SAVED_DIFF_LIMIT),
    originalBytes,
    truncated: true,
    omittedCount: sections.length - included,
    omitted: sections.slice(included, included + 8).map(diffSectionLabel),
  };
}
