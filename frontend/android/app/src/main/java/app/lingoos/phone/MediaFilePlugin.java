package app.lingoos.phone;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.StatFs;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Podcast episodes kept on the phone (frontend/src/sync/episode-files.ts): downloaded straight from their publisher into
 * a file, a piece at a time, so an episode of an hour never sits in memory. The folder is left out of Android's backups.
 *
 * A download is written to name.part with name.tag beside it (what the server calls this version of the file); one that
 * broke off goes on where it stopped when the server still has the same version, and starts again otherwise. Only a
 * finished download gets its own name.
 */
@CapacitorPlugin(name = "MediaFile")
public class MediaFilePlugin extends Plugin {
    private static final Pattern NAME = Pattern.compile("[A-Za-z0-9_-]{1,80}\\.(mp3|m4a|aac|ogg|opus|wav|flac|mp4)");
    private static final Pattern RANGE = Pattern.compile("bytes (\\d+)-\\d+/(\\d+|\\*)");
    private static final int REDIRECTS = 10;
    private static final int TRIES = 3;
    private static final long SPARE = 200L * 1024 * 1024; // room left for the rest of the phone

    private final ExecutorService work = Executors.newFixedThreadPool(2);
    private final Map<String, Boolean> running = new ConcurrentHashMap<>(); // name -> cancelled

    /** Why a download stopped, in a word the app turns into a sentence. */
    private static class Stopped extends Exception {
        final String code;

