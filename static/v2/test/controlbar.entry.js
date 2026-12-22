// The Control bar, and what the layout does with it. The hook stub must come first —
// see layoutpanel.entry.js.
import { deep, render, reset, walk, words } from './hookStub.js';
import ControlBarPanel, { planAt } from '../src/panels/ControlBarPanel.jsx';
import useRepeatPress, { REPEAT_EVERY_MS, REPEAT_FIRST_MS } from '../src/lib/useRepeatPress.js';
import { defaultLayout, reconcile } from '../src/layout/LayoutContext.jsx';
import { PANELS, PANEL_BY_ID, usePanelApplies } from '../src/panels/registry.jsx';
import { MODES, TUNING_STEPS } from '../src/radio/constants.js';
import { DEFAULTS } from '../src/display/DisplayContext.jsx';

module.exports = {
    deep, render, reset, walk, words,
    ControlBarPanel, planAt, useRepeatPress, REPEAT_EVERY_MS, REPEAT_FIRST_MS,
    defaultLayout, reconcile, PANELS, PANEL_BY_ID, usePanelApplies, MODES, TUNING_STEPS, DEFAULTS,
};
