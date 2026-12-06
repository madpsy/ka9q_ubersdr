// Entry point for the sideband-processing tests: the Hilbert split and its
// weighting, the one-sided notch, the judge, the quadrature pair, and the
// demodulator chain they are part of.
import { QuadraturePair } from '../src/lib/dsp/quadrature.js';
import {
    SidebandNotch, SidebandSplitter, designHilbert, hilbertGain, hilbertHalfLength,
} from '../src/lib/dsp/sidebands.js';
import { SidebandJudge } from '../src/lib/sidebandJudge.js';
import { DemodChain, PANS, binauralOf, binauralTitle, planFor } from '../src/lib/iqDemod.js';
import { fftInPlace, hannWindow } from '../src/lib/iqSpectrum.js';

module.exports = {
    QuadraturePair,
    SidebandNotch, SidebandSplitter, designHilbert, hilbertGain, hilbertHalfLength,
    SidebandJudge,
    DemodChain, PANS, binauralOf, binauralTitle, planFor,
    fftInPlace, hannWindow,
};
