package co.justq.familyboard;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.List;

/**
 * Family Board: a full-screen, always-on WebView that shows the family wall
 * board page. It can be set as the device's HOME app so the screen boots
 * straight into the board.
 *
 * - The URL comes from the launching intent's data (adb am start -d ...) and is
 *   remembered; otherwise the default board URL is used.
 * - The page can call window.BoardApp.openSettings() / exitToLauncher() from
 *   its hidden admin corner (hold the top-left corner for 3 seconds), so the
 *   screen is never a dead end.
 * - If the page fails to load (Wi-Fi down at boot), it retries every 20 seconds.
 */
public class MainActivity extends Activity {
    static final String DEFAULT_URL = "https://ashleyjustq.github.io/MyPlanner/family-board.html";
    static final String ALLOWED_HOST = "ashleyjustq.github.io";
    static final String PREFS = "board";
    static final long RETRY_MS = 20000;

    private WebView web;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean loadFailed = false;
    private final Runnable retry = new Runnable() {
        // Load the real page again (reload() would only reload the offline notice).
        @Override public void run() { if (web != null) { loadFailed = false; web.loadUrl(freshUrl(savedUrl())); } }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#F3F7FC"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setAllowFileAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        web.addJavascriptInterface(new Bridge(), "BoardApp");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Stay on the board's own site; never wander off to other pages.
                Uri u = request.getUrl();
                return u == null || !ALLOWED_HOST.equalsIgnoreCase(u.getHost());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    loadFailed = true;
                    view.loadData(offlineHtml(), "text/html", "UTF-8");
                    handler.removeCallbacks(retry);
                    handler.postDelayed(retry, RETRY_MS);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!loadFailed) handler.removeCallbacks(retry);
            }
        });

        setContentView(web);
        hideSystemBars();
        // Cold boot: never trust whatever copy of the page is sitting on the device.
        // Drop the WebView's disk cache and load the page with a one-time query so
        // the newest version always comes from the site.
        web.clearCache(true);
        web.loadUrl(freshUrl(resolveUrl(getIntent())));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        Uri data = intent.getData();
        if (data != null && web != null) web.loadUrl(freshUrl(resolveUrl(intent)));
    }

    /** Uses the intent's URL if it's on the board's site, remembers it, else the saved/default URL. */
    private String resolveUrl(Intent intent) {
        SharedPreferences p = getSharedPreferences(PREFS, MODE_PRIVATE);
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && "https".equals(data.getScheme()) && ALLOWED_HOST.equalsIgnoreCase(data.getHost())) {
            String full = data.toString();
            // Remember the URL without the one-time #k= key; the page keeps the key itself.
            String clean = full.contains("#") ? full.substring(0, full.indexOf('#')) : full;
            // Drop any ?v= / ?boot= the URL was pushed with: the saved address is always the bare page.
            if (clean.contains("?")) clean = clean.substring(0, clean.indexOf('?'));
            p.edit().putString("url", clean).apply();
            return full;
        }
        return savedUrl();
    }

    private String savedUrl() {
        String u = getSharedPreferences(PREFS, MODE_PRIVATE).getString("url", DEFAULT_URL);
        return u.contains("?") ? u.substring(0, u.indexOf('?')) : u;
    }

    /** Adds ?boot=<time> (before any #fragment) so the WebView can't serve an old copy. */
    static String freshUrl(String url) {
        String frag = "";
        int h = url.indexOf('#');
        if (h >= 0) { frag = url.substring(h); url = url.substring(0, h); }
        int q = url.indexOf('?');
        if (q >= 0) url = url.substring(0, q);
        return url + "?boot=" + System.currentTimeMillis() + frag;
    }

    private String offlineHtml() {
        return "<html><body style=\"margin:0;height:100vh;display:flex;align-items:center;justify-content:center;"
                + "font-family:sans-serif;background:#F3F7FC;color:#1E1830;text-align:center\">"
                + "<div><div style=\"font-size:64px\">📡</div><h1 style=\"font-size:40px;margin:16px 0 8px\">Waiting for Wi-Fi</h1>"
                + "<p style=\"font-size:24px;color:#7D7893\">The family board will reconnect by itself.</p></div></body></html>";
    }

    private void hideSystemBars() {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        hideSystemBars();
    }

    @Override
    protected void onPause() {
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        // As the home screen there's nowhere to go "back" to; step back inside the page only.
        if (web != null && web.canGoBack()) web.goBack();
    }

    /** Opens the device's stock launcher (if still enabled), otherwise Android Settings. */
    void exitToOtherLauncher() {
        PackageManager pm = getPackageManager();
        Intent home = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME);
        List<ResolveInfo> homes = pm.queryIntentActivities(home, 0);
        for (ResolveInfo ri : homes) {
            if (ri.activityInfo == null) continue;
            String pkg = ri.activityInfo.packageName;
            if (getPackageName().equals(pkg) || "com.android.settings".equals(pkg)) continue;
            Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
                    .setComponent(new ComponentName(pkg, ri.activityInfo.name))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { startActivity(i); return; } catch (Exception ignored) { }
        }
        openSettingsScreen();
    }

    void openSettingsScreen() {
        try {
            startActivity(new Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (Exception ignored) { }
    }

    /** Methods the page can call as window.BoardApp.*(). */
    class Bridge {
        @JavascriptInterface public void openSettings() { handler.post(new Runnable() { public void run() { openSettingsScreen(); } }); }
        @JavascriptInterface public void exitToLauncher() { handler.post(new Runnable() { public void run() { exitToOtherLauncher(); } }); }
        // Sleep mode: 0 = backlight as low as the panel goes, -1 = back to the system setting.
        @JavascriptInterface public void setBrightness(final float level) {
            handler.post(new Runnable() { public void run() {
                android.view.WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.screenBrightness = level < 0 ? android.view.WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE : Math.max(0f, Math.min(1f, level));
                getWindow().setAttributes(lp);
            } });
        }
        @JavascriptInterface public String version() { return "1.2"; }
    }

    static void launch(Context c) {
        c.startActivity(new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }
}
