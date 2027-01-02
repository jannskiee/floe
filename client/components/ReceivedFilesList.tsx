import { memo, useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { CheckCircle2, Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PathText } from '@/components/request/ArrivedList';
import { formatBytes } from '@/lib/utils';
import { sanitizeFileName } from '@/lib/download';
import { fileListScrolls } from '@/lib/fileListScroll';
import type { ReceivedFile } from '@/hooks/useDownloadManager';

interface ReceivedFilesListProps {
    receivedFiles: ReceivedFile[];
    listRef: RefObject<HTMLDivElement | null>;
    // Hears a click on a file's own download link, which hands the file to
    // the browser to save (the page's leave prompt, lib/pageGuards.ts).
    onSaved: (ids: readonly string[]) => void;
}

/**
 * Receiver-side scrollable list of completed files, each with a per-file
 * download link. Purely presentational; the received-files state and the scroll
 * ref live in P2PTransfer.
 *
 * The page renders this list again on every progress tick of a receive, so a
 * row that rendered each time made a receive of N files cost N squared row
 * renders (T13-F4), as on the sending page (SelectedFilesList.tsx). Each row
 * is a memo component, and a received file never changes, so a tick renders
 * no row at all. Measured on 2026-10-16 in jsdom with production React, one
 * render of the list: 20, 86, 340 and 843 ms at 250, 1,000, 4,000 and 10,000
 * files before, 0.2, 0.5, 1.7 and 5.5 ms after.
 */
export function ReceivedFilesList({ receivedFiles, listRef, onSaved }: ReceivedFilesListProps) {
    // A scroll box only once the rows no longer fit: see lib/fileListScroll.ts.
    const listClass = fileListScrolls(receivedFiles.length)
        ? 'space-y-3 max-h-[300px] overflow-y-auto pr-1 custom-scrollbar'
        : 'space-y-3';
    // The page hands a new function on every render, which would render every
    // row again; the rows get one that never changes and calls the latest.
    const savedRef = useRef(onSaved);
    useEffect(() => {
        savedRef.current = onSaved;
    });
    const onRowSaved = useCallback((ids: readonly string[]) => savedRef.current(ids), []);

    // WCAG 2.2 SC 1.4.13: Escape hides the name tooltips until the pointer comes
    // back into a row, which is what shows a row's tooltip here. The state lives
    // here and reaches the tooltips through an attribute on this box, so an
    // Escape renders no row (see the note above).
    const [tipsDismissed, setTipsDismissed] = useState(false);
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setTipsDismissed(true);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
    }, []);
    const onMouseOver = (e: MouseEvent<HTMLDivElement>) => {
        const row = (e.target as Element).closest('.group\\/fname');
        if (row && e.currentTarget.contains(row) && !row.contains(e.relatedTarget as Node | null)) {
            setTipsDismissed(false);
        }
    };

    return (
        <div
            ref={listRef}
            className={listClass}
            data-tips={tipsDismissed ? 'dismissed' : undefined}
            onMouseOver={onMouseOver}
        >
            {receivedFiles.map((file) => (
                <ReceivedFileRow key={file.id} file={file} onSaved={onRowSaved} />
            ))}
        </div>
    );
}

const ReceivedFileRow = memo(function ReceivedFileRow({
    file,
    onSaved,
}: {
    file: ReceivedFile;
    onSaved: (ids: readonly string[]) => void;
}) {
    // The peer chose this name. Show it cleaned, so a text-direction override cannot make
    // the row read "photo.png" while the saved file is an executable, and hand PathText no
    // `own`, so that no name turns its row: a turned row draws a name's end at its left.
    // The cleaned name is the one the individual download is saved under; a ZIP entry
    // keeps its folders and so can differ (`project/src/main.go` shows here as `main.go`).
    const safeName = sanitizeFileName(file.fileName);
    return (
        <div
            className="relative group/fname flex items-center justify-between rounded-lg bg-white/[0.02] p-3 border border-white/[0.06]"
        >
            <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-green-500/10 text-green-500">
                    <CheckCircle2 className="h-5 w-5" />
                </div>
                <div className="flex flex-col min-w-0 relative">
                    <PathText
                        path={safeName}
                        className="text-sm font-medium text-white max-w-[140px] sm:max-w-[250px] cursor-help"
                    />
                    <div
                        aria-hidden="true"
                        className="absolute top-full left-0 mt-1 opacity-0 group-hover/fname:not-in-data-[tips=dismissed]:opacity-100 z-[9999] w-max max-w-[min(240px,calc(100vw-8rem))] px-3 py-2 text-xs font-medium text-white bg-zinc-950 rounded-lg border border-zinc-800 shadow-2xl break-all pointer-events-none"
                    >
                        {safeName}
                        <div className="absolute bottom-full left-4 h-0 w-0 border-l-[7px] border-r-[7px] border-b-[7px] border-l-transparent border-r-transparent border-b-zinc-800"></div>
                        <div className="absolute bottom-full left-[17px] mt-[1px] h-0 w-0 border-l-[6px] border-r-[6px] border-b-[6px] border-l-transparent border-r-transparent border-b-zinc-950"></div>
                    </div>
                    <span className="text-xs text-zinc-400">
                        {formatBytes(
                            file.fileSize
                        )}
                    </span>
                </div>
            </div>
            <Button
                asChild
                size="sm"
                className="relative before:absolute before:-inset-1.5 bg-white text-black hover:bg-zinc-200 shrink-0"
            >
                <a
                    href={file.downloadUrl}
                    download={safeName}
                    aria-label={`Download ${safeName}`}
                    onClick={() => onSaved([file.id])}
                >
                    <Download className="h-4 w-4" />
                </a>
            </Button>
        </div>
    );
});
