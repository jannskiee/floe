import {useEffect, useId, useRef, useState, type Dispatch, type SetStateAction} from 'react';
import {ArrowDownLeft, ArrowUpRight, ChevronDown} from 'lucide-react';
import {OpenFolder, RevealFile} from '../../wailsjs/go/main/App';
import {cn, Eyebrow} from './ui';
import {fmtWhen, histKey, REQUEST_NAMES_CAP, type HistEntry} from '../history';
import {fmtBytes} from '../incoming';
import {shortPath} from '../paths';
import {ACCEPTED_AUTOMATICALLY_LINE, keptPartLine, NOTHING_SAVED, stoppedFull, verifiedAll} from '../requestCopy';
import {useToday} from '../today';
import {RenamedConfirm} from './RequestLinkView';
import {VerifiedMark} from './TransferBits';

// The received folder, in characters: 12 px mono (Geist Mono advances 7.2 px)
// in the expanded row's 348 px, or 342 px once the list scrolls and its 6 px
// scrollbar takes its share, which holds 47 (FU-04 saw the 48th cut).
const DIR_MAX = 47;

/** HistoryView is the History console: the header with Clear and its inline
 *  confirm, the empty state, and the list of expandable rows.
 *
 *  All six values are owned by App.tsx and passed through unchanged. The state
 *  cannot move in here: App's leave-history effect abandons a pending Clear
 *  confirmation, and Start over resets both confirmClear and expandedRow, so
 *  both writers live outside this view. The names in each row came from the
 *  other machine (see the floe:history row of the consumer map); they reach
 *  React as text nodes only, and RevealFile is gated by receivedPath in reveal.go.
 *
 *  A request drop's row (via 'request', S1-DSK-09) is titled with the owner's
 *  own label, carries the verified, renamed and stop lines its Done or Stopped
 *  card had, and opens only its folder: never RevealFile or OpenFile, and
 *  after renames only once the owner confirms (DN8, DN9), the same question
 *  the card asked, because the renamed files are still in that folder. */
