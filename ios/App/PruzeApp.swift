import SwiftUI

@main
struct PruzeApp: App {
    @State private var model = AppModel.launch()
    @AppStorage(SettingsKey.appearance) private var appearance = Appearance.system
    @Environment(\.scenePhase) private var scenePhase

    static let refreshTask = "\(Bundle.main.bundleIdentifier ?? "pruze").refresh"

    init() {
        // Article images are the bulk of repeat traffic.
        URLCache.shared = URLCache(memoryCapacity: 50_000_000, diskCapacity: 300_000_000)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(Color("AccentColor"))
                .preferredColorScheme(appearance.colorScheme)
                .task { await model.start() }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: Task { await model.sync() }
            case .background:
                #if DEBUG
                    if model.isDemo { model.demoDidBackground = true }
                #endif
                Task { await model.saveNow() }
                BackgroundRefresh.schedule()
            default: break
            }
        }
        .backgroundTask(.appRefresh(Self.refreshTask)) {
            await BackgroundRefresh.schedule()
            await model.start()
            await model.saveNow()
            await model.finishDownloads()
        }
    }
}
