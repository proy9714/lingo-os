package app.lingoos.phone;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Files in a folder outside the app, for backups and folder sync (docs/SYNC.md, phases 6 and 7).
 *
 * `folder` is either null, the phone's own Documents/Lingo OS folder (kept when the app is uninstalled; on Android 9
 * and older, the app's own folder instead), or a folder you chose (a content:// tree address from chooseFolder, which
 * Android lets the app keep using). `path` is a file name, or a/b/name inside the folder. Files travel as base64.
 */
@CapacitorPlugin(name = "Folder")
public class FolderPlugin extends Plugin {
    private static final String MIME = "application/octet-stream";
    private static final String DOCUMENTS = "Documents/Lingo OS/";

    // ------------------------------------------------------------------ choosing a folder

    @PluginMethod
    public void chooseFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "folderChosen");
    }

    @ActivityCallback
    private void folderChosen(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.reject("no folder chosen");
            return;
        }
        Uri tree = result.getData().getData();
        try {
            getContext().getContentResolver().takePersistableUriPermission(tree,
                Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (SecurityException e) {
            call.reject("Android didn't let the app keep using that folder: choose another one");
            return;
        }
        JSObject out = new JSObject();
        out.put("folder", tree.toString());
        out.put("name", displayName(tree));
        call.resolve(out);
    }

    // ------------------------------------------------------------------ files

    @PluginMethod
    public void list(PluginCall call) {
        try {
            String folder = call.getString("folder");
            String dir = clean(call.getString("dir", ""));
            JSArray files = folder == null ? listOwn(dir) : listTree(Uri.parse(folder), dir);
            JSObject out = new JSObject();
            out.put("files", files);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("couldn't list the folder: " + e.getMessage());
        }
    }

    @PluginMethod
    public void write(PluginCall call) {
        String data = call.getString("data");
        String path = clean(call.getString("path", ""));
        if (data == null || path.isEmpty()) {
            call.reject("a path and the file are needed");
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.DEFAULT);
            String folder = call.getString("folder");
            try (OutputStream out = folder == null ? writeOwn(path) : writeTree(Uri.parse(folder), path)) {
                out.write(bytes);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("couldn't write " + path + ": " + e.getMessage());
        }
    }

    @PluginMethod
    public void read(PluginCall call) {
        String path = clean(call.getString("path", ""));
        try {
            String folder = call.getString("folder");
            Uri uri = folder == null ? null : findTree(Uri.parse(folder), path);
            InputStream in = folder == null ? readOwn(path) : uri == null ? null : getContext().getContentResolver().openInputStream(uri);
            if (in == null) {
                call.reject("not found: " + path);
                return;
            }
            ByteArrayOutputStream buffer = new ByteArrayOutputStream();
            try (InputStream stream = in) {
                byte[] chunk = new byte[1 << 16];
                int n;
                while ((n = stream.read(chunk)) > 0) buffer.write(chunk, 0, n);
            }
            JSObject out = new JSObject();
            out.put("data", Base64.encodeToString(buffer.toByteArray(), Base64.NO_WRAP));
            call.resolve(out);
        } catch (Exception e) {
            call.reject("couldn't read " + path + ": " + e.getMessage());
        }
    }

    @PluginMethod
    public void delete(PluginCall call) {
        String path = clean(call.getString("path", ""));
        try {
            String folder = call.getString("folder");
            if (folder == null) deleteOwn(path);
            else {
                Uri uri = findTree(Uri.parse(folder), path);
                if (uri != null) DocumentsContract.deleteDocument(getContext().getContentResolver(), uri);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("couldn't delete " + path + ": " + e.getMessage());
        }
    }

    // ------------------------------------------------------------------ the phone's Documents/Lingo OS

    private static String parent(String path) {
        int slash = path.lastIndexOf('/');
        return slash < 0 ? "" : path.substring(0, slash);
    }

    private static String base(String path) {
        return path.substring(path.lastIndexOf('/') + 1);
    }

    private File legacyRoot() {
        return new File(getContext().getExternalFilesDir(null), "Lingo OS");
    }

    private JSArray listOwn(String dir) throws IOException {
        JSArray files = new JSArray();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            File[] found = new File(legacyRoot(), dir).listFiles();
            if (found != null) for (File f : found) files.put(entry(f.getName(), f.length(), f.lastModified(), f.isDirectory()));
            return files;
        }
        ContentResolver resolver = getContext().getContentResolver();
        Uri collection = MediaStore.Files.getContentUri("external");
        String relative = DOCUMENTS + (dir.isEmpty() ? "" : dir + "/");
        String[] columns = {MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_MODIFIED,
            MediaStore.MediaColumns.RELATIVE_PATH};
        // the files directly in the folder, and the names of folders inside it
        try (Cursor c = resolver.query(collection, columns, MediaStore.MediaColumns.RELATIVE_PATH + " LIKE ?",
            new String[]{relative + "%"}, null)) {
            java.util.Set<String> dirs = new java.util.HashSet<>();
            while (c != null && c.moveToNext()) {
                String where = c.getString(3);
                if (where.equals(relative)) files.put(entry(c.getString(0), c.getLong(1), c.getLong(2) * 1000L, false));
                else {
                    String sub = where.substring(relative.length());
                    String first = sub.contains("/") ? sub.substring(0, sub.indexOf('/')) : sub;
                    if (!first.isEmpty() && dirs.add(first)) files.put(entry(first, 0, 0, true));
                }
            }
        }
        return files;
    }

    private Uri findOwn(String path) {
        Uri collection = MediaStore.Files.getContentUri("external");
        String relative = DOCUMENTS + (parent(path).isEmpty() ? "" : parent(path) + "/");
        try (Cursor c = getContext().getContentResolver().query(collection, new String[]{MediaStore.MediaColumns._ID},
            MediaStore.MediaColumns.RELATIVE_PATH + " = ? AND " + MediaStore.MediaColumns.DISPLAY_NAME + " = ?",
            new String[]{relative, base(path)}, null)) {
            if (c != null && c.moveToFirst()) return ContentUris.withAppendedId(collection, c.getLong(0));
        }
        return null;
    }

    private OutputStream writeOwn(String path) throws IOException {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            File file = new File(legacyRoot(), path);
            File dir = file.getParentFile();
            if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("can't make " + dir);
            return new FileOutputStream(file);
        }
        ContentResolver resolver = getContext().getContentResolver();
        Uri existing = findOwn(path);
        if (existing != null) return resolver.openOutputStream(existing, "wt");
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, base(path));
        values.put(MediaStore.MediaColumns.MIME_TYPE, MIME);
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, DOCUMENTS + (parent(path).isEmpty() ? "" : parent(path) + "/"));
        Uri uri = resolver.insert(MediaStore.Files.getContentUri("external"), values);
        if (uri == null) throw new IOException("Android refused to make the file");
        OutputStream out = resolver.openOutputStream(uri);
        if (out == null) throw new IOException("can't open the file");
        return out;
    }

    private InputStream readOwn(String path) throws IOException {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            File file = new File(legacyRoot(), path);
            return file.isFile() ? new FileInputStream(file) : null;
        }
        Uri uri = findOwn(path);
        return uri == null ? null : getContext().getContentResolver().openInputStream(uri);
    }

    private void deleteOwn(String path) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            //noinspection ResultOfMethodCallIgnored
            new File(legacyRoot(), path).delete();
            return;
        }
        Uri uri = findOwn(path);
        if (uri != null) getContext().getContentResolver().delete(uri, null, null);
    }

    // ------------------------------------------------------------------ a folder you chose

    private Uri treeDocument(Uri tree) {
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
    }

    /** The document for a/b inside the tree, made on the way when `make`; null when it isn't there. */
    private Uri child(Uri tree, Uri parentDoc, String name, boolean dir, boolean make) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(parentDoc));
        try (Cursor c = resolver.query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            while (c != null && c.moveToNext()) {
                if (name.equals(c.getString(1))) return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0));
            }
        }
        if (!make) return null;
        Uri made = DocumentsContract.createDocument(resolver, parentDoc, dir ? DocumentsContract.Document.MIME_TYPE_DIR : MIME, name);
        if (made == null) throw new IOException("can't make " + name);
        return made;
    }

    private Uri walk(Uri tree, String dir, boolean make) throws IOException {
        Uri at = treeDocument(tree);
        if (dir.isEmpty()) return at;
        for (String part : dir.split("/")) {
            at = child(tree, at, part, true, make);
            if (at == null) return null;
        }
        return at;
    }

    private Uri findTree(Uri tree, String path) throws IOException {
        Uri dir = walk(tree, parent(path), false);
        return dir == null ? null : child(tree, dir, base(path), false, false);
    }

    private JSArray listTree(Uri tree, String dir) throws IOException {
        JSArray files = new JSArray();
        Uri at = walk(tree, dir, false);
        if (at == null) return files;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(at));
        String[] columns = {DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED, DocumentsContract.Document.COLUMN_MIME_TYPE};
        try (Cursor c = getContext().getContentResolver().query(children, columns, null, null, null)) {
            while (c != null && c.moveToNext()) {
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(3));
                files.put(entry(c.getString(0), c.isNull(1) ? 0 : c.getLong(1), c.isNull(2) ? 0 : c.getLong(2), isDir));
            }
        }
        return files;
    }

    private OutputStream writeTree(Uri tree, String path) throws IOException {
        Uri dir = walk(tree, parent(path), true);
        Uri existing = child(tree, dir, base(path), false, false);
        ContentResolver resolver = getContext().getContentResolver();
        Uri target = existing != null ? existing : DocumentsContract.createDocument(resolver, dir, MIME, base(path));
        if (target == null) throw new IOException("can't make the file");
        OutputStream out = resolver.openOutputStream(target, "wt");
        if (out == null) throw new IOException("can't open the file");
        return out;
    }

    // ------------------------------------------------------------------ helpers

    private static String clean(String path) {
        String out = path == null ? "" : path.replace('\\', '/');
        while (out.startsWith("/")) out = out.substring(1);
        while (out.endsWith("/")) out = out.substring(0, out.length() - 1);
        for (String part : out.split("/")) {
            if (part.equals("..") || part.equals(".")) throw new IllegalArgumentException("unsafe path " + path);
        }
        return out;
    }

    private static JSObject entry(String name, long size, long modified, boolean dir) {
        JSObject out = new JSObject();
        out.put("name", name);
        out.put("bytes", size);
        out.put("modified", modified);
        out.put("dir", dir);
        return out;
    }

    private String displayName(Uri tree) {
        try (Cursor c = getContext().getContentResolver().query(treeDocument(tree),
            new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {
            // the address itself says enough
        }
        return tree.getLastPathSegment();
    }
}
