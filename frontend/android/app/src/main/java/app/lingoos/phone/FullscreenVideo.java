package app.lingoos.phone;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.os.Build;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * A video made full screen (YouTube's own button) really fills the screen: the status bar (time, battery) and the
 * navigation bar are hidden until you swipe from an edge or leave full screen. Capacitor leaves them on top.
 */
class FullscreenVideo extends BridgeWebChromeClient {
    private final Activity activity;
    private FrameLayout screen;
    private CustomViewCallback leave;
    private int orientation;
    private int cutout;

    FullscreenVideo(Bridge bridge) {
        super(bridge);
        activity = bridge.getActivity();
    }

    @Override
    public void onShowCustomView(View video, CustomViewCallback callback) {
        if (screen != null) {
            callback.onCustomViewHidden();
            return;
        }
        Window window = activity.getWindow();
        leave = callback;
        orientation = activity.getRequestedOrientation();
        screen = new FrameLayout(activity);
        screen.setBackgroundColor(Color.BLACK);
        screen.setKeepScreenOn(true);
        screen.addView(video, fill());
        ((ViewGroup) window.getDecorView()).addView(screen, fill());
        // turning the phone turns the video, also when rotation is locked: upright videos stay upright
        activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams at = window.getAttributes();
            cutout = at.layoutInDisplayCutoutMode;
            at.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(at);
        }
        hideBars();
    }

    @Override
    public void onHideCustomView() {
        if (screen == null) return;
        Window window = activity.getWindow();
        ((ViewGroup) window.getDecorView()).removeView(screen);
        screen.removeAllViews();
        screen = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams at = window.getAttributes();
            at.layoutInDisplayCutoutMode = cutout;
            window.setAttributes(at);
        }
        activity.setRequestedOrientation(orientation);
        bars().show(WindowInsetsCompat.Type.systemBars());
        CustomViewCallback done = leave;
        leave = null;
        if (done != null) done.onCustomViewHidden();
    }

    /** Coming back to the app (or closing a dialog) brings the bars back: hide them again while a video fills the screen. */
    void focused() {
        if (screen != null) hideBars();
    }

    private void hideBars() {
        WindowInsetsControllerCompat bars = bars();
        bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        bars.hide(WindowInsetsCompat.Type.systemBars());
    }

    private WindowInsetsControllerCompat bars() {
        Window window = activity.getWindow();
        return WindowCompat.getInsetsController(window, window.getDecorView());
    }

    private static FrameLayout.LayoutParams fill() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }
}
