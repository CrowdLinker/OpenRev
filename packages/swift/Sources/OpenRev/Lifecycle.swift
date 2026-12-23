import Foundation
#if canImport(AppKit) && !targetEnvironment(macCatalyst)
import AppKit
#elseif canImport(UIKit) && !os(watchOS)
import UIKit
#endif

/// Tells the client when the app is in front, for engaged time and for sending what's left.
enum Lifecycle {
    static func observe(_ client: Client) {
        #if canImport(AppKit) && !targetEnvironment(macCatalyst)
        on(NSApplication.didBecomeActiveNotification) { client.foreground() }
        on(NSApplication.didResignActiveNotification) { client.background() }
        on(NSApplication.willTerminateNotification) {
            client.background()
            client.finishWriting()
        }
        #elseif canImport(UIKit) && !os(watchOS)
        // Not willEnterForeground: it isn't sent when the app launches.
        on(UIApplication.didBecomeActiveNotification) { client.foreground() }
        on(UIApplication.didEnterBackgroundNotification) {
            client.background()
            sendInBackground(client)
        }
        on(UIApplication.willTerminateNotification) { client.finishWriting() }
        #endif
    }

    private static func on(_ name: Notification.Name, _ block: @escaping @Sendable () -> Void) {
        _ = NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in block() }
    }

    #if canImport(UIKit) && !os(watchOS) && !(canImport(AppKit) && !targetEnvironment(macCatalyst))
    /// iOS suspends the app a moment after it leaves the screen. This asks for the seconds it takes to send what's
    /// left; whatever doesn't make it is on disk for the next time. Works in app extensions too, unlike
    /// UIApplication's background tasks.
    private static func sendInBackground(_ client: Client) {
        let finished = DispatchSemaphore(value: 0)
        ProcessInfo.processInfo.performExpiringActivity(withReason: "Sending analytics events") { expired in
            if expired {
                finished.signal()
            } else {
                client.idle { finished.signal() }
                _ = finished.wait(timeout: .now() + 25)
            }
        }
    }
    #endif
}
