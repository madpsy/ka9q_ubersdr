// The CW Calls setting (lib/cwCalls.js) as React state: re-renders on change.
// Its own file because lib/cwCalls.js is read by plain modules (markerNav.js)
// that the tests load without React.

import { useEffect, useState } from '../react.js';
import { getCwCalls, subscribeCwCalls } from './cwCalls.js';

export function useCwCalls() {
    const [calls, setCalls] = useState(getCwCalls);
    useEffect(() => {
        // A change between the first render and this subscribing would be missed.
        setCalls(getCwCalls());
        return subscribeCwCalls(setCalls);
    }, []);
    return calls;
}
