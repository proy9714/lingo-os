package app.lingoos.phone;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private FullscreenVideo video;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SyncFilePlugin.class); // sync files to the share sheet (docs/SYNC.md, phase 6)
        registerPlugin(FolderPlugin.class); // backups and folder sync in a folder outside the app (phases 6 and 7)
        registerPlugin(SecretPlugin.class); // your own AI keys and voice recordings, on this phone only
        registerPlugin(MediaFilePlugin.class); // podcast episodes downloaded to play with no connection
        registerPlugin(ShareInPlugin.class); // links and texts other apps share with this one
        registerPlugin(PlaybackPlugin.class); // episodes play on with the screen off
        super.onCreate(savedInstanceState);
        video = new FullscreenVideo(getBridge());
        getBridge().getWebView().setWebChromeClient(video);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && video != null) video.focused();
    }
}
