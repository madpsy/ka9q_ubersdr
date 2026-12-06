// Entry point for the frontend IQ demodulator's tests.
//
// The hook stub is imported first and for its side effect: src/react.js reads
// window.React at module scope and a bundler hoists module bodies above inline
// code, so it has to be in place before anything that leads there. Same rule as
// drmpanel.entry.js.
import { deep, render, reset, walk, words } from './hookStub.js';
import IQPanel, { ListeningCard, OffsetBox, OffsetEntry, parseOffset, VFO_FALLBACK, ecssReport, holdReading, vfoSummary } from '../src/panels/IQPanel.jsx';
import { PANEL_BY_ID } from '../src/panels/registry.jsx';
import IQDemodWatch from '../src/components/IQDemodWatch.jsx';
import { formatFreqExact } from '../src/lib/format.js';
import { RangeSlider } from '../src/components/ui.jsx';
import { GROUPS } from '../src/panels/groups.jsx';
import {
    DRAG_SLOP_PX, IQ_FFT_SIZE, IQSpectrum, MARKER_GRAB_PX, aimCancel, aimDown, aimMove, aimUp,
    binsToPixels, fftInPlace, fractionOffset, hannWindow, markerAt, newAim, offsetFraction,
    squelchLineDb, scaleTicks, SCALE_GAP_PX, audioTicks, AUDIO_GAP_PX,
} from '../src/lib/iqSpectrum.js';
import {
    DEMOD_MODES, IQ_HALF_SPAN, MAX_VFOS, PANS, SIGNAL_FLOOR_DB, SQUELCH_MAX, SQUELCH_OFF,
    TRACK_DEFAULT, TRACK_MAX, TRACK_MIN, clampTrack,
    VFO_LABELS, DemodChain, IQDemod, addVfo, clampOffset, clampWidth, collapseVfos, demodSettings,
    designLowpass, expandActiveVfo, getIQDemod, iqHalfSpan, offsetLimits, passbandFor, planFor,
    planForVfo, removeVfo,
    resetDemodSettings, saveDemodSettings, selectVfo, signalMeter, tapsFor, toggleVfo, updateVfo,
    vfoPassband, vfoWidth, setIQSpan, workingRate, decimationFor, WORK_RATE_MIN, modeMax, modeWidths, reachOf, audioBandOf, AUDIO_FFT_SIZE, LOW_CUT_DEFAULT, LOW_CUT_MAX, SSB_MIN_SPAN, clampLowCut,
} from '../src/lib/iqDemod.js';

module.exports = {
    IQDemodWatch, formatFreqExact, RangeSlider,
    deep, render, reset, walk, words,
    DRAG_SLOP_PX, IQ_FFT_SIZE, IQSpectrum, MARKER_GRAB_PX, aimCancel, aimDown, aimMove, aimUp,
    binsToPixels, fftInPlace, fractionOffset, hannWindow, markerAt, newAim, offsetFraction,
    squelchLineDb, scaleTicks, SCALE_GAP_PX, audioTicks, AUDIO_GAP_PX,
    IQPanel, ListeningCard, OffsetBox, OffsetEntry, parseOffset, VFO_FALLBACK, ecssReport, holdReading, vfoSummary, PANEL_BY_ID, GROUPS,
    DEMOD_MODES, IQ_HALF_SPAN, MAX_VFOS, PANS, SIGNAL_FLOOR_DB, SQUELCH_MAX, SQUELCH_OFF,
    TRACK_DEFAULT, TRACK_MAX, TRACK_MIN, clampTrack,
    VFO_LABELS, DemodChain, IQDemod, addVfo, clampOffset, clampWidth, collapseVfos, demodSettings,
    designLowpass, expandActiveVfo, getIQDemod, iqHalfSpan, offsetLimits, passbandFor, planFor,
    planForVfo, removeVfo,
    resetDemodSettings, saveDemodSettings, selectVfo, signalMeter, tapsFor, toggleVfo, updateVfo,
    vfoPassband, vfoWidth, setIQSpan, workingRate, decimationFor, WORK_RATE_MIN, modeMax, modeWidths, reachOf, audioBandOf, AUDIO_FFT_SIZE, LOW_CUT_DEFAULT, LOW_CUT_MAX, SSB_MIN_SPAN, clampLowCut,
};
