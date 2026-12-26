import { useId, type RefObject } from 'react';
import { AlertTriangle, Check, CheckCircle2, Circle, Download, FileArchive, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatsContributionToggle } from '@/components/StatsContributionToggle';
import { ReceivedFilesList } from '@/components/ReceivedFilesList';
import { formatBytes } from '@/lib/utils';
import type { ReceivedFile } from '@/hooks/useDownloadManager';
import { bulkDownloadShown, isIosDevice, joinStepsShown, type ReceiveSummary } from '@/lib/receiveSummary';

// The joining line drawn while nobody is on the sending side. The card's status
// region repeats it word for word while it is drawn.
const SENDER_ABSENT_LINE = 'The sender is not connected';

interface ReceiverPanelProps {
    receivedFiles: ReceivedFile[];
    status: string;
    isConnected: boolean;
    // The server's messages say nobody is on the sending side of this link
    // right now: a link nobody holds, or a sender that dropped before the two
    // devices connected. See lib/roomSeat.ts.
    senderAbsent: boolean;
    // The attempt is over: the peer connection closed or the receive engine
    // stopped. The same latched fact `summary` is built from.
    ended: boolean;
    reportStatsEnabled: boolean;
    onReportStatsChange: (enabled: boolean) => void;
    isZipping: boolean;
    isDownloading: boolean;
    downloadProgress: { current: number; total: number; label: string };
    onDownloadAll: () => void;
    onDownloadZip: () => void;
    // A file's own download link was clicked: the leave prompt counts it saved.
    onSaved: (ids: readonly string[]) => void;
    listRef: RefObject<HTMLDivElement | null>;
    // 'SHA-256 matched' once every announced file arrived and every one of them
    // verified, else null. Never a digest value (D-101). It picks the check in
    // front of the count line and is read to screen readers; it is not drawn.
    verifiedLine: string | null;
    // The count line and whether it may carry the check: complete, still
    // waiting on files, or ended short. See lib/receiveSummary.ts.
    summary: ReceiveSummary;
}

/**
 * Receiver-side card body: the handshake pipeline, the stats opt-out, the bulk
 * download controls, the received-file list and the completion line. Rendered
 * by P2PTransfer only when the page is not the sender.
 *
 * Purely presentational; every piece of state lives in P2PTransfer. listRef is
 * passed rather than created here on purpose: it is P2PTransfer's own ref, and
 * the auto-scroll effect that reads it has sender values in its dependency
 * array, so it cannot move. A local ref would break receiver auto-scroll with
 * no compile error and no failing test.
 */
