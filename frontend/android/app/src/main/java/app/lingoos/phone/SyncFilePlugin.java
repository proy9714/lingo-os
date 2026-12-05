package app.lingoos.phone;

import android.content.Intent;
import android.net.Uri;
import android.util.Base64;

import androidx.core.content.FileProvider;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;

/**
 * Hands a sync file (docs/SYNC.md, phase 6) to Android's share sheet: Quick Share, email, a chat app, Drive...
 * The file is written to the app's cache folder, which the FileProvider in AndroidManifest.xml shares.
 */
@CapacitorPlugin(name = "SyncFile")
public class SyncFilePlugin extends Plugin {
    @PluginMethod
    public void share(PluginCall call) {
        String data = call.getString("data");
        String name = call.getString("name", "lingo.lingosync").replaceAll("[^A-Za-z0-9._-]", "_");
        if (data == null) {
            call.reject("no file to share");
            return;
        }
        try {
            File folder = new File(getContext().getCacheDir(), "sync-files");
            if (!folder.isDirectory() && !folder.mkdirs()) throw new java.io.IOException("can't make " + folder);
            File file = new File(folder, name);
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(Base64.decode(data, Base64.DEFAULT));
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/octet-stream");
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "Send the sync file");
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            call.reject("couldn't share the file: " + e.getMessage());
        }
    }
}