        Stopped(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    private File folder() throws IOException {
        File dir = new File(getContext().getNoBackupFilesDir(), "podcasts");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no folder for episodes");
        return dir;
    }

    /** The name asked for, or null when it isn't one of ours: no paths, only a plain name with a sound's ending. */
    private static String nameOf(PluginCall call) {
        String name = call.getString("name", "");
        return name != null && NAME.matcher(name).matches() ? name : null;
    }

    private static URL address(String value) throws Stopped {
        try {
            URL url = new URL(value);
            String scheme = url.getProtocol().toLowerCase(Locale.ROOT);
            if ((scheme.equals("https") || scheme.equals("http")) && !url.getHost().isEmpty()) return url;
        } catch (IOException e) {
            // not an address
        }
        throw new Stopped("http", "that isn't a web address");
    }

    // ------------------------------------------------------------------ downloading

    @PluginMethod
    public void download(PluginCall call) {
        String name = nameOf(call);
        String address = call.getString("url", "");
        long maxBytes = call.getData().optLong("maxBytes", 0); // (getLong doesn't take a small number)
        boolean wifiOnly = Boolean.TRUE.equals(call.getBoolean("wifiOnly", true));
        if (name == null) {
            call.reject("not a file name", "bad_name");
            return;
        }
        if (running.putIfAbsent(name, false) != null) {
            call.reject("already downloading", "busy");
            return;
        }
        try {
            work.execute(() -> {
                try {
                    long bytes = fetchWithRetries(name, address, maxBytes, wifiOnly);
                    JSObject out = new JSObject();
                    out.put("name", name);
                    out.put("bytes", bytes);
                    call.resolve(out);
                } catch (Stopped e) {
                    // what can go on later keeps its beginning; the rest leaves nothing behind
                    if (!e.code.equals("wifi") && !e.code.equals("offline")) discardPart(name);
                    call.reject(e.getMessage(), e.code);
                } catch (Exception e) {
                    discardPart(name);
                    call.reject(String.valueOf(e.getMessage()), "http");
                } finally {
                    running.remove(name);
                }
            });
        } catch (RuntimeException e) { // the app is closing
            running.remove(name);
            call.reject("the app is closing", "offline");
        }
    }

    private long fetchWithRetries(String name, String address, long maxBytes, boolean wifiOnly) throws Exception {
        for (int attempt = 1; ; attempt++) {
            try {
                return fetch(name, address, maxBytes, wifiOnly);
            } catch (IOException e) { // the connection broke: a moment's rest, then on from where it stopped
                checkStopped(name, wifiOnly);
                if (attempt >= TRIES) throw new Stopped("offline", "the connection broke off");
                try {
                    Thread.sleep(1500L * attempt);
                } catch (InterruptedException interrupted) {
                    throw new Stopped("offline", "the app is closing");
                }
                checkStopped(name, wifiOnly);
            }
        }
    }

    private void checkStopped(String name, boolean wifiOnly) throws Stopped {
        if (Boolean.TRUE.equals(running.get(name))) throw new Stopped("cancelled", "cancelled");
        if (work.isShutdown()) throw new Stopped("offline", "the app is closing");
        if (!wifiOnly) return;
        ConnectivityManager network = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkCapabilities now = network == null ? null : network.getNetworkCapabilities(network.getActiveNetwork());
        if (now != null && now.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) throw new Stopped("wifi", "waiting for Wi-Fi");
    }

    private long fetch(String name, String address, long maxBytes, boolean wifiOnly) throws Exception {
        checkStopped(name, wifiOnly);
        File dir = folder();
        File part = new File(dir, name + ".part");
        File tagFile = new File(dir, name + ".tag");
        String tag = part.isFile() ? readTag(tagFile) : null;
        long have = tag == null ? 0 : part.length();

        HttpURLConnection http = open(address, have, tag);
        try {
            int status = http.getResponseCode();
            if (status == 416 || (status == 206 && startOf(http) != have)) { // not where we stopped: from the beginning
                http.disconnect();
                have = 0;
                http = open(address, 0, null);
                status = http.getResponseCode();
            }
            if (status == 200) have = 0;
            else if (status != 206 || have == 0) throw refused(status);

            String type = String.valueOf(http.getContentType()).toLowerCase(Locale.ROOT);
            if (type.startsWith("text/") || type.contains("json") || type.contains("xml")) {
                throw new Stopped("not_audio", "the publisher's site didn't send the recording"); // a sign-in or error page
            }
            long length = http.getContentLengthLong();
            long total = length < 0 ? -1 : have + length;
            if (total > maxBytes) throw new Stopped("too_large", "larger than the room there is");
            if (new StatFs(dir.getPath()).getAvailableBytes() - Math.max(0, total - have) < SPARE) throw new Stopped("no_space", "the phone is full");
            if (have == 0) writeTag(tagFile, versionOf(http));

            long done = have;
            long shown = System.currentTimeMillis();
            report(name, done, total);
            try (InputStream in = http.getInputStream(); RandomAccessFile out = new RandomAccessFile(part, "rw")) {
                out.setLength(have);
                out.seek(have);
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    done += read;
                    if (done > maxBytes) throw new Stopped("too_large", "larger than the room there is");
                    long now = System.currentTimeMillis();
                    if (Boolean.TRUE.equals(running.get(name))) throw new Stopped("cancelled", "cancelled");
                    if (now - shown > 500) {
                        shown = now;
                        checkStopped(name, wifiOnly);
                        if (new StatFs(dir.getPath()).getAvailableBytes() < SPARE / 2) throw new Stopped("no_space", "the phone is full");
                        report(name, done, total);
                    }
                }
            }
            if (total >= 0 && done != total) throw new IOException("it ended early");
            if (done < 1024) throw new Stopped("not_audio", "the publisher's site didn't send the recording");
            File file = new File(dir, name);
            if (file.exists() && !file.delete()) throw new IOException("couldn't replace the old file");
            if (!part.renameTo(file)) throw new IOException("couldn't keep the file");
            //noinspection ResultOfMethodCallIgnored
            tagFile.delete();
            return done;
        } finally {
            http.disconnect();
        }
    }

    /** The answer at the address, following redirects ourselves: podcasts go through several, also from http to https,
     * and each has to be a web address too. */
    private HttpURLConnection open(String address, long from, String tag) throws Exception {
        URL url = address(address);
        for (int hop = 0; hop <= REDIRECTS; hop++) {
            HttpURLConnection http = (HttpURLConnection) url.openConnection();
            http.setInstanceFollowRedirects(false);
            http.setConnectTimeout(20_000);
            http.setReadTimeout(30_000);
            http.setRequestProperty("User-Agent", "LingoOS/1 (podcast app)");
            http.setRequestProperty("Accept", "audio/*,*/*;q=0.5");
            http.setRequestProperty("Accept-Encoding", "identity"); // sizes and places are those of the file itself
            if (from > 0 && tag != null) {
                http.setRequestProperty("Range", "bytes=" + from + "-");
                http.setRequestProperty("If-Range", tag);
            }
            int status = http.getResponseCode();
            if (status != 301 && status != 302 && status != 303 && status != 307 && status != 308) return http;
            String next = http.getHeaderField("Location");
            http.disconnect();
            if (next == null) throw refused(status);
            url = address(new URL(url, next).toString());
        }
        throw new Stopped("http", "too many redirects");
    }

