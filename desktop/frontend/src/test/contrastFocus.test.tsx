// @vitest-environment jsdom
/**
 * A Windows contrast theme turns on forced colors in WebView2, and forced
 * colors drop every box-shadow. A Tailwind ring is a box-shadow, so a control
 * whose only focus indicator is a ring beside outline-none shows no focus
 * there at all. Each such control also carries outline-hidden under the
 * ring's own variant: outside forced colors it is outline-style none, as
 * outline-none was, and in forced colors it is a 2px transparent outline that
 * the system color shows (RequestLinkView.tsx's Auto-accept info button, and
 * #958 on the web). outline-none must not stay beside it under that variant:
 * Tailwind emits it later, so it would turn the outline off again, and a bare
 * outline-hidden, with no variant, would draw it whether the control has focus
 * or not. An inset ring also carries a negative outline offset of 2px or more,
 * so the 2px outline is drawn inside the control, as the ring is, where the
 * list or card around it does not clip it. jsdom applies no CSS and no media query, so the classes are what this
 * reads: a scan of the app sources, line by line, and a render of the shared
 * Button and Input.
 */
import {render, screen} from '@testing-library/react';
import {describe, expect, it} from 'vitest';
import {Button, Input} from '../components/ui';

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/node_modules/**'], {query: '?raw', import: 'default', eager: true}) as Record<string, string>;
// Test files and this folder (the glob keys it ./) are not app sources.
const app = Object.entries(sources).filter(([file]) => !/\.test\.tsx?$/.test(file) && !file.startsWith('./') && !file.includes('/test/'));

const EDGE = String.raw`[\s'"\x60]`;
// A ring's width under a focus variant: ring, ring-2 or ring-[3px]. Not
// ring-inset, ring-offset-2 or a color such as ring-ice/60.
const RING_WIDTH = new RegExp(String.raw`(?<=^|${EDGE})((?:[\w-]+:)*[\w-]*focus[\w-]*):ring(?:-\d+|-\[\d+(?:\.\d+)?px\])?(?=${EDGE}|$)`, 'g');
const escape = (s: string) => s.replace(/[[\]().*+?^$|\\/]/g, '\\$&');
const token = (text: string, pattern: string) => new RegExp(String.raw`(?<=^|${EDGE})${pattern}(?=${EDGE}|$)`).test(text);

/** Every source line that sets a focus ring's width, with the variants it sets one under. */
function ringLines() {
    const out: Array<{at: string; text: string; variants: string[]}> = [];
    for (const [file, text] of app) {
        text.split(/\r?\n/).forEach((line, i) => {
            const variants = [...line.matchAll(RING_WIDTH)].map((m) => m[1]);
            if (variants.length) out.push({at: `${file}:${i + 1}`, text: line, variants});
        });
    }
    return out;
}

describe('focus rings in a contrast theme', () => {
    it('reads the app sources', () => {
        expect(app.length).toBeGreaterThan(20);
        // Ten rings, and the Auto-accept info button's, which has outline-hidden already.
        expect(ringLines().length).toBeGreaterThanOrEqual(11);
    });

    it('every ring carries outline-hidden under its own variant, and not outline-none', () => {
        const bare = ringLines().flatMap(({at, text, variants}) => variants
            .filter((v) => !token(text, `${escape(v)}:outline-hidden`) || token(text, `${escape(v)}:outline-none`) || token(text, 'outline-hidden'))
            .map((v) => `${at} ${v}:ring`));
        expect(bare).toEqual([]);
    });

    it('an inset ring draws its outline inside the control', () => {
        const inset = ringLines().filter(({text, variants}) => variants.some((v) => token(text, `${escape(v)}:ring-inset`)));
        expect(inset.length).toBeGreaterThanOrEqual(2);
        const outside = inset.flatMap(({at, text, variants}) => variants
            .filter((v) => !token(text, String.raw`${escape(v)}:(?:-outline-offset-(?:[2-9]|[1-9]\d+)|outline-offset-\[-(?:[2-9]|[1-9]\d+)(?:\.\d+)?px\])`))
            .map((v) => `${at} ${v}:ring-inset`));
        expect(outside).toEqual([]);
    });

    it('outside a contrast theme the shared Button and Input keep their rings', () => {
        render(<><Button>Send</Button><Input aria-label="Code"/></>);
        const button = screen.getByRole('button', {name: 'Send'}).className.split(/\s+/);
        expect(button).toEqual(expect.arrayContaining(['focus-visible:ring-[3px]', 'focus-visible:ring-ice/60', 'focus-visible:outline-hidden']));
        const input = screen.getByRole('textbox', {name: 'Code'}).className.split(/\s+/);
        expect(input).toEqual(expect.arrayContaining(['outline-none', 'focus-visible:border-ice/50', 'focus-visible:ring-[3px]', 'focus-visible:ring-ice/25', 'focus-visible:outline-hidden']));
        // No outline that draws outside a contrast theme, focused or not.
        for (const classes of [button, input]) {
            expect(classes.filter((c) => /^(?:[\w-]+:)*outline(?:-\d+|-\[[^\]]+\])?$/.test(c))).toEqual([]);
            expect(classes.filter((c) => /^outline-hidden$/.test(c))).toEqual([]);
        }
    });
});
