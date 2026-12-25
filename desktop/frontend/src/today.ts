// The day the times on screen are written for: the rows of History, and the
// lines on the card of a request link.

import {useEffect, useState} from 'react';

/** useToday draws the view again within a minute of the local day changing.
 *  Nothing else does while Floe is left open overnight, and Today, 19:55 would
 *  stay. It looks once a minute and not once at midnight, so that a new time
 *  zone and a night asleep need no code of their own, and it holds the day and
 *  not the time, so that a look on the same day draws nothing. */
export function useToday() {
    const [today, setToday] = useState(() => new Date().toDateString());
    useEffect(() => {
        const timer = window.setInterval(() => setToday(new Date().toDateString()), 60_000);
        return () => clearInterval(timer);
    }, []);
    return today;
}
