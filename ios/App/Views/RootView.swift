import FeedCore
import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @State private var tab = (
        UserDefaults.standard.string(forKey: SettingsKey.startPage).flatMap(StartPage.init(rawValue:)) ?? .all
    ).rawValue
    @State private var todayVisit = 0

    var body: some View {
        if model.needsSetup {
            NavigationStack { ConnectionView(isSetup: true) }
        } else {
            TabView(selection: $tab) {
                Tab("All", systemImage: "tray.full", value: StartPage.all.rawValue) {
                    NavigationStack { StreamView(scope: .all).feedDestinations() }
                }
                Tab("Today", systemImage: "sun.max", value: StartPage.today.rawValue) {
                    NavigationStack { TodayView(visit: todayVisit).feedDestinations() }
                }
                .badge(model.counts.today)
                Tab("Feeds", systemImage: "square.stack", value: StartPage.feeds.rawValue) {
                    NavigationStack { FeedsView().feedDestinations() }
                }
                Tab("Read Later", systemImage: "bookmark", value: StartPage.readLater.rawValue) {
                    NavigationStack { StreamView(scope: .readLater).feedDestinations() }
                }
                Tab(value: "search", role: .search) {
                    NavigationStack { SearchView().feedDestinations() }
                }
            }
            .onChange(of: tab) { _, selected in
                if selected == StartPage.today.rawValue { todayVisit += 1 }
            }
        }
    }
}

/// An article opened from a list, with the list around it so the reader can page through.
struct ReaderRoute: Hashable {
    var ids: [String]
    var start: String
}

extension View {
    func feedDestinations() -> some View {
        navigationDestination(for: Scope.self) { StreamView(scope: $0) }
            .navigationDestination(for: ReaderRoute.self) { ReaderView(route: $0) }
    }
}
