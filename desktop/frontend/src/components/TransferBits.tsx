// The pieces the send and receive consoles are assembled from.

import {useEffect, useId, useRef, useState, type CSSProperties} from 'react';
import {AlertCircle, ChevronDown, CircleCheck, Files, Folder, Loader2, UploadCloud, X} from 'lucide-react';
import {Button, cn} from './ui';
import FileIcon from './FileIcon';
import {baseName, shortPath} from '../paths';
import type {TransferProgress} from '../progress';
import {VERIFIED_LINE} from '../requestCopy';
import {ignoreRepeat} from './RequestLinkView';

/** VerifiedMark is the one way the desktop says every file arrived intact
 *  (D-161): a green circle-check, drawn where the words "SHA-256 matched" used
 *  to be, and those words for screen readers only. It is not focusable and has
 *  no tooltip, so it adds no stop and nothing mouse-only. Never a shield, lock,
 *  seal or badge: those read as "scanned and safe" or as a verified sender,
 *  which Floe cannot know. The caller draws it only when verifiedAll says so
 *  and gives the size (the cn here has no tailwind-merge). */
export function VerifiedMark({className}: {className: string}) {
    return (
        <>
            <CircleCheck aria-hidden className={cn('shrink-0 text-green-500', className)}/>
            <span className="sr-only">{VERIFIED_LINE}</span>
        </>
    );
}

export function ProgressRow({prog}: {prog: TransferProgress}) {
    // The bar is named by the name above it and the numbers under it. Those have a line of
    // their own and no live region: they change about ten times a second. useId, not fixed
    // ids like SUMMARY_LIST_ID below: App renders this row twice, for a send and a receive.
    const nameId = useId();
    const numbersId = useId();
    return (
        <div className="animate-floe-in space-y-2">
            <div className="flex items-baseline justify-between gap-3 font-mono text-[11px] text-zinc-400">
                <span id={nameId} title={prog.name} className="min-w-0 truncate">{prog.name}</span>
                <span className="shrink-0 text-zinc-500">{prog.pct}%</span>
            </div>
            <div
                role="progressbar"
                aria-labelledby={nameId + ' ' + numbersId}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={prog.pct}
                className="h-1 w-full overflow-hidden rounded-full bg-white/10"
            >
                <div
                    className="h-full rounded-full bg-white transition-[width] duration-150 motion-reduce:transition-none"
                    style={{width: `${prog.pct}%`}}
                />
            </div>
            <div id={numbersId} className="font-mono text-[11px] text-zinc-400">{prog.numbers}</div>
        </div>
    );
}

/** StatusLine is the small centred status/error line under a card.
 *
 *  `live` is opt-in. An aria-live region only announces changes while it is in the
 *  DOM, so the element has to stay mounted through the empty state to work, which
 *  costs a permanently reserved 20px. That is right for the Settings server test,
 *  where the result arrives seconds later and is the entire point of pressing the
 *  button, and wrong for the send and receive lines, which sit in tight layouts and
 *  should collapse to nothing when idle.
 *
 *  Without `live`, an error line is an alert instead, so a failed send or receive
 *  is still announced. A screen reader announces an alert that is inserted with its
 *  text already inside, so it reserves no space. The key gives the alert an element
 *  of its own: a line that turns into an error ("Setting up..." to "Error: ...")
 *  mounts fresh instead of gaining the role in place. */
export function StatusLine({text, busy, live}: {text: string; busy: boolean; live?: boolean}) {
    if (!text && !live) return null;
    const isError = text.startsWith('Error');
    const isAlert = isError && !live;
    return (
        <p
            key={isAlert ? 'alert' : 'line'}
            {...(live ? {role: 'status' as const, 'aria-live': 'polite' as const} : isAlert ? {role: 'alert' as const} : {})}
            className={cn('flex min-h-5 items-center justify-center gap-2 text-center text-xs', isError ? 'text-red-400' : 'text-zinc-500')}
        >
            {busy && <Loader2 className="size-3.5 shrink-0 animate-spin"/>}
            {isError && <AlertCircle className="size-3.5 shrink-0"/>}
            <span>{text}</span>
        </p>
    );
}

