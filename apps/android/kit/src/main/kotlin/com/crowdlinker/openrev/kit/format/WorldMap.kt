package com.crowdlinker.openrev.kit

import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/** The dashboard's map projection (Equal Earth), and the part of it that has people. */
object WorldMap {
    // The map's edges, in the projection's units: all longitudes, without Antarctica.
    private const val LEFT = -2.707
    private const val RIGHT = 2.707
    private const val TOP = 1.32
    private const val BOTTOM = -1.13

    const val ASPECT_RATIO = (RIGHT - LEFT) / (TOP - BOTTOM)

    data class Spot(val x: Double, val y: Double)

    /** Where a place is, from 0, 0 at the top left to 1, 1 at the bottom right. Null for what isn't a place on the map. */
    fun point(latitude: Double, longitude: Double): Spot? {
        // Written so that it's also true for what isn't a number.
        if (!(abs(latitude) <= 90 && abs(longitude) <= 180)) return null
        val m = sqrt(3.0) / 2
        val t = asin(m * sin(Math.toRadians(latitude)))
        val t2 = t * t
        val t6 = t2 * t2 * t2
        val x = Math.toRadians(longitude) * cos(t) / (m * (1.340264 - 3 * 0.081106 * t2 + t6 * (7 * 0.000893 + 9 * 0.003796 * t2)))
        val y = t * (1.340264 - 0.081106 * t2 + t6 * (0.000893 + 0.003796 * t2))
        return if (y < BOTTOM || y > TOP) null else unit(x, y)
    }

    /** From the projection's units. */
    fun unit(x: Double, y: Double) = Spot((x - LEFT) / (RIGHT - LEFT), (TOP - y) / (TOP - BOTTOM))
}
