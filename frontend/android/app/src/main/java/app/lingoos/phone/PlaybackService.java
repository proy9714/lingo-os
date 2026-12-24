package app.lingoos.phone;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * While an episode plays, Android sees an app that's playing something: it isn't put to sleep with the screen off, and
 * the lock screen and notification show what plays, with play/pause and 15 seconds back or ahead. Paused for ten
 * minutes, it ends by itself. All calls come on the main thread.
 */
public class PlaybackService extends Service {
    private static final String CHANNEL = "playback";
    private static final int ID = 1;
    private static final long REST = 10 * 60_000L;
    private static final long AWAKE = 4 * 60 * 60_000L; // the longest it keeps the processor awake without news

    private static PlaybackService current;
    private static Intent latest; // what plays now; null when the player is put away
    private static boolean starting; // asked for, not there yet

    private final Handler later = new Handler(Looper.getMainLooper());
    private final Runnable rest = this::finish;
    private MediaSession session;
    private PowerManager.WakeLock awake;

    /** What plays now. True when the service has to be started for it. */
    static synchronized boolean show(Intent intent) {
        PlaybackService service = current;
        if (service == null && !starting && !intent.getBooleanExtra("playing", false)) return false;
        latest = intent;
        if (service != null) {
            service.later.post(service::refresh);
            return false;
        }
        boolean start = !starting;
        starting = true;
        return start;
    }

    static synchronized void end() {
        latest = null;
        PlaybackService service = current;
        if (service != null) service.later.post(service::refresh);
        else starting = false;
    }

    private void refresh() {
        Intent now = latest;
        if (current != this) return;
        if (now == null) finish();
        else apply(now);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        current = this;
        starting = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Now playing", NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false);
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
        awake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lingo:episode");
        awake.setReferenceCounted(false);
        session = new MediaSession(this, "lingo");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                PlaybackPlugin.pressed("play", 0);
            }

            @Override
            public void onPause() {
                PlaybackPlugin.pressed("pause", 0);
            }

            @Override
            public void onStop() {
                PlaybackPlugin.pressed("pause", 0);
            }

            @Override
            public void onRewind() {
                PlaybackPlugin.pressed("back", 0);
            }

            @Override
            public void onFastForward() {
                PlaybackPlugin.pressed("ahead", 0);
            }

            // a headset's previous and next: there's no list here, so they move within the episode
            @Override
            public void onSkipToPrevious() {
                PlaybackPlugin.pressed("back", 0);
            }

            @Override
            public void onSkipToNext() {
                PlaybackPlugin.pressed("ahead", 0);
            }

            @Override
            public void onSeekTo(long position) {
                PlaybackPlugin.pressed("seek", position);
            }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) PlaybackPlugin.pressed(intent.getAction(), 0); // a button of the notification
        else if (latest != null) apply(latest);
        else { // put away before it was there: Android still wants its notification first
            apply(new Intent().putExtra("title", "").putExtra("show", ""));
            finish();
        }
        return START_NOT_STICKY;
    }

    private void apply(Intent now) {
        boolean playing = now.getBooleanExtra("playing", false);
        String title = now.getStringExtra("title");
        String show = now.getStringExtra("show");
        session.setMetadata(new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, show)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, now.getLongExtra("duration", 0))
            .build());
        session.setPlaybackState(new PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SEEK_TO
                | PlaybackState.ACTION_REWIND | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SKIP_TO_NEXT)
            .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, now.getLongExtra("position", 0), now.getFloatExtra("rate", 1))
            .build());
        Notification notification = notification(title, show, playing);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(ID, notification);
            }
        } catch (RuntimeException e) { // refused in the background: the episode plays on as long as Android lets it
            finish();
            return;
        }
        later.removeCallbacks(rest);
        if (playing) {
            awake.acquire(AWAKE);
        } else {
            if (awake.isHeld()) awake.release();
            later.postDelayed(rest, REST);
        }
    }

    private Notification notification(String title, String show, boolean playing) {
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL)
            : new Notification.Builder(this);
        return builder
            .setSmallIcon(R.drawable.ic_playing)
            .setContentTitle(title)
            .setContentText(show)
            .setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(playing)
            .setShowWhen(false)
            .addAction(button(android.R.drawable.ic_media_rew, "Back 15 seconds", "back", 1))
            .addAction(playing
                ? button(android.R.drawable.ic_media_pause, "Pause", "pause", 2)
                : button(android.R.drawable.ic_media_play, "Play", "play", 3))
            .addAction(button(android.R.drawable.ic_media_ff, "Forward 15 seconds", "ahead", 4))
            .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2))
            .build();
    }

    private Notification.Action button(int icon, String label, String action, int code) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        PendingIntent press = PendingIntent.getService(this, code, intent, PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(Icon.createWithResource(this, icon), label, press).build();
    }

    private void finish() {
        if (current == this) current = null;
        latest = null;
        later.removeCallbacks(rest);
        stopForeground(true);
        stopSelf();
    }

    /** The app was swiped away: its player goes with it. */
    @Override
    public void onTaskRemoved(Intent root) {
        finish();
    }

    @Override
    public void onDestroy() {
        if (current == this) current = null;
        later.removeCallbacks(rest);
        if (awake.isHeld()) awake.release();
        session.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
