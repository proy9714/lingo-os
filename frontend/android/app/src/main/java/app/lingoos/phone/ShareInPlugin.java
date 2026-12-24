package app.lingoos.phone;

import android.content.Intent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * What another app shares with Lingo OS (a video or article link, or a text): kept until the web side takes it
 * (frontend/src/sync/share-in.ts), which asks before adding anything.
 */
@CapacitorPlugin(name = "ShareIn")
public class ShareInPlugin extends Plugin {
    private static final int MOST = 200_000; // characters

    private JSObject waiting;

    @Override
    public void load() {
        receive(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        receive(intent);
    }

    private void receive(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        // opened again from the recent apps: Android hands over the same share once more
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (text == null || text.toString().trim().isEmpty()) return;
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        JSObject shared = new JSObject();
        shared.put("text", text.length() > MOST ? text.subSequence(0, MOST).toString() : text.toString());
        shared.put("subject", subject == null ? "" : subject);
        waiting = shared;
        // taken: a screen Android makes anew doesn't get it a second time
        getActivity().setIntent(new Intent(Intent.ACTION_MAIN));
        notifyListeners("shared", new JSObject());
    }

    /** What was shared last, once. */
    @PluginMethod
    public void take(PluginCall call) {
        JSObject out = waiting == null ? new JSObject() : waiting;
        waiting = null;
        call.resolve(out);
    }
}
