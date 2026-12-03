/**
 * Whether the one element an IntersectionObserver watches is in view now: the
 * last entry of the batch a callback is handed. A callback can be handed more
 * than one entry for the same element, when changes queue up before it runs,
 * as on a page still busy loading. The home page's demos read only the first
 * entry, so a batch of "out of view, then in view" left them at their first
 * frame until the visitor scrolled away and back: measured on /, 7 loads of
 * 200, each handed such a batch, and the demo-replay-focus flake on Windows CI.
 */
export function inViewNow(entries: readonly Pick<IntersectionObserverEntry, 'isIntersecting'>[]): boolean {
    return entries.length > 0 && entries[entries.length - 1].isIntersecting;
}
