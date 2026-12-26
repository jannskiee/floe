import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Both file lists render again on every progress tick, and a row that rendered
// each time made a transfer of N files cost N squared row renders (T13-F4).
// Measured on 2026-10-16 in jsdom with production React, one render of the
// list at 10,000 files: 514 ms before and 7.7 ms after on the sending page,
// 843 ms and 5.5 ms on the receiving page. The components are mounted by no
// unit test, so what keeps it that way is read as text: each row is a memo
// component, it is handed nothing that changes on a tick, and its callback
// never changes.
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('the sending page\'s file list', () => {
    const src = read('../components/SelectedFilesList.tsx');

    it('renders each row through a memo component', () => {
        expect(src).toContain('const FileRow = memo(function FileRow(');
    });

    it('hands a row only what decides its look, never the progress or the file index', () => {
        const props = src.slice(src.indexOf('interface FileRowProps'), src.indexOf('const FileRow'));
        expect(props).not.toMatch(/\bprogress\b|currentFileIndex/);
    });

    it('hands the rows a delete callback that never changes', () => {
        expect(src).toContain('const onDelete = useCallback((id: string) => deleteRef.current(id), []);');
    });

    it('draws the name of the file on its way in white, and every other name in gray', () => {
        expect(src).toMatch(/moving\s*\?\s*'text-white'\s*:\s*'text-zinc-400'/);
    });
});

describe('the receiving page\'s file list', () => {
    const src = read('../components/ReceivedFilesList.tsx');

    it('renders each row through a memo component given the file and a callback', () => {
        expect(src).toContain('const ReceivedFileRow = memo(function ReceivedFileRow(');
        expect(src).toContain('<ReceivedFileRow key={file.id} file={file} onSaved={onRowSaved} />');
    });

    it('hands the rows a save callback that never changes', () => {
        expect(src).toContain('const onRowSaved = useCallback((ids: readonly string[]) => savedRef.current(ids), []);');
    });
});

// Escape hides a name's full-name tooltip until the pointer comes back to it
// (file-list-scroll.spec.ts). Whether it is hidden is the list's state, drawn
// through an attribute on the list's box, so an Escape renders no row. A row
// that held it, listened for the key itself, read it from a context or was
// handed it as a prop would render again on every Escape and every return of
// the pointer, every row at once: at 10,000 files, the cost of one render of
// every row measured above.
describe('the name tooltips\' Escape', () => {
    it.each([
        ['SelectedFilesList.tsx', 'const FileRow = memo('],
        ['ReceivedFilesList.tsx', 'const ReceivedFileRow = memo('],
    ])('%s: a row holds no state, reads no context and adds no listener', (file, row) => {
        const src = read(`../components/${file}`);
        const at = src.indexOf(row);
        expect(at).toBeGreaterThan(-1);
        // Any hook: React's own, React 19's use(), or one of the file's that
        // wraps them, named use and a capital letter as React's are.
        expect(src.slice(at)).not.toMatch(/\buse(?:[A-Z]\w*)?\(|addEventListener/);
    });

    it('SelectedFilesList.tsx: a row is handed the five props it had, and no other', () => {
        const src = read('../components/SelectedFilesList.tsx');
        const props = src.slice(src.indexOf('interface FileRowProps'), src.indexOf('const FileRow'));
        expect([...props.matchAll(/^\s*(\w+)\??:/gm)].map((m) => m[1])).toEqual(['item', 'mark', 'moving', 'filesLocked', 'onDelete']);
    });
});

// Both file lists draw a name with PathText and hand it no `own`, so no name
// turns its row (the rule and the row's three dir attributes are pinned in
// lib/request/requestLook.test.ts). With `own` a row follows the name's first
// letter, which suits the request page's rows of a person's own files and
// nothing else: a turned row draws the end of a name at the left
// (e2e/file-row-direction.spec.ts). A name in the receiving list is the other
// side's choice, and what the list hands over is the cleaned name:
// sanitizeFileName takes out the controls that set a direction of their own
// (U+202B, U+202E, U+2067), which PathText draws as they come.
describe('the direction of a file list\'s rows', () => {
    const uses = (file: string) =>
        read(`../components/${file}`)
            .split('<PathText')
            .slice(1)
            .map((rest) => rest.slice(0, rest.indexOf('/>')));

    it('draws a received name cleaned, with PathText, and never as the person\'s own', () => {
        expect(read('../components/ReceivedFilesList.tsx')).toContain('const safeName = sanitizeFileName(file.fileName);');
        // The name as it came is read once, where it is cleaned: the tooltip, the download
        // attribute and the link's label take the cleaned one too.
        expect(read('../components/ReceivedFilesList.tsx').match(/file\.fileName/g)).toHaveLength(1);
        const rows = uses('ReceivedFilesList.tsx');
        expect(rows.length).toBe(1);
        expect(rows[0]).toMatch(/\bpath=\{safeName\}/);
        expect(rows[0]).not.toMatch(/\bown\b/);
        // A spread could hand `own` over unseen.
        expect(rows[0]).not.toContain('...');
    });

    it('draws a name of the sending list with PathText and without `own`', () => {
        const rows = uses('SelectedFilesList.tsx');
        expect(rows.length).toBe(1);
        expect(rows[0]).toMatch(/\bpath=\{selectionPath\(item\)\}/);
        expect(rows[0]).not.toMatch(/\bown\b/);
        expect(rows[0]).not.toContain('...');
    });
});
