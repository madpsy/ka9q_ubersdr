// Entry point for the binaural listening tests: the filter chain, the player
// that switches it in and out, the pair it is checked against, and the panel.
//
// The hook stub first, for the reason in filterreset.entry.js.
import { deep, render, reset, walk, words } from './hookStub.js';
import * as af from '../src/radio/audio-filters.js';
import { AudioPlayer } from '../src/radio/audio-player.js';
import { QuadraturePair, quadratureSections } from '../src/lib/dsp/quadrature.js';
import { binauralOf, planFor } from '../src/lib/iqDemod.js';
import { MODES, WIDE_IQ_MODES } from '../src/radio/constants.js';
import AudioFiltersPanel from '../src/panels/AudioFiltersPanel.jsx';

module.exports = {
    deep, render, reset, walk, words, af, AudioPlayer, QuadraturePair, quadratureSections,
    binauralOf, planFor, MODES, WIDE_IQ_MODES, AudioFiltersPanel,
};
