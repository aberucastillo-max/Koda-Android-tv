package com.ivor.ivormusic.ui.components

import androidx.compose.foundation.focusGroup
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalFocusManager

/**
 * Directional focus (a TV remote's D-pad, a keyboard's arrows) for the app's
 * layered screens.
 *
 * Koda keeps a parent composed under an open child (predictive back needs it to
 * reveal) and lays its players over the page they came from. A composed layer
 * is a focusable one, so on a remote the arrows walked into rows hidden under
 * the open page: the highlight vanished, and the buttons that were on screen
 * could not be reached.
 *
 * In touch mode none of this changes anything: clickables are not focusable
 * there, so the request below finds nothing to focus and is a no-op.
 */

/**
 * A layer that may be covered: while [covered], focus can neither enter it nor
 * stay in it, so the arrows only ever move between things that can be seen.
 * Focus already inside when it is covered is let go; the next arrow press
 * then lands on the first thing on screen in that direction.
 */
internal fun Modifier.focusBlockedWhen(covered: Boolean): Modifier = composed {
    val focusManager = LocalFocusManager.current
    var holdsFocus by remember { mutableStateOf(false) }
    LaunchedEffect(covered) {
        if (covered && holdsFocus) focusManager.clearFocus(force = true)
    }
    onFocusChanged { holdsFocus = it.hasFocus }
        .focusProperties {
            if (covered) onEnter = { cancelFocusChange() }
        }
        .focusGroup()
}

/**
 * A layer drawn over others: when [active] turns true, focus moves into it.
 * With [trap], the arrows cannot leave it for the layer beneath while it stays
 * active; without, they can still reach chrome beside it (Home's rail).
 */
internal fun Modifier.focusLayer(active: Boolean, trap: Boolean = false): Modifier = composed {
    val requester = remember { FocusRequester() }
    LaunchedEffect(active) {
        if (active) {
            // A frame for the layer's content to be placed, so there is
            // something to land on.
            withFrameNanos { }
            requester.requestFocusSafely()
        }
    }
    focusRequester(requester)
        .focusProperties {
            if (active && trap) onExit = { cancelFocusChange() }
        }
        .focusGroup()
}

/** [focusLayer] trapping, for callers outside this package. */
fun playerFocusLayer(active: Boolean): Modifier = Modifier.focusLayer(active, trap = true)

private fun FocusRequester.requestFocusSafely() {
    // Throws if the node left the composition between the frame and here.
    try {
        requestFocus()
    } catch (_: IllegalStateException) {
    }
}
