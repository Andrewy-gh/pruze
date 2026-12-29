package org.example.pruze

import android.app.Application
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

class Feeds : Application() {
    val repository by lazy { Repository(this) }
}

class MainActivity : ComponentActivity() {
    private val repo get() = (application as Feeds).repository

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            val colors = if (darkReader()) {
                darkColorScheme(
                    primary = Color(0xFF86DBAF), onPrimary = Color(0xFF003825),
                    primaryContainer = Color(0xFF134F39), onPrimaryContainer = Color(0xFFAAF4CF),
                    surface = Color(0xFF101512), background = Color(0xFF101512),
                )
            } else {
                lightColorScheme(
                    primary = Color(0xFF116246), onPrimary = Color.White,
                    primaryContainer = Color(0xFFC1F4D9), onPrimaryContainer = Color(0xFF003825),
                    surface = Color(0xFFFAFCF9), background = Color(0xFFFAFCF9),
                )
            }
            MaterialTheme(colorScheme = colors) { Reader(repo) }
        }
    }

    override fun onStart() {
        super.onStart()
        lifecycleScope.launch { repo.sync() }
    }
}
