package app.lingoos.phone;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SyncFilePlugin.class); // sync files to the share sheet (docs/SYNC.md, phase 6)
        super.onCreate(savedInstanceState);
    }
}
