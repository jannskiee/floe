import {useEffect, useReducer, useRef, useState} from 'react';
import {
    AnswerRequest,
    CancelRequestDrop,
    CancelTransfer,
    CloseRequestLink,
    ConfirmClose,
    CheckForUpdate,
    ContextMenuState,
    DisableContextMenu,
    EnableContextMenu,
    EngineProtocolVersion,
    GetPendingFiles,
    GetRequestLink,
    GetSettings,
    GetVersion,
    IsInstalled,
    IsPackaged,
    MakeRequestLink,
    OpenFile,
    OpenFolder,
    PasteFiles,
    ReceiveByCode,
    RetryRequestLink,
    RevealFile,
    SelectFiles,
    SelectFolder,
    SetCheckUpdates,
    SetSettings,
    SetToastSound,
    SetToasts,
    StartSend,
    StartSendText,
    TestServer,
} from "../wailsjs/go/main/App";
import {EventsOn, EventsOff, OnFileDrop, OnFileDropOff, BrowserOpenURL} from "../wailsjs/runtime/runtime";
import {
    ArrowLeft,
    Check,
    ChevronDown,
    Download,
    Folder,
    FolderOpen,
    History,
    Send,
    SquareArrowOutUpRight,
    X,
} from 'lucide-react';
import {BoltMark, Button, cn, DialogShell, Eyebrow, Input, rowDescClass, rowLabelClass, StatusDot} from './components/ui';
import {
    NOTIFICATION_SETTINGS_URI,
    NOTIFICATIONS_HEADING,
    OPEN_NOTIFICATION_SETTINGS,
    OPEN_NOTIFICATION_SETTINGS_LABEL,
    PLAY_SOUND,
    SHOW_NOTIFICATIONS,
    SHOW_NOTIFICATIONS_OFF,
    SHOW_NOTIFICATIONS_ON,
    WINDOWS_NOTIFICATIONS,
    WINDOWS_NOTIFICATIONS_DESCRIPTION,
    advancedSummary,
    hostOf,
    webPlaceholder,
} from './settings';
import {UNDO_WINDOW_MS, clearLabel, clearedAnnouncement, clearedLabel, restorable, restoredAnnouncement, stagedSnapshot, supersededBy, undoLabel, type Cleared} from './clear';
import {resetWarning} from './reset';
import {friendlyError, serverMatters} from './errors';
import {
    acceptedPrompt,
    autoAcceptShown,
    EMPTY_DRAFT,
    errorCode as requestErrorCode,
    initialRequestUI,
    linkOpen,
    noticeVisible,
    normalizeSnapshot,
    parsePastedLink,
    phase as requestPhase,
    reduce as reduceRequest,
    RETRY_FOCUS_MS,
    stoppingDrop,
    type Lifetime,
    type RequestDraft,
} from './requestLink';
import {
    ANNOUNCE_GUARD_LIFTED,
    ANNOUNCE_REQUEST,
    AUTO_ACCEPT_CHIP,
    CLOSE_DROP_RECEIVING_LINE,
    CLOSE_FLOE,
    CLOSE_LINK_ALSO_LINE,
    CLOSE_LINK_OPEN_LINE,
    CODE_PASTE_LINE,
    CODE_TAB,
    DECLINED_LINE,
    KEEP_FLOE_OPEN,
    LINK_OPEN_DESCRIPTION,
    OPEN_IN_BROWSER,
    REQUEST_TAB,
    START_OVER_LINK_LINE,
    STOPPED_HEADING,
    WAITING_LINE,
    doneHeading,
    endedLine,
    stoppedCard,
} from './requestCopy';
import {formatIncoming, type IncomingPreview} from './incoming';
import {track, type Marker, type Prog, type TransferProgress} from './progress';
import {baseName, mergePaths, normPath} from './paths';
import {HISTORY_CAP, loadHistory, REQUEST_NAMES_CAP, requestHistoryEntry, type HistEntry} from './history';
import {DOWNLOAD_URL, bareVersion, isNewerDesktopVersion} from './update';
import TitleBar from './components/TitleBar';
import {Tooltip} from './components/Tooltip';
import {NoticeStack, RequestNotice, UNDO_ANCHOR_ID, UpdateNotice, UndoToast} from './components/Toasts';
import {SettingAction, SettingRow, SettingField} from './components/SettingsPrimitives';
import {ProgressRow, StatusLine, FooterNote, Dropzone, FileList, FileSummary, VerifiedMark} from './components/TransferBits';
import SharePanel from './components/SharePanel';
import HistoryView from './components/HistoryView';
import RequestLinkView, {DECLINED_LINE_ID, ignoreRepeat, LABEL_INPUT_ID, PROMPT_ACTIONS_ID, PROMPT_HEADING_ID} from './components/RequestLinkView';
import {useCardPin} from './cardPin';
import {useCopied} from './copied';

type Mode = 'send' | 'receive' | 'history';

// Initial status lines, shared by the useState initializers and Start-over so
// a reset lands on the exact same copy a fresh launch shows.
const INITIAL_SEND_STATUS = 'Select or drag files, then click Send';
const INITIAL_RECV_STATUS = 'Enter a code or link, then click Receive';

// The hidden H2 line the Receive tab points its aria-describedby at.
const RECEIVE_DESCRIPTION_ID = 'floe-receive-link-open';

// Windows paths compare case-insensitively; normalize for dedupe and removal but
// keep the original strings for display and for the Go side.
const isWindows = navigator.userAgent.includes('Windows');
// macOS reserves some Cmd combos for its app menu, so a few shortcuts differ there.
// WKWebView reports "Macintosh" even on Apple Silicon; the UA is synchronous, unlike
// the Wails Environment() promise, so the once-registered key listener can read it.
const isMac = navigator.userAgent.includes('Macintosh');

// Whether the focused element takes typed text, which is what the keyboard
// shortcut handlers below pause for. A Settings switch (and a request link's
// Auto-accept) is a hidden checkbox: it takes Space, not text, so it does not
// count, or the shortcuts would die for as long as a switch holds focus.
const isTextField = (el: HTMLElement | null): boolean => {
    if (!el) return false;
    if (el.tagName === 'INPUT') return (el as HTMLInputElement).type !== 'checkbox';
    return el.tagName === 'TEXTAREA' || el.isContentEditable;
};
const aboutLabelClass = 'text-[13px] leading-5 text-zinc-400';
const aboutValueClass = 'shrink-0 font-mono text-xs text-zinc-300';

// The settings card. overflow-hidden clips full-bleed row hover fills to the
// rounded corners.
const cardClass = 'overflow-hidden rounded-lg border border-white/[0.06] bg-white/[0.02]';
// Inset separators between card rows, replacing divide-y: they start 14px inside
// the card edges (the macOS/Linear read), and unlike divide-y they are drawn by
// each row's own before: pseudo, so they cannot leak a stray line under the
// collapsed Advanced disclosure (v4 divide-y compiles to :not(:last-child)
// border-bottom with no hidden/collapsed escape).
const insetHairline = '[&>*+*]:relative [&>*+*]:before:absolute [&>*+*]:before:inset-x-3.5 [&>*+*]:before:top-0 [&>*+*]:before:h-px [&>*+*]:before:bg-white/[0.05]';
// The words of a console's sub-tab row (Send > FILES | TEXT, Receive > CODE |
// REQUEST LINK), the chosen one underlined in white.
const subTabClass = (on: boolean) => cn('border-b pb-0.5 font-mono text-[10px] uppercase tracking-[0.2em] transition-colors',
    on ? 'border-white text-zinc-200' : 'border-transparent text-zinc-400 hover:text-zinc-300');

