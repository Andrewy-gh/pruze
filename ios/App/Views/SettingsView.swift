import FeedCore
import SwiftUI
import UniformTypeIdentifiers

struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @AppStorage(SettingsKey.appearance) private var appearance = Appearance.system
    @AppStorage(SettingsKey.layout) private var layout = ListLayout.magazine
    @AppStorage(SettingsKey.markOnScroll) private var markOnScroll = true
    @AppStorage(SettingsKey.safariReader) private var safariReader = true
    @AppStorage(SettingsKey.compactRows) private var compact = false
    @AppStorage(SettingsKey.startPage) private var startPage = StartPage.today
    @State private var isImporting = false
    @State private var export: OPMLDocument?
    @State private var isWorking = false
    @State private var message: String?
    @State private var failure: String?

    private var failingFeeds: [Subscription] { model.library.subscriptions.filter { !$0.error.isEmpty } }

    var body: some View {
        Form {
            Section("Reading") {
                Picker("Appearance", selection: $appearance) {
                    ForEach(Appearance.allCases) { Text($0.title).tag($0) }
                }
                Picker("Default Layout", selection: $layout) {
                    ForEach(ListLayout.allCases) { Text($0.title).tag($0) }
                }
                Toggle("Compact Rows", isOn: $compact)
                Picker("Open App To", selection: $startPage) {
                    ForEach(StartPage.allCases) { Text($0.title).tag($0) }
                }
                NavigationLink("Swipe Gestures") { SwipeSettingsView() }
                Toggle("Open Websites in Reader", isOn: $safariReader)
            }
            Section {
                Toggle("Mark Read While Scrolling", isOn: $markOnScroll)
            } footer: {
                Text("Applies to All Articles and Everything from Today. Quiet posts and the Today tab’s folder previews stay unread as you scroll.")
            }
            Section {
                Toggle("Hide YouTube Shorts", isOn: Binding { model.library.shorts.isOn } set: { model.setHidesShorts($0) })
            } footer: {
                Text("Hides Shorts from your feeds and unread counts. To keep them for one channel, open it and choose Show Shorts from More Options.")
            }
            if !failingFeeds.isEmpty {
                Section {
                    NavigationLink {
                        FailingFeedsView()
                    } label: {
                        LabeledContent("Feeds With Problems", value: failingFeeds.count, format: .number)
                    }
                }
            }
            Section {
                Button("Import OPML…") { isImporting = true }
                Button("Export OPML…", action: exportOPML)
            } header: {
                Text("Subscriptions")
            } footer: {
                if let message { Text(message) }
            }
            .disabled(isWorking)
            Section("Server") {
                NavigationLink("Connection") { ConnectionView(isSetup: false) }
                if let date = model.lastSyncedAt {
                    LabeledContent("Last Synced") { Text(date, style: .time) }
                }
                if model.library.pendingChangeCount > 0 {
                    LabeledContent("Changes Waiting to Send", value: model.library.pendingChangeCount, format: .number)
                }
                if model.refusedChanges > 0 {
                    LabeledContent("Changes the Server Refused", value: model.refusedChanges, format: .number)
                }
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        }
        .fileImporter(isPresented: $isImporting, allowedContentTypes: [OPMLDocument.type, .xml]) { result in
            switch result {
            case .success(let url): importOPML(url)
            case .failure(let error): failure = error.localizedDescription
            }
        }
        .fileExporter(
            isPresented: isPresent($export), document: export, contentType: OPMLDocument.type, defaultFilename: "Subscriptions"
        ) { result in
            if case .failure(let error) = result { failure = error.localizedDescription }
        }
        .failureAlert($failure)
    }

    private func importOPML(_ url: URL) {
        work {
            let hasAccess = url.startAccessingSecurityScopedResource()
            defer { if hasAccess { url.stopAccessingSecurityScopedResource() } }
            let text = try String(contentsOf: url, encoding: .utf8)
            var added = 0
            try await model.editSubscriptions { added = try await $0.importOPML(text) }
            message =
                added == 0
                ? "You already follow every feed in that file."
                : "Added \(added) feeds. Their articles arrive over the next minute."
        }
    }

    private func exportOPML() {
        work {
            guard let client = model.client else { throw FeedError.unreachable }
            export = OPMLDocument(data: try await client.exportOPML())
        }
    }

    private func work(_ job: @escaping @MainActor () async throws -> Void) {
        isWorking = true
        message = nil
        Task {
            defer { isWorking = false }
            do { try await job() } catch { failure = error.localizedDescription }
        }
    }
}

