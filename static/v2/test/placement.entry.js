// Entry point for the 3D placement tests: the head and room, the node that uses
// them, both of its users, the setting, and the view from above.
//
// The hook stub first, for the reason in filterreset.entry.js.
import { render, reset, walk, words } from './hookStub.js';
import * as spatial from '../src/lib/dsp/spatial.js';
import * as vfoPlace from '../src/lib/vfoPlace.js';
import * as headData from '../src/radio/headData.js';
import { panPositions } from '../src/lib/vfoPan.js';
import { FILTER_DEFAULTS, withImage } from '../src/radio/audio-filters.js';
import { AudioPlayer } from '../src/radio/audio-player.js';
import { Placement } from '../src/radio/placement.js';
import { SubReceivers } from '../src/radio/subReceivers.js';
import PlaceView, { keptPlace, pointAt } from '../src/components/PlaceView.jsx';
import {
    getVfos, listenOf, loadVfos, placedIn3d, saveVfos, setListen, setPlaced3d, setVfoListen, setVfos, withPlaced3d,
    withoutPlaces,
} from '../src/lib/vfos.js';

module.exports = {
    render, reset, walk, words, spatial, vfoPlace, headData, panPositions, FILTER_DEFAULTS, withImage, AudioPlayer,
    Placement, SubReceivers, PlaceView, keptPlace, pointAt, getVfos, listenOf, loadVfos, placedIn3d, saveVfos, setListen,
    setPlaced3d, setVfoListen, setVfos, withPlaced3d, withoutPlaces,
};
