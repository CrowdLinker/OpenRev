import AVFoundation
import OpenRevKit
import SwiftUI

/// Reads the dashboard's QR code with the camera.
struct ScannerScreen: View {
    let found: (PairingLink) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var camera = Self.camera()
    @State private var sawSomethingElse = false

    enum Camera { case missing, notAsked, refused, ready }

    private static func camera() -> Camera {
        #if DEBUG
        if let camera = UITesting.camera { return camera }
        #endif
        guard AVCaptureDevice.default(for: .video) != nil else { return .missing }
        return switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: .ready
        case .notDetermined: .notAsked
        default: .refused
        }
    }

    private func read(_ text: String) {
        if let link = PairingLink(text: text) { found(link) } else { sawSomethingElse = true }
    }

    @ViewBuilder private var picture: some View {
        #if DEBUG
        if UITesting.camera != nil { TestCamera(read: read) } else { CameraView(read: read) }
        #else
        CameraView(read: read)
        #endif
    }

    var body: some View {
        NavigationStack {
            Group {
                switch camera {
                case .missing:
                    ContentUnavailableView("No camera", systemImage: "camera", description: Text("Type the address of your OpenRev instead."))
                case .ready:
                    picture
                        .ignoresSafeArea()
                        .overlay {
                            RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(.white.opacity(0.9), lineWidth: 3).frame(width: 240, height: 240)
                                .accessibilityHidden(true).allowsHitTesting(false)
                        }
                        .overlay(alignment: .bottom) {
                            Text(sawSomethingElse ? "That's another code. Scan the one from your OpenRev." : "Point the camera at the code in your dashboard.")
                                .font(.subheadline.weight(.medium)).multilineTextAlignment(.center)
                                .padding(14).background(.thickMaterial, in: .rect(cornerRadius: 14, style: .continuous)).padding(28)
                        }
                case .notAsked:
                    ProgressView().task { camera = await AVCaptureDevice.requestAccess(for: .video) ? .ready : .refused }
                case .refused:
                    ContentUnavailableView {
                        Label("No access to the camera", systemImage: "camera")
                    } description: {
                        Text("Allow it in Settings, or type the address of your OpenRev instead.")
                    } actions: {
                        if let settings = URL(string: UIApplication.openSettingsURLString) { Link("Open Settings", destination: settings) }
                    }
                }
            }
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

private struct CameraView: UIViewRepresentable {
    let read: (String) -> Void

    func makeUIView(context: Context) -> Preview {
        let view = Preview()
        view.read = read
        view.start()
        return view
    }

    func updateUIView(_ view: Preview, context: Context) { view.read = read }
    static func dismantleUIView(_ view: Preview, coordinator: ()) { view.stop() }

    /// The session starts and stops on its own queue, because both block.
    final class Preview: UIView, AVCaptureMetadataOutputObjectsDelegate {
        var read: (String) -> Void = { _ in }
        private let camera = Camera()

        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

        func start() {
            guard let layer = layer as? AVCaptureVideoPreviewLayer else { return }
            layer.session = camera.session
            layer.videoGravity = .resizeAspectFill
            camera.start(self)
        }

        func stop() { camera.stop() }

        nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
            guard let text = objects.lazy.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
            // The delegate is called on the main queue.
            MainActor.assumeIsolated { read(text) }
        }
    }

    private nonisolated final class Camera: @unchecked Sendable {
        let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "camera")

        func start(_ delegate: any AVCaptureMetadataOutputObjectsDelegate & Sendable) {
            queue.async { [session] in
                guard let device = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else { return }
                session.addInput(input)
                let output = AVCaptureMetadataOutput()
                guard session.canAddOutput(output) else { return }
                session.addOutput(output)
                output.setMetadataObjectsDelegate(delegate, queue: .main)
                if output.availableMetadataObjectTypes.contains(.qr) { output.metadataObjectTypes = [.qr] }
                session.startRunning()
            }
        }

        func stop() { queue.async { [session] in session.stopRunning() } }
    }
}
