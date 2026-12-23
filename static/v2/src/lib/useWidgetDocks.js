// The panels on each edge drawn as widgets, in order, and none for an edge that is a
// dock: what the rails draw an icon for, and so
// what the layer may open. One answer for both, because a widget with no icon is
// a widget nothing can close.

import { useMemo } from '../react.js';
import { DOCKS, useLayout } from '../layout/LayoutContext.jsx';
import { PANEL_BY_ID, usePanelApplies } from '../panels/registry.jsx';

export function useWidgetDocks() {
    const { docks, sections, widgetSides } = useLayout();
    const applies = usePanelApplies();
    return useMemo(() => {
        const out = {};
        for (const side of DOCKS) {
            out[side] = !widgetSides[side] ? [] : docks[side].panels.filter((id) => {
                const p = PANEL_BY_ID[id];
                // Not hidden, and something this receiver offers — the same two
                // tests as the panels in a dock. See usePanelApplies.
                return p && !sections[id]?.hidden && applies(p);
            });
        }
        return out;
    }, [docks, sections, widgetSides, applies]);
}
