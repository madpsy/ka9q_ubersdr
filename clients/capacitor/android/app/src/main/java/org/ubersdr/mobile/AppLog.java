package org.ubersdr.mobile;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Log;

import androidx.webkit.WebViewCompat;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * The app's own log, kept so that somebody whose phone misbehaves can send it.
 *
 * <p>logcat alone is not enough for that. It is a ring shared with the whole
 * system, it wraps within minutes on a busy phone, and reading it means a cable
 * and adb — which is not something to ask of somebody reporting that the app
 * closed when they pressed Connect. So the events that explain a receiver
 * opening and closing are also written here, to a small file in the app's own
 * storage that survives the process dying, and the chooser's settings can save
 * the lot into Downloads (see {@link #report}).
 *
 * <p>One log per session, and only the last three: this one ({@code app.log})
 * and the two before it ({@code app.1.log}, {@code app.2.log}). Each launch
 * shifts them along and drops the oldest, so nothing further back is ever kept.
 * Earlier sessions are kept at all because of how the download is used: after a
 * crash, the operator opens the app again to press the button, and the crash is
 * in a session that has ended. Two back rather than one because Android often
 * restarts an app that crashed by itself, straight away, which is a session of
 * its own between the crash and the operator coming back.
 *
 * <p>A session is also capped at {@link #MAX_BYTES}. One that reaches it — a
 * page logging an error in a loop — loses its oldest half rather than its
 * newest lines, because the end is where the failure is.
 *
 * <p>What goes in is what explains a failure and nothing else: which receiver
 * was opened (host and port, never a password), the page's own warnings and
 * errors, the WebView's renderer going, memory pressure, and a crash's stack
 * trace. It stays on the device until the operator saves it.
 */
final class AppLog {

    private static final String TAG = "UberSDR";
    /** The most one session's log may hold. */
    private static final int MAX_BYTES = 256 * 1024;
    /** The most of logcat a report carries — its newest lines. */
    private static final int LOGCAT_LINES = 5000;
    /** A page message longer than this is cut: one error, not a dump. */
    private static final int MAX_MESSAGE = 1000;

    private static final Object LOCK = new Object();
    private static File dir;
    private static boolean started;

    private AppLog() { }

    /**
     * Called by every entry point — the chooser, the receiver, the plugin —
     * because any of them can be the first thing to run in a new process: the
     * system restores a task at whichever Activity was on top of it.
     */
    static void init(Context context) {
        synchronized (LOCK) {
            if (started) return;
            started = true;
            dir = new File(context.getApplicationContext().getFilesDir(), "logs");
            if (!dir.isDirectory() && !dir.mkdirs()) {
                Log.w(TAG, "could not create the log directory");
            }
            // A new session: each kept one moves back a place, and the oldest
            // goes.
            File oldest = new File(dir, "app.2.log");
            if (oldest.exists() && !oldest.delete()) Log.w(TAG, "could not drop the oldest log");
            shift(new File(dir, "app.1.log"), oldest);
            shift(new File(dir, "app.log"), new File(dir, "app.1.log"));
            installCrashHandler();
        }
        i("app started: " + describeApp(context));
    }

    /**
     * A crash's stack trace, into the file before the process goes.
     *
     * <p>The previous handler still runs afterwards, so the crash is reported
     * to the system exactly as it was before this existed — this only makes a
     * copy on the way past.
     */
    private static void installCrashHandler() {
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try {
                write("E", "crash on thread " + thread.getName() + "\n" + Log.getStackTraceString(error));
            } catch (Throwable ignored) {
                // Nothing to be done about a log that cannot be written while
                // the process is going down; the system still gets the crash.
            }
            if (previous != null) {
                previous.uncaughtException(thread, error);
            } else {
                android.os.Process.killProcess(android.os.Process.myPid());
                System.exit(10);
            }
        });
    }

    static void i(String message) {
        Log.i(TAG, message);
        write("I", message);
    }

    static void w(String message) {
        Log.w(TAG, message);
        write("W", message);
    }

    static void w(String message, Throwable error) {
        Log.w(TAG, message, error);
        write("W", message + ": " + error);
    }

    /**
     * One of the page's console messages. Into the file only: the page's
     * console is mirrored to logcat in debug builds and deliberately not in
     * release ones (see ReceiverActivity.onConsoleMessage).
     */
    static void page(String level, String message, String source, int line) {
        String text = message == null ? "" : message;
        if (text.length() > MAX_MESSAGE) text = text.substring(0, MAX_MESSAGE) + "…";
        String where = source == null || source.isEmpty() ? "" : " (" + source + ":" + line + ")";
        write(level, "page: " + text + where);
    }

    private static void write(String level, String message) {
        synchronized (LOCK) {
            if (dir == null) return;
            File current = new File(dir, "app.log");
            if (current.length() > MAX_BYTES) keepNewestHalf(current);
            try (Writer out = new OutputStreamWriter(new FileOutputStream(current, true), StandardCharsets.UTF_8)) {
                out.write(stamp(new Date()));
                out.write(' ');
                out.write(level);
                out.write(' ');
                out.write(message);
                out.write('\n');
            } catch (IOException e) {
                Log.w(TAG, "could not write the app log", e);
            }
        }
    }

    private static void shift(File from, File to) {
        if (from.exists() && !from.renameTo(to)) Log.w(TAG, "could not keep " + from.getName());
    }

    /**
     * Cut a session's log that has reached the cap down to its newest half,
     * from the start of a line, and say so at the top. Rare — a whole session
     * of ordinary use is a few kilobytes — so it is simple rather than quick.
     */
    private static void keepNewestHalf(File file) {
        try {
            byte[] all;
            try (InputStream in = new FileInputStream(file)) {
                java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                byte[] chunk = new byte[16 * 1024];
                int n;
                while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
                all = buf.toByteArray();
            }
            int from = all.length - MAX_BYTES / 2;
            if (from <= 0) return;
            while (from < all.length && all[from - 1] != '\n') from++;
            try (FileOutputStream out = new FileOutputStream(file, false)) {
                out.write(("(the start of this session was cut: it passed " + (MAX_BYTES / 1024)
                        + " KB)\n").getBytes(StandardCharsets.UTF_8));
                out.write(all, from, all.length - from);
            }
        } catch (IOException e) {
            Log.w(TAG, "could not trim the app log", e);
        }
    }

    /** The name a saved report goes by, unique to the second. */
    static String fileName() {
        return "ubersdr-log-" + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date()) + ".txt";
    }

    /**
     * Everything there is to send: what this is running on, the logs of this
     * session and the two before it, and this app's recent lines in the system
     * log.
     *
     * <p>The system log is read with plain {@code logcat -d}, which needs no
     * permission: an app sees its own lines and nobody else's. It is the part
     * that carries what the app did not write itself — the system's account of
     * a crash, a WebView renderer that died, the process being killed for
     * memory — as long as it has not yet wrapped.
     *
     * <p>Slow (it waits on logcat), so not on the main thread.
     */
    static String report(Context context) {
        StringBuilder sb = new StringBuilder(64 * 1024);
        sb.append("UberSDR log, saved ").append(stamp(new Date())).append('\n');
        sb.append(describeApp(context)).append("\n\n");

        synchronized (LOCK) {
            if (dir != null) {
                sb.append("=== two sessions ago ===\n");
                if (!appendFile(sb, new File(dir, "app.2.log"))) sb.append("(none)\n");
                sb.append("\n=== previous session ===\n");
                if (!appendFile(sb, new File(dir, "app.1.log"))) sb.append("(none)\n");
                sb.append("\n=== this session ===\n");
                appendFile(sb, new File(dir, "app.log"));
            }
        }

        sb.append("\n=== system log (this app's recent lines) ===\n");
        appendLogcat(sb);
        return sb.toString();
    }

    /** The app, the phone and the WebView, on one line. */
    private static String describeApp(Context context) {
        StringBuilder sb = new StringBuilder();
        sb.append("app ").append(BuildConfig.VERSION_NAME)
          .append(BuildConfig.DEBUG ? " (debug)" : "")
          .append(", Android ").append(Build.VERSION.RELEASE)
          .append(" (API ").append(Build.VERSION.SDK_INT).append(")")
          .append(", ").append(Build.MANUFACTURER).append(' ').append(Build.MODEL)
          .append(" (").append(Build.DEVICE).append(")");
        try {
            PackageInfo webView = WebViewCompat.getCurrentWebViewPackage(context);
            if (webView != null) {
                sb.append(", WebView ").append(webView.packageName).append(' ').append(webView.versionName);
            }
        } catch (RuntimeException e) {
            sb.append(", WebView unknown");
        }
        return sb.toString();
    }

    /** @return whether there was a file to append. */
    private static boolean appendFile(StringBuilder sb, File file) {
        if (!file.exists()) return false;
        try (InputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[16 * 1024];
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            sb.append(out.toString("UTF-8"));
        } catch (IOException e) {
            sb.append("(could not read ").append(file.getName()).append(": ").append(e).append(")\n");
        }
        return true;
    }

    private static void appendLogcat(StringBuilder sb) {
        Process process = null;
        try {
            process = new ProcessBuilder("logcat", "-d", "-v", "threadtime", "-t", String.valueOf(LOGCAT_LINES))
                    .redirectErrorStream(true)
                    .start();
            try (BufferedReader in = new BufferedReader(
                    new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = in.readLine()) != null) sb.append(line).append('\n');
            }
        } catch (IOException e) {
            sb.append("(could not read the system log: ").append(e).append(")\n");
        } finally {
            if (process != null) process.destroy();
        }
    }

    private static String stamp(Date date) {
        return new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS Z", Locale.US).format(date);
    }
}
