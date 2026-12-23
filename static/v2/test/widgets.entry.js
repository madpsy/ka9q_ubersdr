// Everything the widgets are made of, in one bundle. The hook stub must come
// first — see layoutpanel.entry.js.
import { deep, render, reset, walk, words } from './hookStub.js';
import WidgetRail from '../src/components/WidgetRail.jsx';
import WidgetCard from '../src/components/WidgetCard.jsx';
import WidgetLayer from '../src/components/WidgetLayer.jsx';
import DisplayPanel from '../src/panels/DisplayPanel.jsx';
import DockStylePicker from '../src/components/DockStylePicker.jsx';
import { useWidgetDocks } from '../src/lib/useWidgetDocks.js';
import * as widgets from '../src/lib/widgets.js';
import { createPeek, PEEK_AWAY_MS, PEEK_CLOSE_MS, PEEK_FAR_MS, PEEK_OPEN_MS, PEEK_SWITCH_MS } from '../src/lib/widgetPeek.js';
import { DOCKS, defaultLayout, reconcile, withWidget } from '../src/layout/LayoutContext.jsx';
import { PANELS, PANEL_BY_ID } from '../src/panels/registry.jsx';
import { DEFAULTS } from '../src/display/DisplayContext.jsx';

module.exports = {
    deep, render, reset, walk, words,
    WidgetRail, WidgetCard, WidgetLayer, DisplayPanel, DockStylePicker, useWidgetDocks, ...widgets,
    createPeek, PEEK_AWAY_MS, PEEK_CLOSE_MS, PEEK_FAR_MS, PEEK_OPEN_MS, PEEK_SWITCH_MS,
    DOCKS, defaultLayout, reconcile, withWidget, PANELS, PANEL_BY_ID, DEFAULTS,
};
