import Foundation
#if ARGUS_SPARKLE
import Sparkle
#endif

/// Only release builds carrying the publisher's update key can install updates.
/// Keep the standard Sparkle cycle, including its install-on-quit behavior.
@MainActor
enum WorkbenchUpdates {
    #if ARGUS_SPARKLE
    private static var controller: SPUStandardUpdaterController?
    #endif

    static var available: Bool {
        #if ARGUS_SPARKLE
        return controller != nil
        #else
        return false
        #endif
    }

    @discardableResult static func start(checks: Bool) -> Bool {
        #if ARGUS_SPARKLE
        if controller == nil {
            controller = SPUStandardUpdaterController(startingUpdater: true,
                updaterDelegate: nil, userDriverDelegate: nil)
        }
        setChecks(checks)
        #endif
        return available
    }

    static func setChecks(_ enabled: Bool) {
        #if ARGUS_SPARKLE
        let updater = controller?.updater
        if !enabled { updater?.automaticallyDownloadsUpdates = false }
        updater?.automaticallyChecksForUpdates = enabled
        #endif
    }

    static var installAutomatically: Bool {
        get {
            #if ARGUS_SPARKLE
            return controller?.updater.automaticallyDownloadsUpdates ?? false
            #else
            return false
            #endif
        }
        set {
            #if ARGUS_SPARKLE
            guard let updater = controller?.updater else { return }
            updater.automaticallyDownloadsUpdates = newValue && updater.automaticallyChecksForUpdates
            #endif
        }
    }

    static func checkManually() -> Bool {
        #if ARGUS_SPARKLE
        if let controller {
            if controller.updater.canCheckForUpdates { controller.checkForUpdates(nil) }
            return true
        }
        #endif
        return false
    }
}
