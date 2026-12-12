package co.justq.familyboard;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Opens the board after a reboot, in case it isn't set as the HOME app. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            try { MainActivity.launch(context); } catch (Exception ignored) { }
        }
    }
}
