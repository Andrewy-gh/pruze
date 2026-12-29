package org.example.pruze

import android.content.SharedPreferences
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext

@Composable
fun darkReader(): Boolean {
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("reader", 0) }
    var theme by remember { mutableStateOf(prefs.getString("theme", "system")) }
    DisposableEffect(prefs) {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { shared, key ->
            if (key == "theme") theme = shared.getString(key, "system")
        }
        prefs.registerOnSharedPreferenceChangeListener(listener)
        onDispose { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
    }
    return when (theme) {
        "dark" -> true
        "light" -> false
        else -> isSystemInDarkTheme()
    }
}
