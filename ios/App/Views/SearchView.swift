import FeedCore
import SwiftUI

struct SearchView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.layout) private var layout = ListLayout.magazine
    @State private var query = ""
    @State private var articleIds: [String] = []
    @State private var feeds: [Subscription] = []
    @State private var searched = ""
    @State private var place = SearchQuery.Place.everywhere
    @State private var titleOnly = false
    @State private var days = 0

    private struct Request: Equatable {
        var text: String
        var place: SearchQuery.Place
        var titleOnly: Bool
        var days: Int
    }

    private var isFiltered: Bool { place != .everywhere || titleOnly || days > 0 }

    var body: some View {
        List {
            if !feeds.isEmpty {
                Section("Feeds") {
                    ForEach(feeds) { feed in
                        NavigationLink(value: Scope.feed(feed.id)) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(feed.title)
                                Text(feed.folders.joined(separator: ", ")).font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            if !articleIds.isEmpty {
                Section("Articles") {
                    ForEach(articleIds.compactMap(model.article)) { article in
                        ArticleLink(article: article, ids: articleIds, layout: layout)
                    }
                }
            }
        }
        .listStyle(.plain)
        .overlay {
            if searched.isEmpty {
                ContentUnavailableView(
                    "Search Your Reader", systemImage: "magnifyingglass",
                    description: Text(
                        "Searches what is on this device. Try \"exact phrase\", -without, this OR that, or site:name."))
            } else if feeds.isEmpty, articleIds.isEmpty {
                ContentUnavailableView {
                    Label("No Results for “\(searched)”", systemImage: "magnifyingglass")
                } description: {
                    Text(isFiltered ? "The search is limited by your filters." : "Check the spelling or try fewer words.")
                } actions: {
                    if isFiltered { Button("Reset Filters", action: resetFilters).buttonStyle(.bordered) }
                }
            }
        }
        .navigationTitle("Search")
        .searchable(text: $query, prompt: "Feeds, articles and notes")
        .toolbar {
            Menu(
                "Search Filters",
                systemImage: isFiltered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease"
            ) {
                Picker("Search In", selection: $place) {
                    ForEach(SearchQuery.Place.allCases) { Text($0.title).tag($0) }
                }
                Picker("Published", selection: $days) {
                    Text("Any Time").tag(0)
                    Text("Last Day").tag(1)
                    Text("Last 7 Days").tag(7)
                    Text("Last 30 Days").tag(30)
                }
                Toggle("Titles Only", isOn: $titleOnly)
                if isFiltered { Button("Reset Filters", action: resetFilters) }
            }
        }
        .task(id: Request(text: query, place: place, titleOnly: titleOnly, days: days)) {
            // Wait for a pause in typing before searching thousands of articles.
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            let text = query.trimmingCharacters(in: .whitespaces)
            articleIds = model.library.search(
                SearchQuery(text, place: place, titleOnly: titleOnly, maxAge: days > 0 ? TimeInterval(days) * 86_400 : nil)
            ).map(\.id)
            feeds =
                text.isEmpty || isFiltered ? [] : model.library.subscriptions.filter { $0.title.localizedStandardContains(text) }
            searched = text
        }
        .undoBanner()
    }

    private func resetFilters() {
        place = .everywhere
        titleOnly = false
        days = 0
    }
}
