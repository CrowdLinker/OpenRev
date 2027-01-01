package com.crowdlinker.openrev.views

import android.content.Context
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.unit.dp
import com.crowdlinker.openrev.kit.BreakdownRow
import com.crowdlinker.openrev.kit.LiveSession
import com.crowdlinker.openrev.kit.WorldMap
import kotlin.math.roundToInt
import kotlin.math.sqrt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** The dashboard's map, drawn here: nobody else gets to know that it's looked at. */
class World private constructor(
    /** Each country's shape by its code, in a square of one by one. */
    val countries: Map<String, Path>,
) {
    val land: Path = Path().apply {
        fillType = PathFillType.EvenOdd
        countries.values.forEach { addPath(it) }
    }

    companion object {
        @Volatile
        private var loaded: World? = null

        fun load(context: Context): World = loaded ?: synchronized(this) {
            loaded ?: World(read(context.assets.open("world.json").use { it.readBytes().decodeToString() })).also { loaded = it }
        }

        /** For each country's code, rings of x, y, x, y… in thousandths of the projection's units. */
        private fun read(text: String): Map<String, Path> = Json.parseToJsonElement(text).jsonObject.mapValues { (_, rings) ->
            Path().apply {
                fillType = PathFillType.EvenOdd
                for (ring in rings.jsonArray) {
                    val numbers = ring.jsonArray.map { it.jsonPrimitive.double / 1000 }
                    if (numbers.size < 6) continue
                    for (index in 0 until numbers.size - 1 step 2) {
                        val spot = WorldMap.unit(numbers[index], numbers[index + 1])
                        if (index == 0) moveTo(spot.x.toFloat(), spot.y.toFloat()) else lineTo(spot.x.toFloat(), spot.y.toFloat())
                    }
                    close()
                }
            }
        }

        @Composable
        fun remember(): World? {
            val context = LocalContext.current.applicationContext
            val world by produceState(loaded) { if (value == null) value = withContext(Dispatchers.Default) { load(context) } }
            return world
        }
    }
}

private fun DrawScope.inWorld(draw: DrawScope.() -> Unit) = scale(size.width, size.height, Offset.Zero, draw)

/** Where people are right now: one dot per place, larger where more people are. */
@Composable
fun LiveMap(sessions: List<LiveSession>, modifier: Modifier = Modifier) {
    val world = World.remember()
    val spots = sessions.mapNotNull { session ->
        val latitude = session.latitude ?: return@mapNotNull null
        WorldMap.point(latitude, session.longitude ?: return@mapNotNull null)
    }.groupBy { (it.x * 200).roundToInt() to (it.y * 100).roundToInt() }.values.sortedByDescending { it.size }
    val colors = palette
    Canvas(
        modifier.aspectRatio(WorldMap.ASPECT_RATIO.toFloat()).clearAndSetSemantics {
            contentDescription = "Map of where people are"
            testTag = "map"
        },
    ) {
        world?.let { inWorld { drawPath(it.land, colors.gray.copy(alpha = 0.22f)) } }
        for (spot in spots) {
            val radius = (10 + minOf(14, spot.size * 2)).dp.toPx() / 2
            val center = Offset((spot[0].x * size.width).toFloat(), (spot[0].y * size.height).toFloat())
            drawCircle(colors.brand.copy(alpha = 0.85f), radius, center)
            drawCircle(colors.card, radius - 0.75.dp.toPx(), center, style = Stroke(1.5.dp.toPx()))
        }
    }
}

/** Countries, darker the more visitors came from them. The list below says the same in words. */
@Composable
fun CountryMap(rows: List<BreakdownRow>, modifier: Modifier = Modifier) {
    val world = World.remember()
    val colors = palette
    val most = maxOf(1L, rows.maxOfOrNull { it.visitors } ?: 1L).toDouble()
    Box(modifier.fillMaxWidth().clearAndSetSemantics {}, Alignment.Center) {
        Canvas(Modifier.widthIn(max = 760.dp).fillMaxWidth().aspectRatio(WorldMap.ASPECT_RATIO.toFloat())) {
            if (world == null) return@Canvas
            inWorld {
                drawPath(world.land, colors.gray.copy(alpha = 0.18f))
                for (row in rows) {
                    val path = world.countries[row.value]?.takeIf { row.visitors > 0 && row.value.isNotEmpty() } ?: continue
                    drawPath(path, colors.card)
                    drawPath(path, colors.brand.copy(alpha = (0.18 + 0.82 * sqrt(row.visitors / most)).toFloat()))
                    drawPath(path, colors.card, style = Stroke(0.5.dp.toPx() / size.width))
                }
            }
        }
    }
}
