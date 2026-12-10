import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The transfer card's small lines, read as TEXT, like
// lib/request/requestLook.test.ts: vitest runs in node and cannot mount a
// component. e2e/request-look.spec.ts measures the rendered contrast on /r;
// these four lines sit on the main page, on the sending and receiving cards.
// On the card zinc-600 measures 2.43:1, under the 4.5:1 WCAG asks of 10 px
// text; zinc-400 measures 7.16:1 (issue #1114).

const read = (name: string) =>
    readFileSync(
        fileURLToPath(new URL(`../components/${name}`, import.meta.url)),
        'utf8'
    );

/** The class list of the one element that `re` captures in group 1. */
function classes(src: string, re: RegExp): string {
    const m = re.exec(src);
    expect(m, String(re)).not.toBeNull();
    return m![1];
}

describe('the transfer card lines', () => {
    it('draws the FILES label of the sending card at zinc-400', () => {
        const cls = classes(
            read('P2PTransfer.tsx'),
            /<span id=\{filesLabelId\} className="([^"]*)">/
        );
        expect(cls).toContain('text-zinc-400');
        expect(cls).not.toContain('text-zinc-600');
    });

    it('draws the sending count at zinc-400, and keeps amber over the relay cap', () => {
        const cls = classes(
            read('P2PTransfer.tsx'),
            /className=\{`(text-right[\s\S]*?)`\}/
        );
        expect(cls).toContain("'text-zinc-400'");
        // The over-cap count is amber, which is easy to read and not this issue.
        expect(cls).toContain("'text-amber-500'");
        expect(cls).not.toContain('zinc-600');
    });

    it('draws the receiving count line at zinc-400', () => {
        const cls = classes(
            read('ReceiverPanel.tsx'),
            /<span className="([^"]*)">\s*\{receivedFiles\.length\} \{receivedFiles\.length === 1/
        );
        expect(cls).toContain('text-zinc-400');
        expect(cls).not.toContain('text-zinc-600');
    });

    it('draws the iOS Download ZIP tip at zinc-400', () => {
        const cls = classes(
            read('ReceiverPanel.tsx'),
            /<p className="([^"]*)">Tip: Use &quot;Download ZIP&quot;/
        );
        expect(cls).toContain('text-zinc-400');
        expect(cls).not.toContain('text-zinc-600');
    });
});
