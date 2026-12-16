// Entry point for the SDR Control panel's render test with the E-Coder chosen.
// The hook stub first, for the reason ifpanel.entry.js gives.
import { deep, render, rerender, reset, walk, words } from './hookStub.js';
import SDRControlPanel from '../src/panels/SDRControlPanel.jsx';
import EcoderSetup from '../src/panels/EcoderSetup.jsx';
import { controlState, updateControlState } from '../src/controls/mappings.js';
import { getEcoder } from '../src/controls/sources.js';

module.exports = {
    deep, render, rerender, reset, walk, words, SDRControlPanel, EcoderSetup, controlState, updateControlState, getEcoder,
};
