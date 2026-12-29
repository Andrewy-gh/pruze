package org.example.pruze

import android.content.SharedPreferences
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

internal enum class LayoutMode { Magazine, Titles, Cards }
internal enum class Gesture { Save, Read, Annotate, Website, Disabled }
internal enum class Face(val css: String) {
    System("sans-serif"), Serif("serif"), Rounded("sans-serif-rounded, sans-serif"), Mono("monospace")
}

internal class ReaderSettings(private val prefs: SharedPreferences) {
    var theme by mutableStateOf(prefs.getString("theme", "system") ?: "system")
    var face by mutableStateOf(Face.valueOf(prefs.getString("font", null) ?: "System"))
    var size by mutableIntStateOf(prefs.getInt("size", 18))
    var compact by mutableStateOf(prefs.getBoolean("compact", false))
    var mark by mutableStateOf(prefs.getBoolean("mark", false))
    var left by mutableStateOf(Gesture.valueOf(prefs.getString("left", null) ?: "Read"))
    var right by mutableStateOf(Gesture.valueOf(prefs.getString("right", null) ?: "Save"))
    var start by mutableStateOf(prefs.getString("start", null) ?: "Today")

    fun save() {
        prefs.edit().putString("theme", theme).putString("font", face.name).putInt("size", size)
            .putBoolean("compact", compact).putBoolean("mark", mark).putString("left", left.name)
            .putString("right", right.name).putString("start", start).apply()
    }
}

@Composable
internal fun <T> Choice(label: String, value: T, choices: List<T>, change: (T) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    fun display(item: T) = item.toString().replaceFirstChar { it.uppercase() }
    Box {
        TextButton({ expanded = true }) { Text("$label · ${display(value)}") }
        DropdownMenu(expanded, { expanded = false }) {
            choices.forEach { option ->
                DropdownMenuItem(text = { Text(display(option)) }, onClick = {
                    expanded = false
                    change(option)
                })
            }
        }
    }
}

@Composable
internal fun Appearance(current: ReaderSettings, dismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        title = { Text("Reading preferences") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                with(current) {
                    Choice("Theme", theme, listOf("system", "light", "dark")) { theme = it; save() }
                    Choice("Start page", start, listOf("Today", "Feeds", "Read Later")) { start = it; save() }
                    Choice("Typeface", face, Face.entries) { face = it; save() }
                    Choice("Text size", size, (14..30 step 2).toList()) { size = it; save() }
                    HorizontalDivider()
                    Choice("Swipe left", left, Gesture.entries) { left = it; save() }
                    Choice("Swipe right", right, Gesture.entries) { right = it; save() }
                    Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                        Checkbox(compact, { compact = it; save() })
                        Text("Compact rows")
                    }
                    Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                        Checkbox(mark, { mark = it; save() })
                        Text("Mark read on scroll")
                    }
                    Text("Applies when you scroll past articles in Today and All Articles.",
                        Modifier.padding(horizontal = 12.dp), style = MaterialTheme.typography.bodySmall)
                }
            }
        },
        confirmButton = { TextButton(dismiss) { Text("Done") } },
    )
}
