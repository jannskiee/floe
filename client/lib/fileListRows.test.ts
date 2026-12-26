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
