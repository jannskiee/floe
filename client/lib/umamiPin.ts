// The one copy of the Umami tracker floe.one runs: a reviewed, byte-identical
// copy of https://cloud.umami.is/script.js, served from this site and checked by
// the browser against UMAMI_INTEGRITY. These two values and the file's name move
// together: components/UmamiScript.tsx says how, and umamiPin.test.ts fails on
// any byte that moved without them.
//
// Reviewed 2026-12-13: 9,490 bytes, sha256 prefix 417a0b92f86899cb.

/** Where the pinned copy is served from (client/public/vendor). */
export const UMAMI_SRC = '/vendor/umami-417a0b92.js';

/** The file's sha384, as the script element's integrity attribute wants it. */
export const UMAMI_INTEGRITY = 'sha384-QQP7l4yNfq+2jpAgFkehQFhAtSvHS6abAGwyRHA19ZHts17Zgg72XYXJgI5lsniK';
