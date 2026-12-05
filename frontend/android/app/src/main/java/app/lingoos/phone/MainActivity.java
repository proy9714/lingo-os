package app.lingoos.phone;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SyncFilePlugin.class); // sync files to the share sheet (docs/SYNC.md, phase 6)
        registerPlugin(FolderPlugin.class); // backups and folder sync in a folder outside the app (phases 6 and 7)
        super.onCreate(savedInstanceState);
    }
}
