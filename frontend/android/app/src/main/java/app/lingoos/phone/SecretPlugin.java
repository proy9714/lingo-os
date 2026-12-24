package app.lingoos.phone;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Your own AI keys, and your voice recordings, on this phone only.
 *
 * A key is encrypted with an AES-GCM key that Android's Keystore holds and never gives out, and lies in the folder
 * Android leaves out of cloud backups and phone-to-phone copies. The web side can set or remove a key, but never read
 * it back: it asks for a request to be made, and the key is put into the headers here. A key only goes to the address
 * it was saved for. Nothing in this file writes to the log.
 */
@CapacitorPlugin(name = "Secret")
public class SecretPlugin extends Plugin {
    private static final String ALIAS = "lingo-ai-keys";
    private static final String PLACE = "{key}"; // where a header takes the key
    private static final int MAX_ANSWER = 8 * 1024 * 1024;
    private static final int MAX_FILE = 20 * 1024 * 1024;

    private final ExecutorService work = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> open = new ConcurrentHashMap<>();
    private final Set<String> cancelled = ConcurrentHashMap.newKeySet();

    /** A request that isn't allowed, with a code the web side turns into words. */
    private static class Refused extends Exception {
        final String code;

        Refused(String code, String message) {
            super(message);
            this.code = code;
        }
    }

    // ------------------------------------------------------------------------------------------------ keys

    @PluginMethod
    public void set(PluginCall call) {
        try {
            String value = call.getString("value", "");
            if (value.length() < 12 || value.length() > 4096) throw new Refused("bad", "not a key");
            JSONObject secret = new JSONObject();
            secret.put("value", value);
            secret.put("origin", origin(allowed(call.getString("origin", ""))));
            write(secretFile(call.getString("name")), seal(secret.toString().getBytes(StandardCharsets.UTF_8)));
            JSObject out = new JSObject();
            out.put("hint", hint(value));
            call.resolve(out);
        } catch (Refused e) {
            call.reject(e.getMessage(), e.code);
        } catch (Exception e) {
            call.reject("the phone's secure storage didn't work", "storage"); // (the cause could quote what was saved)
        }
    }

    /** The keys there are: a short hint and the address each is for, never the key. */
    @PluginMethod
    public void list(PluginCall call) {
        JSObject keys = new JSObject();
        File[] files = folder("keys").listFiles();
        if (files != null) {
            for (File file : files) {
                if (file.getName().endsWith(".tmp")) continue;
                try {
                    JSONObject secret = secret(file.getName());
                    JSObject one = new JSObject();
                    one.put("hint", hint(secret.getString("value")));
                    one.put("origin", secret.getString("origin"));
                    keys.put(file.getName(), one);
                } catch (Exception ignored) {
                    // unreadable (the phone's Keystore was reset): as if there were none, so a new one can be pasted
                }
            }
        }
        JSObject out = new JSObject();
        out.put("keys", keys);
        call.resolve(out);
    }

    @PluginMethod
    public void remove(PluginCall call) {
        try {
            File file = secretFile(call.getString("name"));
            if (file.exists() && !file.delete()) throw new Refused("storage", "couldn't remove the key");
            call.resolve();
        } catch (Refused e) {
            call.reject(e.getMessage(), e.code);
        }
    }

    private static String hint(String value) {
        return "…" + value.substring(value.length() - 4);
    }

    private JSONObject secret(String name) throws Exception {
        File file = secretFile(name);
        if (!file.exists()) throw new Refused("nokey", "no key saved");
        return new JSONObject(new String(unseal(read(file)), StandardCharsets.UTF_8));
    }

    private File secretFile(String name) throws Refused {
        if (name == null || !name.matches("[a-z0-9_-]{1,40}")) throw new Refused("bad", "bad name");
        return new File(folder("keys"), name);
    }

