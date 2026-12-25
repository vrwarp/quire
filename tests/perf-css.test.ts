import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|css)$/.test(entry.name) ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('custom properties trimmed from the page slot cascade', () => {
  const all = sources('src');

  // --page-zoom is registered inherits: false, so a descendant var() would silently resolve to nothing.
  it('has no var() reader of the non-inherited --page-zoom', () => {
    expect(all.some((text) => text.includes('var(--page-zoom'))).toBe(false);
    expect(all.some((text) => /@property --page-zoom \{[^}]*inherits: false;/.test(text))).toBe(true);
  });

  it('has no reader of the removed paper colour variables', () => {
    expect(all.some((text) => /var\(--paper-(rule|margin)/.test(text))).toBe(false);
  });
});
