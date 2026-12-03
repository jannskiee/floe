import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inViewNow } from './inView';

const batch = (...seen: boolean[]) => seen.map((isIntersecting) => ({ isIntersecting }));

describe('inViewNow', () => {
    it('reads the last entry of a batch', () => {
        expect(inViewNow(batch(false, true))).toBe(true);
        expect(inViewNow(batch(true, false))).toBe(false);
        expect(inViewNow(batch(false, false, true))).toBe(true);
    });

    it('reads a single entry as it is', () => {
        expect(inViewNow(batch(true))).toBe(true);
        expect(inViewNow(batch(false))).toBe(false);
    });

    it('is false for an empty batch', () => {
        expect(inViewNow([])).toBe(false);
    });

    // Both demos start their first run from it, and neither reads an entry of
    // its own.
    it.each(['CliTerminal.tsx', 'AppWindow.tsx'])('components/landing/%s starts its first run from it', (file) => {
        const src = readFileSync(fileURLToPath(new URL(`../components/landing/${file}`, import.meta.url)), 'utf8');
        expect(src).toContain("import { inViewNow } from '@/lib/inView';");
        expect(src).toMatch(/if \(inViewNow\(entries\)\) \{/);
        expect(src).not.toMatch(/entries\[/);
    });
});