export function ReceiverPanel({
    receivedFiles,
    status,
    isConnected,
    senderAbsent,
    ended,
    reportStatsEnabled,
    onReportStatsChange,
    isZipping,
    isDownloading,
    downloadProgress,
    onDownloadAll,
    onDownloadZip,
    onSaved,
    listRef,
    verifiedLine,
    summary,
}: ReceiverPanelProps) {
    // 'Verifying file N of M' is the same slot as 'Receiving file N of M': the
    // file's bytes are all here and its SHA-256 is being checked. Without this
    // the status line at the foot vanished and the handshake pipeline came back
    // on screen for the length of the check.
    const busy = status.includes('Receiving') || status.includes('Verifying');
    const showBulk = bulkDownloadShown({ received: receivedFiles.length, busy });
    // How the receive ended, in the words of the line at the foot of the card:
    // the short sentence, or the completion line once no file is arriving.
    // Empty until then, so per-file progress is never announced.
    const endLine = summary.kind === 'short' || (summary.kind === 'complete' && !busy) ? summary.text : '';
    const joinSteps = joinStepsShown({ received: receivedFiles.length, busy, ended });
    // The amber line is drawn, so nobody is on the sending side right now.
    const senderAbsentShown = joinSteps && isConnected && senderAbsent;
    const downloadLabelId = useId();
    return (
        <div className="space-y-3 pt-2">
            {/* The card's one status region, mounted with it: NVDA and JAWS
                only announce a change to a region that was already on the page
                (WCAG 2.2 SC 4.1.3). It repeats the sender-not-connected line
                for exactly as long as that line is drawn, then holds how the
                receive ended, and is empty otherwise. First in the card,
                because space-y-3 gives every child but the last a bottom
                margin. */}
            <span role="status" className="sr-only">{senderAbsentShown ? SENDER_ABSENT_LINE : endLine}</span>
            {/* Handshake pipeline: what has happened and what comes next, for
                an attempt that is under way. Not after one that ended with
                nothing, where the banner is the whole account. */}
            {joinSteps && (
                    <div className="space-y-3 px-1 py-3">
                        <div className={`flex items-center gap-2.5 text-sm ${isConnected ? 'text-zinc-400' : 'text-zinc-200'}`}>
                            {isConnected ? (
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-green-500" />
                            ) : (
                                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-zinc-400" />
                            )}
                            {/* A text beside an icon that changes has an element of
                                its own, here and on the two buttons below. Page
                                translation puts elements of its own in place of a bare
                                text, and React then throws when it next swaps the icon
                                before it (e2e/translated-page.spec.ts). */}
                            <span>Secure room joined</span>
                        </div>
                        {senderAbsentShown ? (
                            // No spinner: nothing is in progress. The second
                            // line promises nothing, because a finished link
                            // and a CLI or desktop sender never come back.
                            <div className="space-y-1">
                                <div className="flex items-center gap-2.5 text-sm text-amber-200">
                                    <Circle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                                    {SENDER_ABSENT_LINE}
                                </div>
                                <p className="text-balance pl-6 text-xs leading-relaxed text-zinc-500">
                                    Keep this page open if they are coming back. Otherwise ask them for a new link.
                                </p>
                            </div>
                        ) : (
                            <div className={`flex items-center gap-2.5 text-sm ${isConnected ? 'text-zinc-200' : 'text-zinc-600'}`}>
                                {isConnected ? (
                                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-zinc-400" />
                                ) : (
                                    <Circle className="h-3.5 w-3.5 shrink-0 text-zinc-700" />
                                )}
                                <span>Waiting for the sender to start</span>
                            </div>
                        )}
                        <div className="flex items-center gap-2.5 text-sm text-zinc-600">
                            <Circle className="h-3.5 w-3.5 shrink-0 text-zinc-700" />
                            Files stream in below
                        </div>
                    </div>
                )}

            {/* Contribute to global stats toggle — visible while waiting, before any file arrives */}
            {receivedFiles.length === 0 && (
                <StatsContributionToggle enabled={reportStatsEnabled} onChange={onReportStatsChange} />
            )}

            {showBulk && (
                    <div className="grid grid-cols-1 xs:grid-cols-2 sm:grid-cols-2 gap-2 mb-3 animate-in fade-in slide-in-from-top-2 duration-300">
                        <Button
                            onClick={onDownloadAll}
                            aria-disabled={isDownloading || isZipping}
                            className="w-full bg-white text-black hover:bg-zinc-200 font-medium transition-colors border-none aria-disabled:pointer-events-none aria-disabled:opacity-50"
                        >
                            {isDownloading ? (
                                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            ) : (
                                <Download className="w-4 h-4 mr-2" />
                            )}
                            <span>{isDownloading ? 'Downloading...' : 'Download All'}</span>
                        </Button>
                        <Button
                            onClick={onDownloadZip}
                            aria-disabled={isDownloading || isZipping}
                            className="w-full bg-zinc-800 text-white hover:bg-zinc-700 font-medium transition-colors border border-zinc-700 aria-disabled:pointer-events-none aria-disabled:opacity-50"
                        >
                            {isZipping ? (
                                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                            ) : (
                                <FileArchive className="w-4 h-4 mr-2" />
                            )}
                            <span>{isZipping ? 'Zipping...' : 'Download ZIP'}</span>
                        </Button>
                    </div>
                )}

            {(isZipping || isDownloading) && downloadProgress.total > 0 && (
                // Not for a translator: a file's name, and counts that would stand
                // still on a page the browser has translated.
                <div translate="no" className="bg-zinc-800/50 rounded-lg p-3 border border-zinc-700 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                        <span id={downloadLabelId} className="text-zinc-400 truncate max-w-[120px] sm:max-w-[180px]">
                            {downloadProgress.label}
                        </span>
                        <span className="text-white font-mono">
                            {downloadProgress.current}/{downloadProgress.total}
                        </span>
                    </div>
                    {/* A progress bar to a screen reader too, named by the label
                        above it, as the transfer's bar and the /r page's are. */}
                    <div
                        role="progressbar"
                        aria-labelledby={downloadLabelId}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round((downloadProgress.current / downloadProgress.total) * 100)}
                        className="bg-white/20 relative h-2 w-full overflow-hidden rounded-full"
                    >
                        <div
                            className="bg-white h-full transition-all motion-reduce:transition-none"
                            style={{ width: `${(downloadProgress.current / downloadProgress.total) * 100}%` }}
                        />
                    </div>
                    <div className="text-xs text-zinc-500 text-center">
                        {Math.round((downloadProgress.current / downloadProgress.total) * 100)}% complete
                    </div>
                </div>
            )}
            <ReceivedFilesList receivedFiles={receivedFiles} listRef={listRef} onSaved={onSaved} />

            {receivedFiles.length > 0 && (
                <div className="pt-1 pb-0.5 px-0.5">
                    <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-400">
                        {`${receivedFiles.length} ${receivedFiles.length === 1 ? 'file' : 'files'} (${formatBytes(receivedFiles.reduce((s, f) => s + f.fileSize, 0))})`}
                    </span>
                </div>
            )}

            {typeof navigator !== 'undefined' && isIosDevice(navigator.userAgent, navigator.maxTouchPoints) && showBulk && (
                <p className="text-[10px] text-zinc-400 text-center mt-1">Tip: Use &quot;Download ZIP&quot; for the best experience on iOS.</p>
            )}

            {/* An early end comes first: it is a latched fact, and it must not
                wait behind a status that still says a file is arriving. The
                check belongs to a full count alone. It used to follow the list,
                so one file of three with the sender gone read as finished. */}
            {summary.kind === 'short' ? (
                <div className="flex w-full items-start justify-center gap-2 text-xs leading-relaxed text-amber-300 pt-2">
                    <AlertTriangle className="h-3 w-3 shrink-0 mt-[3px] text-amber-400" />
                    <span>{summary.text}</span>
                </div>
            ) : busy ? (
                <div className="flex w-full items-center justify-center gap-2 text-xs text-zinc-400 animate-pulse pt-2">
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                    <span className="truncate max-w-[200px] sm:max-w-[280px]">
                        {status}
                    </span>
                </div>
            ) : summary.kind === 'complete' ? (
                <div className="flex w-full items-center justify-center gap-2 text-xs text-zinc-400 pt-2">
                    {/* The desktop's rule (D-161): a green circle-check only
                        when every file's SHA-256 matched, a gray plain check
                        for a receive that finished with some file checked by
                        size only. The file rows above keep their green
                        circles: those say a file is here, not that it was
                        hashed. */}
                    {verifiedLine ? (
                        <CheckCircle2 data-mark="verified" className="h-3 w-3 shrink-0 text-green-500" />
                    ) : (
                        <Check data-mark="plain" className="h-3 w-3 shrink-0 text-zinc-500" />
                    )}
                    <span>{summary.text}</span>
                </div>
            ) : summary.kind === 'waiting' && (
                <div className="flex w-full items-center justify-center gap-2 text-xs text-zinc-400 pt-2">
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                    <span>{summary.text}</span>
                </div>
            )}

            {/* The words the green check stands for, for screen readers only:
                it was a visible line until the check carried it. Its own block
                element, never a second span inside the completion line above:
                the audit's TEXT.received is the anchored regex
                /^(\d+) files? received$/ against innerText, so anything sharing
                that line breaks it. */}
            {verifiedLine && !busy && receivedFiles.length > 0 && (
                <p className="sr-only">{verifiedLine}</p>
            )}
        </div>
    );
}
