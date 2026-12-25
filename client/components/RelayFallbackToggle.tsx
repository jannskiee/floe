import { AlertTriangle } from 'lucide-react';

interface RelayFallbackToggleProps {
    relayEnabled: boolean;
    onChange: (enabled: boolean) => void;
}

/**
 * Sender-side "Network relay fallback" checkbox card, shown after files are
 * picked but before the share link is created. Purely presentational; the
 * relayEnabled state lives in P2PTransfer (via useRelayConfiguration).
 */
export function RelayFallbackToggle({ relayEnabled, onChange }: RelayFallbackToggleProps) {
    return (
        <div>
            <label className="flex items-start gap-3 cursor-pointer group/relay select-none">
                <div className="relative flex-shrink-0 mt-0.5">
                    <input
                        type="checkbox"
                        checked={relayEnabled}
                        onChange={(e) => onChange(e.target.checked)}
                        className="peer sr-only"
                    />
                    <div className={`h-4 w-4 rounded-sm border transition-all duration-150 flex items-center justify-center peer-focus-visible:ring-[3px] peer-focus-visible:ring-ice/50 peer-focus-visible:outline-hidden ${relayEnabled
                            ? 'bg-white border-white text-zinc-950'
                            : 'bg-transparent border-zinc-500 group-hover/relay:border-zinc-400'
                        }`}>
                        {relayEnabled && (
                            <svg viewBox="0 0 10 8" fill="none" className="h-2.5 w-2.5">
                                <path d="M1 4l2.5 2.5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                        )}
                    </div>
                </div>
                <div className="min-w-0 space-y-1">
                    <p className="text-sm font-medium text-zinc-200 leading-none">Network relay fallback</p>
                    <p className="text-xs text-zinc-500 leading-relaxed">
                        Files go through it only when a direct connection isn&apos;t possible; most transfers stay direct. 2 GB limit when relayed.{' '}
                        <a
                            href="/how-it-works#relay"
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="text-zinc-400 hover:text-white underline underline-offset-2 transition-colors"
                        >
                            Learn more
                        </a>
                    </p>
                </div>
            </label>
            {!relayEnabled && (
                <div className="mt-3 bg-amber-500/10 border border-amber-500/20 rounded-lg p-3 flex items-start gap-2.5">
                    <AlertTriangle className="h-4 w-4 text-amber-400 flex-shrink-0 mt-0.5" />
                    <p className="text-xs text-amber-300 leading-relaxed">
                        Relay fallback is disabled. Transfers may fail if either device is on mobile data or a restricted network and a direct connection cannot be established.
                    </p>
                </div>
            )}
        </div>
    );
}
