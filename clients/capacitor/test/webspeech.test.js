// Web Speech recognition, hidden from the receiver page on Android
// (src/webspeech.js).
//
// What is pinned:
//
//   * **Android loses the constructors**, both names, so v2 (any version) sees
//     no browser recogniser and never calls available(), whose request WebView
//     answers by killing the renderer.
//   * **iOS keeps them.** WKWebView shares this bundle and is not affected.
//   * **v2's own selection, against the result**: on a phone with no app
//     recogniser it settles on nothing, at once, without probing. Run against
//     the v2 engine as it was before it learnt to skip WebViews itself, by
//     giving it a user agent it does not recognise as one.

const assert = require('assert');
const { hideWebSpeechRecognition } = require('./.build/webspeech.cjs');
const E = require('./.build/whisperengines.cjs');

let pass = 0;
let chain = Promise.resolve();
const t = (name, fn) => {
    chain = chain.then(async () => {
        try { await fn(); console.log('ok    ' + name); pass++; }
        catch (e) { console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); process.exitCode = 1; }
    });
};

const ANDROID = 'Mozilla/5.0 (Linux; Android 17; Pixel 10a Build/CP2A.261205.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.94 Mobile Safari/537.36';
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

// WebView 158's recogniser as far as v2 can tell: available() and
// processLocally both there. Counting calls to available() is the point.
function webViewRecognition() {
    function Rec() {}
    Rec.prototype.processLocally = false;
    Rec.calls = 0;
    Rec.available = async () => { Rec.calls++; return 'available'; };
    return Rec;
}

function windowWith(ua, Rec) {
    const win = { navigator: { userAgent: ua } };
    // As a browser defines interface objects: configurable, writable, not enumerable.
    for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) {
        Object.defineProperty(win, name, { value: Rec, configurable: true, writable: true, enumerable: false });
    }
    return win;
}

t('on Android both constructors go', () => {
    const win = windowWith(ANDROID, webViewRecognition());
    assert.deepStrictEqual(hideWebSpeechRecognition(win), ['SpeechRecognition', 'webkitSpeechRecognition']);
    assert.strictEqual(win.SpeechRecognition, undefined);
    assert.strictEqual(win.webkitSpeechRecognition, undefined);
});

t('a property that cannot be deleted is overwritten instead, and nothing throws', () => {
    const win = windowWith(ANDROID, webViewRecognition());
    Object.seal(win); // delete now fails; the property is still writable
    assert.doesNotThrow(() => hideWebSpeechRecognition(win));
    assert.strictEqual(win.SpeechRecognition, undefined);
    assert.strictEqual(win.webkitSpeechRecognition, undefined);
});

t('on iOS nothing is touched', () => {
    const Rec = webViewRecognition();
    const win = windowWith(IOS, Rec);
    assert.deepStrictEqual(hideWebSpeechRecognition(win), []);
    assert.strictEqual(win.SpeechRecognition, Rec);
    assert.strictEqual(win.webkitSpeechRecognition, Rec);
});

t('without a window, or without the API, nothing happens', () => {
    assert.deepStrictEqual(hideWebSpeechRecognition(null), []);
    assert.deepStrictEqual(hideWebSpeechRecognition({ navigator: { userAgent: ANDROID } }), []);
});

t('v2 then settles on no local recogniser without ever calling available()', async () => {
    const Rec = webViewRecognition();
    // A user agent v2 does not know as a WebView: how a 0.1.70 server's page
    // saw the phone, since it only left out Electron.
    const win = windowWith('Mozilla/5.0 (Linux; Android 17; Pixel 10a) Chrome/158.0.8127.94 Mobile Safari/537.36', Rec);
    win.ubersdrDesktop = { speech: true }; // the app's flags, and no stt
    assert.strictEqual(E.localEngineKind(win), 'browser', 'the case that killed the page');
    assert.deepStrictEqual(hideWebSpeechRecognition(win), ['SpeechRecognition', 'webkitSpeechRecognition']);
    assert.strictEqual(E.localEngineKind(win), null);
    assert.deepStrictEqual(E.usableLocalKind(win), { kind: null, pending: false });
    assert.strictEqual(await E.probeBrowserTrack(win), false);
    assert.strictEqual(Rec.calls, 0);
});

t('v2 still prefers the app\'s recogniser where there is one', () => {
    const win = windowWith(ANDROID, webViewRecognition());
    win.ubersdrDesktop = { stt: { start() {}, push() {} } };
    hideWebSpeechRecognition(win);
    assert.strictEqual(E.localEngineKind(win), 'host');
});

chain.then(() => {
    if (!process.exitCode) console.log(`all ${pass} web speech tests passed`);
});
