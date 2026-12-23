// Panels or widgets, edge by edge — the control behind the Display panel's "Docks"
// setting and the top bar's menu, which are the same setting in two places.
//
// A row for the lot above the three, because all or none is still the commonest
// answer and should not cost three clicks. With a mixture in force neither half of it
// is lit, which is what says there is one.

import React from '../react.js';
import { useDisplay } from '../display/DisplayContext.jsx';
import { EDGES, dockStyles } from '../lib/widgets.js';
import { Segmented } from './ui.jsx';

const NAME = { left: 'Left', bottom: 'Bottom', right: 'Right' };
const PANELS_ARE = {
    left: 'Panels stacked in a dock to the left of the spectrum',
    bottom: 'Panels side by side in a dock under the spectrum',
    right: 'Panels stacked in a dock to the right of the spectrum',
    all: 'Panels in docks either side of the spectrum and under it',
};
const WIDGETS_ARE = 'A slim row of icons along the edge. Rest on one to see its panel over the spectrum, click it to keep the panel open, click again to close it';

/** @param onPicked  told of a change as (edges, style): only the edges that did change. */
export default function DockStylePicker({ onPicked }) {
    const d = useDisplay();
    const now = dockStyles(d.dockStyle);

    const pick = (edges, style) => {
        const changed = edges.filter((edge) => now[edge] !== style);
        if (!changed.length) return;
        const next = { ...now };
        for (const edge of changed) next[edge] = style;
        d.set({ dockStyle: next });
        if (onPicked) onPicked(changed, style);
    };

    const row = (id, label, edges) => (
        <div className="dockpick__row" key={id} role="group" aria-label={`${label} docks`}>
            <span className="dockpick__name">{label}</span>
            <Segmented
                size="sm"
                value={edges.every((e) => now[e] === now[edges[0]]) ? now[edges[0]] : null}
                onChange={(style) => pick(edges, style)}
                options={[
                    { value: 'panels', label: 'Panels', title: PANELS_ARE[id] },
                    { value: 'widgets', label: 'Widgets', title: WIDGETS_ARE },
                ]}
            />
        </div>
    );

    return (
        <div className="dockpick">
            {row('all', 'All', EDGES)}
            {EDGES.map((edge) => row(edge, NAME[edge], [edge]))}
        </div>
    );
}