export default function HistoryView({history, setHistory, confirmClear, setConfirmClear, expandedRow, setExpandedRow}: {
    history: HistEntry[];
    setHistory: Dispatch<SetStateAction<HistEntry[]>>;
    confirmClear: boolean;
    setConfirmClear: Dispatch<SetStateAction<boolean>>;
    expandedRow: string | null;
    setExpandedRow: Dispatch<SetStateAction<string | null>>;
}) {
    useToday();
    // The folder a request row is asking to open (DN8), or null.
    const [confirmDir, setConfirmDir] = useState<string | null>(null);
    const clearRef = useRef<HTMLButtonElement>(null);
    const noRef = useRef<HTMLButtonElement>(null);
    const emptyRef = useRef<HTMLParagraphElement>(null);
    const listRef = useRef<HTMLUListElement>(null);
    const questionId = useId();
    // Clear, Yes and No each unmount the button that was pressed, so focus
    // follows the question, as on the /r page's Cancel (RequestProgress.tsx):
    // to No, the safe answer, when it opens; back to Clear after No; to the
    // empty line after Yes. Only a change moves focus, never a mount: Settings
    // unmounts this view and keeps confirmClear, so closing Settings mounts it
    // with the question already showing, and focus stays where the owner put it.
    const wasAsking = useRef(confirmClear);
    useEffect(() => {
        if (wasAsking.current === confirmClear) return;
        wasAsking.current = confirmClear;
        if (confirmClear) noRef.current?.focus();
        else (clearRef.current ?? emptyRef.current)?.focus();
    }, [confirmClear]);
    return (
        <div className="space-y-3">
            <div className="flex items-baseline justify-between px-0.5">
                <Eyebrow>History</Eyebrow>
                {history.length > 0 && !confirmClear && (
                    <button
                        ref={clearRef}
                        onClick={() => setConfirmClear(true)}
                        className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-600 transition-colors hover:text-zinc-300"
                    >
                        Clear
                    </button>
                )}
                {confirmClear && (
                    <span role="group" aria-labelledby={questionId} className="animate-floe-in flex items-center gap-3 font-mono text-[10px] uppercase tracking-[0.2em]">
                        <span id={questionId} className="text-zinc-500">Clear all?</span>
                        <button
                            onClick={() => { setHistory([]); setConfirmClear(false); }}
                            className="text-red-400 transition-colors hover:text-red-300"
                        >
                            Yes
                        </button>
                        <button
                            ref={noRef}
                            onClick={() => setConfirmClear(false)}
                            className="text-zinc-600 transition-colors hover:text-zinc-300"
                        >
                            No
                        </button>
                    </span>
                )}
            </div>
            {history.length === 0 ? (
                <p ref={emptyRef} tabIndex={-1} className="py-8 text-center text-xs text-zinc-500 outline-none">No transfers yet</p>
            ) : (
                <ul ref={listRef} className="custom-scrollbar max-h-80 divide-y divide-white/[0.04] overflow-y-auto rounded-lg border border-white/[0.06] bg-white/[0.02]">
                    {history.map((h, i) => {
                        const key = histKey(h);
                        // A row lists every name it holds: a send counts files, so an
                        // empty folder staged beside a file is one file and two names.
                        const multi = h.count > 1 || h.names.length > 1;
                        const expanded = expandedRow === key;
                        const panelId = `floe-hist-panel-${i}`;
                        const request = h.via === 'request';
                        const offered = h.offered ?? h.count;
                        // Cut in the middle, so the drop's own folder and its time stay.
                        const dir = h.dir ? shortPath(h.dir, DIR_MAX) : '';
                        return (
                            <li key={key} className="transition-colors hover:bg-white/[0.03]">
                                {/* The whole row is one disclosure button, the same idiom as the
                                    Advanced section. Every entry expands, single-file rows included,
                                    because collapsed titles truncate. Nothing else is clickable on
                                    the row; the actions live inside the panel as labeled text. */}
                                <button
                                    type="button"
                                    onClick={() => setExpandedRow(expanded ? null : key)}
                                    aria-expanded={expanded}
                                    aria-controls={expanded ? panelId : undefined}
                                    className="group flex w-full items-center gap-3 px-3.5 py-2.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:-outline-offset-2 focus-visible:ring-ice/60"
                                >
                                    {h.kind === 'send'
                                        ? <ArrowUpRight className="size-4 shrink-0 text-zinc-500"/>
                                        : <ArrowDownLeft className="size-4 shrink-0 text-zinc-500"/>}
                                    <span className="min-w-0 flex-1">
                                        {/* An unlabeled drop that saved nothing (a save-blocked
                                            one, D-128) read "0 files" (deep QA A5-14). */}
                                        <span className="block truncate text-sm text-zinc-200">
                                            {request && h.label ? h.label : request && h.count <= 0 ? NOTHING_SAVED : h.count === 1 ? (h.names.length > 1 ? '1 file' : h.names[0] || '1 file') : `${h.count} files`}
                                        </span>
                                        <span className="flex items-center gap-2 text-xs text-zinc-500">
                                            <span>{h.kind === 'send' ? 'Sent' : 'Received'}</span>
                                            {h.bytes != null && h.bytes > 0 && <span>{fmtBytes(h.bytes)}</span>}
                                            <span>{fmtWhen(h.at)}</span>
                                        </span>
                                    </span>
                                    <ChevronDown className={cn('size-3.5 shrink-0 text-zinc-600 transition-[color,transform] duration-200 group-hover:text-zinc-400 motion-reduce:transition-none', expanded && 'rotate-180')}/>
                                </button>
                                {expanded && (
                                    <div id={panelId} className="animate-floe-in space-y-2 px-3.5 pb-2.5 motion-reduce:animate-none">
                                        {multi ? (
                                            <ul className="custom-scrollbar max-h-32 space-y-1 overflow-y-auto pl-7">
                                                {/* At most the cap, for a row stored before it too. */}
                                                {h.names.slice(0, REQUEST_NAMES_CAP).map((n, j) => (
                                                    <li key={`${key}-${j}`} className="truncate text-xs text-zinc-500">{n}</li>
                                                ))}
                                            </ul>
                                        ) : h.names[0] ? (
                                            <p className="break-all pl-7 text-xs text-zinc-500">{h.names[0]}</p>
                                        ) : null}
                                        {h.kind === 'recv' && h.dir && (
                                            // A verified request row hangs its green check in the
                                            // 28 px gutter of the folder line, under the row's
                                            // arrow, so no line of words is drawn (D-161).
                                            <div className="relative">
                                                {request && !h.stopped && verifiedAll({files: offered, saved: h.count, verified: h.verified ?? 0}) && (
                                                    <VerifiedMark className="absolute left-0 top-px size-3.5"/>
                                                )}
                                                <p className="truncate pl-7 font-mono text-xs text-zinc-500" title={dir !== h.dir ? h.dir : undefined}>{dir}</p>
                                            </div>
                                        )}
                                        {/* HA1 (D-173): History answers "did I accept this?" for a
                                            drop the link took by itself. A record, not a warning, so
                                            it is the row's own gray (D-172). */}
                                        {request && h.auto === true && (
                                            <p className="pl-7 text-xs leading-relaxed text-zinc-500">{ACCEPTED_AUTOMATICALLY_LINE}</p>
                                        )}
                                        {/* No warning here (D-172): the renamed line belongs to the
                                            moment of receiving, on the finished card; the saved names
                                            still end in .floe-blocked and Show in folder still asks
                                            first. How a stopped drop ended is a record, so it stays,
                                            in the row's own gray rather than amber. */}
                                        {request && h.stopped && (
                                            <p className="pl-7 text-xs leading-relaxed text-zinc-500">{stoppedFull(h.stopped, h.count, offered)}</p>
                                        )}
                                        {request && h.stopped && keptPartLine(h.stopped) && (
                                            <p className="pl-7 text-xs leading-relaxed text-zinc-500">{keptPartLine(h.stopped)}</p>
                                        )}
                                        {/* Footer actions behind an inset hairline. The border-t is the
                                            row dividers' white/[0.04] but stops at the px-3.5 content
                                            edges, so it reads as this panel's footer, not the next row's
                                            edge. Both actions group to the right rail, dialog-footer
                                            style with the destructive action outermost: Show in folder,
                                            then Remove. Remove's -mr-2 cancels its own px-2 so its label
                                            right-aligns to the px-3.5 rail under the chevron (hover pill
                                            mirroring into the gutter) - the same right-rail grammar as
                                            the header Clear and Settings' Reset. gap-4 keeps the safe
                                            action a deliberate reach away from the destructive one, and
                                            DOM order keeps Show in folder before Remove for Tab. */}
                                        <div className="flex items-center justify-end gap-4 border-t border-white/[0.04] pt-2">
                                            {h.kind === 'recv' && h.dir && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        if (request) {
                                                            if ((h.renamed ?? 0) > 0) setConfirmDir(h.dir!);
                                                            else OpenFolder(h.dir!).catch(() => {});
                                                            return;
                                                        }
                                                        (h.count === 1 ? RevealFile(h.dir!, h.names[0] || '') : OpenFolder(h.dir!)).catch(() => {});
                                                    }}
                                                    className="rounded-md px-2 py-1 text-xs text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ice/60"
                                                >
                                                    Show in folder
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setHistory((prev) => prev.filter((_, idx) => idx !== i));
                                                    setExpandedRow(null);
                                                    // This button goes with its row and panel: focus the row
                                                    // that took its place, else the one before, else the empty line.
                                                    requestAnimationFrame(() => {
                                                        if (document.activeElement && document.activeElement !== document.body) return;
                                                        const rows = listRef.current?.querySelectorAll<HTMLButtonElement>(':scope > li > button');
                                                        (rows?.[i] ?? rows?.[i - 1] ?? emptyRef.current)?.focus();
                                                    });
                                                }}
                                                className="-mr-2 rounded-md px-2 py-1 text-xs text-zinc-400 transition-colors hover:bg-red-400/10 hover:text-red-400 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ice/60"
                                            >
                                                Remove
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
            {confirmDir !== null && (
                <RenamedConfirm
                    onCancel={() => setConfirmDir(null)}
                    onConfirm={() => { const dir = confirmDir; setConfirmDir(null); OpenFolder(dir).catch(() => {}); }}
                />
            )}
        </div>
    );
}
