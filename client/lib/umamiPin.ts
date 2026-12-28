// The one copy of the Umami tracker floe.one runs: a reviewed, byte-identical
// copy of https://cloud.umami.is/script.js, served from this site and checked by
// the browser against UMAMI_INTEGRITY. These two values and the file's name move
// together: components/UmamiScript.tsx says how, and umamiPin.test.ts fails on
// any byte that moved without them.
//
// Reviewed 2026-12-28: 9,727 bytes, sha256 prefix ecbd9e7fc3deedc2.

/** Where the pinned copy is served from (client/public/vendor). */
export const UMAMI_SRC = '/vendor/umami-ecbd9e7f.js';

/** The file's sha384, as the script element's integrity attribute wants it. */
export const UMAMI_INTEGRITY = 'sha384-MCEpFxjeNs0w3EgDfOJrWfsUlbyAnsrxYaHNHFe/QYQcbagGRRgEXjQFxgyXlGik';