struct OPMLDocument: FileDocument {
    static let type = UTType(filenameExtension: "opml", conformingTo: .xml) ?? .xml
    static let readableContentTypes = [type]
    var data: Data

    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) { data = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

private struct SwipeSettingsView: View {
    @AppStorage(SettingsKey.swipeRightFull) private var rightFull = SwipeAction.save
    @AppStorage(SettingsKey.swipeRightHalf) private var rightHalf = SwipeAction.none
    @AppStorage(SettingsKey.swipeLeftFull) private var leftFull = SwipeAction.read
    @AppStorage(SettingsKey.swipeLeftHalf) private var leftHalf = SwipeAction.none

    var body: some View {
        Form {
            Section("Swipe right") {
                picker("Full Swipe", $rightFull)
                picker("Second Button", $rightHalf)
            }
            Section {
                picker("Full Swipe", $leftFull)
                picker("Second Button", $leftHalf)
            } header: {
                Text("Swipe left")
            } footer: {
                Text("Swipe an article all the way to run the first action. Swipe halfway to choose between both.")
            }
        }
        .navigationTitle("Swipe Gestures")
    }

    private func picker(_ title: String, _ selection: Binding<SwipeAction>) -> some View {
        Picker(title, selection: selection) {
            ForEach(SwipeAction.allCases) { Text($0.title).tag($0) }
        }
    }
}

/// Feeds whose last fetch failed, with ways to get them working again or let them go.
private struct FailingFeedsView: View {
    @Environment(AppModel.self) private var model
    @State private var removal: LibraryRemoval?
    @State private var failure: String?

    private var feeds: [Subscription] { model.library.subscriptions.filter { !$0.error.isEmpty } }

    var body: some View {
        List(feeds) { feed in
            NavigationLink {
                EditFeedView(feed: feed)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(feed.title)
                    Text(feed.error).font(.footnote)
                    if let updated = feed.updatedAt {
                        Text(
                            updated == 0
                                ? "Has never updated"
                                : "Last updated \(Date(milliseconds: updated).formatted(date: .abbreviated, time: .shortened))"
                        )
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    }
                }
            }
            .swipeActions {
                Button("Unfollow") { removal = .feed(feed) }.tint(.red)
                Button("Retry") { retry([feed]) }.tint(.deepGreen).disabled(model.isSyncing)
            }
            .contextMenu {
                Button("Retry", systemImage: "arrow.clockwise") { retry([feed]) }.disabled(model.isSyncing)
                Button("Unfollow…", systemImage: "minus.circle", role: .destructive) { removal = .feed(feed) }
            }
        }
        .overlay {
            if feeds.isEmpty { ContentUnavailableView("Every Feed Is Working", systemImage: "checkmark.circle") }
        }
        .navigationTitle("Feeds With Problems")
        .toolbar {
            if model.isSyncing {
                ProgressView()
            } else {
                Button("Retry All") { retry(feeds) }.disabled(feeds.isEmpty)
            }
        }
        .syncStatus()
        .confirmRemoval($removal) { item in
            Task {
                do { try await item.perform(using: model) } catch { failure = error.localizedDescription }
            }
        }
        .failureAlert($failure)
    }

    private func retry(_ feeds: [Subscription]) {
        Task { await model.refresh(feeds: feeds.map(\.id)) }
    }
}
