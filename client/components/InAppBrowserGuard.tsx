'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, Copy, Check, SquareArrowOutUpRight } from 'lucide-react';
import { copyText } from '@/lib/clipboard';
import { detectInAppBrowser, isAndroid, type DetectedApp } from '@/lib/inAppBrowser';
import type { UmamiWindow } from '@/hooks/useTransferAnalytics';

interface Props {
    children: React.ReactNode;
    /** The notice's last sentence: where to open the page instead. The default
     *  suits a share link, which works in any current browser. A page that
     *  works in fewer passes its own, as /r does: "Chrome or Safari" there
     *  sent people to a browser no request link page lists. */
    advice?: string;
    /** The title of the box of steps. The default suits a share link, where
     *  the steps are how to do what the sentence above them asks. /r passes
     *  its own: its sentence recommends a computer, and the steps open the
     *  phone's own browser, which is the other choice. */
    stepsTitle?: string;
}

export function InAppBrowserGuard({
    children,
    advice = 'Open Floe in Chrome or Safari for the best experience.',
    stepsTitle = 'How to open in your browser',
}: Props) {
    const [{ detectedApp, android, currentUrl, ready }, setInit] = useState<{
        detectedApp: DetectedApp | null;
        android: boolean;
        currentUrl: string;
        ready: boolean;
    }>({ detectedApp: null, android: false, currentUrl: '', ready: false });
    const [dismissed, setDismissed] = useState(false);
    const [copied, setCopied] = useState(false);
    const copyResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // The last Copy did not reach the clipboard: said once under the button,
    // until the next try.
    const [copyFailed, setCopyFailed] = useState(false);
    const headingId = useId();
    const heading = useRef<HTMLHeadingElement>(null);
    const dialogRef = useRef<HTMLDivElement>(null);
    const pageRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const ua = navigator.userAgent;
        const app = detectInAppBrowser(ua);
        // Only where the overlay draws it: this is the whole link, key and all, and every
        // other browser would hold it in React state for nothing.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setInit({ detectedApp: app, android: isAndroid(ua), currentUrl: app ? window.location.href : '', ready: true });
        if (app) {
            try {
                (window as UmamiWindow).umami?.track('in-app-browser-detected', {
                    app,
                    platform: isAndroid(ua) ? 'android' : 'ios',
                });
            } catch {
                // Analytics failure is non-fatal
            }
        }
    }, []);

    // An aria-modal dialog takes focus when it opens, or a screen reader starts
    // on the withheld page behind it.
    useEffect(() => {
        if (detectedApp && !dismissed) heading.current?.focus();
    }, [detectedApp, dismissed]);

    // While the card shows, make everything outside it inert so keyboard focus
    // and screen readers cannot reach behind it.
    useEffect(() => {
        if (!detectedApp || dismissed) return;
        const dialog = dialogRef.current;
        if (!dialog) return;

        const appliedInert: HTMLElement[] = [];
        for (let cur: HTMLElement | null = dialog; cur && cur !== document.body; cur = cur.parentElement) {
            const parent: HTMLElement | null = cur.parentElement;
            if (!parent) break;
            for (const child of Array.from(parent.children)) {
                if (child !== cur && child instanceof HTMLElement && !child.hasAttribute('inert')) {
                    child.setAttribute('inert', '');
                    appliedInert.push(child);
                }
            }
        }

        return () => {
            for (const el of appliedInert) {
                el.removeAttribute('inert');
            }
        };
    }, [detectedApp, dismissed]);

    // When Continue anyway closes the card, move keyboard focus to the first
    // focusable control in the page's main landmark.
    useEffect(() => {
        if (!dismissed) return;
        const start = Date.now();
        const timer = setInterval(() => {
            if (Date.now() - start > 1000) {
                clearInterval(timer);
                return;
            }
            if (document.activeElement && document.activeElement !== document.body) {
                clearInterval(timer);
                return;
            }
            const main = pageRef.current?.querySelector('main');
            if (!main) return;
            const candidates = main.querySelectorAll<HTMLElement>('a[href], button, input, [tabindex]');
            for (const el of Array.from(candidates)) {
                if (
                    el.hasAttribute('disabled') ||
                    (el as HTMLButtonElement | HTMLInputElement).disabled ||
                    el.hasAttribute('hidden') ||
                    el.hidden ||
                    el.tabIndex < 0
                ) {
                    continue;
                }
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') {
                    continue;
                }
                el.focus();
                if (document.activeElement && document.activeElement !== document.body) {
                    clearInterval(timer);
                    break;
                }
            }
        }, 25);
        return () => clearInterval(timer);
    }, [dismissed]);

    // This component only ever renders inside a Facebook, Instagram, TikTok
    // or WeChat webview, which is the environment most likely to block the
    // async clipboard API, so it was the worst place to claim "Link copied"
    // unconditionally. The link is on the card as selectable text for a manual
    // copy, and a copy that failed says so: it used to change nothing, and the
    // link the comment here promised was never drawn (A8a-B1).
    const handleCopy = async () => {
        if (!(await copyText(currentUrl))) {
            setCopyFailed(true);
            return;
        }
        setCopyFailed(false);
        setCopied(true);
        if (copyResetRef.current) clearTimeout(copyResetRef.current);
        copyResetRef.current = setTimeout(() => setCopied(false), 2000);
    };

    useEffect(() => {
        return () => {
            if (copyResetRef.current) clearTimeout(copyResetRef.current);
        };
    }, []);

    // Wait for the one-tick detection effect before mounting children.
    // If we render children immediately (before detection), P2PTransfer's
    // mount effect will emit join-room and steal the receiver slot even
    // while the in-app browser overlay is showing.
    if (!ready) return null;
    if (!detectedApp) return <>{children}</>;
    if (dismissed) return <div className="contents" ref={pageRef}>{children}</div>;

    const appName = detectedApp === 'InAppBrowser' ? 'this app' : detectedApp;

    return (
        <>
            {/* Full-screen overlay — children are intentionally NOT rendered
                so P2PTransfer cannot join the room from the in-app browser.
                It scrolls, and the box centers with my-auto rather than the
                overlay's align-items: centering by items-center pushed a box
                taller than the window off both edges, out of reach, which
                left Continue anyway unreachable on a phone held sideways. */}
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={headingId}
                className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-zinc-950/90 p-5 backdrop-blur-md"
            >
                <div className="my-auto w-full max-w-sm overflow-hidden rounded-2xl border border-white/[0.08] bg-zinc-900 shadow-[0_32px_64px_-12px_rgba(0,0,0,0.8)]">

                    {/* Top accent strip */}
                    <div className="h-px w-full bg-gradient-to-r from-transparent via-white/20 to-transparent" />

                    <div className="p-6">
                        {/* Icon + heading */}
                        <div className="mb-6 flex flex-col items-center gap-4 text-center">
                            {/* Gradient ring with lucide glyph */}
                            <div className="relative flex h-16 w-16 items-center justify-center">
                                <div className="absolute inset-0 rounded-full bg-gradient-to-br from-white/20 via-white/5 to-transparent" />
                                <div className="absolute inset-[2px] rounded-full bg-zinc-900" />
                                <SquareArrowOutUpRight className="relative h-6 w-6 text-white" strokeWidth={1.75} />
                            </div>

                            <div className="space-y-1.5">
                                <h2 ref={heading} id={headingId} tabIndex={-1} className="text-xl font-bold tracking-tight text-white outline-none">
                                    Open in your browser
                                </h2>
                                <p className="text-sm leading-relaxed text-zinc-400">
                                    {appName === 'this app' ? 'This in-app browser' : `${appName}’s browser`} has limited support for file transfers. {advice}
                                </p>
                            </div>
                        </div>

                        {/* Platform-specific instructions */}
                        <div className="mb-5 rounded-xl border border-white/[0.06] bg-white/[0.03] p-4">
                            <p className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
                                {stepsTitle}
                            </p>
                            {android ? (
                                <ol className="space-y-3">
                                    <li className="flex items-start gap-3 text-sm text-zinc-400">
                                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[11px] font-bold text-zinc-300">
                                            1
                                        </span>
                                        <span>
                                            Tap the{' '}
                                            <kbd className="mx-0.5 inline-flex items-center rounded bg-white/10 px-1.5 py-0.5 font-mono text-xs text-zinc-200">
                                                &#8942;
                                            </kbd>{' '}
                                            menu at the top right
                                        </span>
                                    </li>
                                    <li className="flex items-start gap-3 text-sm text-zinc-400">
                                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[11px] font-bold text-zinc-300">
                                            2
                                        </span>
                                        <span>
                                            Tap{' '}
                                            <span className="font-medium text-zinc-200">&quot;Open in browser&quot;</span>
                                            {' '}or{' '}
                                            <span className="font-medium text-zinc-200">&quot;Open in Chrome&quot;</span>
                                        </span>
                                    </li>
                                </ol>
                            ) : (
                                <ol className="space-y-3">
                                    <li className="flex items-start gap-3 text-sm text-zinc-400">
                                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[11px] font-bold text-zinc-300">
                                            1
                                        </span>
                                        <span>
                                            Tap the{' '}
                                            <ExternalLink className="mx-0.5 inline h-3.5 w-3.5 align-middle text-zinc-300" />
                                            {' '}icon or{' '}
                                            <kbd className="mx-0.5 inline-flex items-center rounded bg-white/10 px-1.5 py-0.5 font-mono text-xs text-zinc-200">
                                                &middot;&middot;&middot;
                                            </kbd>{' '}
                                            menu
                                        </span>
                                    </li>
                                    <li className="flex items-start gap-3 text-sm text-zinc-400">
                                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-[11px] font-bold text-zinc-300">
                                            2
                                        </span>
                                        <span>
                                            Tap{' '}
                                            <span className="font-medium text-zinc-200">&quot;Open in Safari&quot;</span>
                                            {' '}or{' '}
                                            <span className="font-medium text-zinc-200">&quot;Open in Browser&quot;</span>
                                        </span>
                                    </li>
                                </ol>
                            )}
                        </div>

                        {/* The link itself, whole and selectable: what a manual
                            copy works from when the button cannot copy. */}
                        <p className="mb-3 select-all break-all rounded-lg border border-white/[0.06] bg-black/30 px-3 py-2 font-mono text-xs leading-relaxed text-zinc-300">
                            {currentUrl}
                        </p>

                        {/* Copy link button */}
                        <button
                            onClick={handleCopy}
                            className="mb-3 flex w-full items-center justify-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black transition-all duration-150 hover:bg-zinc-100 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ice"
                        >
                            {copied ? (
                                <>
                                    <Check className="h-4 w-4 text-green-600" strokeWidth={2.5} />
                                    <span>Link copied</span>
                                </>
                            ) : (
                                <>
                                    <Copy className="h-4 w-4" />
                                    <span>Copy link to paste in browser</span>
                                </>
                            )}
                        </button>

                        {copyFailed && (
                            <p role="status" className="mb-3 text-center text-xs leading-relaxed text-amber-300">
                                Couldn’t copy. Press and hold the link above to copy it.
                            </p>
                        )}

                        {/* Continue anyway */}
                        <button
                            onClick={() => setDismissed(true)}
                            className="w-full py-1 text-center text-xs text-zinc-400 transition-colors hover:text-zinc-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ice"
                        >
                            Continue anyway (some features may not work)
                        </button>
                    </div>
                </div>
            </div>
        </>
    );
}