/** FooterNote is the reassurance/warning line under the card and the settings
 *  screen, styled to match the browser transfer card's footer. */
export function FooterNote({busy}: {busy: boolean}) {
    return (
        <p className={cn('text-center text-[10px] uppercase leading-relaxed tracking-wide', busy ? 'text-amber-300/80' : 'text-zinc-500')}>
            {busy ? "Keep this window open until it's done" : 'End-to-end encrypted, never stored on a server'}
        </p>
    );
}

// Wails highlights the element carrying this var while an OS drag hovers it.
// Dropping works window-wide regardless (OnFileDrop useDropTarget=false); the
// var only drives the hover highlight.
const dropVar = {['--wails-drop-target' as never]: 'drop'} as CSSProperties;

/** Dropzone is the file selector: a full invitation while the selection is empty,
 *  a slim "Add files" row once files are picked. */
export function Dropzone({expanded, onPickFiles, onPickFolder}: {
    expanded: boolean;
    onPickFiles: () => Promise<void>;
    onPickFolder: () => Promise<void>;
}) {
    const rootRef = useRef<HTMLDivElement>(null);
    // The first pick swaps the full zone for the slim row, and the Files or
    // Folder button that made it goes with the zone, so focus would fall to the
    // page. This keeps which of the two made a pick (0 Files, 1 Folder), set
    // only once the pick is over: by then the picked files are staged, and a
    // cancelled pick sets it over a zone that is still full. Tested against
    // null, never for truth, since 0 is Files.
    const [picked, setPicked] = useState<0 | 1 | null>(null);
    useEffect(() => {
        if (picked === null) return;
        setPicked(null);
        // Still full: the dialog was cancelled, and nothing moves.
        if (expanded) return;
        // The slim row's two buttons open the same two dialogs, in the same
        // order, so focus goes to the twin of the one that was pressed, and only
        // when it fell to the page. Asked in a frame, as the other handoffs do,
        // so that a handoff of its own wins.
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            rootRef.current?.querySelectorAll<HTMLButtonElement>('button')[picked]?.focus();
        });
    }, [picked, expanded]);
    if (!expanded) {
        return (
            <div ref={rootRef} style={dropVar} className="flex items-center justify-between gap-3 rounded-lg border border-dashed border-white/40 bg-white/[0.02] py-1.5 pl-3 pr-1.5 transition-colors hover:border-white/70">
                <span className="flex min-w-0 items-baseline gap-2.5">
                    <span className="text-sm font-medium text-zinc-200">Add files</span>
                    <span className="truncate font-mono text-[10px] uppercase tracking-[0.15em] text-zinc-600">or drop anywhere</span>
                </span>
                <span className="flex shrink-0 gap-1">
                    <Button variant="ghost" className="px-2 py-1.5" onClick={onPickFiles} onKeyDown={ignoreRepeat} aria-label="Add files">
                        <Files/>
                    </Button>
                    <Button variant="ghost" className="px-2 py-1.5" onClick={onPickFolder} onKeyDown={ignoreRepeat} aria-label="Add a folder">
                        <Folder/>
                    </Button>
                </span>
            </div>
        );
    }
    return (
        <div ref={rootRef} style={dropVar} className="group rounded-xl border border-dashed border-white/40 bg-white/[0.02] p-5 text-center transition-colors hover:border-white/70 hover:bg-white/[0.03]">
            <span className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.03] transition group-hover:border-white/25">
                <UploadCloud className="h-5 w-5 text-white/70 transition group-hover:text-white"/>
            </span>
            <p className="text-sm font-medium text-zinc-200">Select files to send</p>
            <p className="mt-1 font-mono text-[11px] text-zinc-500">or drag them onto the window</p>
            <div className="mt-3 flex gap-2">
                <Button variant="outline" className="flex-1" onClick={async () => { await onPickFiles(); setPicked(0); }}>
                    <Files/> Files
                </Button>
                <Button variant="outline" className="flex-1" onClick={async () => { await onPickFolder(); setPicked(1); }}>
                    <Folder/> Folder
                </Button>
            </div>
        </div>
    );
}

