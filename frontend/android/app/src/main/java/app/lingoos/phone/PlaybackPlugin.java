package app.lingoos.phone;

import android.content.Intent;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Keeps an episode playing with the screen off (PlaybackService) and gives the lock screen its buttons. The sound
 * itself is the web side's (frontend/src/state/audio.ts); it says here what plays, and is told which button was pressed.
 */
@CapacitorPlugin(name = "Playback")
public class PlaybackPlugin extends Plugin {
    private static PlaybackPlugin current;

    @Override
    public void load() {
        current = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (current == this) current = null;
        stopService();
    }

    @PluginMethod
    public void update(PluginCall call) {
        Intent intent = new Intent(getContext(), PlaybackService.class)
            .putExtra("title", call.getString("title", ""))
            .putExtra("show", call.getString("show", ""))
            .putExtra("playing", Boolean.TRUE.equals(call.getBoolean("playing", false)))
            .putExtra("position", call.getData().optLong("position", 0))
            .putExtra("duration", call.getData().optLong("duration", 0))
            .putExtra("rate", (float) call.getData().optDouble("rate", 1));
        try {
            if (PlaybackService.show(intent)) ContextCompat.startForegroundService(getContext(), new Intent(getContext(), PlaybackService.class));
            call.resolve();
        } catch (RuntimeException e) { // Android doesn't let an app in the background start one
            PlaybackService.end();
            call.reject("couldn't show the player", "refused");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopService();
        call.resolve();
    }

    private void stopService() {
        PlaybackService.end();
    }

    /** A button on the lock screen, the notification or a headset. */
    static void pressed(String action, long position) {
        PlaybackPlugin plugin = current;
        if (plugin == null) return;
        JSObject event = new JSObject();
        event.put("action", action);
        event.put("position", position);
        plugin.notifyListeners("action", event);
    }
}
