// Web Speech recognition, taken away from the receiver page on Android.
//
// Android's WebView has the recogniser's JavaScript half and not the rest:
// `SpeechRecognition.available()` and `install()` ask the browser process for
// an on-device speech service that only Chrome registers, and WebView treats
// the request as a bad message and kills the renderer ("No binder found for
// interface media.mojom.OnDeviceSpeechRecognition"). The page goes white and
// the receiver closes about a second after it opens. Seen on WebView 158; any
// WebView that has available() at all is the same, because nothing in WebView
// answers it.
//
// v2 asks as it starts. Before it offers on-device transcription it looks for
// a recogniser in order: the app's own (`ubersdrDesktop.stt`, Recognition.java,
// declared only where the phone has an on-device recognition service), its own
// WebAssembly Whisper (never inside an app), then Web Speech's, which it tries
// once, at load, with available(). So a phone without that service — a Pixel
// 10a on Android 17, for one — lost every receiver it opened. v2 now leaves
// WebViews out itself, but receivers run whatever version they run, and this
// runs before any of them.
//
// Nothing is lost by it. WebView's Web Speech recognition has never worked —
// it has no cloud service behind it either — and transcription on the phone is
// the app's recogniser, which does not use this API. With the constructors
// gone, v2 sees no browser recogniser and offers the server's, or the app's.
//
// Android only: iOS's WKWebView is WebKit, has no such message, and shares this
// bundle.

const isAndroidWebView = (win) => {
    try {
        return /\bAndroid\b/.test(String((win.navigator && win.navigator.userAgent) || ''));
    } catch (e) {
        return false;
    }
};

/**
 * Remove SpeechRecognition and webkitSpeechRecognition from the page's window,
 * on Android. Returns the names it removed, for the tests.
 */
export function hideWebSpeechRecognition(win = typeof window !== 'undefined' ? window : null) {
    const gone = [];
    if (!win || !isAndroidWebView(win)) return gone;
    for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) {
        if (!(name in win)) continue;
        try {
            // Interface objects are configurable, so this is normally enough.
            delete win[name];
        } catch (e) { /* strict mode and a non-configurable property: below */ }
        if (name in win && win[name] !== undefined) {
            try {
                win[name] = undefined; // still writable, if not configurable
            } catch (e) {
                try {
                    Object.defineProperty(win, name, { value: undefined });
                } catch (e2) {
                    continue;
                }
            }
        }
        if (win[name] === undefined) gone.push(name);
    }
    return gone;
}
