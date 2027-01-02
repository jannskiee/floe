import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The transfer card's small lines, read as TEXT, like
// lib/request/requestLook.test.ts: vitest runs in node and cannot mount a
// component. e2e/main-page-look.spec.ts measures these four lines as drawn,
// on the main page's sending and receiving cards.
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
            /<span className="([^"]*)">\s*\{`\$\{receivedFiles\.length\} \$\{receivedFiles\.length === 1/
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

// The whole card, in its source: the lines a page shows only during or after
// a transfer included. On the card zinc-500 measures 3.89:1 and zinc-600
// 2.43:1, under the 4.5:1 WCAG 1.4.3 asks of text this size, so a line that
// carries information is zinc-400 or brighter, and never a gray made partly
// transparent. What stays dim is listed below, and none of it is text.
describe('the transfer card as a whole', () => {
    const PARTS = [
        'ConnectionStatusBadge',
        'P2PTransfer',
        'ReceivedFilesList',
        'ReceiverPanel',
        'RelayFallbackToggle',
        'SelectedFilesList',
        'ShareLinkPanel',
        'StatsContributionToggle',
        'TransferProgressBar',
    ];
    const MARKS = [
        'ConnectionStatusBadge <Info text-zinc-600',
        'P2PTransfer <Loader2 text-zinc-500',
        'P2PTransfer <Plus text-zinc-500',
        'ReceiverPanel <Check text-zinc-500',
        // The empty circles of the steps that have not started.
        'ReceiverPanel <Circle text-zinc-700',
        'ReceiverPanel <Circle text-zinc-700',
        // Remove, a button that holds an X and no words.
        'SelectedFilesList <button text-zinc-500',
        'ShareLinkPanel <Check text-zinc-500',
        'ShareLinkPanel <Loader2 text-zinc-500',
    ];

    it('keeps the grays under zinc-400 for icons and marks', () => {
        const dim = PARTS.flatMap((part) => {
            const src = read(`${part}.tsx`);
            return [...src.matchAll(/text-zinc-(?:[567]00|\d00\/\d+)/g)].map((m) => {
                // The element that holds the class is the last tag opened before it.
                const tag = src.slice(0, m.index).match(/<[A-Za-z]\w*/g)!.pop();
                return `${part} ${tag} ${m[0]}`;
            });
        });
        // The badge's words and its Wi-Fi icon can share the gray of the row
        // around them, so e2e/main-page-look.spec.ts measures those instead.
        expect(dim.filter((d) => !/^ConnectionStatusBadge <(div|Wifi) /.test(d)).sort()).toEqual(MARKS);
    });
});