// A staged name gets 38 display columns before it is cut in its middle:
// measured in the scrolling FileList, where a name has 310 px and 38 digits
// fit while 39 do not. The cut keeps the end of the name, extension and all,
// and the whole name is the title only when the name was cut.
const STAGED_NAME_MAX = 38;

function StagedName({path, className}: {path: string; className: string}) {
    const whole = baseName(path) ?? '';
    const shown = shortPath(whole, STAGED_NAME_MAX);
    return <span className={className} title={shown !== whole ? whole : undefined}>{shown}</span>;
}

/** FileList is the editable selection: compact rows with a remove control. */
export function FileList({files, onRemove}: {files: string[]; onRemove: (path: string) => void}) {
    const listRef = useRef<HTMLUListElement>(null);
    // Remove unmounts its own row, and the last one unmounts this list, so
    // focus goes to the Remove that took its place, else the one before, else
    // the active Files or Text tab. Found by position, since two files can
    // share a name, and only when focus fell to the page.
    const remove = (f: string, i: number) => {
        onRemove(f);
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>(':scope > li > button');
            const target = buttons?.[i] ?? buttons?.[i - 1] ?? document.getElementById('floe-send-kind');
            target?.focus();
        });
    };
    return (
        <ul ref={listRef} className="custom-scrollbar max-h-40 space-y-1.5 overflow-y-auto">
            {files.map((f, i) => (
                <li key={f} className="flex items-center gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.02] py-1.5 pl-2 pr-1">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white/[0.04] ring-1 ring-inset ring-white/10">
                        <FileIcon name={f}/>
                    </span>
                    <StagedName path={f} className="min-w-0 flex-1 truncate text-sm text-zinc-300"/>
                    <button
                        onClick={() => remove(f, i)}
                        onKeyDown={ignoreRepeat}
                        aria-label={`Remove ${baseName(f)}`}
                        className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-zinc-600 transition-colors hover:bg-white/10 hover:text-zinc-200"
                    >
                        <X className="size-3.5"/>
                    </button>
                </li>
            ))}
        </ul>
    );
}

/** The id the summary row's aria-controls points at. FileSummary is rendered in
 *  one place only, so a fixed id cannot collide. */
const SUMMARY_LIST_ID = 'floe-send-summary-list';

/** FileSummary collapses the selection to one row while a transfer is in flight;
 *  the chevron expands a read-only list. The row is a disclosure button, the
 *  idiom of a History row: aria-controls is set only while the list exists. */
export function FileSummary({files, open, onToggle}: {files: string[]; open: boolean; onToggle: () => void}) {
    return (
        <div className="space-y-1.5">
            <button
                type="button"
                onClick={onToggle}
                aria-expanded={open}
                aria-controls={open ? SUMMARY_LIST_ID : undefined}
                className="flex w-full items-center justify-between rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-left transition-colors hover:bg-white/[0.04]"
            >
                <span className="flex items-center gap-2.5">
                    <Files className="size-4 text-zinc-400"/>
                    <span className="text-sm text-zinc-300">{files.length} {files.length === 1 ? 'item' : 'items'}</span>
                </span>
                <ChevronDown className={cn('size-4 text-zinc-500 transition-transform motion-reduce:transition-none', open && 'rotate-180')}/>
            </button>
            {open && (
                <ul id={SUMMARY_LIST_ID} className="custom-scrollbar max-h-32 space-y-1.5 overflow-y-auto">
                    {files.map((f) => (
                        <li key={f} className="flex items-center gap-2.5 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2 py-1.5">
                            <FileIcon name={f}/>
                            <StagedName path={f} className="min-w-0 truncate text-sm text-zinc-300"/>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