    private static Stopped refused(int status) {
        return new Stopped("http", "the publisher's site answered " + status);
    }

    private static long startOf(HttpURLConnection http) {
        Matcher m = RANGE.matcher(String.valueOf(http.getHeaderField("Content-Range")));
        return m.find() ? Long.parseLong(m.group(1)) : -1;
    }

    /** What says whether the file is still the same one: a strong ETag, or when it last changed. */
    private static String versionOf(HttpURLConnection http) {
        String etag = http.getHeaderField("ETag");
        if (etag != null && etag.startsWith("\"")) return etag;
        String changed = http.getHeaderField("Last-Modified");
        return changed == null ? "" : changed;
    }

    private static String readTag(File file) {
        if (!file.isFile()) return null;
        try (BufferedReader in = new BufferedReader(new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8))) {
            String tag = in.readLine();
            return tag == null || tag.isEmpty() ? null : tag;
        } catch (IOException e) {
            return null;
        }
    }

    private static void writeTag(File file, String tag) throws IOException {
        try (OutputStream out = new FileOutputStream(file)) {
            out.write(tag.getBytes(StandardCharsets.UTF_8));
        }
    }

    private void report(String name, long bytes, long total) {
        JSObject event = new JSObject();
        event.put("name", name);
        event.put("bytes", bytes);
        event.put("total", total);
        notifyListeners("progress", event);
    }

    private void discardPart(String name) {
        try {
            File dir = folder();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, name + ".part").delete();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, name + ".tag").delete();
        } catch (IOException e) {
            // no folder, so nothing in it
        }
    }

    // ------------------------------------------------------------------ what's kept

    @PluginMethod
    public void cancel(PluginCall call) {
        String name = nameOf(call);
        if (name != null) running.computeIfPresent(name, (key, was) -> true);
        call.resolve();
    }

    /** The episodes in the folder: finished ones, and beginnings of ones that broke off (partial). */
    @PluginMethod
    public void list(PluginCall call) {
        try {
            File dir = folder();
            JSArray files = new JSArray();
            File[] all = dir.listFiles();
            for (File file : all == null ? new File[0] : all) {
                String name = file.getName();
                boolean partial = name.endsWith(".part");
                if (partial) name = name.substring(0, name.length() - 5);
                if (!NAME.matcher(name).matches()) continue; // (a .tag goes with its .part)
                JSObject entry = new JSObject();
                entry.put("name", name);
                entry.put("bytes", file.length());
                entry.put("partial", partial);
                files.put(entry);
            }
            JSObject out = new JSObject();
            out.put("files", files);
            out.put("folder", Uri.fromFile(dir).toString());
            out.put("free", Math.max(0, new StatFs(dir.getPath()).getAvailableBytes() - SPARE));
            call.resolve(out);
        } catch (Exception e) {
            call.reject("couldn't list the episodes: " + e.getMessage());
        }
    }

    /** Remove an episode's file, and the beginning of one that broke off. */
    @PluginMethod
    public void remove(PluginCall call) {
        String name = nameOf(call);
        if (name == null) {
            call.reject("not a file name", "bad_name");
            return;
        }
        if (running.containsKey(name)) {
            running.computeIfPresent(name, (key, was) -> true); // stops by itself, and takes its beginning along
        } else {
            discardPart(name);
        }
        try {
            File file = new File(folder(), name);
            if (file.exists() && !file.delete()) {
                call.reject("couldn't remove the file");
                return;
            }
            call.resolve();
        } catch (IOException e) {
            call.reject("couldn't remove the file: " + e.getMessage());
        }
    }

    @Override
    protected void handleOnDestroy() {
        work.shutdownNow();
        super.handleOnDestroy();
    }
}