    private static synchronized SecretKey keystoreKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        if (key != null) return key;
        KeyGenerator maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        maker.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return maker.generateKey();
    }

    /** The Keystore picks the nonce: its length, the nonce, then the sealed bytes. */
    private static byte[] seal(byte[] plain) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
        byte[] nonce = cipher.getIV();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(nonce.length);
        out.write(nonce);
        out.write(cipher.doFinal(plain));
        return out.toByteArray();
    }

    private static byte[] unseal(byte[] sealed) throws Exception {
        int length = sealed[0];
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, sealed, 1, length));
        return cipher.doFinal(sealed, 1 + length, sealed.length - 1 - length);
    }

    // ------------------------------------------------------------------------------------------------ requests

    /** Ask an AI provider. With `stream`, each line of the answer arrives as a "line" event with this request's id. */
    @PluginMethod
    public void request(final PluginCall call) {
        work.execute(() -> run(call));
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String id = call.getString("id", "");
        HttpURLConnection connection = open.get(id);
        if (connection != null) {
            cancelled.add(id);
            work.execute(connection::disconnect);
        }
        call.resolve();
    }

    private void run(PluginCall call) {
        String id = call.getString("id", "");
        String key = null;
        HttpURLConnection connection = null;
        try {
            URL url = allowed(call.getString("url", ""));
            String name = call.getString("name");
            if (name != null) {
                JSONObject secret;
                try {
                    secret = secret(name);
                } catch (Refused e) {
                    throw e;
                } catch (Exception e) {
                    throw new Refused("nokey", "the saved key can't be read any more");
                }
                if (!origin(url).equals(secret.getString("origin"))) throw new Refused("blocked", "this key is for another address");
                key = secret.getString("value");
            }
            int timeout = Math.max(1_000, Math.min(180_000, call.getInt("timeoutMs", 40_000)));
            String body = call.getString("body");
            connection = (HttpURLConnection) url.openConnection();
            open.put(id, connection);
            connection.setInstanceFollowRedirects(false); // a redirect could carry the key somewhere else
            connection.setUseCaches(false);
            connection.setConnectTimeout(Math.min(15_000, timeout));
            connection.setReadTimeout(timeout);
            connection.setRequestMethod(body == null ? "GET" : "POST");
            JSObject headers = call.getObject("headers", new JSObject());
            for (Iterator<String> names = headers.keys(); names.hasNext(); ) {
                String header = names.next();
                String value = headers.getString(header, "");
                if (value.contains(PLACE)) {
                    if (key == null) continue;
                    value = value.replace(PLACE, key);
                }
                connection.setRequestProperty(header, value);
            }
            if (body != null) {
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = connection.getResponseCode();
            boolean stream = call.getBoolean("stream", false) && status == 200;
            StringBuilder answer = new StringBuilder();
            InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (in != null) {
                int size = 0;
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
                    for (String line; (line = reader.readLine()) != null; ) {
                        size += line.length();
                        if (size > MAX_ANSWER) throw new Refused("big", "the answer is too long");
                        if (key != null) line = line.replace(key, "***"); // some servers quote the key back
                        if (!stream) {
                            answer.append(line).append('\n');
                        } else if (!line.isEmpty()) {
                            JSObject event = new JSObject();
                            event.put("id", id);
                            event.put("line", line);
                            notifyListeners("line", event);
                        }
                    }
                }
            }
            JSObject out = new JSObject();
            out.put("status", status);
            out.put("body", answer.toString());
            call.resolve(out);
        } catch (Refused e) {
            call.reject(e.getMessage(), e.code);
        } catch (SocketTimeoutException e) {
            call.reject("no answer in time", "timeout");
        } catch (Exception e) {
            // (only the kind of error: a message can quote a header)
            call.reject("no connection: " + e.getClass().getSimpleName(), cancelled.contains(id) ? "cancelled" : "network");
        } finally {
            open.remove(id);
            cancelled.remove(id);
            if (connection != null) connection.disconnect();
        }
    }

    /** https anywhere; plain http only to this phone or the network at home. */
    private static URL allowed(String address) throws Refused {
        URL url;
        try {
            url = new URL(address);
            url.toURI();
        } catch (Exception e) {
            throw new Refused("blocked", "not a web address");
        }
        String host = url.getHost();
        if (host == null || host.isEmpty() || url.getUserInfo() != null) throw new Refused("blocked", "not a web address");
        if (url.getProtocol().equals("https")) return url;
        if (url.getProtocol().equals("http") && isPrivate(host)) return url;
        throw new Refused("blocked", "only https addresses, except on your own network");
    }

    private static String origin(URL url) {
        int port = url.getPort() == -1 ? url.getDefaultPort() : url.getPort();
        return url.getProtocol() + "://" + url.getHost().toLowerCase(java.util.Locale.ROOT) + ":" + port;
    }

    /** Judged from the address as written, without asking a name server. */
    static boolean isPrivate(String address) {
        String host = address.toLowerCase(java.util.Locale.ROOT);
        if (host.equals("localhost") || host.endsWith(".local")) return true;
        if (host.startsWith("[") && host.endsWith("]")) {
            String six = host.substring(1, host.length() - 1);
            return six.equals("::1") || six.matches("f[cd][0-9a-f]{2}:[0-9a-f:]+") || six.matches("fe[89ab][0-9a-f]:[0-9a-f:]+");
        }
        String number = "(0|[1-9][0-9]{0,2})";
        if (!host.matches(number + "\\." + number + "\\." + number + "\\." + number)) return false;
        String[] parts = host.split("\\.");
        int a = Integer.parseInt(parts[0]);
        int b = Integer.parseInt(parts[1]);
        if (a > 255 || b > 255 || Integer.parseInt(parts[2]) > 255 || Integer.parseInt(parts[3]) > 255) return false;
        return a == 10 || a == 127 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) || (a == 169 && b == 254);
    }

    // ------------------------------------------------------------------------------------------------ recordings

    @PluginMethod
    public void putFile(final PluginCall call) {
        work.execute(() -> {
            try {
                byte[] data = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
                if (data.length == 0 || data.length > MAX_FILE) throw new Refused("big", "the recording is too long");
                write(recording(call.getString("name")), data);
                call.resolve();
            } catch (Refused e) {
                call.reject(e.getMessage(), e.code);
            } catch (Exception e) {
                call.reject("couldn't keep the recording: is the phone's storage full?", "storage");
            }
        });
    }

    @PluginMethod
    public void getFile(final PluginCall call) {
        work.execute(() -> {
            try {
                File file = recording(call.getString("name"));
                JSObject out = new JSObject();
                if (file.exists()) out.put("data", Base64.encodeToString(read(file), Base64.NO_WRAP));
                call.resolve(out);
            } catch (Refused e) {
                call.reject(e.getMessage(), e.code);
            } catch (Exception e) {
                call.reject("couldn't read the recording", "storage");
            }
        });
    }

    @PluginMethod
    public void removeFile(PluginCall call) {
        try {
            File file = recording(call.getString("name"));
            if (file.exists() && !file.delete()) throw new Refused("storage", "couldn't delete the recording");
            call.resolve();
        } catch (Refused e) {
            call.reject(e.getMessage(), e.code);
        }
    }

    @PluginMethod
    public void files(PluginCall call) {
        JSArray list = new JSArray();
        File[] files = folder("recordings").listFiles();
        if (files != null) {
            for (File file : files) {
                if (file.getName().endsWith(".tmp")) continue;
                JSObject one = new JSObject();
                one.put("name", file.getName());
                one.put("size", file.length());
                one.put("at", file.lastModified());
                list.put(one);
            }
        }
        JSObject out = new JSObject();
        out.put("files", list);
        call.resolve(out);
    }

    private File recording(String name) throws Refused {
        if (name == null || !name.matches("[a-z0-9-]{1,60}(\\.[a-z0-9]{1,5})?") || name.endsWith(".tmp")) throw new Refused("bad", "bad name");
        return new File(folder("recordings"), name);
    }

    // ------------------------------------------------------------------------------------------------ files

    private File folder(String name) {
        File folder = new File(getContext().getNoBackupFilesDir(), name);
        if (!folder.isDirectory()) folder.mkdirs();
        return folder;
    }

    /** Written beside the old one first, so a full disk never leaves half a file. */
    private static void write(File file, byte[] data) throws IOException {
        File next = new File(file.getParentFile(), file.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(next)) {
            out.write(data);
            out.getFD().sync();
        } catch (IOException e) {
            next.delete();
            throw e;
        }
        if (!next.renameTo(file)) {
            next.delete();
            throw new IOException("couldn't save");
        }
    }

    private static byte[] read(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16_384];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return out.toByteArray();
        }
    }

    @Override
    protected void handleOnDestroy() {
        work.shutdownNow();
        super.handleOnDestroy();
    }
}