function App() {
    // Only the transfer tabs are ever persisted; anything else in the store
    // (stale or hand-edited) falls back to Send.
    const [mode, setMode] = useState<Mode>(() => {
        const m = localStorage.getItem('floe:mode');
        return m === 'send' || m === 'receive' ? m : 'send';
    });
    // Where the header clock button returns to when leaving the history view.
    const prevModeRef = useRef<Mode>('send');
    // Whether the full-screen settings view covers the transfer UI.
    const [settingsOpen, setSettingsOpen] = useState(false);
    // Whether the "start over?" confirm overlay is showing. Not only about a live
    // transfer: see resetWarning in reset.ts for every state that raises it.
    const [confirmReset, setConfirmReset] = useState(false);
    // The sentence the Start over dialog is showing, captured when it opens. See
    // startOver for why this is not read live.
    const [resetMsg, setResetMsg] = useState('');
    // Whether the "close Floe?" confirm overlay is showing. Raised by the Go
    // side's close hook when a transfer is running; every close path (titlebar
    // X, Alt+F4, taskbar) funnels through that hook, which is why the guard
    // lives in Go and this is only the dialog.
    const [closeGuard, setCloseGuard] = useState(false);
    // Whether the "reset all settings?" confirm overlay is showing. Deliberately
    // NOT named confirmReset: that one guards Start over, which clears the
    // transfer UI and keeps every preference. This one is the opposite.
    const [confirmDefaults, setConfirmDefaults] = useState(false);
    // Whether any of the three confirm dialogs above is up: one answer for
    // everything that waits behind a dialog (the app-level shortcuts, the
    // primary action, the picker, the undo offer and its bar). Each of those
    // used to test its own subset, and none of the subsets held closeGuard,
    // which an open request link raises with nothing busy: Ctrl+Enter then
    // started a transfer under "Close Floe?", and Ctrl+O, Ctrl+V, Ctrl+H and
    // Ctrl+, tested nothing, so they moved the screen behind any of the three
    // and closed "Reset all settings?" by closing Settings under it. The ref
    // is for the key listeners, which are registered once and see only the
    // first render's state, and for addFiles, which a drop and a second
    // launch call from once-registered listeners. Ctrl+R is not among them:
    // it is the titlebar lockup's own action, the lockup stays reachable
    // above every scrim, and startOver itself waits behind the two dialogs
    // that are not its own.
    const modalOpen = confirmReset || confirmDefaults || closeGuard;
    const modalOpenRef = useRef(false);
    modalOpenRef.current = modalOpen;
    // Failure text, rendered inside the open dialog. It cannot borrow testStatus,
    // which lives in the Advanced section: that section is usually collapsed and
    // below the fold, so a failed reset would report itself somewhere hidden,
    // beside a button nobody pressed.
    const [resetErr, setResetErr] = useState('');
    // Success announcement for the zero-height live region under the Reset card.
    // Sighted users see the rows change by themselves, so this exists for screen
    // readers, which otherwise get silence.
    const [resetDone, setResetDone] = useState('');
    // Seeded from the key this used to live in, then replaced by the Go-owned
    // record on mount. See the GetSettings effect for why both steps exist.
    const [hideIP, setHideIP] = useState(() => localStorage.getItem('floe:hideIP') === '1');

    // Self-hosting: the signaling server this app talks to, and the web app its
    // share links point at. Both empty means Floe's own servers. These are read
    // from Go on mount rather than seeded from localStorage, because Go owns them.
    const [serverAddr, setServerAddr] = useState('');
    const [webAddr, setWebAddr] = useState('');
    const [testStatus, setTestStatus] = useState('');
    // Each address has its own probe. Keep the pending set in a ref for the
    // click guard and async completions, and render a snapshot of it.
    const pendingServerChecks = useRef(new Set<string>());
    const [checkingServers, setCheckingServers] = useState<ReadonlySet<string>>(() => new Set<string>());
    const testing = checkingServers.has(serverAddr.trim());
    // Transient label flip on the About Copy button.
    const {copied: aboutCopied, copyText} = useCopied<true>();

    // Whether the Advanced section is open. null means "not touched this visit",
    // which is what lets a configured server force it open without preventing the
    // user from collapsing it again. Resolved into advExpanded further down.
    // Editing either address opens it too, so emptying the only one set does not
    // close it over the field being typed in.
    const [advOpen, setAdvOpen] = useState<boolean | null>(null);

    // Mirrors of the settings values, following the file's existing ref idiom.
    // Two callers need them: saveSettings, which must not read a stale render
    // closure, and the send:error handler, which is registered once with an empty
    // dependency array and so can never see current state.
    const serverAddrRef = useRef('');
    serverAddrRef.current = serverAddr;
    const webAddrRef = useRef('');
    webAddrRef.current = webAddr;
    const hideIPRef = useRef(false);
    hideIPRef.current = hideIP;

    // Send state
    const [files, setFiles] = useState<string[]>([]);
    // What the send view is staging: a file selection or a typed text note.
    const [sendKind, setSendKind] = useState<'files' | 'text'>('files');
    const [sendText, setSendText] = useState('');
    const [sendCode, setSendCode] = useState('');
    const [sendLink, setSendLink] = useState('');
    const [sendStatus, setSendStatus] = useState(INITIAL_SEND_STATUS);
    const [sending, setSending] = useState(false);
    const [sendProg, setSendProg] = useState<TransferProgress | null>(null);
    const [sendDone, setSendDone] = useState(false);
    // Whether the receiver's delivery report said every file matched its
    // SHA-256. Reduced to a boolean in the event handler; the counts never
    // reach a render.
    const [sendVerified, setSendVerified] = useState(false);
    const [sentCount, setSentCount] = useState(0);
    // The note the last COMPLETED send put on the wire, '' when that send was
    // files. Start over compares the box against it: send:done leaves the
    // textarea mounted and still full, so this is the only way to tell "the note
    // I just sent is sitting there" (no prompt) from "I have started typing the
    // next one" (prompt, because that text lives in this field and nowhere else).
    const [sentText, setSentText] = useState('');
    const [peerConnected, setPeerConnected] = useState(false);
    const [filesOpen, setFilesOpen] = useState(false);
    // What Clear last took away, and whether its bar is still on screen. These
    // are two lifetimes, not one, and keeping them apart is the whole point:
    // the BAR is a passing message and goes on a timer, while the OFFER behind
    // it stands until something retires it. So the clock decides how long the
    // message is visible, never whether the undo is still available, and Ctrl+Z
    // reaches it either way. A timed control whose only route expires with it
    // would be a WCAG 2.2.1 failure, and it would also make the Start over
    // prompt about a cleared note stop being true while the user was reading it.
    // The timer id is a ref because nothing renders from it and because the
    // once-registered handlers have to be able to cancel it.
    const [cleared, setCleared] = useState<Cleared | null>(null);
    const [offerUp, setOfferUp] = useState(false);
    const clearedTimer = useRef<number | null>(null);
    // Readable from the once-registered file-drop and paste closures, which see
    // only the first render's state. Same idiom as busyRef below.
    const clearedRef = useRef<Cleared | null>(null);
    clearedRef.current = cleared;
    // What the live region says. A piece of state rather than a render of
    // `cleared`, because an undo has to ANNOUNCE something: emptying the region
    // is a removal, and removals are not spoken.
    const [announce, setAnnounce] = useState('');
    const sendStart = useRef<Marker>(null);
    const sendCancel = useRef(false);
    // Snapshot of the sent file names, readable from the once-registered
    // send:done closure (which must not touch React state directly).
    const sentNamesRef = useRef<string[]>([]);
    // The text handed to the engine by the send in flight, '' for a file send.
    // Same once-registered-closure rule as sentNamesRef above: send:done reads
    // this rather than sendText, which it would only ever see as '' from mount.
    const outgoingTextRef = useRef('');
    // Total bytes of the in-flight send, harvested from progress events for the
    // history entry (same once-registered-closure rule: refs only).
    const sendBytesRef = useRef(0);
    // Files in the in-flight send, folders walked, harvested from progress
    // events (fileCount) for the history entry, so a folder counts as the files
    // in it, as a receive's row does (same once-registered-closure rule).
    const sendFilesRef = useRef(0);

    // Receive state
    const [code, setCode] = useState('');
    // A request or drop link the owner pasted into CODE, as the parsed http(s)
    // href Open in browser may hand to the default browser; '' when none. Set
    // only by receive()'s pre-check, cleared by any edit of the field.
    const [pastedRequestLink, setPastedRequestLink] = useState('');
    const [output, setOutput] = useState(() => localStorage.getItem('floe:saveDir') || '');
    // Opt-OUT model like the browser: report unless explicitly disabled. Seeded
    // from localStorage, then replaced by the Go-owned record on mount.
    const [reportStats, setReportStats] = useState(() => localStorage.getItem('floe:report-stats') !== '0');
    const reportStatsRef = useRef(true);
    reportStatsRef.current = reportStats;
    const [recvStatus, setRecvStatus] = useState(INITIAL_RECV_STATUS);
    const [receiving, setReceiving] = useState(false);
    const [recvProg, setRecvProg] = useState<TransferProgress | null>(null);
    const [recvDir, setRecvDir] = useState('');
    const [recvDone, setRecvDone] = useState(false);
    // Whether every file this receive committed passed its SHA-256 check.
    // Counted in refs, because the recv:file-done handler is registered once
    // with [] deps, so a state value read inside it would be the first
    // render's forever. Only the reduced boolean is state.
    const [recvVerified, setRecvVerified] = useState(false);
    const recvVerifiedRef = useRef(0);
    const recvFilesRef = useRef(0);
    // The pre-transfer preview line ("Incoming: 3 files · 812 MB"), set by the
    // recv:incoming event before the first byte lands.
    const [incoming, setIncoming] = useState('');
    const recvStart = useRef<Marker>(null);
    const recvCancel = useRef(false);
    // Monotonic id of the latest receive attempt: the frontend twin of the Go
    // generation tag. A cancelled attempt's promise settles AFTER an instant
    // restart has re-armed the UI, so its catch/finally must go quiet instead
    // of stomping the live attempt's state.
    const recvAttempt = useRef(0);
    // Receive file names, keyed by fileIndex: harvested from progress events,
    // and from recv:file-done, which an empty file gets without any progress.
    // Both senders number files 1 to N in commit order, so the count of
    // recv:file-done events so far is the file's fileIndex. A Map, not an
    // array: if the engine corrects a SavedName at commit time (a name
    // collision surfaced by the final rename), the corrected event must
    // REPLACE the entry, or one file would count twice in
    // history and the single-file Open/Reveal buttons would vanish.
    const recvNamesRef = useRef<Map<number, string>>(new Map());
    // Total bytes of the in-flight receive, for the history entry.
    const recvBytesRef = useRef(0);

    // Local transfer history (successful transfers only), newest first.
    const [history, setHistory] = useState<HistEntry[]>(() => loadHistory(() => localStorage.getItem('floe:history')));
    // Whether the destructive Clear action is awaiting its inline confirm.
    const [confirmClear, setConfirmClear] = useState(false);
    // Which history row (keyed by histKey, position-independent) is expanded.
    const [expandedRow, setExpandedRow] = useState<string | null>(null);

    // Selected ICE path of the in-flight transfer ('' until known). One transfer
    // at a time (busy-gated), so a single value covers send and receive.
    const [route, setRoute] = useState('');

    // Live busy flag for the OnFileDrop closure, which is registered once with []
    // deps and would otherwise read a stale `busy`.
    const busyRef = useRef(false);

    // Windows Explorer right-click menu registration state.
    const [ctxMenu, setCtxMenu] = useState(false);
    // Whether this build runs from an MSIX package (Microsoft Store install).
    // Packaged builds hide the right-click toggle: an MSIX process's registry
    // writes land in a private view Explorer never reads, so the entry cannot
    // work there. Defaults to false (fail-open, matching the Go probe), so the
    // NSIS/portable builds never lose the row to a detection hiccup.
    const [packaged, setPackaged] = useState(false);

    // About row data, fetched once from the Go side.
    const [appVer, setAppVer] = useState('');
    const [proto, setProto] = useState<number | null>(null);

    // Update notice. updateVer arrives from the Go checker at most once per
    // launch ('' = nothing to show). The dismissal is session state on
    // purpose: the notice may legitimately return on a later launch while the
    // build is still behind, and nothing on disk needs to remember an X.
    const [updateVer, setUpdateVer] = useState('');
    const [updateDismissed, setUpdateDismissed] = useState(false);
    const [checkUpdates, setCheckUpdates] = useState(true);
    // Settings > Notifications. Go-owned like checkUpdates, and the zero value
    // of both Go fields is today's behavior, so both default to on. Sound keeps
    // its value while notifications are off: the row is dimmed, not cleared.
    const [notificationsOn, setNotificationsOn] = useState(true);
    const [notificationSound, setNotificationSound] = useState(true);

    // The Request link lane as this window sees it (requestLink.ts). Go is
    // authoritative; the reducer adopts its snapshots and keeps only what Go
    // never sees. None of it feeds `busy`: an open link must never lock out
    // Send or code Receive (spec 06 5.1).
    const [reqUI, dispatchReq] = useReducer(reduceRequest, initialRequestUI);
    const [reqProgress, setReqProgress] = useState<Prog | null>(null);
    // The newest lane generation a request:state snapshot or the
    // GetRequestLink pull has named (F2-03).
    const reqProgressGen = useRef(0);
    // Which half of Receive shows. Not persisted: entering Receive shows
    // REQUEST LINK while the lane has something to say, CODE otherwise.
    const [receiveKind, setReceiveKind] = useState<'code' | 'request'>('code');
    // Whether the prompt block is on screen (the notice hides while it is).
    const [promptInView, setPromptInView] = useState(false);
    // The request lane's own screen-reader channel (A1, A2): a fourth
    // persistent span, for the reason the update and undo spans give.
    const [reqAnnounce, setReqAnnounce] = useState('');
    // The base folder for request links, remembered like floe:saveDir.
    const [requestSaveDir, setRequestSaveDir] = useState(() => {
        try { return localStorage.getItem('floe:requestSaveDir') || ''; } catch { return ''; }
    });
    // Label and Link ends stay in memory until a link is made or Start over, so
    // another view does not clear them; Auto-accept stays with the form.
    const [requestDraft, setRequestDraft] = useState<RequestDraft>(EMPTY_DRAFT);
    const [formResets, setFormResets] = useState(0); // Start overs so far; each turns Auto-accept off.

    // Ctrl+O, files that arrive, Ctrl+Z and a Start over that asks nothing
    // change the card with no tab pressed, so the control the keyboard is on
    // can go with the old card, or be disabled, as Send is with nothing left
    // to send. Each calls cardChanging before it makes its change, and the
    // effect after the History one hands focus on. Counted only while a
    // control has focus: after a click on empty space focus is on nothing,
    // and a drop or Ctrl+O must not move it. A count rather than a flag, set
    // with a functional update, because the once-registered listeners reach
    // this through stageFiles and hold the first render's values, and a
    // canceled pick, which draws nothing, must leave nothing behind for the
    // files that come later.
    const [cardChanges, setCardChanges] = useState(0);
    function cardChanging() {
        const el = document.activeElement;
        if (!el || el === document.body) return;
        setCardChanges((n) => n + 1);
    }

    // addFiles merges incoming paths into the send selection. Shared by OS
    // drops, second-instance launches, and cold-start args; safe to call from
    // once-registered closures (functional updates + stable setters only).
    // Refused while a transfer runs and behind a confirm dialog (modalOpen),
    // where a drop or a second launch staged files and moved the screen under
    // the dialog, closing Settings under Reset all settings?. Refused, not
    // queued, as a drop during a transfer always was.
    function addFiles(paths: string[]) {
        if (!paths || !paths.length || busyRef.current || modalOpenRef.current) return;
        setSettingsOpen(false);
        setMode('send');
        setSendKind('files');
        stageFiles(paths);
    }

    // stageFiles merges paths into the send selection, the part addFiles and
    // both send pickers share. supersede, functional updates and stable setters
    // only, so the once-registered closures that reach it through addFiles see
    // nothing stale.
    function stageFiles(paths: string[]) {
        cardChanging();
        supersede('files');
        setFiles((prev) => mergePaths(prev, paths, isWindows));
        setSendDone(false);
        setSendStatus('');
    }

    async function toggleCtxMenu(v: boolean) {
        setCtxMenu(v);
        try {
            if (v) await EnableContextMenu();
            else await DisableContextMenu();
            localStorage.setItem('floe:ctx-menu', v ? '1' : '0');
        } catch {
            setCtxMenu(!v); // revert on failure, marker untouched
        }
    }

    // Check for updates and the two notification switches are not routed
    // through saveSettings: each field is owned by its own Go setter, so the
    // whole-record save below can never clobber it. Each is set at once and put
    // back if its setter throws, the toggleCtxMenu pattern.
    function optimistic(set: (v: boolean) => void, persist: (v: boolean) => Promise<void>) {
        return async (v: boolean) => {
            set(v);
            try { await persist(v); } catch { set(!v); }
        };
    }
    const toggleCheckUpdates = optimistic(setCheckUpdates, SetCheckUpdates);
    const toggleNotifications = optimistic(setNotificationsOn, SetToasts);
    const toggleNotificationSound = optimistic(setNotificationSound, SetToastSound);

    // saveSettings writes the whole record, because Go persists it as one file.
    //
    // Every value is read from a ref rather than from the render closure, and a
    // changed value is passed in explicitly. React state updates are asynchronous,
    // so a handler that calls setHideIP(v) and then saves would otherwise persist
    // the value it just replaced.
    //
    // It resolves true once Go has saved the record and false when Go refused it
    // (the status line then says so). It never rejects.
    function saveSettings(
        next?: {hideIP?: boolean; reportStats?: boolean},
        showError = () => true,
    ): Promise<boolean> {
        return SetSettings(
            serverAddrRef.current.trim(),
            webAddrRef.current.trim(),
            next?.hideIP ?? hideIPRef.current,
            next?.reportStats ?? reportStatsRef.current,
        ).then(
            () => true,
            (e) => {
                if (showError()) setTestStatus('Error: could not save settings. ' + e);
                return false;
            },
        );
    }

    // Hide my IP address and Contribute to global stats are saved with the whole
    // record. A refused save puts the switch back, as optimistic() does for the
    // Go-owned switches: a request link reads the saved record, so the screen
    // must never show a value Go did not keep.
    const toggleHideIP = (v: boolean) => {
        setHideIP(v);
        void saveSettings({hideIP: v}).then((saved) => { if (!saved) setHideIP(!v); });
    };
    const toggleReportStats = (v: boolean) => {
        setReportStats(v);
        void saveSettings({reportStats: v}).then((saved) => { if (!saved) setReportStats(!v); });
    };

    // Addresses are saved on blur rather than per keystroke: a half-typed address
    // written to disk would be picked up by a transfer started before typing
    // finished. Blur alone is not enough, though. React does not fire blur on
    // unmount, and Escape, the Back button and the history shortcut all close
    // Settings directly, so a typed address was previously discarded while the UI
    // still showed it. The closing-edge effect below covers those exits.
    //
    // Wrapped rather than passed straight to onBlur: React would hand the
    // FocusEvent to saveSettings as its `next` argument.
    const saveOnBlur = () => { void saveSettings(); };

    // The check runs in Go: the WebView's own content-security policy blocks
    // cross-origin requests, so the frontend cannot reach a server itself.
    async function testServer() {
        // Guarded rather than disabled. A disabled button loses focus to <body>,
        // and this probe runs three stages, two of up to six seconds and one of up
        // to forty-five, so a keyboard user could be stranded for nearly a minute.
        // The button stays focusable and reports aria-disabled instead.
        const address = serverAddrRef.current.trim();
        if (pendingServerChecks.current.has(address)) return;
        pendingServerChecks.current.add(address);
        setCheckingServers(new Set(pendingServerChecks.current));
        setTestStatus('');
        // Capture the address before the save; the user can edit the field or
        // start a different check while either Go call is still in flight.
        const isCurrentAddress = () => serverAddrRef.current.trim() === address;
        try {
            // After a refused save Go still uses the old record, so a check
            // of this address would hide the error saveSettings just wrote.
            if (!(await saveSettings(undefined, isCurrentAddress))) return;
            const r = await TestServer(address);
            if (isCurrentAddress()) {
                setTestStatus(r.ok ? (r.message || 'Connected') : 'Error: ' + r.message);
            }
        } catch (e) {
            if (isCurrentAddress()) setTestStatus('Error: ' + e);
        } finally {
            pendingServerChecks.current.delete(address);
            setCheckingServers(new Set(pendingServerChecks.current));
        }
    }

    // serverNote is appended, while a custom server is set, to the three failed
    // transfer lines that two different servers can explain (serverMatters).
    //
    // This is the moment a forgotten server override actually costs somebody
    // something: two people on different servers simply never find each other, and
    // every message they see describes a network problem. Settings can explain the
    // setting perfectly and still not reach a user who is not in Settings, so the
    // explanation has to come to them. Reads a ref because the send:error handler
    // is registered once and cannot see current state.
    function serverNote(line: string): string {
        const s = serverAddrRef.current.trim();
        return s && serverMatters(line) ? ` · Both people must use ${hostOf(s)}` : '';
    }

    // Copies the About rows for pasting into a bug report, with the Copied mark
    // every copy button shares (useCopied).
    //
    // The server line is the whole reason this button is worth having: almost every
    // confusing report about a transfer that will not connect comes down to the two
    // people being on different servers, and that is invisible in a screenshot.
    async function copyAbout() {
        const lines = [
            'Floe desktop',
            `App version: ${appVer || 'dev'}`,
            `Transfer protocol: ${proto == null ? 'unknown' : proto}`,
            `Server: ${serverAddrRef.current.trim() || 'api.floe.one (default)'}`,
        ];
        if (webAddrRef.current.trim()) lines.push(`Share links: ${webAddrRef.current.trim()}`);
        await copyText(true, lines.join('\n'));
    }

    // Clears both addresses and persists immediately. It cannot rely on the blur
    // path, because no input was focused when the button was pressed.
    // If its row removes the button, restore focus when it falls to the page.
    async function useFloeServer() {
        setServerAddr('');
        setWebAddr('');
        setTestStatus('');
        serverAddrRef.current = '';
        webAddrRef.current = '';
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            document.getElementById('floe-advanced-trigger')?.focus();
        });
        await saveSettings();
    }

    // Puts every setting this screen owns back to the value Floe ships with.
    //
    // Writes FIRST, then updates React state, so a failed write leaves the screen
    // showing what is actually still on disk. There is nothing to roll back.
    //
    // Calls SetSettings with explicit literals rather than going through
    // saveSettings(), which reads serverAddrRef and friends. Those refs are
    // assigned during render, so calling it in the same tick as setServerAddr('')
    // would persist the values being cleared. The refs are updated by hand here
    // for the same reason.
    //
    // It deliberately does NOT call EnableContextMenu. The Windows right-click
    // entry is registry state, not a setting this screen owns: enabling it writes
    // the running executable's path (and this binary ships under two names), and
    // clearing the 'floe:ctx-menu' marker alone would make the auto-enable branch
    // in the mount effect write the registry silently on the NEXT launch. Touch
    // both or neither, and the answer is neither. The dialog says so out loud.
    // Do not "fix" this by wiring the context menu in.
    async function resetAllSettings() {
        setResetErr('');
        try {
            await SetSettings('', '', false, true);
            await SetCheckUpdates(true);
            await SetToasts(true);
            await SetToastSound(true);
        } catch (e) {
            // Four persists means a partial failure is possible: re-pull what
            // actually landed on disk so the screen never diverges from it.
            try {
                const c = await GetSettings();
                setServerAddr(c.server || '');
                setWebAddr(c.web || '');
                setHideIP(c.hideIP);
                setReportStats(c.reportStats);
                setCheckUpdates(!c.noUpdateCheck);
                setNotificationsOn(!c.noToasts);
                setNotificationSound(!c.silentToasts);
                serverAddrRef.current = c.server || '';
                webAddrRef.current = c.web || '';
            } catch { /* unreadable config: leave the screen as is */ }
            setResetErr('Error: could not save settings. ' + e);
            return;
        }
        setServerAddr('');
        setWebAddr('');
        setHideIP(false);
        setReportStats(true);
        setCheckUpdates(true);
        setNotificationsOn(true);
        setNotificationSound(true);
        setOutput('');
        setTestStatus('');
        serverAddrRef.current = '';
        webAddrRef.current = '';
        setConfirmDefaults(false);
        setResetDone('Settings reset to defaults');
        focusResetTrigger();
    }

    // Returns focus to the Settings "Reset" button after the defaults dialog
    // closes, so a keyboard user is not dropped at the top of the document.
    //
    // #floe-reset-trigger lives INSIDE the settings screen, which is exactly
    // right here (the defaults dialog can only be raised from there) and exactly
    // wrong anywhere else. It was briefly used as a general fallback, which was a
    // no-op on every screen but Settings.
    //
    // Looked up by id rather than by ref because Button is a plain function
    // component shared with the transfer screen, whose props take no ref, and
    // this is not worth widening that surface. The rAF waits for the dialog to
    // unmount before moving focus.
    function focusResetTrigger() {
        requestAnimationFrame(() => document.getElementById('floe-reset-trigger')?.focus());
    }

    // The app's last-resort focus home: the titlebar lockup, which is the only
    // focusable element rendered on every screen, and which is itself the Start
    // over control. Use this wherever focus would otherwise be orphaned on a
    // screen you cannot predict.
    function focusLockup() {
        requestAnimationFrame(() => document.getElementById('floe-lockup')?.focus());
    }

    useEffect(() => {
        EventsOn('send:code', (data: {code: string; link: string}) => {
            if (sendCancel.current) return;
            setSendCode(data.code);
            setSendLink(data.link);
            setSendStatus('Waiting for the receiver');
        });
        EventsOn('send:status', (msg: string) => {
            if (sendCancel.current) return;
            setSendStatus(msg);
            // The only send:status today is "Sending..." (D-167; it was "Peer
            // connected. Sending..."), and it marks the moment the room is
            // consumed and the share panel can collapse.
            setPeerConnected(true);
        });
        EventsOn('send:progress', (p: Prog) => {
            if (sendCancel.current) return;
            sendBytesRef.current = p.grandTotal || p.totalBytes;
            sendFilesRef.current = p.fileCount;
            setSendProg(track(sendStart, p));
            setSendStatus('');
        });
        EventsOn('send:done', () => {
            if (sendCancel.current) return;
            setSendProg(null);
            setSending(false);
            // route is cleared on every terminal path, not just on cancel and
            // Start over. relayTone reads it while idle, so a finished relayed
            // transfer left an amber dot next to the word Ready.
            setRoute('');
            setSendDone(true);
            setSendStatus('');
            // Record what went out, so Start over can tell the note that was
            // delivered from one typed afterwards. Only a completed send writes
            // this, so a failed or cancelled one leaves the note unsent and it
            // keeps its prompt. Guarded on non-empty because a file send must not
            // erase the record of a note that really did go out earlier.
            if (outgoingTextRef.current) setSentText(outgoingTextRef.current);
            const names = sentNamesRef.current;
            // The row counts the files sent, folders walked, as a receive's row
            // does, and lists what was staged (a folder by its own name), the
            // first REQUEST_NAMES_CAP of them as a receive's row keeps. With no
            // progress event the count falls back to the items staged.
            setHistory((prev) => [{kind: 'send' as const, names: names.slice(0, REQUEST_NAMES_CAP), count: sendFilesRef.current || names.length, bytes: sendBytesRef.current || undefined, at: Date.now()}, ...prev].slice(0, HISTORY_CAP));
        });
        EventsOn('send:error', (msg: string) => {
            if (sendCancel.current) return;
            setRoute('');
            const line = friendlyError(msg);
            setSendStatus(line + serverNote(line));
            setSending(false);
            // The progress row goes with the transfer. Left behind it froze
            // on screen at whatever percent it died at, and worse, kept Start
            // over's "a transfer is in progress" branch true for a dead
            // transfer, which then outranked and hid the unsent-note warning.
            // cancel() has always done this; the error path never did.
            setSendProg(null);
            // The room is dead after an error; drop the stale code and link.
            setSendCode('');
            setSendLink('');
            setPeerConnected(false);
        });
        EventsOn('recv:incoming', (p: IncomingPreview) => {
            if (recvCancel.current) return;
            setIncoming(formatIncoming(p));
        });
        EventsOn('recv:progress', (p: Prog) => {
            if (recvCancel.current) return;
            recvBytesRef.current = p.grandTotal || p.totalBytes;
            setRecvProg(track(recvStart, p));
            // Collect the on-disk names (savedName): after a collision the file
            // lands as "name (1).ext", and Open/Reveal and history must target
            // that, not the sender's name, or they act on the pre-existing file.
            const name = p.savedName || p.fileName;
            if (name) recvNamesRef.current.set(p.fileIndex, name);
        });
        EventsOn('send:route', (r: string) => {
            if (sendCancel.current) return;
            setRoute(r);
        });
        EventsOn('recv:route', (r: string) => {
            if (recvCancel.current) return;
            setRoute(r);
        });
        // Native file drop on the whole window (useDropTarget=false). Paths arrive
        // already resolved to absolute paths from the Go side.
        OnFileDrop((_x, _y, paths) => addFiles(paths), false);
        // Files forwarded by a second launch (Explorer context menu, drag onto
        // the exe while running).
        EventsOn('files:open', (paths: string[]) => addFiles(paths));
        // The Go close hook blocked a quit because a transfer is running; ask.
        // Setting state again while the dialog is already up is a no-op, so a
        // second press of the close button cannot stack dialogs.
        EventsOn('close:blocked', () => setCloseGuard(true));
        // Files passed on the command line before the frontend mounted.
        GetPendingFiles().then((paths) => { if (paths && paths.length) addFiles(paths); }).catch(() => {});
        // The Explorer entry at launch (DSK-04), by whose it is
        // (ContextMenuState). "self" runs this exe: the switch reads on.
        // "other" runs another copy that still exists: left alone, and the
        // switch reads off; only the owner's switch moves it here. "missing"
        // (no entry) registers when the owner last left the switch on
        // (floe:ctx-menu = '1'), and with no choice on record only on an
        // installed copy (IsInstalled), never '0'. An unzipped copy adds
        // nothing unasked (owner answer 26, off by default on portable):
        // deleting its folder left a dead entry no uninstaller removes.
        // "dead" (an entry whose program is gone) is registered over by that
        // same rule, and otherwise removed (DESKTOP-01): Floe Desktop 0.3.0
        // registered on the first run of every copy without a marker, so a
        // deleted 0.3.0 portable folder leaves one that this rule would
        // never repair, broken in Explorer behind a switch that reads off.
        // A launch never writes the marker, so it records the owner's choice
        // only. The installer's uninstaller deletes the key and keeps this
        // profile, so after a reinstall a '1' brings it back. "self-stale" is
        // this copy's own entry from before MultiSelectModel, which Windows
        // hides for more than 15 selected files (A3-B9): written again once,
        // whatever the marker says, since it is already there; Go then reads
        // it as self.
        //
        // Skipped entirely in a packaged (Microsoft Store) build: the write
        // would land in the package's private registry view, Explorer would
        // never show the entry, and a read could see the private copy while
        // the menu shows nothing. A failed IsPackaged probe falls through to
        // the unpackaged flow, matching the Go side's fail-open default.
        if (isWindows) {
            const initCtxMenu = () => {
                ContextMenuState().then(async (state) => {
                    if (state === 'self' || state === 'self-stale') {
                        setCtxMenu(true);
                        if (state === 'self-stale') EnableContextMenu().catch(() => {});
                        return;
                    }
                    if (state !== 'missing' && state !== 'dead') return;
                    const marker = localStorage.getItem('floe:ctx-menu');
                    if (marker === '1' || (marker === null && await IsInstalled())) {
                        EnableContextMenu().then(() => setCtxMenu(true)).catch(() => {});
                    } else if (state === 'dead') {
                        DisableContextMenu().catch(() => {});
                    }
                }).catch(() => {});
            };
            IsPackaged().then((p) => {
                if (p) {
                    setPackaged(true);
                    return;
                }
                initCtxMenu();
            }).catch(initCtxMenu);
        }
        return () => {
            EventsOff('send:code');
            EventsOff('send:status');
            EventsOff('send:progress');
            EventsOff('send:done');
            EventsOff('send:error');
            EventsOff('recv:incoming');
            EventsOff('recv:progress');
            EventsOff('send:route');
            EventsOff('recv:route');
            EventsOff('files:open');
            EventsOff('close:blocked');
            OnFileDropOff();
        };
    }, []);

    // The two verification events, in their own effect with their own teardown.
    // Deliberately NOT folded into the mount effect above: that one is eleven
    // listeners with a matching teardown and a first-render closure contract,
    // and it stays exactly as it is.
    useEffect(() => {
        EventsOn('recv:file-done', (d: {savedName: string; verified: boolean}) => {
            if (recvCancel.current) return;
            recvFilesRef.current += 1;
            if (d && d.savedName) recvNamesRef.current.set(recvFilesRef.current, d.savedName);
            if (d && d.verified) recvVerifiedRef.current += 1;
            setRecvVerified(recvFilesRef.current > 0 && recvVerifiedRef.current === recvFilesRef.current);
        });
        EventsOn('send:delivered', (d: {files: number; verified: number; hasVerified: boolean}) => {
            if (sendCancel.current) return;
            // The receiver's claim, so only the equality is read: a count above
            // the file count already arrives as hasVerified false.
            setSendVerified(!!d && d.hasVerified && d.files > 0 && d.verified === d.files);
        });
        return () => {
            EventsOff('recv:file-done');
            EventsOff('send:delivered');
        };
    }, []);

    // The Request link's two events, in their own effect with their own
    // teardown (KL-3): the mount effect above keeps exactly its eleven
    // listeners. Registered at launch (H7 S-1, FT-03b): they are local Wails
    // events and a call into Go, not network traffic, and no server is asked
    // anything before Make link. GetRequestLink is pulled after both
    // listeners exist, the GetPendingFiles ordering: a snapshot emitted in
    // between would otherwise be lost.
    //
    // A lane generation is one link and at most one drop, and Go emits
    // request:progress for the current generation only, so a snapshot naming
    // a newer generation than any before it clears the progress the last drop
    // left (F2-03): the next drop shows its own progress or none, never the
    // previous visitor's name and counts (a drop of empty files sends none).
    // It clears here, in event order, so a progress event right behind that
    // snapshot still shows.
    useEffect(() => {
        const adopt = (s: unknown) => {
            const snap = normalizeSnapshot(s);
            if (snap.gen > reqProgressGen.current) {
                reqProgressGen.current = snap.gen;
                setReqProgress(null);
            }
            dispatchReq({type: 'SNAPSHOT', snap});
        };
        EventsOn('request:state', adopt);
        EventsOn('request:progress', (p: Prog) => setReqProgress(p));
        GetRequestLink().then(adopt).catch(() => {});
        return () => {
            EventsOff('request:state');
            EventsOff('request:progress');
        };
    }, []);

    // Floe closed last time with a link open (O7). The marker holds only the
    // link's end time, never the link. Read once and cleared at once; a link
    // that would have ended anyway by now leaves no trace. It only makes
    // Receive open on REQUEST LINK, at its Make link form, until a new link
    // exists (D-170: the X5 line "Link ended when Floe closed" is cut).
    const openRequestAfterRelaunch = useRef(false);
    useEffect(() => {
        let until = 0;
        try {
            until = Number(localStorage.getItem('floe:requestLinkOpenUntil')) || 0;
            localStorage.removeItem('floe:requestLinkOpenUntil');
        } catch { /* storage unavailable */ }
        if (until > Date.now()) openRequestAfterRelaunch.current = true;
    }, []);

    // About data: fetched once; failures just leave the placeholders.
    useEffect(() => {
        GetVersion().then(setAppVer).catch(() => {});
        EngineProtocolVersion().then(setProto).catch(() => {});
    }, []);

    // Update notice: one pull per launch, the same shape as the About rows
    // (pull, not an event: startup runs before listeners exist). Go owns the
    // daily cache and every opt-out gate; an empty version means nothing to
    // show and a failure means silence. The promise can take seconds on the
    // first launch of a day, so nothing waits on it - the card just appears.
    useEffect(() => {
        CheckForUpdate().then((u) => { if (u && u.version) setUpdateVer(u.version); }).catch(() => {});
    }, []);

    // Settings live in a Go-owned file, not localStorage, so they survive the
    // webview profile. The profile is pinned to a stable path now (it used to be
    // keyed to the exe basename, which is how these toggles got stranded when the
    // binary shipped under two names), but the Go file also gives atomic writes
    // and pre-webview readability. Pulled once, the same way the About rows are.
    //
    // The toggles used to live in localStorage and are imported here exactly once.
    // `migrated` is what makes that safe in both directions: Go's zero value for a
    // bool is false while reportStats defaults to TRUE, so a fresh file is
    // indistinguishable from "switched everything off" without it, and re-running
    // the import would resurrect a preference the user had since changed.
    useEffect(() => {
        GetSettings()
            .then((c) => {
                setServerAddr(c.server || '');
                setWebAddr(c.web || '');
                // Not part of the migration below: the field never lived in
                // localStorage, and its zero value is the shipped default.
                setCheckUpdates(!c.noUpdateCheck);
                setNotificationsOn(!c.noToasts);
                setNotificationSound(!c.silentToasts);
                if (c.migrated) {
                    setHideIP(c.hideIP);
                    setReportStats(c.reportStats);
                    return;
                }
                const hip = localStorage.getItem('floe:hideIP') === '1';
                const rep = localStorage.getItem('floe:report-stats') !== '0';
                setHideIP(hip);
                setReportStats(rep);
                // .catch, not void: this is inside a .then callback, so the
                // chain's own .catch below never sees its rejection. It is the
                // one bridge call in the file that had none, and it rejects for
                // real when os.UserConfigDir fails, on every launch.
                SetSettings(c.server || '', c.web || '', hip, rep).catch(() => {});
            })
            .catch(() => {});
    }, []);

    // Entering Receive shows REQUEST LINK while the lane has something to say
    // (a link, a drop, a result or an error) or after a relaunch that closed
    // a link, CODE otherwise.
    const reqPhaseRef = useRef('ready');
    // Returning handlers set the half alongside the mode: otherwise Code's
    // autoFocus runs before this effect moves Receive to REQUEST LINK.
    const receiveKindForEntry = () => reqPhaseRef.current === 'ready' && !openRequestAfterRelaunch.current
        ? 'code'
        : 'request';
    useEffect(() => {
        if (mode !== 'receive') return;
        // Still needed when a relaunch starts on Receive, because the marker
        // for a link Floe closed is read after the first render.
        setReceiveKind(receiveKindForEntry());
    }, [mode]);

    // The next-launch marker: set to the link's end time while a link is
    // open, cleared once it is not (closed, expired, done, stopped, refused).
    // Gen 0 is the launch state, which must not clear what the launch read.
    useEffect(() => {
        try {
            if (linkOpen(reqUI.snap.state) && reqUI.snap.expiresAt) {
                localStorage.setItem('floe:requestLinkOpenUntil', String(reqUI.snap.expiresAt));
            } else if (reqUI.snap.gen > 0) {
                localStorage.removeItem('floe:requestLinkOpenUntil');
            }
        } catch { /* storage unavailable */ }
        // A link of this session ends the relaunch's pull toward REQUEST LINK.
        if (reqUI.snap.gen > 0) openRequestAfterRelaunch.current = false;
    }, [reqUI.snap.state, reqUI.snap.expiresAt, reqUI.snap.gen]);

    // One History row per finished drop (S1-DSK-09): the first time a lane
    // generation reaches done, or stopped with files saved, or save-blocked
    // (D-128, requestHistoryEntry). Go may re-emit a
    // terminal snapshot (a GetRequestLink pull, a later event of the same
    // gen), so the gens already recorded are remembered and a copy adds
    // nothing. The row keeps no link and no room id (requestHistoryEntry).
    const recordedGens = useRef(new Set<number>());
    useEffect(() => {
        const s = reqUI.snap;
        if ((s.state !== 'done' && s.state !== 'stopped') || recordedGens.current.has(s.gen)) return;
        recordedGens.current.add(s.gen);
        const row = requestHistoryEntry(s);
        // The row is keyed by its exclusive subfolder too: a webview reload
        // empties recordedGens and re-pulls a still-done lane, and the folder
        // that drop was saved into is already on a stored row (review F7).
        if (row) {
            setHistory((prev) => (row.dir && prev.some((h) => h.via === 'request' && h.dir === row.dir)
                ? prev
                : [row, ...prev].slice(0, HISTORY_CAP)));
        }
    }, [reqUI.snap]);

    // A1 once per prompt, and the channel emptied between prompts so the next
    // one is a change the screen reader speaks. A2 comes from the view.
    const lastPromptGen = useRef(0);
    const reqPrevState = useRef('');
    useEffect(() => {
        const s = reqUI.snap;
        const prev = reqPrevState.current;
        reqPrevState.current = s.state;
        if (s.state !== 'deciding') {
            const r = s.result;
            let line = '';
            if (s.state === 'done' && r) line = doneHeading(r.saved, r.bytes);
            else if (s.state === 'stopped' && r) line = `${STOPPED_HEADING}. ${stoppedCard(s.code, r.saved, r.files)}`;
            else if (s.state === 'ended') line = endedLine(s.code, s.expiresAt, Date.now());
            else if (s.state === 'declined') line = DECLINED_LINE;
            else if (s.state === 'waiting' && prev === 'making') line = WAITING_LINE;
            setReqAnnounce(line);
            return;
        }
        if (reqUI.snap.promptGen !== lastPromptGen.current) {
            lastPromptGen.current = reqUI.snap.promptGen;
            setReqAnnounce(ANNOUNCE_REQUEST);
        }
    }, [reqUI.snap.state, reqUI.snap.promptGen, reqUI.snap.gen]);

    // A full store makes setItem throw QuotaExceededError, and an effect that
    // throws takes the whole app off the screen, title bar and Close included
    // (ErrorBoundary's card stands in its place), so these three writes are
    // guarded: a refused write is dropped and the screen stays.
    // Persist only the transfer tabs; relaunching into History would be odd.
    useEffect(() => { try { if (mode !== 'history') localStorage.setItem('floe:mode', mode); } catch { /* storage unavailable */ } }, [mode]);
    // Persists only what the app changed. loadHistory swallows a parse error
    // and returns [], and this effect used to fire on mount, so a corrupt or
    // hand-edited store was overwritten with "[]" before anything could report
    // a problem. The store is documented as user-editable, so those bytes were
    // recoverable right up until this ran.
    //
    // The guard is IDENTITY, not a run counter: a ref flag set on the first
    // run is still set on the second, and StrictMode double-invokes effects in
    // development, so the counter version still wrote the fallback back under
    // `wails dev`. loadHistory runs once as a lazy initializer, so the array it
    // produced keeps its identity until setHistory makes a new one.
    const loadedHistory = useRef(history);
    useEffect(() => {
        if (history === loadedHistory.current) return;
        try { localStorage.setItem('floe:history', JSON.stringify(history)); } catch { /* storage unavailable */ }
    }, [history]);
    useEffect(() => { try { localStorage.setItem('floe:saveDir', output); } catch { /* storage unavailable */ } }, [output]);

    // Per-visit settings-screen state, forgotten when Settings closes by ANY route.
    // Collapsing Advanced is a per-visit choice, so reopening Settings with a
    // custom server configured always shows the fields again, which is what makes
    // "set it and forget it" structurally hard to do. The reset dialog and its
    // messages ride along here rather than being cleared at each exit point,
    // because doReset, addFiles and the history shortcut all close Settings
    // directly and would each need their own line otherwise.
    useEffect(() => {
        if (settingsOpen) return;
        setAdvOpen(null);
        setConfirmDefaults(false);
        setResetErr('');
        setResetDone('');
    }, [settingsOpen]);

    // Flush the addresses whenever Settings closes, by any route.
    //
    // The inputs save on blur, but React does not fire blur on unmount, and three
    // exits bypass it entirely: Escape, the Back button, and the Ctrl+H history
    // shortcut. Typing an address and pressing Escape used to discard it silently
    // while the field still showed the value, so the setting looked saved and was
    // not. Keyed on the closing edge only, so it does not run on mount.
    const wasSettingsOpen = useRef(false);
    useEffect(() => {
        if (wasSettingsOpen.current && !settingsOpen) void saveSettings();
        wasSettingsOpen.current = settingsOpen;
    }, [settingsOpen]);

    // Settings takes the whole window, so closing it by any route unmounts the
    // control that had focus, and focus falls to the page. It goes back to the
    // gear that opens Settings, as the Reset dialog hands it back to Reset.
    // Asked in the frame, so a control that takes focus itself (Receive's Code
    // field) and a handoff of its own (Review, Start over's dialog) win.
    // Opening it does the same to the card, since Ctrl+, works from any field,
    // so focus goes to the Settings heading then, as Review's prompt heading
    // takes it. Acting here, not in the shortcut, covers a click on the gear
    // that moves no focus too, and the heading only exists once Settings renders.
    const settingsWasOpen = useRef(false);
    useEffect(() => {
        if (settingsWasOpen.current === settingsOpen) return;
        settingsWasOpen.current = settingsOpen;
        const target = settingsOpen ? 'floe-settings-heading' : 'floe-settings-trigger';
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            document.getElementById(target)?.focus();
        });
    }, [settingsOpen]);

    useEffect(() => { busyRef.current = sending || receiving; }, [sending, receiving]);
    // The close dialog's premise is "a transfer is running". If it finishes or
    // is canceled while the dialog is up, dismiss: the Go hook no longer blocks
    // a close anyway, so the next X just closes, and stale copy would lie.
    // The lane joins in: with a link still open the Go hook keeps blocking, so
    // the dialog stays until nothing is live on any lane.
    const laneLive = linkOpen(reqUI.snap.state);
    useEffect(() => { if (!sending && !receiving && !laneLive) setCloseGuard(false); }, [sending, receiving, laneLive]);

    // That dismissal unmounts Keep open, which has focus while the dialog is up
    // (autoFocus), so focus would fall to the page. It goes where the update
    // notice sends it: the active Files or Text tab, else the gear, never the
    // lockup, whose Start over an Enter meant for Keep open would press, with
    // nothing running by then to ask about. Keyed on the dialog going, so the
    // first render moves nothing, and asked in the frame, only when focus fell
    // to the page, so Keep open's and Escape's own handoff to the lockup wins.
    const closeGuardWasUp = useRef(false);
    useEffect(() => {
        const leaving = closeGuardWasUp.current && !closeGuard;
        closeGuardWasUp.current = closeGuard;
        if (!leaving) return;
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            const target = document.getElementById('floe-send-kind') ?? document.getElementById('floe-settings-trigger');
            target?.focus();
        });
    }, [closeGuard]);

    // Leaving the history view abandons a pending Clear confirmation.
    useEffect(() => { if (mode !== 'history') setConfirmClear(false); }, [mode]);

    // Whether an undo can be taken right now: the offer exists, it belongs to the
    // tab on screen, and that screen is actually in front of the user. Ctrl+Z
    // reads this too, so the keystroke can never spend an offer from a screen
    // that cannot show what happened, the way primaryAction bails on Settings.
    //
    // Note what it is NOT: it is not whether the offer still EXISTS. Being unable
    // to undo from History does not end anything; walk back to Send and it is
    // there. Only supersededBy, a Start over or another Clear ends an offer.
    // Hiding and forgetting were the same act until the audit priced it: a note
    // became LESS safe the moment you cleared it, because sitting in the textarea
    // it survives a tab switch, Settings, History, a send and a cancel, while
    // held in an offer each of those destroyed it silently.
    const canUndo = !!cleared && mode === 'send' && !settingsOpen
        && !modalOpen && restorable(cleared, sendKind);
    // The bar is that, plus its own short life. The clock only ever lowers the
    // bar; coming back to the view raises it again with a fresh window.
    const barUp = canUndo && offerUp;

    // The bar's clock runs only while the bar is actually on screen and
    // reachable. Look somewhere else, open Settings, raise a dialog, and it
    // stops; come back and it starts again with its full few seconds. Time spent
    // behind a scrim or on another screen was never time the user could act in.
    // armUndo is a no-op while a timer is already running, so the `cleared`
    // dependency costs nothing on the render where a clear has just happened.
    useEffect(() => {
        if (!cleared) return;
        if (barUp) armUndo();
        else holdUndo();
    }, [barUp, cleared]);

    // One focus handoff for every way the bar can leave: its own expiry, an undo,
    // a dialog opening over it, leaving the send view, switching tab. A clear
    // deliberately puts focus ON the bar's button, so each of those would
    // otherwise destroy the element the keyboard is sitting on and drop focus to
    // the body, where the next Tab restarts at the title bar (WCAG 2.4.3,
    // technique F85). Handling it here rather than at each call site is the
    // point: previously two routes were handled and the rest were not.
    //
    // Two targets, because the first does not exist everywhere the bar can leave
    // from: #floe-send-kind lives inside the send view, so Ctrl+, and Ctrl+H
    // unmount it in the same commit and the lookup finds nothing. #floe-lockup is
    // the titlebar brand button, the only focusable element rendered on every
    // screen. An earlier attempt used #floe-reset-trigger for this, which is
    // inside the SETTINGS screen and therefore absent on exactly the routes that
    // needed it.
    //
    // The rescue fires only when focus is genuinely orphaned, so it can never
    // steal focus from something that legitimately took it, which is also how
    // the Start over dialog is left alone to focus its own safe button.
    const barWasUp = useRef(false);
    useEffect(() => {
        const leaving = barWasUp.current && !barUp;
        barWasUp.current = barUp;
        if (!leaving) return;
        if (document.activeElement && document.activeElement !== document.body) return;
        requestAnimationFrame(() => {
            const target = document.getElementById('floe-send-kind') ?? document.getElementById('floe-lockup');
            target?.focus();
        });
    }, [barUp]);

    // Ctrl+H (Cmd+Y on a Mac) and the History button swap the card's body for
    // History and back, so the control that had focus unmounts with it and
    // focus falls to the page. It goes to the History button, which stays in
    // the header both ways and says by its pressed state which one is showing.
    // Asked right after the commit, so the focus a click gave the button and
    // the Code field's own are left alone, and again in the frame, so the
    // gear's handoff and the undo bar's, whose frames run first, and a control
    // that takes focus meanwhile win. Only toggleHistory arms it: Ctrl+O and
    // files that arrive change the mode too, and the effect below hands their
    // focus on.
    const historyToggled = useRef(false);
    useEffect(() => {
        if (!historyToggled.current) return;
        historyToggled.current = false;
        if (document.activeElement && document.activeElement !== document.body) return;
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            document.getElementById('floe-history-trigger')?.focus();
        });
    }, [mode]);

    // The handoff for the changes cardChanging counts (Ctrl+O, files that
    // arrive, Ctrl+Z, a Start over that asks nothing). Focus that was lost (no
    // element, the page, or a disabled control, as for the receive below) goes
    // where the undo bar sends it: the pressed Files or Text tab, which says
    // where the card now is and does nothing for a key still held, else the
    // lockup, which is on every screen. Asked right after the commit, so the
    // Code or link field that takes focus as Receive mounts is left alone,
    // and again in the frame, so the gear's handoff and the drop zone's, whose
    // frames run first, and a control that takes focus meanwhile win.
    // Declared after the Settings and History effects for that frame order.
    useEffect(() => {
        if (!cardChanges) return;
        const lost = () => {
            const el = document.activeElement;
            return !el || el === document.body || el.matches(':disabled');
        };
        if (!lost()) return;
        requestAnimationFrame(() => {
            if (!lost()) return;
            const target = document.getElementById('floe-send-kind') ?? document.getElementById('floe-lockup');
            target?.focus();
        });
    }, [cardChanges]);

    // The same rule for the Send tab's action slot, which swaps Send for Cancel
    // and back, so the button the keyboard pressed unmounts as a send starts
    // and again as it ends. Focus goes to Cancel, then to the active Files or
    // Text tab, never to Send, which a held Enter would press again. With
    // another screen showing neither exists, and nothing moves. Asked in the
    // frame, so a handoff of its own (Start over's to the lockup) wins.
    const wasSending = useRef(sending);
    useEffect(() => {
        if (wasSending.current === sending) return;
        wasSending.current = sending;
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            const target = sending
                ? document.getElementById('floe-send-cancel')
                : document.getElementById('floe-send-kind');
            target?.focus();
        });
    }, [sending]);

    // The share panel leaves when the receiver joins while the send goes on,
    // which would drop focus from Copy code, Copy link, Show QR or Share to the
    // page. Focus goes to Cancel right above where the panel was, only when it
    // fell to the page, and only in the frame so another handoff wins.
    const shareUp = sending && !!sendLink && !peerConnected && !sendProg;
    const shareUpWasUp = useRef(false);
    useEffect(() => {
        const leaving = shareUpWasUp.current && !shareUp;
        shareUpWasUp.current = shareUp;
        if (!leaving) return;
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            document.getElementById('floe-send-cancel')?.focus();
        });
    }, [shareUp]);

    // The update notice's X, Get update and Escape each dismiss it, which
    // unmounts the button the keyboard is on. Focus goes to the active Files
    // or Text tab, else the gear, not the lockup, where the next press of
    // Enter would start over. Keyed on the dismissal, not on showUpdate, so the
    // notice stepping aside for a dialog or a transfer moves nothing.
    useEffect(() => {
        if (!updateDismissed) return;
        requestAnimationFrame(() => {
            if (document.activeElement && document.activeElement !== document.body) return;
            const target = document.getElementById('floe-send-kind') ?? document.getElementById('floe-settings-trigger');
            target?.focus();
        });
    }, [updateDismissed]);

    // A receive that starts disables Code or link, Save to and Browse, and
    // removes a finished receive's Open and Show in folder, so the control the
    // keyboard is on stops working. Focus goes to Cancel in the slot, only as a
    // receive starts, and only in the frame, after the key that started it has
    // been pressed. A disabled control counts as none: inside that frame the
    // disabled field still has focus, and the page only gets it after.
    const wasReceiving = useRef(receiving);
    useEffect(() => {
        const started = !wasReceiving.current && receiving;
        wasReceiving.current = receiving;
        if (!started) return;
        requestAnimationFrame(() => {
            const el = document.activeElement;
            if (el && el !== document.body && !el.matches(':disabled')) return;
            document.getElementById('floe-receive-action')?.focus();
        });
    }, [receiving]);

    // The undo timer is the one thing here that outlives a render, so it needs an
    // explicit teardown. (Started in the click handler, never in an effect: this
    // app renders under StrictMode, which double-invokes effects in dev.)
    useEffect(() => () => { if (clearedTimer.current !== null) clearTimeout(clearedTimer.current); }, []);

    // Escape dismisses whichever overlay is on top, else the settings screen.
    //
    // The branch order matches the paint order below: Start over renders last and
    // so sits on top, and it is dismissed first. No guard is needed for
    // confirmDefaults, because its trigger only exists inside the settingsOpen
    // branch, so confirmDefaults implies settingsOpen.
    useEffect(() => {
        if (!settingsOpen && !confirmReset && !closeGuard) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            // Start over did not need a handoff before, because focus never
            // entered it; it does now that it autofocuses its safe button. It
            // goes to the lockup, NOT to the settings Reset button: this dialog
            // is normally raised by Ctrl+R or by the lockup itself with Settings
            // closed, where that button does not exist.
            if (closeGuard) { setCloseGuard(false); focusLockup(); }
            else if (confirmReset) { setConfirmReset(false); focusLockup(); }
            else if (confirmDefaults) { setConfirmDefaults(false); focusResetTrigger(); }
            else setSettingsOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [settingsOpen, confirmReset, confirmDefaults, closeGuard]);

    // Ctrl/Cmd+R starts over (muscle memory for "reload").
    //
    // Skipped while a field has focus, like the o/Enter/h shortcuts below, but
    // for a sharper reason than theirs: this one destroys. doReset calls
    // setSendText(''), and a half-typed note lives in that state field and
    // nowhere else, so Ctrl+R with the caret in the textarea used to erase it
    // with no prompt and no undo. startOver's guard did not catch it either,
    // because nothing was transferring yet.
    //
    // preventDefault is belt and braces, not the mechanism. Wails disables the
    // webview's browser accelerator keys outright during setup
    // (PutAreBrowserAcceleratorKeysEnabled(false) in its windows frontend.go,
    // ungated and fatal on failure), and Ctrl+R is on that list, so this key has
    // never been able to reload the app. It is kept because it costs nothing and
    // would still be right if Wails ever stopped doing that.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R')) {
                e.preventDefault();
                const el = document.activeElement as HTMLElement | null;
                if (isTextField(el)) return;
                startOverRef.current();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    // Ctrl/Cmd+V pastes files (copied in Explorer) or a screenshot into the send
    // list, mirroring drag-drop. Ignored while typing in a field (so pasting a
    // code or a text note is untouched), while a transfer is busy, behind a
    // confirm dialog (modalOpen), and on OS key-repeat so holding the key
    // pastes once instead of flooding the list.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V'))) return;
            if (e.repeat) return;
            if (busyRef.current || modalOpenRef.current) return;
            const el = document.activeElement as HTMLElement | null;
            if (isTextField(el)) return;
            e.preventDefault();
            PasteFiles().then((paths) => { if (paths && paths.length) addFiles(paths); }).catch(() => {});
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    // App-level shortcuts: Ctrl/Cmd + O / Enter / , and History on Ctrl+H
    // (Windows, Linux) or Cmd+Y (macOS). One listener, once-registered like the
    // paste/reset handlers; state-reading actions go through refs (openPickerRef /
    // primaryActionRef / toggleHistoryRef) so this never re-binds. Fields keep
    // their own Enter handlers, so the letter keys and Enter skip while typing
    // (prevents a double-fire); comma is global, like a standard prefs key.
    // None of them acts behind a confirm dialog (modalOpen): the keystroke is
    // left alone there, so Enter on a dialog's focused button still answers
    // the dialog.
    useEffect(() => {
        const openHistory = () => {
            setSettingsOpen(false);
            toggleHistoryRef.current();
        };
        const onKey = (e: KeyboardEvent) => {
            if (!(e.ctrlKey || e.metaKey) || e.repeat) return;
            if (modalOpenRef.current) return;
            const el = document.activeElement as HTMLElement | null;
            const typing = isTextField(el);
            switch (e.key.toLowerCase()) {
                case 'o': // add files: jump to Send > Files and open the picker
                    if (typing) return;
                    e.preventDefault();
                    openPickerRef.current();
                    break;
                case 'enter': // the current tab's primary action (fields handle their own)
                    if (typing) return;
                    e.preventDefault();
                    primaryActionRef.current();
                    break;
                case ',': // toggle Settings
                    e.preventDefault();
                    setSettingsOpen((o) => !o);
                    break;
                // History (also leaves the Settings screen). The key is platform
                // specific: macOS gets Cmd+Y, the Safari/Chrome/Edge/Firefox
                // convention, because Cmd+H is the "Hide <App>" item in the default
                // macOS app menu Wails installs when main.go sets no Menu. Binding
                // it there would hide Floe instead of showing History.
                case 'h':
                    if (isMac || typing) return; // leave Cmd+H to the Hide menu item
                    e.preventDefault();
                    openHistory();
                    break;
                case 'y':
                    if (!isMac || typing) return; // Ctrl+Y is Redo on Windows
                    e.preventDefault();
                    openHistory();
                    break;
                // Undo the clear. This is the route that genuinely does not
                // depend on the clock: the bar goes after a few seconds, the
                // offer behind it stands until something stages or changes the
                // send view, and this reaches it either way. A timed control
                // whose only route expires with it would be a WCAG 2.2.1
                // failure, and this is also what every desktop user tries first.
                // Skipped while typing so the textarea keeps its own undo, and
                // silent when nothing is pending so Ctrl+Z stays free for the
                // field the user is actually in.
                case 'z':
                    // Shift excluded: Ctrl+Shift+Z is redo on every platform that
                    // has it, and performing an undo there would be the opposite
                    // of what was asked.
                    if (typing || e.shiftKey || !undoClearRef.current()) return;
                    e.preventDefault();
                    break;
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    async function pickFiles() {
        try {
            const picked = await SelectFiles();
            if (picked && picked.length) stageFiles(picked);
        } catch {
            // dialog cancelled
        }
    }

    // pickFolder opens the folder picker and hands a chosen folder on, for the
    // send view, both Save to fields and the request link's Save to.
    async function pickFolder(use: (dir: string) => void) {
        try {
            const dir = await SelectFolder();
            if (dir) use(dir);
        } catch {
            // dialog cancelled
        }
    }

    // Folders merge like files. Known edge: picking a folder plus a file inside it
    // sends that file twice (the engine walks the folder); path dedupe cannot see it.
    function pickSendFolder() { return pickFolder((dir) => stageFiles([dir])); }

    // No discard here, and not by oversight: an offer only ever stands over
    // an emptied tab, so there is no row left to remove from while one is up. If
    // Clear ever learns to clear a subset, this needs the call.
    function removeFile(path: string) {
        setFiles((prev) => prev.filter((f) => normPath(f, isWindows) !== normPath(path, isWindows)));
        setSendDone(false);
    }

    // discardCleared throws the standing offer away, whatever it is and whichever
    // tab it belongs to. It is TAB-BLIND, which is why it is named for what it
    // costs rather than for tidying up, and why its call sites are counted.
    //
    // There are exactly four, and only one of them is safe to copy. Three are
    // deliberate endings: Start over (which prompts first), another Clear (which
    // replaces it), and an undo (which has just spent it). The fourth is
    // supersede below, which is the guarded wrapper and the only caller that
    // checks whose offer it is about to end.
    //
    // Do not add a fifth without proving the offer is genuinely dead. Three
    // separate audit rounds failed on exactly that mistake: a call added to a
    // transition that felt like an ending (a tab switch, opening Settings,
    // Ctrl+O, a send, a cancel) but was not, each one silently destroying a
    // typed note whose only copy this offer was. If what you mean is "this tab
    // has new content now", call supersede(kind) instead, which cannot touch an
    // offer belonging to the other tab.
    //
    // Safe from the once-registered closures: a ref and stable setters, nothing
    // else.
    function discardCleared() {
        holdUndo();
        setOfferUp(false);
        setCleared(null);
        setAnnounce('');
    }

    // supersede is the only AUTOMATIC way an offer ends. New content on the tab
    // the offer came from overtakes it, because undo replaces rather than merges
    // and putting the old payload back would destroy what was just staged.
    // Content on the other tab overtakes nothing. Reads the ref, not the state,
    // because the drop and paste paths call this from closures bound at mount.
    function supersede(kind: 'files' | 'text') {
        const c = clearedRef.current;
        if (c && supersededBy(c, kind)) discardCleared();
    }

    // holdUndo stops the bar's countdown without taking the bar down, and
    // armUndo starts a fresh one. Pointing at the bar holds it, so it cannot go
    // out from under a pointer travelling towards it, and so does a dialog
    // opening over it: time a message spends behind a scrim is not time the user
    // had to read it.
    function holdUndo() {
        if (clearedTimer.current !== null) {
            clearTimeout(clearedTimer.current);
            clearedTimer.current = null;
        }
    }

    // Lowering the bar is all this does. The offer it was announcing is
    // untouched, and the focus it may have been holding is caught by the single
    // handoff effect above, which covers this route and the five others.
    function armUndo() {
        if (clearedTimer.current !== null) return;
        clearedTimer.current = window.setTimeout(() => {
            clearedTimer.current = null;
            setOfferUp(false);
        }, UNDO_WINDOW_MS);
    }

    // clearStaged empties what the current tab is holding and offers it back for
    // a few seconds. No confirm: re-picking files is tedious rather than
    // destructive, the same judgement resetWarning makes about staged files, and
    // an undo catches the slip a prompt would have caught without taxing every
    // deliberate clear.
    function clearStaged() {
        const snap = stagedSnapshot(sendKind, files, sendText);
        if (!snap) return;
        discardCleared();
        if (snap.kind === 'files') setFiles([]);
        else setSendText('');
        setSendDone(false);
        // Blanked for the same reason every staging path blanks it: whatever it
        // said was about a payload that no longer exists. Without this, a
        // "Canceled" from an earlier send would reappear when the offer went.
        setSendStatus('');
        setCleared(snap);
        setOfferUp(true);
        setAnnounce(clearedAnnouncement(snap));
        // The clock is armed by the effect that owns it, so it can never run
        // while the bar is not actually on screen.
        //
        // Clear unmounts with the last thing it cleared, so focus would fall to
        // the body. Moving it to Undo keeps the keyboard where the user was, and
        // tells a screen reader the offer exists. The guidance against toasts
        // taking focus is about ones that arrive unbidden; this one is the
        // synchronous product of a click on a button that destroyed itself, so
        // the choice is a destination or nowhere. Same id lookup as
        // focusResetTrigger, for the same reason.
        requestAnimationFrame(() => document.getElementById(UNDO_ANCHOR_ID)?.focus());
    }

    // Undo replaces rather than merges, because it cannot collide: new content on
    // the offer's own tab has already superseded it. Returns whether it actually
    // put something back, so the Ctrl+Z handler can stay silent (and leave the
    // keystroke alone) when there is nothing to undo. No clock here: the bar may
    // be long gone and the offer is still good.
    function undoClear(): boolean {
        // Refuses rather than discards. An offer sitting out a visit to the other
        // tab, or to Settings, is still perfectly good, and Ctrl+Z pressed over
        // there should do nothing at all rather than quietly spend it somewhere
        // the user cannot see the result.
        if (!cleared || !canUndo) return false;
        // The undo bar's own handoff covers an undo made while it is up. Once
        // it has gone, the restored files can take the control with focus.
        cardChanging();
        const snap = cleared;
        discardCleared();
        if (snap.kind === 'files') setFiles(snap.files);
        else setSendText(snap.text);
        // Emptying the region would be a removal, and removals are not spoken,
        // so the one route added for keyboard users would confirm nothing.
        setAnnounce(restoredAnnouncement(snap));
        return true;
    }

    function pickSaveFolder() { return pickFolder(setOutput); }

    async function send() {
        if (sendKind === 'text') {
            if (!sendText.trim()) {
                setSendStatus('Type some text to send');
                return;
            }
        } else if (!files.length) {
            setSendStatus('Add a file to send');
            return;
        }
        // Nothing is discarded here, and the reason is worth stating because the
        // opposite looks obvious. An offer of kind K only exists while tab K is
        // empty (every path that puts content on a tab supersedes that tab's
        // offer first), and the guards just above refuse to send an empty tab.
        // So a live offer at this line ALWAYS belongs to the other tab, and
        // ending it could only ever destroy a payload this send has nothing to
        // do with. Sending files is not a reason to forget a note you cleared,
        // any more than it is a reason to empty the box a note is still sitting
        // in, which it also does not do.
        sendCancel.current = false;
        setSending(true);
        setSendDone(false);
        setSendVerified(false);
        setRoute('');
        if (sendKind === 'text') {
            setSentCount(1);
            sentNamesRef.current = ['message.txt'];
            outgoingTextRef.current = sendText;
        } else {
            setSentCount(files.length);
            sentNamesRef.current = files.map((f) => baseName(f) || f);
            // A file send puts no text on the wire, so it must not claim any.
            outgoingTextRef.current = '';
        }
        setPeerConnected(false);
        setFilesOpen(false);
        setSendCode('');
        setSendLink('');
        setSendProg(null);
        sendStart.current = null;
        sendBytesRef.current = 0;
        sendFilesRef.current = 0;
        setSendStatus('Setting up...');
        try {
            if (sendKind === 'text') await StartSendText(sendText, hideIP);
            else await StartSend(files, hideIP);
        } catch (e: any) {
            setSendStatus(friendlyError(e));
            setSending(false);
        }
    }

    async function receive() {
        if (!code.trim()) {
            setRecvStatus('Enter a code or link');
            return;
        }
        // A request or drop link is for a web browser: say so and offer to
        // open it, and never call ReceiveByCode, which claims a transfer
        // generation before it resolves and toasts on failure (S1-DSK-07).
        // Anyone can be sent somebody else's request link.
        const pasted = parsePastedLink(code);
        if (pasted) {
            setPastedRequestLink(pasted.href);
            setRecvStatus('');
            return;
        }
        const attempt = ++recvAttempt.current;
        setReceiving(true);
        setRecvProg(null);
        setRecvDir('');
        setRecvDone(false);
        setRecvVerified(false);
        recvVerifiedRef.current = 0;
        recvFilesRef.current = 0;
        setIncoming('');
        setRoute('');
        recvCancel.current = false;
        recvStart.current = null;
        recvNamesRef.current = new Map();
        recvBytesRef.current = 0;
        setRecvStatus('Connecting...');
        try {
            const dir = await ReceiveByCode(code.trim(), output.trim(), hideIP, reportStats);
            if (recvAttempt.current !== attempt) return;
            setRecvDir(dir);
            setRecvDone(true);
            setRecvStatus('');
            const names = [...recvNamesRef.current.values()];
            // The first REQUEST_NAMES_CAP names, as a request row keeps, and the real count.
            setHistory((prev) => [{kind: 'recv' as const, names: names.slice(0, REQUEST_NAMES_CAP), count: names.length, dir, bytes: recvBytesRef.current || undefined, at: Date.now()}, ...prev].slice(0, HISTORY_CAP));
        } catch (e: any) {
            if (recvAttempt.current !== attempt) return;
            const line = friendlyError(e);
            setRecvStatus(recvCancel.current ? 'Canceled' : line + serverNote(line));
        } finally {
            if (recvAttempt.current !== attempt) return;
            setReceiving(false);
            // Inside the generation guard on purpose: outside it, a stale
            // attempt returning late would clear a newer attempt's route.
            setRoute('');
            // Every exit clears the progress row, not just the successful one.
            // On failure it used to stay frozen on screen and keep Start over
            // convinced a transfer was still running, which showed the cancel
            // warning for a dead transfer and hid the unsent-note one behind it.
            setRecvProg(null);
        }
    }

    // cancel aborts the in-flight transfer: flag it so late Go events are ignored,
    // reset the UI optimistically, then close the connections on the Go side.
    //
    // Nothing is discarded here either, and this one was actively wrong: the call
    // used to be the first statement, before the function had even decided which
    // transfer it was cancelling, so cancelling a RECEIVE destroyed a send-side
    // offer that had nothing to do with it. The render comment on the action row
    // promises that clearing during a receive is "harmless and undoable", and
    // that promise is only true with this gone.
    function cancel() {
        if (sending) {
            sendCancel.current = true;
            setSending(false);
            setSendProg(null);
            setSendDone(false);
            // The room is dead once we cancel; drop the code and link. (A cancel
            // followed by an instant re-Send can still let one late send:code from
            // the dead attempt through — same tiny window as the other guards.)
            setSendCode('');
            setSendLink('');
            setPeerConnected(false);
            setFilesOpen(false);
            setSendStatus('Canceled');
        }
        setRoute('');
        if (receiving) {
            recvCancel.current = true;
            setReceiving(false);
            setRecvProg(null);
            setRecvDone(false);
            setIncoming('');
            setRecvStatus('Canceled');
        }
        CancelTransfer().catch(() => {});
    }

    // doReset returns the app to its just-launched state: it stands the engine
    // down (CancelTransfer) and clears every transient field while keeping
    // persisted preferences (hideIP/reportStats/ctxMenu/saveDir/history), just
    // like a real relaunch. Cancel refs go true first so late Go events are
    // swallowed; the next real transfer re-arms them.
    function doReset() {
        setConfirmReset(false);
        sendCancel.current = true;
        recvCancel.current = true;
        // Invalidate any in-flight receive attempt: its promise settles on a
        // later tick, and without this bump its catch/finally would pass the
        // attempt guard and overwrite the fresh state this reset installs.
        recvAttempt.current++;
        CancelTransfer().catch(() => {});

        setSettingsOpen(false);
        const stored = localStorage.getItem('floe:mode');
        const fresh = stored === 'send' || stored === 'receive' ? stored : 'send';
        // Select with the mode so Start over does not mount and remove the Code field.
        if (fresh === 'receive' && mode !== 'receive') setReceiveKind(receiveKindForEntry());
        setMode(fresh);
        prevModeRef.current = fresh;
        setConfirmClear(false);
        setExpandedRow(null);
        discardCleared();
        sendBytesRef.current = 0;
        sendFilesRef.current = 0;
        recvBytesRef.current = 0;

        // Send
        setFiles([]);
        setSendKind('files');
        setSendText('');
        setSentText('');
        setSendCode('');
        setSendLink('');
        setSendStatus(INITIAL_SEND_STATUS);
        setSending(false);
        setSendProg(null);
        setSendDone(false);
        setSendVerified(false);
        setSentCount(0);
        setPeerConnected(false);
        setFilesOpen(false);
        sendStart.current = null;
        sentNamesRef.current = [];
        outgoingTextRef.current = '';

        // Receive
        setCode('');
        // Start over also empties the request form's Label and Link ends, turns Auto-accept off,
        // and clears an error under Make link while the form is on screen. Off screen it stays, to be seen.
        setRequestDraft(EMPTY_DRAFT);
        setFormResets((n) => n + 1);
        if (onRequestView) dispatchReq({type: 'ACK_ERROR'});
        setPastedRequestLink('');
        setRecvStatus(INITIAL_RECV_STATUS);
        setReceiving(false);
        setRecvProg(null);
        setRecvDir('');
        setRecvDone(false);
        setRecvVerified(false);
        recvVerifiedRef.current = 0;
        recvFilesRef.current = 0;
        setIncoming('');
        recvStart.current = null;
        recvNamesRef.current = new Map();

        setRoute('');
    }

    // startOver is the Floe-lockup / Ctrl+R action. It confirms first when the
    // reset would destroy something the user cannot get back: bytes actually
    // moving, or a note in the box that has not gone out. Everything else resets
    // on the first click or keypress, so escaping a stuck (connecting/idle)
    // state stays instant. resetWarning in reset.ts owns that decision and
    // supplies the sentence, so do not restate its rules here.
    function startOver() {
        // Start over? is this action's own dialog, and pressing it again there
        // is the dialog's fourth exit (below). Behind the other two it would
        // reset the screen under the question: cancel the transfer Close
        // Floe? is asking about, or close Settings under Reset all settings?.
        // It waits there, like the shortcuts behind modalOpen.
        if (closeGuard || confirmDefaults) return;
        if (resetLoss) {
            // Frozen at the moment it is shown. resetLoss is derived from live
            // state, and state moves while the dialog is up: a send completing,
            // an offer being superseded. Read live, the paragraph the user is in
            // the middle of can be rewritten to a different reason, or emptied
            // altogether, leaving a titled dialog over nothing.
            setResetMsg(resetLoss);
            setConfirmReset(true);
            return;
        }
        // The dialog's FOURTH exit, and the one that is easy to miss because it
        // does not look like an exit at all. Ctrl+R or the lockup while the
        // dialog is already up re-enters here, and if resetLoss has since gone
        // empty (the transfer it was warning about finished, the note it was
        // warning about got sent) this branch runs doReset, which sets
        // setConfirmReset(false) and so DISMISSES a dialog it did not raise.
        // With autoFocus on "Keep going", focus is sitting inside that dialog
        // when it goes, and without this it lands on the body.
        //
        // The handoff is here rather than inside doReset because doReset also
        // runs from Ctrl+R and the lockup with no dialog in the way, where
        // moving focus that still has its control would be an unasked-for
        // jump. There the reset can still remove or disable the control with
        // focus (Send, or a finished receive's Show in folder), so it counts
        // as a card change, and cardChanging's effect hands focus on only then.
        const dismissing = confirmReset;
        cardChanging();
        doReset();
        if (dismissing) focusLockup();
    }

    // Keep a stable reference to the latest startOver so the once-registered
    // Ctrl+R listener always sees current progress state without re-binding.
    const startOverRef = useRef(startOver);
    startOverRef.current = startOver;

    // Same once-registered-closure idiom as the refs above: the Ctrl+Z listener
    // is bound at mount and would otherwise only ever see the first render's
    // empty offer.
    const undoClearRef = useRef(undoClear);
    undoClearRef.current = undoClear;

    const busy = sending || receiving;

    // The lane, derived for display only; never part of `busy`.
    const reqPhase = requestPhase(reqUI);
    reqPhaseRef.current = reqPhase;
    // Once the phase leaves ready, making and error, a link was made; put the
    // next form's Label and Link ends back to empty (Auto-accept stays local).
    useEffect(() => {
        if (reqPhase !== 'ready' && reqPhase !== 'making' && reqPhase !== 'error') {
            setRequestDraft(EMPTY_DRAFT);
        }
    }, [reqPhase]);
    const dropMoving = reqUI.snap.state === 'receiving';
    const dropRelay = dropMoving && reqUI.snap.route === 'relay';
    const dropDirect = dropMoving && reqUI.snap.route === 'direct';
    const onRequestView = !settingsOpen && mode === 'receive' && receiveKind === 'request';
    // A5-02: after the owner's own action unmounts the control they pressed,
    // focus goes to the new state's own control (the undo bar's orphan rule:
    // only when focus fell to the page). A change the owner did not cause
    // moves nothing (spec 06 5.6). The mark is the time by which the action's
    // outcome must come (R2-07): the next phase change, whenever it comes, for
    // every action whose outcome is one (Infinity), and RETRY_FOCUS_MS for
    // Retry now, whose failed attempt changes nothing, so a later change (the
    // link's end, the loop's own reconnect) is not the owner's doing. After
    // Decline focus goes to the declined line, not to Keep waiting under its
    // guard; Keep waiting is one Tab away (R5-10).
    const reqActed = useRef<number | null>(null);
    useEffect(() => {
        const until = reqActed.current;
        if (until === null) return;
        const target: Record<string, string> = {
            waiting: 'floe-copy-link', reconnecting: 'floe-copy-link', connecting: 'floe-copy-link',
            declined: DECLINED_LINE_ID, receiving: 'floe-receiving-heading',
            done: 'floe-make-another', stopped: 'floe-make-another', ended: 'floe-make-another', error: LABEL_INPUT_ID,
        };
        const id = target[reqPhase];
        if (!id) return; // making, deciding: wait for the state the action leads to
        reqActed.current = null;
        if (Date.now() > until) return;
        const orphaned = () => !document.activeElement || document.activeElement === document.body;
        if (!orphaned()) return;
        // Asked again in the frame: a click in between put focus where the
        // owner chose, and that wins (R2-07).
        requestAnimationFrame(() => { if (orphaned()) document.getElementById(id)?.focus(); });
    }, [reqPhase]);
    // On REQUEST LINK the card's top is one anchored spot for every state, so
    // a prompt mounting below cannot re-center it and move Close link
    // (VR3-D03), and no state starts the card higher or lower than another
    // (D-136). cardPin.ts has the why.
    const cardPin = useCardPin(onRequestView);

    // What the send tab is holding, or null when it is empty. One rule, read by
    // three places: whether Send is enabled, whether Clear is offered at all, and
    // what an undo would have to put back.
    const staged = stagedSnapshot(sendKind, files, sendText);

    // Update-notice visibility. updateAvailable drives the quiet About row and
    // survives dismissal; showUpdate adds the popup's manners: never over a
    // live transfer, never behind a dialog's scrim, gone for the session once
    // dismissed. The isNewer re-check is defense in depth (Go already compared)
    // and keeps the card from flashing before GetVersion resolves.
    const updateAvailable = updateVer !== '' && isNewerDesktopVersion(updateVer, appVer);
    const showUpdate = updateAvailable && !updateDismissed && !busy && !dropMoving && !modalOpen;
    // The request notice keeps the update notice's manners: never behind a
    // dialog's scrim. It stands on every screen, Settings included, except
    // REQUEST LINK with the prompt in view. A prompt that arrives there already
    // in view still mounts the notice until the IntersectionObserver's first
    // report, 8 to 23 ms later (FU-04): a frame or so into a 0.32 s fade-in
    // that starts at opacity 0. Under reduced motion there is no fade, so that
    // frame or two shows the notice at full opacity. Both are left as they are.
    const showRequestNotice = noticeVisible(reqUI.snap, onRequestView, promptInView) && !modalOpen;
    // What Start over would destroy, phrased for its own dialog, so the decision
    // to interrupt and the sentence explaining why can never drift apart. Empty
    // means nothing worth a prompt and the reset runs on the first click or
    // keypress, exactly as it did before.
    const resetLoss = resetWarning({
        transferring: !!(sendProg || recvProg),
        text: sendText,
        sentText,
        // A cleared note lives in the undo offer and nowhere else, and Start
        // over drops the offer, so it earns the same prompt the box does.
        clearedText: cleared?.kind === 'text' ? cleared.text : '',
    });
    // Amber marks anything relay-flavored: a known relayed route, or (before
    // the route is known / while idle) the Hide-my-IP preference forcing one.
    // A relayed drop is relay-flavored too; a direct one is not, even with
    // Hide my IP on (the route is known).
    const relayTone = dropRelay || (route ? route === 'relay' : dropDirect ? false : hideIP);
    // Status word precedence (spec 06 5.3), display only: relay wins if either
    // lane relays, then direct, then Active while anything moves. Idle, a link
    // made with Auto-accept on reads AUTO-ACCEPT while it waits (H4, D-173):
    // it says what the app will do by itself, which READY cannot. A drop that
    // did not qualify asks under READY (autoAcceptShown). The tone is READY's.
    const moving = busy || dropMoving;
    const autoLinkWaiting = autoAcceptShown(reqUI.snap);
    const statusWord = !moving ? (autoLinkWaiting ? AUTO_ACCEPT_CHIP : 'Ready')
        : (busy && route === 'relay') || dropRelay ? 'Relay'
        : (busy && route === 'direct') || dropDirect ? 'Direct'
        : 'Active';
    // The chip's one remaining hover (D-135 D2): the amber READY, the only
    // case where the dot's hue carries a meaning the word does not. Every
    // other state shows nothing on hover, because the word says it all. The
    // same sentence rides a screen-reader twin beside the word, and the Ready
    // form and Settings say it in visible text (WCAG 1.4.1).
    const statusNote = !moving && hideIP ? 'Hide my IP limits transfers to 2 GB' : '';
    // The Receive tab's description while a link waits (H2): the header no
    // longer carries a marker for it, so a screen reader hears it on the tab
    // that leads to the link. Not while a drop moves: the chip says that.
    const receiveDescribed = linkOpen(reqUI.snap.state) && !dropMoving;

    // The header clock toggles the history view; leaving returns to the tab it
    // covered. The ref never holds 'history' (only set when entering from a tab).
    function toggleHistory() {
        historyToggled.current = true;
        if (mode === 'history') {
            const previous = prevModeRef.current;
            // Select with the mode so History does not return through a removed Code field.
            if (previous === 'receive') setReceiveKind(receiveKindForEntry());
            setMode(previous);
        } else {
            prevModeRef.current = mode;
            setMode('history');
        }
    }

    // Live refs to the shortcut actions so the once-registered keydown listener
    // always sees current state without re-binding (mirrors startOverRef above).
    const toggleHistoryRef = useRef(toggleHistory);
    toggleHistoryRef.current = toggleHistory;

    // Ctrl+O: leave Settings, land on Send > Files, open the native picker.
    // Nothing is retired here. Landing on Files hides a note's bar (restorable
    // says so) and pickFiles supersedes only if a pick actually lands, so
    // cancelling the dialog costs nothing: the note is still there on the tab it
    // came from. An earlier fix retired eagerly at this line, which closed one
    // hole by destroying the thing the hole endangered.
    function openPicker() {
        if (busy || modalOpen) return;
        // Counted before anything is picked: the card changes now, and again
        // through stageFiles when a pick comes back.
        cardChanging();
        setSettingsOpen(false);
        setMode('send');
        setSendKind('files');
        pickFiles();
    }
    const openPickerRef = useRef(openPicker);
    openPickerRef.current = openPicker;

    // Ctrl+Enter: the current tab's primary action, mirroring the action button's
    // enabled rules. No-op in Settings, while busy, in History (no action there),
    // or behind a modal. That last guard fixes a pre-existing bug rather than
    // anything to do with Clear: without it Ctrl+Enter starts a transfer BEHIND
    // the Start over scrim, which is how an audit reached this dialog's unwired
    // exit in the first place. It reads modalOpen, all three dialogs: testing
    // two of them left Close Floe? out, and an open request link raises that
    // one with nothing busy.
    function primaryAction() {
        if (busy || settingsOpen || modalOpen) return;
        // No keyboard path to Accept but a focused native button (spec 06
        // 5.2 item 6), so Ctrl+Enter does nothing on REQUEST LINK at all.
        if (onRequestView) return;
        if (mode === 'send') {
            if (sendKind === 'text' ? sendText.trim() : files.length) send();
        } else if (mode === 'receive') {
            if (code.trim()) receive();
        }
    }
    const primaryActionRef = useRef(primaryAction);
    primaryActionRef.current = primaryAction;

    // The REQUEST LINK view's actions. Each binding call answers with a
    // snapshot or is followed by request:state; nothing here decides a state.
    function makeRequestLink(label: string, lifetime: Lifetime, autoAccept: boolean) {
        dispatchReq({type: 'MAKE'});
        reqActed.current = Infinity;
        // Automatic only when the form's switch says so (D-173, G1).
        MakeRequestLink(label, requestSaveDir.trim(), lifetime, autoAccept === true)
            .then((s) => dispatchReq({type: 'SNAPSHOT', snap: normalizeSnapshot(s)}))
            .catch(() => dispatchReq({type: 'MAKE_FAILED'}))
            .finally(() => dispatchReq({type: 'MAKE_DONE'}));
    }
    function answerRequest(promptGen: number, answer: 'accept' | 'decline' | 'keep-waiting') {
        reqActed.current = Infinity;
        AnswerRequest(promptGen, answer).then((s) => dispatchReq({type: 'SNAPSHOT', snap: normalizeSnapshot(s)})).catch(() => {});
    }
    // The base folder is remembered when the owner types or picks one, and
    // only then: nothing of the feature writes to storage at launch (review
    // F4). An emptied field forgets it, so the default applies again.
    function changeRequestSaveDir(dir: string) {
        setRequestSaveDir(dir);
        try {
            if (dir.trim()) localStorage.setItem('floe:requestSaveDir', dir);
            else localStorage.removeItem('floe:requestSaveDir');
        } catch { /* storage unavailable */ }
    }
    function pickRequestFolder() { return pickFolder(changeRequestSaveDir); }
    // Make another link is one of the three focus moves the owner asks for.
    function makeAnotherLink() {
        dispatchReq({type: 'MAKE_ANOTHER'});
        requestAnimationFrame(() => document.getElementById(LABEL_INPUT_ID)?.focus());
    }
    // Review opens Receive > REQUEST LINK, brings the whole Accept and Decline
    // row into view (so the notice hides) and focuses the prompt's heading
    // without scrolling again: the only automatic focus move, and one the
    // owner pressed a button for.
    function openRequestView() {
        setSettingsOpen(false);
        setMode('receive');
        setReceiveKind('request');
        requestAnimationFrame(() => {
            document.getElementById(PROMPT_ACTIONS_ID)?.scrollIntoView?.({block: 'nearest'});
            document.getElementById(PROMPT_HEADING_ID)?.focus({preventScroll: true});
        });
    }

    const modeBtn = (m: Mode, label: string) => (
        <button
            type="button"
            aria-pressed={mode === m}
            onClick={() => {
                // Select with the mode so this click does not mount a field that is removed.
                if (m === 'receive' && mode !== 'receive') setReceiveKind(receiveKindForEntry());
                setMode(m);
            }}
            aria-describedby={m === 'receive' && receiveDescribed ? RECEIVE_DESCRIPTION_ID : undefined}
            className={cn(
                // The same 2 px edge and padding above and below the word, so it
                // sits centered in the header whether selected or not; selected
                // only colors the bottom edge (D-172).
                'border-y-2 border-t-transparent px-3 py-1 font-mono text-[11px] uppercase tracking-[0.2em] transition-colors',
                mode === m ? 'border-b-white text-zinc-100' : 'border-b-transparent text-zinc-600 hover:text-zinc-400',
            )}
        >
            {label}
        </button>
    );

    // Receive > CODE | REQUEST LINK (R1): two aria-pressed words like the
    // History toggle, each named by its own word. Plain elements, not
    // components, so nothing remounts.
    const choiceButton = (k: 'code' | 'request') => (
        <button
            type="button"
            aria-pressed={receiveKind === k}
            onClick={() => setReceiveKind(k)}
            className={subTabClass(receiveKind === k)}
        >
            {k === 'code' ? CODE_TAB : REQUEST_TAB}
        </button>
    );
    const receiveRow = (
        <div className="flex items-baseline gap-4 px-0.5">
            {choiceButton('code')}
            {choiceButton('request')}
        </div>
    );

    // Advanced is open when the user says so, and otherwise whenever a non-default
    // address is configured. Derived rather than an effect: it is correct on the
    // very first render after GetSettings resolves, needs no guard against React's
    // double-invocation in development, and cannot fall out of step with the state
    // it describes.
    const usingCustomServer = serverAddr.trim() !== '';
    const usingCustomWeb = webAddr.trim() !== '';
    const advExpanded = advOpen ?? (usingCustomServer || usingCustomWeb);

    // Three states, not two. See settings.ts and its test.
    const advSummary = advancedSummary(serverAddr, webAddr);

    // The done rows' words, which the two live spans below repeat.
    const sentLine = `Sent ${sentCount} ${sentCount === 1 ? 'item' : 'items'}`;
    const savedLine = `Saved to ${recvDir}`;

    return (
        <div className="flex h-screen flex-col overflow-hidden bg-zinc-950 text-zinc-100 selection:bg-ice/20">
            {/* The gear waits behind the three dialogs, like Ctrl+, : the title
                bar sits above every scrim, so behind Reset all settings? it
                would close Settings under the question, and behind the other
                two it would open Settings under them. */}
            <TitleBar onSettings={() => { if (!modalOpenRef.current) setSettingsOpen((o) => !o); }} settingsActive={settingsOpen} onStartOver={startOver}/>

            {/* App-scoped, so it renders on both screens: Settings is where
                version-curious users already are. The sr-only twin is the
                announcement: a live region only announces content CHANGES, so
                a region that mounts with the popup already inside it is
                silent (the StatusLine comment explains the same trap). This
                span exists from first paint and its text arrives later. */}
            <span className="sr-only" role="status" aria-live="polite">
                {updateAvailable ? `Update available: Floe ${bareVersion(updateVer)}. See Settings.` : ''}
            </span>
            <NoticeStack>
                {showRequestNotice && <RequestNotice onReview={openRequestView}/>}
                {showUpdate && <UpdateNotice version={updateVer} onDismiss={() => setUpdateDismissed(true)}/>}
            </NoticeStack>
            {/* The request lane's announcements (A1 on a new prompt, A2 when
                the Accept guard lifts): their own persistent span, so neither
                the update line nor the undo line can erase them. */}
            <span className="sr-only" role="status" aria-live="polite">{reqAnnounce}</span>

            {/* The undo offer's own announcement, a separate span from the
                update one above rather than a shared channel: the two can stand
                at the same time, and one ternary owning both would let either
                erase the other's sentence. */}
            <span className="sr-only" role="status" aria-live="polite">
                {announce}
            </span>
            {/* A finished send and a finished receive by code, in the done
                rows' own words. Go sends no toast while Floe is in front, so
                these are all a screen reader hears of the finish. Each is empty
                while its transfer runs and filled once, when it ends, never
                with progress. Two spans, not one: a status region is read
                whole, so one span holding both would repeat a stale send line
                with a new receive line. */}
            <span className="sr-only" role="status" aria-live="polite">
                {sendDone && !sending ? sentLine : ''}
            </span>
            <span className="sr-only" role="status" aria-live="polite">
                {recvDone && !receiving ? savedLine : ''}
            </span>
            {/* Request links pasted into Code or link show a status sentence
                while focus stays in the field: a persistent empty span
                announces it when it arrives and clears on edit. */}
            <span className="sr-only" role="status" aria-live="polite">
                {pastedRequestLink && !receiving ? CODE_PASTE_LINE : ''}
            </span>
            {/* The bar, which is not the offer: it comes down on its own after a
                few seconds while the undo behind it stays good, and it steps
                aside entirely for a dialog rather than sitting dimmed under the
                scrim where it cannot be clicked. showUpdate guards on the same
                modalOpen for the same reason. Keyed on what it says so a second offer
                always replays the entrance, rather than relying on an argument
                about which renders can be adjacent. */}
            {barUp && cleared && (
                <UndoToast
                    key={clearedLabel(cleared)}
                    label={clearedLabel(cleared)}
                    action={undoLabel(cleared)}
                    onUndo={undoClear}
                    onHold={holdUndo}
                    onArm={() => { if (cleared) armUndo(); }}
                />
            )}

            {settingsOpen ? (
            /* ── SETTINGS SCREEN ─────────────────────────────────────────── */
                <div className="flex flex-1 flex-col overflow-hidden">
                    <div className="custom-scrollbar flex-1 overflow-y-auto">
                        {/* The one entry animation: the whole column rises once. No
                            per-section stagger, nothing else on this screen animates
                            on mount. */}
                        <div className="mx-auto w-full max-w-lg px-8 py-8 animate-floe-in motion-reduce:animate-none">
                            <div className="flex items-center gap-3">
                                <Tooltip label="Back" keys="Esc">
                                    <button
                                        aria-label="Back"
                                        onClick={() => setSettingsOpen(false)}
                                        className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-white/10 hover:text-zinc-200"
                                    >
                                        <ArrowLeft className="size-4"/>
                                    </button>
                                </Tooltip>
                                <h2 id="floe-settings-heading" tabIndex={-1} className="text-base font-semibold tracking-tight text-white outline-none">Settings</h2>
                                {/* Screen-scoped action: it acts on everything below it, so the
                                    header is where it belongs, and a whole card for one button was
                                    heavier than what it does.

                                    Deliberately NOT the mono uppercase of the History Clear
                                    control. That is the eyebrow voice, and it works there because
                                    it sits beside an actual Eyebrow; here its neighbour is the
                                    Settings h2 in sans, so mono read as a stray label rather than
                                    a control. It was also zinc-600 on zinc-950, which is 2.57:1
                                    and fails the 4.5:1 AA floor for text this size. zinc-400 is
                                    7.76:1, and the hover fill mirrors the Back button at the other
                                    end of the same row so the two read as a pair.
                                    align="end" keeps the bubble on the panel edge. */}
                                <Tooltip label="Reset all settings" align="end" className="ml-auto">
                                    <button
                                        id="floe-reset-trigger"
                                        onClick={() => { setResetDone(''); setResetErr(''); setConfirmDefaults(true); }}
                                        className="rounded-md px-2 py-1 text-xs text-zinc-400 transition-colors hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ice/60"
                                    >
                                        Reset
                                    </button>
                                </Tooltip>
                            </div>
                            {/* Zero height. Sighted users watch the rows change by themselves;
                                this exists so screen readers are not left with silence. */}
                            <span className="sr-only" role="status" aria-live="polite">{resetDone}</span>

                            <div className="mt-6 space-y-6">
                                <section className="space-y-2">
                                    <Eyebrow as="h3">Transfers</Eyebrow>
                                    <div className={cardClass}>
                                        {/* The placeholder must stay in step with defaultReceiveDir
                                            in reveal.go and with the receive screen's own field: a
                                            blank value saves to the Downloads folder Windows names
                                            (knownDownloads), else ~/Downloads, else home. It does
                                            NOT prompt. An earlier "Ask every time" here was simply
                                            false. */}
                                        <SettingField
                                            htmlFor="floe-save-folder"
                                            label="Save received files to"
                                            description="Received files go here, or to Downloads if blank"
                                            className="px-3.5 py-3"
                                        >
                                            {(ids) => (
                                                <div className="flex gap-2">
                                                    <Input
                                                        {...ids}
                                                        className="h-8 min-w-0 flex-1 font-mono text-xs"
                                                        placeholder="Downloads (default)"
                                                        value={output}
                                                        onChange={(e) => setOutput(e.target.value)}
                                                        spellCheck={false}
                                                        autoComplete="off"
                                                    />
                                                    <Button variant="outline" className="h-8 shrink-0" onClick={pickSaveFolder}>
                                                        Browse
                                                    </Button>
                                                </div>
                                            )}
                                        </SettingField>
                                    </div>
                                </section>

                                <section className="space-y-2">
                                    <Eyebrow as="h3">{NOTIFICATIONS_HEADING}</Eyebrow>
                                    {/* Two switches and, on Windows, the way to Windows' own settings.
                                        Windows alone decides where a banner appears, so nothing here
                                        pretends to a position or a duration. The taskbar flash, the
                                        window title and the in-app notice are not switches: they are
                                        what a request still does with notifications off. */}
                                    <div className={cn(cardClass, insetHairline)}>
                                        <SettingRow
                                            checked={notificationsOn}
                                            onChange={(v) => void toggleNotifications(v)}
                                            label={SHOW_NOTIFICATIONS}
                                            description={notificationsOn ? SHOW_NOTIFICATIONS_ON : SHOW_NOTIFICATIONS_OFF}
                                        />
                                        <SettingRow
                                            checked={notificationSound}
                                            onChange={(v) => void toggleNotificationSound(v)}
                                            label={PLAY_SOUND}
                                            disabled={!notificationsOn}
                                        />
                                        {isWindows && (
                                            <SettingAction
                                                label={WINDOWS_NOTIFICATIONS}
                                                description={WINDOWS_NOTIFICATIONS_DESCRIPTION}
                                                action={
                                                    <Button
                                                        variant="outline"
                                                        className="h-7 shrink-0 text-xs"
                                                        aria-label={OPEN_NOTIFICATION_SETTINGS_LABEL}
                                                        onClick={() => BrowserOpenURL(NOTIFICATION_SETTINGS_URI)}
                                                    >
                                                        {OPEN_NOTIFICATION_SETTINGS}
                                                    </Button>
                                                }
                                            />
                                        )}
                                    </div>
                                </section>

                                <section className="space-y-2">
                                    <Eyebrow as="h3">Privacy</Eyebrow>
                                    {/* Both rows state the benefit first, then the cost, because a
                                        toggle described only by its cost reads as a trap. The
                                        details left out here (why the relay caps at 2 GB, that only
                                        the RECEIVER reports, relay-only failing on a server with no
                                        TURN) live in the desktop docs: sending and settings. */}
                                    <div className={cn(cardClass, insetHairline)}>
                                        <SettingRow
                                            checked={hideIP}
                                            onChange={toggleHideIP}
                                            label="Hide my IP address"
                                            description="Hides your IP with a relay, slower and capped at 2 GB"
                                        />
                                        <SettingRow
                                            checked={reportStats}
                                            onChange={toggleReportStats}
                                            label="Contribute to global stats"
                                            description="Adds the size of what you receive to a public total, never names or contents"
                                        />
                                        {/* Hidden for Store installs: the Store updates the app
                                            itself and the Go side never checks there, so the
                                            switch would be an inert control. */}
                                        {!packaged && (
                                            <SettingRow
                                                checked={checkUpdates}
                                                onChange={(v) => void toggleCheckUpdates(v)}
                                                label="Check for updates"
                                                description="Checks GitHub once a day for a new version"
                                            />
                                        )}
                                    </div>
                                </section>

                                {isWindows && !packaged && (
                                    <section className="space-y-2">
                                        <Eyebrow as="h3">Windows</Eyebrow>
                                        <div className={cardClass}>
                                            {/* The wording of this description is tied to contextmenu_windows.go:
                                                the entry is a legacy per-user verb under
                                                Software\Classes\*\shell\Floe, which Windows 11 files under
                                                "Show more options", and the `*` means files only. If that
                                                registration ever moves to IExplorerCommand, this text becomes
                                                wrong and has to change with it. The per-user/no-admin detail
                                                moved to the docs. */}
                                            <SettingRow
                                                checked={ctxMenu}
                                                onChange={toggleCtxMenu}
                                                label="Show in right-click menu"
                                                description="Adds Send with Floe to the File Explorer right-click menu (under Show more options on Windows 11)"
                                            />
                                        </div>
                                    </section>
                                )}

                                <section className="space-y-2">
                                    <Eyebrow as="h3">Advanced</Eyebrow>
                                    {/* cardClass ALONE, never insetHairline or divide-y: a separator
                                        drawn on the card's second child would paint a stray line under
                                        the collapsed disclosure. The only interior linework lives inside
                                        the panel's clip, where the collapse animation hides it. */}
                                    <div className={cardClass}>
                                        {/* A button with aria-expanded rather than <details>. The same idiom
                                            as the history row below, and <details> would paint its open state
                                            before a controlled handler could run, because the toggle event is
                                            not cancelable. */}
                                        <button
                                            type="button"
                                            onClick={() => setAdvOpen(!advExpanded)}
                                            aria-expanded={advExpanded}
                                            aria-controls="floe-advanced-panel"
                                            id="floe-advanced-trigger"
                                            className="flex w-full items-center justify-between gap-4 px-3.5 py-2.5 text-left transition-colors hover:bg-white/[0.04] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:-outline-offset-2 focus-visible:ring-ice/60"
                                        >
                                            <span className="min-w-0">
                                                <span className={rowLabelClass}>Server</span>
                                                <span className={rowDescClass}>{advSummary}</span>
                                            </span>
                                            <ChevronDown className={cn('size-4 shrink-0 text-zinc-500 transition-transform duration-200 motion-reduce:transition-none', advExpanded && 'rotate-180')}/>
                                        </button>

                                        {/* The animated collapse: grid-rows 0fr/1fr plus visibility.
                                            `invisible` removes the collapsed content from the
                                            accessibility tree and tab order exactly as `hidden` did, and
                                            visibility interpolates discretely, so the panel stays visible
                                            through the whole 200ms collapse and from the first expanding
                                            frame. WebView2 and WKWebView 16+ animate it; older engines
                                            snap open, fully functional. Nothing may ever depend on
                                            transitionend. */}
                                        <div
                                            id="floe-advanced-panel"
                                            className={cn(
                                                'grid transition-[grid-template-rows,visibility] duration-200 ease-out motion-reduce:transition-none',
                                                advExpanded ? 'visible grid-rows-[1fr]' : 'invisible grid-rows-[0fr]',
                                            )}
                                        >
                                            <div className="min-h-0 overflow-hidden">
                                                {/* The div's own before: is the hairline under the
                                                    disclosure button, revealed by the height animation and
                                                    clipped to nothing while collapsed; insetHairline draws
                                                    the separators between the fields. */}
                                                <div className={cn('relative before:absolute before:inset-x-3.5 before:top-0 before:h-px before:bg-white/[0.05]', insetHairline)}>
                                                    <SettingField
                                                        htmlFor="floe-server-address"
                                                        label="Server address"
                                                        description="Both people must use the same server, which never sees your files"
                                                        className="px-3.5 py-3"
                                                    >
                                                        {(ids) => (
                                                            <div className="flex gap-2">
                                                                <Input
                                                                    {...ids}
                                                                    className="h-8 min-w-0 flex-1 font-mono text-xs"
                                                                    placeholder="https://api.floe.one"
                                                                    value={serverAddr}
                                                                    onChange={(e) => { setServerAddr(e.target.value); setTestStatus(''); setAdvOpen(true); }}
                                                                    onBlur={saveOnBlur}
                                                                    spellCheck={false}
                                                                    autoComplete="off"
                                                                />
                                                                <Button
                                                                    variant="outline"
                                                                    onClick={testServer}
                                                                    aria-disabled={testing}
                                                                    className={cn('h-8 shrink-0', testing && 'opacity-50')}
                                                                >
                                                                    {testing ? 'Testing' : 'Test'}
                                                                </Button>
                                                            </div>
                                                        )}
                                                    </SettingField>
                                                    <SettingField
                                                        htmlFor="floe-share-link-address"
                                                        label="Share link address"
                                                        description="Only needed if your web app has its own address"
                                                        className="px-3.5 py-3"
                                                    >
                                                        {(ids) => (
                                                            <Input
                                                                {...ids}
                                                                className="h-8 font-mono text-xs"
                                                                placeholder={webPlaceholder(serverAddr)}
                                                                value={webAddr}
                                                                onChange={(e) => { setWebAddr(e.target.value); setAdvOpen(true); }}
                                                                onBlur={saveOnBlur}
                                                                spellCheck={false}
                                                                autoComplete="off"
                                                            />
                                                        )}
                                                    </SettingField>
                                                    {usingCustomServer && (
                                                        <div className="flex items-center justify-between gap-4 px-3.5 py-2.5 animate-floe-in motion-reduce:animate-none">
                                                            <span className="text-xs leading-4 text-zinc-500">Removes both addresses and goes back to api.floe.one</span>
                                                            <Button variant="outline" className="h-7 shrink-0 text-xs" onClick={useFloeServer}>
                                                                Use default server
                                                            </Button>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    {/* Deliberately outside the collapsible panel. An invisible or
                                        hidden ancestor removes the element from the accessibility tree
                                        entirely, so an aria-live region inside it would announce nothing,
                                        and collapsing mid-probe would discard a result the user is
                                        waiting for. */}
                                    <div className="px-3.5 pt-1.5">
                                        <StatusLine text={testing ? 'Checking the server...' : testStatus} busy={testing} live/>
                                    </div>
                                </section>

                                <section className="space-y-2">
                                    <Eyebrow as="h3">About</Eyebrow>
                                    {/* Readout rows flip the emphasis: dim label, legible mono value.
                                        No hover fills; nothing here is interactive except Copy and
                                        the update row's button. */}
                                    <div className={cn(cardClass, insetHairline)}>
                                        <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                            <span className={aboutLabelClass}>App version</span>
                                            <span className={aboutValueClass}>{appVer || 'dev'}</span>
                                        </div>
                                        {/* The popup's quiet, permanent mirror: it ignores the
                                            session dismissal, so the fact an update exists always
                                            has a home. Omitted entirely when up to date - a
                                            readout card earns no "all good" row. */}
                                        {updateAvailable && (
                                            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                                <span className={aboutLabelClass}>Update</span>
                                                <span className="flex shrink-0 items-center gap-2.5">
                                                    <span className={aboutValueClass}>{bareVersion(updateVer)} available</span>
                                                    <Button variant="outline" className="h-7 shrink-0 text-xs" onClick={() => BrowserOpenURL(DOWNLOAD_URL)}>
                                                        Get update
                                                    </Button>
                                                </span>
                                            </div>
                                        )}
                                        <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                            {/* The dotted underline is the tooltip's discoverability
                                                affordance; without it the tooltip exists but nothing
                                                invites the hover. */}
                                            {/* Not "must match": CheckCompat is a range-overlap test,
                                                not equality, so compatible versions can differ. */}
                                            <Tooltip label="If a transfer won't start, update the older app">
                                                <span className={cn(aboutLabelClass, 'cursor-default underline decoration-dotted decoration-zinc-600 underline-offset-4')}>Transfer protocol</span>
                                            </Tooltip>
                                            <span className={aboutValueClass}>{proto == null ? '...' : `Version ${proto}`}</span>
                                        </div>
                                        {/* The permanent record of which server this app is on. It lives here,
                                            in a section that can never be collapsed, so that collapsing
                                            Advanced can never hide the fact that a custom server is set.
                                            This row and the Advanced summary sentence are now the only two
                                            places that report it: an accent dot used to sit here and on the
                                            disclosure row, and both were removed deliberately. If a signal
                                            is ever wanted again, prefer words over a coloured mark, which
                                            carries nothing on its own for anyone who cannot see it. */}
                                        <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                            <span className={aboutLabelClass}>Server</span>
                                            <span className="min-w-0 break-all text-right font-mono text-xs text-zinc-300">
                                                {usingCustomServer ? hostOf(serverAddr) : 'api.floe.one (default)'}
                                            </span>
                                        </div>
                                        {usingCustomWeb && (
                                            <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                                <span className={aboutLabelClass}>Share links</span>
                                                <span className="min-w-0 break-all text-right font-mono text-xs text-zinc-300">{hostOf(webAddr)}</span>
                                            </div>
                                        )}
                                        <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                                            <span className="text-xs leading-4 text-zinc-500">Include these in a bug report</span>
                                            <Button variant="outline" className="h-7 shrink-0 text-xs" onClick={copyAbout}>
                                                {aboutCopied ? 'Copied' : 'Copy'}
                                            </Button>
                                        </div>
                                    </div>
                                </section>

                            </div>
                        </div>
                    </div>
                    {(busy || dropMoving) && (
                        <div className="border-t border-white/[0.06] px-5 py-3">
                            <FooterNote busy/>
                        </div>
                    )}
                </div>

            ) : (
            <div className="flex flex-1 overflow-hidden">

                {/* ── LEFT RAIL: editorial hero ───────────────────────────────── */}
                <aside className="relative flex w-[42%] max-w-[460px] shrink-0 flex-col overflow-hidden border-r border-white/[0.06] bg-zinc-950">
                    {/* ambient ice glow */}
                    <div
                        aria-hidden
                        className="pointer-events-none absolute left-1/4 top-1/3 h-[380px] w-[380px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-ice/[0.05] blur-3xl"
                    />
                    {/* faint watermark bolt */}
                    <BoltMark
                        aria-hidden
                        className="pointer-events-none absolute -bottom-10 -right-10 size-72 rotate-12 text-white/[0.02]"
                    />

                    {/* hero — vertically centered */}
                    <div className="relative flex flex-1 flex-col justify-center px-9 py-8">
                        <Eyebrow tone="ice">Peer to peer</Eyebrow>
                        <h1 className="mt-4 text-[28px] font-semibold leading-[1.1] tracking-tight text-white">
                            Send anything,<br/>peer to peer
                        </h1>
                        <p className="mt-3.5 text-sm leading-relaxed text-zinc-400">
                            {/* "no uploads", not "no middleman": a relayed
                                transfer does pass through a TURN relay (bullet
                                01 admits as much), while nothing is uploaded
                                on any path. Matches docs/introduction.mdx. */}
                            End-to-end encrypted,<br/>no accounts, no storage, no uploads
                        </p>

                        <div className="mt-10 space-y-6">
                            {[
                                // "from Floe", and the browser named: Floe sets no limit on
                                // a direct transfer, but a browser that receives holds only
                                // so much. The site says the same (it read "Direct &
                                // unlimited" and "no size cap").
                                {n: '01', title: 'Direct, no size limit from Floe', note: 'Device to device. A receiving browser can only hold so much. 2 GB through a relay'},
                                // DTLS alone: data channels are SCTP over DTLS. SRTP carries
                                // media, which Floe never sends.
                                {n: '02', title: 'End-to-end encrypted', note: 'DTLS, the same as a video call'},
                                {n: '03', title: 'Nothing is stored', note: 'The server only brokers the handshake'},
                            ].map(({n, title, note}) => (
                                <div key={n} className="border-l border-white/10 pl-5">
                                    <span className="font-mono text-xs text-zinc-600">{n}</span>
                                    <p className="mt-1.5 text-sm font-medium text-zinc-100">{title}</p>
                                    <p className="mt-1 text-sm leading-relaxed text-zinc-400">{note}</p>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* footer links */}
                    <div className="relative flex items-center gap-4 px-9 pb-8">
                        <button
                            onClick={() => BrowserOpenURL('https://github.com/jannskiee/floe')}
                            className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-500 transition-colors hover:text-zinc-300"
                        >
                            GitHub
                        </button>
                        <span aria-hidden className="h-3 w-px bg-white/10"/>
                        <button
                            onClick={() => BrowserOpenURL('https://www.floe.one/docs')}
                            className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-500 transition-colors hover:text-zinc-300"
                        >
                            Docs
                        </button>
                    </div>
                </aside>

                {/* ── RIGHT CONSOLE: the "instrument" card ────────────────────── */}
                {/* The scrollbar's 6 px gutter is kept even while nothing scrolls,
                    on both edges so the card stays centered: without it, a prompt
                    that made <main> scroll moved the card 3 px left in WebView2
                    (FU-04), and a gutter on the inline end alone kept it there for
                    good. It takes width only, so the card's anchored top, read from
                    clientHeight, stays put. */}
                <main className="custom-scrollbar flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
                    <div className="mx-auto flex min-h-full w-full max-w-lg px-8 py-8">
                        <div ref={cardPin.ref} style={cardPin.style} className="m-auto w-full rounded-xl border border-white/10 bg-zinc-900/60 shadow-2xl ring-1 ring-white/5 backdrop-blur-xl">

                            {/* header: mode toggle + status badge */}
                            <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-3.5">
                                <div className="flex items-center gap-5">
                                    {modeBtn('send', 'Send')}
                                    {modeBtn('receive', 'Receive')}
                                    {/* H2, the Receive tab's description while a link waits. The
                                        header shows no marker for an open link (D-135 D1): READY
                                        carries it, and the notice calls the owner when someone sends. */}
                                    <span id={RECEIVE_DESCRIPTION_ID} hidden>{LINK_OPEN_DESCRIPTION}</span>
                                </div>
                                <div className="flex items-center gap-3">
                                    {/* one-word status; the dot color carries the route (site parity:
                                        green = direct, amber = relay). The word keeps an element of its
                                        own and the screen-reader twin is its sibling, never inside it:
                                        the transfer-audit reader keeps innermost elements whose whole
                                        text is one status word. One Tooltip in every case, so the chip
                                        never remounts; an empty label shows nothing. */}
                                    <Tooltip label={statusNote}>
                                        <span className="flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-500">
                                            <StatusDot className={cn('transition-colors duration-500', relayTone ? 'bg-amber-500' : 'bg-green-500')} pulse={moving}/>
                                            <span>{statusWord}</span>
                                            {statusNote && <span className="sr-only normal-case">, {statusNote}</span>}
                                        </span>
                                    </Tooltip>
                                    <Tooltip label="History" keys={isMac ? '⌘Y' : 'Ctrl+H'} align="end">
                                        <button
                                            id="floe-history-trigger"
                                            onClick={toggleHistory}
                                            aria-label="History"
                                            aria-pressed={mode === 'history'}
                                            className={cn(
                                                'grid h-7 w-7 place-items-center rounded-md transition-colors hover:bg-white/10',
                                                mode === 'history' ? 'text-zinc-100' : 'text-zinc-500 hover:text-zinc-300',
                                            )}
                                        >
                                            <History className="size-4"/>
                                        </button>
                                    </Tooltip>
                                </div>
                            </div>

                            {/* body */}
                            <div className="space-y-4 px-5 py-4">

                                {/* ── SEND VIEW ─────────────────────────────────── */}
                                {mode === 'send' ? (
                                    <div className="space-y-4">
                                        {/* what to stage: a file selection or a typed text note */}
                                        {!sending && (
                                            <div className="flex gap-4 px-0.5">
                                                {(['files', 'text'] as const).map((k) => (
                                                    <button
                                                        type="button"
                                                        aria-pressed={sendKind === k}
                                                        key={k}
                                                        // The active tab is where focus lands if the undo
                                                        // bar goes while the keyboard is on it, so exactly
                                                        // one of the two carries the id at a time.
                                                        id={sendKind === k ? 'floe-send-kind' : undefined}
                                                        // No retire: switching tabs only puts the bar away.
                                                        // An unsent note survives a tab switch when it sits
                                                        // in the box, and it has to survive one when it sits
                                                        // in an offer, or Clear would be a trap.
                                                        onClick={() => setSendKind(k)}
                                                        className={subTabClass(sendKind === k)}
                                                    >
                                                        {k === 'files' ? 'Files' : 'Text'}
                                                    </button>
                                                ))}
                                            </div>
                                        )}

                                        {/* selector: full dropzone when empty, slim add-row once files
                                            are picked, hidden entirely while a transfer is in flight.
                                            That is busy, a receive included, not only sending: a drop,
                                            a paste, Ctrl+O and a second launch are all refused while
                                            either runs, and during a receive this zone's two buttons
                                            were the one way that still staged files, under its own
                                            invitation to drag, which was being ignored. What is already
                                            staged stays, with its list and Clear. */}
                                        {!busy && sendKind === 'files' && (
                                            <Dropzone expanded={!files.length} onPickFiles={pickFiles} onPickFolder={pickSendFolder}/>
                                        )}

                                        {/* text note editor (Ctrl+Enter sends) */}
                                        {!sending && sendKind === 'text' && (
                                            <textarea
                                                value={sendText}
                                                onChange={(e) => { supersede('text'); setSendText(e.target.value); }}
                                                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && sendText.trim() && !busy) send(); }}
                                                placeholder="Type or paste text to send"
                                                rows={4}
                                                className="custom-scrollbar w-full resize-none rounded-md border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-zinc-100 outline-none transition-[color,box-shadow] placeholder:text-zinc-500 focus-visible:border-ice/50 focus-visible:ring-[3px] focus-visible:ring-ice/25 focus-visible:outline-hidden"
                                            />
                                        )}

                                        {/* selection: editable list while idle, one-row summary while sending */}
                                        {sendKind === 'files' && files.length > 0 && !sending && (
                                            <div className="animate-floe-in space-y-2">
                                                <div className="flex items-baseline justify-between px-0.5">
                                                    <Eyebrow>Files</Eyebrow>
                                                    <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-zinc-600">
                                                        {files.length} {files.length === 1 ? 'item' : 'items'}
                                                    </span>
                                                </div>
                                                <FileList files={files} onRemove={removeFile}/>
                                            </div>
                                        )}
                                        {sending && (
                                            <FileSummary
                                                files={sendKind === 'text' ? ['message.txt'] : files}
                                                open={filesOpen}
                                                onToggle={() => setFilesOpen((o) => !o)}
                                            />
                                        )}

                                        {/* action: one slot across every stage, so the primary button stays
                                            put. Clear joins Send exactly when the tab is holding something,
                                            which is the same rule that enables Send, and never while
                                            sending, where the slot belongs to Cancel. A receive running on
                                            the other tab does not take Clear away: the send stage is
                                            separate state, and clearing it is both harmless and undoable.
                                            Send does narrow when Clear arrives; on Files that lands with
                                            the list and the label gaining its count, on Text it is the one
                                            visible shift, and it marks the moment there is something to
                                            send either way.
                                            Send leads and Clear sits on the right, which is where this app
                                            puts every quiet or undoing control: the history header's Clear,
                                            Settings' Reset, the update notice's dismiss, and Remove on a
                                            history row. Reading order therefore reaches the thing you came
                                            to do first, and DOM order matches it, so the tab order needs no
                                            correction. */}
                                        {sending ? (
                                            <Button id="floe-send-cancel" variant="outline" size="lg" className="w-full" onKeyDown={ignoreRepeat} onClick={cancel}>
                                                <X/> Cancel
                                            </Button>
                                        ) : (
                                            <div className="flex gap-3">
                                                {/* The gradient paints over the primary variant's flat white,
                                                    because a background-image sits above a background-color.
                                                    That is also why the hover moves the stops instead of the
                                                    colour: the variant's own hover:bg-zinc-200 is underneath
                                                    the gradient and would never be seen. */}
                                                <Button
                                                    size="lg"
                                                    className="flex-1 bg-gradient-to-b from-white to-zinc-100 shadow-sm hover:from-zinc-100 hover:to-zinc-200"
                                                    onClick={send}
                                                    disabled={busy || !staged}
                                                >
                                                    <Send/> {sendKind === 'text'
                                                        ? 'Send text'
                                                        : `Send${files.length ? ` ${files.length} ${files.length === 1 ? 'item' : 'items'}` : ''}`}
                                                </Button>
                                                {/* The visible word stays "Clear" because its object is
                                                    right there in the Send label beside it; the accessible
                                                    name carries that object for anyone who cannot see the
                                                    pair. No tooltip: a labelled button next to the thing it
                                                    acts on does not need one, and the wrapper would take
                                                    the layout classes with it. */}
                                                {staged && (
                                                    <Button
                                                        variant="secondary"
                                                        size="lg"
                                                        // A floor on the width so the short word cannot
                                                        // collapse into a chip beside a stretched primary,
                                                        // and font-medium so the pair differs by material
                                                        // rather than by weight as well as everything else.
                                                        className="min-w-24 font-medium"
                                                        onClick={clearStaged}
                                                        aria-label={clearLabel(staged)}
                                                    >
                                                        Clear
                                                    </Button>
                                                )}
                                            </div>
                                        )}

                                        {/* share surface: waiting stage only — the 1:1 room is consumed
                                            once the receiver joins, so the code is dead from then on */}
                                        {shareUp && (
                                            <SharePanel code={sendCode} link={sendLink}/>
                                        )}

                                        {sendProg && <ProgressRow prog={sendProg}/>}
                                        {sendDone && !sending && (
                                            <div className="animate-floe-in flex items-center justify-center gap-2 text-sm text-zinc-300">
                                                {/* One rule across the desktop (D-161): a green
                                                    circle-check only when every file arrived
                                                    intact, read as the D-101 words and never
                                                    drawn as a digest value; a quiet check
                                                    otherwise. The mark follows the text in the
                                                    DOM so a screen reader reads the count first,
                                                    and order-first keeps the glyph leading. */}
                                                <span>{sentLine}</span>
                                                {sendVerified
                                                    ? <VerifiedMark className="order-first size-4"/>
                                                    : <Check className="order-first size-4 shrink-0 text-zinc-500"/>}
                                            </div>
                                        )}
                                        {/* The idle hint invites a pick or a drag. While a receive
                                            runs neither works and the drop zone above is gone, so
                                            the hint waits with it. */}
                                        <StatusLine text={receiving && sendStatus === INITIAL_SEND_STATUS ? '' : sendStatus} busy={sending}/>
                                    </div>

                                ) : mode === 'receive' && onRequestView ? (
                                /* ── RECEIVE > REQUEST LINK ───────────────────── */
                                    <div className="space-y-4">
                                        {receiveRow}
                                        <RequestLinkView
                                            phase={reqPhase}
                                            snap={reqUI.snap}
                                            errorCode={requestErrorCode(reqUI)}
                                            progress={reqProgress}
                                            hideIP={hideIP}
                                            saveDir={requestSaveDir}
                                            onSaveDirChange={changeRequestSaveDir}
                                            draft={requestDraft}
                                            onDraftChange={setRequestDraft}
                                            resets={formResets}
                                            onMake={makeRequestLink}
                                            onClose={() => { reqActed.current = Infinity; CloseRequestLink().catch(() => {}); }}
                                            onAnswer={answerRequest}
                                            onCancelDrop={() => { reqActed.current = Infinity; dispatchReq({type: 'CANCEL_DROP'}); CancelRequestDrop().catch(() => {}); }}
                                            onRetry={() => { reqActed.current = Date.now() + RETRY_FOCUS_MS; RetryRequestLink().catch(() => {}); }}
                                            onShowInFolder={(dir) => { OpenFolder(dir).catch(() => {}); }}
                                            onMakeAnother={makeAnotherLink}
                                            onBrowse={pickRequestFolder}
                                            onEdit={() => dispatchReq({type: 'ACK_ERROR'})}
                                            onGuardLift={() => setReqAnnounce(ANNOUNCE_GUARD_LIFTED)}
                                            onPromptVisible={setPromptInView}
                                            accepted={acceptedPrompt(reqUI)}
                                            stopping={stoppingDrop(reqUI)}
                                        />
                                    </div>

                                ) : mode === 'receive' ? (
                                /* ── RECEIVE VIEW ─────────────────────────────── */
                                    <div className="space-y-4">
                                        {receiveRow}
                                        <div className="space-y-2">
                                            <Eyebrow>
                                                <label htmlFor="floe-receive-code">Code or link</label>
                                            </Eyebrow>
                                            <Input
                                                id="floe-receive-code"
                                                placeholder="amber-otter-cloud"
                                                value={code}
                                                onChange={(e) => { setCode(e.target.value); setPastedRequestLink(''); }}
                                                onKeyDown={(e) => { if (e.key === 'Enter' && !busy && code.trim()) receive(); }}
                                                disabled={receiving}
                                                autoFocus
                                                autoComplete="off"
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <Eyebrow>
                                                <label htmlFor="floe-receive-save">Save to</label>
                                            </Eyebrow>
                                            <div className="flex gap-2">
                                                <Input
                                                    id="floe-receive-save"
                                                    className="flex-1"
                                                    placeholder="Downloads (default)"
                                                    value={output}
                                                    onChange={(e) => setOutput(e.target.value)}
                                                    disabled={receiving}
                                                    autoComplete="off"
                                                />
                                                <Button variant="outline" onClick={pickSaveFolder} disabled={receiving}>
                                                    <Folder/> Browse
                                                </Button>
                                            </div>
                                        </div>

                                        {/* One button in both states, so a key held on Receive
                                            repeats onto Cancel, and one held on Cancel onto
                                            Receive: both refuse a repeat, as the Send tab's
                                            Cancel does. A first press still works. */}
                                        {receiving ? (
                                            <Button id="floe-receive-action" variant="outline" className="w-full" onKeyDown={ignoreRepeat} onClick={cancel}>
                                                <X/> Cancel
                                            </Button>
                                        ) : (
                                            <Button id="floe-receive-action" className="w-full" onKeyDown={ignoreRepeat} onClick={receive} disabled={busy}>
                                                <Download/> Receive
                                            </Button>
                                        )}

                                        {/* A pasted request link (DK-01): the sentence, then Open in
                                            browser on the right rail. BrowserOpenURL only ever gets
                                            the http(s) href parsePastedLink produced. */}
                                        {pastedRequestLink && !receiving && (
                                            <div className="animate-floe-in space-y-2">
                                                <p className="text-xs leading-relaxed text-zinc-400">{CODE_PASTE_LINE}</p>
                                                <div className="flex justify-end">
                                                    <Button variant="outline" onClick={() => BrowserOpenURL(pastedRequestLink)}>
                                                        {OPEN_IN_BROWSER}
                                                    </Button>
                                                </div>
                                            </div>
                                        )}

                                        {receiving && incoming && (
                                            <p className="animate-floe-in text-center text-xs text-zinc-400">{incoming}</p>
                                        )}
                                        {recvProg && <ProgressRow prog={recvProg}/>}
                                        {recvDone && !receiving && (
                                            <div className="animate-floe-in flex items-center gap-2 text-sm text-zinc-300">
                                                <span className="truncate">{savedLine}</span>
                                                {recvVerified
                                                    ? <VerifiedMark className="order-first size-4"/>
                                                    : <Check className="order-first size-4 shrink-0 text-zinc-500"/>}
                                            </div>
                                        )}
                                        {recvDir && !receiving && (() => {
                                            // recvNamesRef is a ref, but recvDir is set (setRecvDir) only after
                                            // receive() completes, so the names are fully populated by this render.
                                            const only = recvNamesRef.current.size === 1 ? [...recvNamesRef.current.values()][0] : '';
                                            return only ? (
                                                <div className="animate-floe-in flex gap-2">
                                                    <Button variant="outline" className="flex-1" onClick={() => { OpenFile(recvDir, only).catch(() => {}); }}>
                                                        <SquareArrowOutUpRight/> Open
                                                    </Button>
                                                    <Button variant="outline" className="flex-1" onClick={() => { RevealFile(recvDir, only).catch(() => {}); }}>
                                                        <FolderOpen/> Show in folder
                                                    </Button>
                                                </div>
                                            ) : (
                                                <Button variant="outline" className="animate-floe-in w-full" onClick={() => { OpenFolder(recvDir).catch(() => {}); }}>
                                                    <FolderOpen/> Show in folder
                                                </Button>
                                            );
                                        })()}
                                        <StatusLine text={recvStatus} busy={receiving}/>
                                    </div>

                                ) : (
                                /* ── HISTORY VIEW ─────────────────────────────── */
                                    <HistoryView
                                        history={history}
                                        setHistory={setHistory}
                                        confirmClear={confirmClear}
                                        setConfirmClear={setConfirmClear}
                                        expandedRow={expandedRow}
                                        setExpandedRow={setExpandedRow}
                                    />
                                )}
                            </div>

                            {/* footer note */}
                            <div className="border-t border-white/[0.06] px-5 py-3">
                                <FooterNote busy={busy || dropMoving}/>
                            </div>
                        </div>
                    </div>
                </main>
            </div>
            )}

            {/* Rendered BEFORE the start-over guard on purpose. Paint order and
                Escape order have to agree: the guard protects a live transfer, so
                it must sit on top and be dismissed first, and a preferences dialog
                must never occlude it. */}
            {confirmDefaults && (
                <DialogShell labelledBy="floe-reset-title">
                        <h2 id="floe-reset-title" className="text-sm font-semibold text-white">Reset all settings?</h2>
                        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                            Save folder, notifications, privacy and server settings go back to defaults
                        </p>
                        {/* Names what the user will actually notice, one line
                            each (D-167). The path is the thing they cannot retype
                            from memory, so it is shown in full rather than
                            summarised. */}
                        {output.trim() !== '' && (
                            <p className="mt-2 text-xs leading-relaxed text-zinc-400">
                                Received files go to Downloads again, not <span className="break-all font-mono text-zinc-300">{output.trim()}</span>
                            </p>
                        )}
                        {!reportStats && (
                            <p className="mt-2 text-xs leading-relaxed text-zinc-400">Contribute to global stats turns back on</p>
                        )}
                        {/* The exclusions, stated rather than left to be discovered.
                            An unstated exclusion is what makes a reset feel dishonest.
                            The right-click menu lives in Windows rather than in
                            Floe, so a reset leaves it too. */}
                        <p className="mt-2 text-xs leading-relaxed text-zinc-500">
                            {isWindows ? 'History, received files and the right-click menu stay as they are' : 'History and received files stay as they are'}
                        </p>
                        <StatusLine text={resetErr} busy={false}/>
                        <div className="mt-4 flex justify-end gap-2">
                            <Button variant="outline" autoFocus onClick={() => { setConfirmDefaults(false); focusResetTrigger(); }}>Cancel</Button>
                            <Button onClick={resetAllSettings}>Reset all settings</Button>
                        </div>
                </DialogShell>
            )}

            {/* start-over guard: shown only when the reset would destroy moving
                bytes or an unsent text note, so escaping a stuck state still
                stays one click. See resetWarning in reset.ts for exactly which
                states earn a prompt and which deliberately do not. Sits below
                the titlebar so the window controls remain reachable. */}
            {confirmReset && (
                <DialogShell labelledBy="floe-startover-title">
                        <h2 id="floe-startover-title" className="text-sm font-semibold text-white">Start over?</h2>
                        {/* resetWarning decided to open this dialog, so it also
                            supplies the sentence. One source, so the guard and
                            the copy cannot disagree about why you were stopped.
                            Captured at open time, not read live: see startOver. */}
                        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">{resetMsg}</p>
                        {/* Start over never touches the lane, so an open link
                            is worth saying out loud here (SO1). */}
                        {laneLive && <p className="mt-2 text-xs leading-relaxed text-zinc-400">{START_OVER_LINK_LINE}</p>}
                        <div className="mt-4 flex justify-end gap-2">
                            {/* The safe choice takes focus. Without it the dialog
                                opens with focus wherever it was, which after a
                                Clear is a button this dialog just unmounted, so
                                focus falls to the body and Tab walks the page
                                behind the scrim. */}
                            <Button variant="outline" autoFocus onClick={() => { setConfirmReset(false); focusLockup(); }}>Keep going</Button>
                            {/* The handoff goes here rather than inside doReset,
                                which also runs from Ctrl+R and the titlebar with
                                no dialog in the way, where moving focus would be
                                an unasked-for jump. */}
                            <Button onClick={() => { doReset(); focusLockup(); }}>Start over</Button>
                        </div>
                </DialogShell>
            )}
            {closeGuard && (
                <DialogShell labelledBy="floe-close-title">
                        <h2 id="floe-close-title" className="text-sm font-semibold text-white">Close Floe?</h2>
                        <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">
                            {sending
                                ? 'Closing now stops the transfer and they get nothing'
                                : receiving
                                    ? 'Closing now stops the transfer before the files finish'
                                    : dropMoving
                                        ? CLOSE_DROP_RECEIVING_LINE
                                        : laneLive
                                            ? CLOSE_LINK_OPEN_LINE
                                            : 'Closing Floe stops the transfer'}
                        </p>
                        {/* A Send or code Receive plus an open link: the
                            transfer sentence, then CL5 on its own line (D-167:
                            with no periods, one paragraph would run them together). */}
                        {busy && laneLive && <p className="mt-2 text-xs leading-relaxed text-zinc-400">{CLOSE_LINK_ALSO_LINE}</p>}
                        <div className="mt-4 flex justify-end gap-2">
                            <Button variant="outline" autoFocus onClick={() => { setCloseGuard(false); focusLockup(); }}>
                                {KEEP_FLOE_OPEN}
                            </Button>
                            {/* No local dismiss on purpose: the app is about to
                                exit, and clearing the dialog first would flash
                                the live UI during teardown. */}
                            <Button onClick={() => { ConfirmClose().catch(() => {}); }}>
                                {CLOSE_FLOE}
                            </Button>
                        </div>
                </DialogShell>
            )}
        </div>
    );
}

export default App;
