package com.routecast.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Opens the player when the TV finishes starting up (needs "Display over other apps" allowed on Android 10+). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            // The system refused a background start; the app still opens as the home app or from the apps row.
        }
    }
}
