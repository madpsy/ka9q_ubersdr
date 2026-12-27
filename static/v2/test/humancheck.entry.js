// Entry point for the human check's test. The hook stub first, for the reason
// ifpanel.entry.js gives.
import { render, reset, walk } from './hookStub.js';
import * as human from '../src/lib/humanCheck.js';
import * as session from '../src/radio/session.js';
import HumanCheck, { BrowserCheck } from '../src/components/HumanCheck.jsx';

module.exports = { render, reset, walk, human, session, HumanCheck, BrowserCheck };
