package com.crowdlinker.openrev.kit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorldMapTests {
    @Test fun placesPeople() {
        val origin = WorldMap.point(0.0, 0.0)!!
        assertEquals(0.5, origin.x, 1e-9)
        val newYork = WorldMap.point(40.7, -74.0)!!
        val tokyo = WorldMap.point(35.7, 139.7)!!
        val sydney = WorldMap.point(-33.9, 151.2)!!
        assertTrue(newYork.x < origin.x && origin.x < tokyo.x && newYork.y < origin.y && sydney.y > origin.y)
        for ((latitude, longitude) in listOf(83.0 to -30.0, -55.9 to -67.3, 0.0 to 180.0, 0.0 to -180.0)) {
            val point = WorldMap.point(latitude, longitude)
            assertNotNull(point)
            assertTrue(point!!.x in 0.0..1.0 && point.y in 0.0..1.0)
        }
        assertNull(WorldMap.point(-80.0, 0.0))
        assertNull(WorldMap.point(200.0, 0.0))
        assertNull(WorldMap.point(Double.NaN, 0.0))
        assertNull(WorldMap.point(0.0, Double.NaN))
    }
}
