package com.crowdlinker.openrev.connect

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.lifecycle.awaitInstance
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.crowdlinker.openrev.R
import com.crowdlinker.openrev.kit.PairingLink
import com.crowdlinker.openrev.views.AppSheet
import com.crowdlinker.openrev.views.BarButton
import com.crowdlinker.openrev.views.ButtonLook
import com.crowdlinker.openrev.views.CapsuleButton
import com.crowdlinker.openrev.views.SheetBar
import com.crowdlinker.openrev.views.Type
import com.crowdlinker.openrev.views.Unavailable
import com.crowdlinker.openrev.views.medium
import com.crowdlinker.openrev.views.palette
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors
import kotlinx.coroutines.awaitCancellation

private enum class CameraAccess { MISSING, ASKING, REFUSED, READY }

/** Reads the dashboard's QR code with the camera. */
@Composable
fun ScannerSheet(onClose: () -> Unit, found: (PairingLink) -> Unit) {
    val context = LocalContext.current
    fun isAllowed() = context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    var access by remember {
        mutableStateOf(if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) CameraAccess.MISSING else if (isAllowed()) CameraAccess.READY else CameraAccess.ASKING)
    }
    val asking = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { access = if (it) CameraAccess.READY else CameraAccess.REFUSED }
    LaunchedEffect(Unit) { if (access == CameraAccess.ASKING) asking.launch(Manifest.permission.CAMERA) }
    // Someone comes back from Android's settings, where they allowed it.
    LifecycleResumeEffect(Unit) {
        if (access == CameraAccess.REFUSED && isAllowed()) access = CameraAccess.READY
        onPauseOrDispose {}
    }

    AppSheet(onClose) { close ->
        SheetBar("Scan the code", { BarButton("Cancel", close) })
        Box(Modifier.fillMaxSize(), Alignment.Center) {
            when (access) {
                CameraAccess.MISSING -> Unavailable(R.drawable.ic_camera, "No camera", text = "Type the address of your OpenRev instead.")
                CameraAccess.ASKING -> {}
                CameraAccess.REFUSED -> Unavailable(R.drawable.ic_camera, "No access to the camera", text = "Allow it in Settings, or type the address of your OpenRev instead.") {
                    CapsuleButton("Open Settings", {
                        context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
                    }, look = ButtonLook.TINTED)
                }
                CameraAccess.READY -> Viewfinder(found) { access = CameraAccess.MISSING }
            }
        }
    }
}

@Composable
private fun Viewfinder(found: (PairingLink) -> Unit, noCamera: () -> Unit) {
    var sawSomethingElse by remember { mutableStateOf(false) }
    var isDone by remember { mutableStateOf(false) }
    CameraPicture(noCamera) { text ->
        val link = PairingLink.of(text)
        if (link == null) {
            sawSomethingElse = true
        } else if (!isDone) {
            isDone = true
            found(link)
        }
    }
    Box(Modifier.size(240.dp).border(3.dp, Color.White.copy(alpha = 0.9f), RoundedCornerShape(28.dp)))
    Box(Modifier.fillMaxSize().navigationBarsPadding().padding(28.dp), Alignment.BottomCenter) {
        Text(
            if (sawSomethingElse) "That's another code. Scan the one from your OpenRev." else "Point the camera at the code in your dashboard.",
            Modifier.clip(RoundedCornerShape(14.dp)).background(palette.floating).padding(14.dp).semantics { liveRegion = LiveRegionMode.Polite }, palette.primary, style = Type.subheadline.medium,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun CameraPicture(noCamera: () -> Unit, read: (String) -> Unit) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val current by rememberUpdatedState(read)
    val view = remember { PreviewView(context).apply { scaleType = PreviewView.ScaleType.FILL_CENTER } }
    AndroidView({ view }, Modifier.fillMaxSize())
    LaunchedEffect(owner) {
        val provider = ProcessCameraProvider.awaitInstance(context)
        val camera = listOf(CameraSelector.DEFAULT_BACK_CAMERA, CameraSelector.DEFAULT_FRONT_CAMERA).firstOrNull(provider::hasCamera) ?: return@LaunchedEffect noCamera()
        val worker = Executors.newSingleThreadExecutor()
        val preview = Preview.Builder().build().apply { surfaceProvider = view.surfaceProvider }
        // The newest picture only: old ones show what's no longer in front of the camera.
        val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
        val codes = CodeReader()
        analysis.setAnalyzer(worker) { image -> image.use(codes::read)?.let { text -> view.post { current(text) } } }
        try {
            provider.bindToLifecycle(owner, camera, preview, analysis)
            awaitCancellation()
        } finally {
            analysis.clearAnalyzer()
            provider.unbind(preview, analysis)
            worker.shutdown()
        }
    }
}

/** Finds a QR code in a picture, dark on light or light on dark. */
internal class CodeReader {
    private val reader = MultiFormatReader().apply { setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true)) }

    /** Only how bright each point is matters, which is the picture's first plane. */
    fun read(image: ImageProxy): String? {
        val plane = image.planes[0]
        val data = ByteArray(plane.buffer.remaining()).also(plane.buffer::get)
        // The last row can be shorter than the others.
        val rows = minOf(image.height, (data.size + plane.rowStride - image.width) / plane.rowStride)
        return read(PlanarYUVLuminanceSource(data, plane.rowStride, rows, 0, 0, image.width, rows, false))
    }

    fun read(source: LuminanceSource): String? = attempt(source) ?: attempt(source.invert())

    private fun attempt(source: LuminanceSource): String? = try {
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    } catch (_: ReaderException) {
        null
    } finally {
        reader.reset()
    }
}
