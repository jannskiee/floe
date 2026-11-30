import type {CSSProperties} from 'react';
import {Minus, Settings, Square, X} from 'lucide-react';
import {WindowMinimise, WindowToggleMaximise, Quit} from '../../wailsjs/runtime/runtime';
import {BoltMark, cn} from './ui';
import {Tooltip} from './Tooltip';
import {ignoreRepeat} from './RequestLinkView';

// Wails turns any element with `--wails-draggable: drag` into a window drag
// handle; children marked `no-drag` (the window controls) stay clickable.
const drag = {['--wails-draggable' as never]: 'drag'} as CSSProperties;
const noDrag = {['--wails-draggable' as never]: 'no-drag'} as CSSProperties;

/** TitleBar is the custom frameless chrome: brand lockup on the left, app
 *  settings plus window controls on the right. The whole strip drags the
 *  window; double-click toggles maximise. */
export default function TitleBar({onSettings, settingsActive, onStartOver}: {
    onSettings: () => void;
    settingsActive: boolean;
    onStartOver: () => void;
}) {
    return (
        <div
            style={drag}
            onDoubleClick={() => WindowToggleMaximise()}
            className="flex h-9 shrink-0 select-none items-center justify-between border-b border-white/[0.06] bg-zinc-950 pl-2"
        >
            {/* the brand lockup is a Start-over button: clears a messy state back
                to a fresh app, mirroring the browser's click-the-logo reset */}
            <Tooltip label="Start over" keys="Ctrl+R" align="start">
                <button
                    // The one focusable element mounted on every screen, which is
                    // what makes it the app's fallback when focus would otherwise
                    // be orphaned. App.tsx looks it up by this id; do not remove
                    // it without giving that lookup somewhere else to land.
                    id="floe-lockup"
                    style={noDrag}
                    onClick={onStartOver}
                    // Keep open, Keep going, Start over and Escape hand focus
                    // to the lockup, so repeats of the Enter that pressed them
                    // land on it; a first press still starts over.
                    onKeyDown={ignoreRepeat}
                    onDoubleClick={(e) => e.stopPropagation()}
                    aria-label="Start over"
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 transition-colors hover:bg-white/[0.06] focus-visible:outline-2 focus-visible:outline-ice"
                >
                    <BoltMark className="size-3.5 text-white"/>
                    <span className="text-[13px] font-semibold tracking-tight text-white">Floe</span>
                    <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-600">desktop</span>
                </button>
            </Tooltip>

            <div style={noDrag} onDoubleClick={(e) => e.stopPropagation()} className="flex items-center">
                <Tooltip label="Settings" keys="Ctrl+,">
                    <button
                        // App.tsx looks the gear up by this id to hand focus back
                        // when Settings closes; ignoreRepeat keeps the held Enter
                        // that pressed Back from opening Settings again.
                        id="floe-settings-trigger"
                        onKeyDown={ignoreRepeat}
                        aria-label="Settings"
                        aria-pressed={settingsActive}
                        onClick={onSettings}
                        className={cn(
                            'grid h-9 w-11 place-items-center transition-colors hover:bg-white/10',
                            settingsActive ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-100',
                        )}
                    >
                        <Settings className="size-4"/>
                    </button>
                </Tooltip>
                <span aria-hidden className="mx-1 h-3.5 w-px bg-white/10"/>
                <Tooltip label="Minimize">
                    <button
                        aria-label="Minimize"
                        onClick={() => WindowMinimise()}
                        className="grid h-9 w-11 place-items-center text-zinc-500 transition-colors hover:bg-white/10 hover:text-zinc-100"
                    >
                        <Minus className="size-4"/>
                    </button>
                </Tooltip>
                <Tooltip label="Maximize">
                    <button
                        aria-label="Maximize"
                        onClick={() => WindowToggleMaximise()}
                        className="grid h-9 w-11 place-items-center text-zinc-500 transition-colors hover:bg-white/10 hover:text-zinc-100"
                    >
                        <Square className="size-3.5"/>
                    </button>
                </Tooltip>
                <Tooltip label="Close">
                    <button
                        aria-label="Close"
                        onClick={() => Quit()}
                        className="grid h-9 w-11 place-items-center text-zinc-500 transition-colors hover:bg-red-500/90 hover:text-white"
                    >
                        <X className="size-4"/>
                    </button>
                </Tooltip>
            </div>
        </div>
    );
}
