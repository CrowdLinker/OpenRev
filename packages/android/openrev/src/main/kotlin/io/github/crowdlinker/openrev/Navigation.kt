package io.github.crowdlinker.openrev

import androidx.navigation.NavController
import androidx.navigation.NavDestination

/**
 * Records every screen of a Jetpack Navigation graph, in Compose or with fragments. Call it once per [NavController]:
 *
 * ```
 * val navController = rememberNavController()
 * LaunchedEffect(navController) { navController.trackScreens() }
 * ```
 *
 * A screen's name is its route without arguments (`book/{id}` is recorded as `/book`), or its label with fragments.
 * Needs `androidx.navigation` 2.4 or later, which the SDK doesn't bring.
 *
 * @param name names the screens yourself; null skips one
 */
@JvmOverloads
public fun NavController.trackScreens(name: (NavDestination) -> String? = ::screenName) {
    addOnDestinationChangedListener { _, destination, _ -> name(destination)?.let(OpenRev::screen) }
}

private fun screenName(destination: NavDestination): String? =
    destination.route?.let(::screenNameOfRoute) ?: destination.label?.toString()
