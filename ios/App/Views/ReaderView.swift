import FeedCore
import SafariServices
import SwiftUI
import WebKit

/// Reads one article, with the rest of the list a sideways swipe away.
struct ReaderView: View {
    var route: ReaderRoute

    @Environment(AppModel.self) private var model
    @State private var current: String?
    @State private var pages: [DocumentID: ReadingMode] = [:]
    @State private var sheet: ArticleSheet?
    @State private var link: WebLink?
    @AppStorage(SettingsKey.readerScale) private var scale = 1.0
    @AppStorage(SettingsKey.readerFont) private var font = ReaderFont.system
    @AppStorage(SettingsKey.safariReader) private var safariReader = true

    private var article: Article? { model.article(current ?? route.start) }

    var body: some View {
        VStack(spacing: 0) {
            // Keep one control bar above the pager, outside its scrolling and hit-testing bounds.
            if let article, let url = article.url, model.supportsFullText, !model.library.downloadsIssues(article.subscriptionId) {
                let key = DocumentID(article)
                FullTextBar(article: article, url: url, mode: Binding(
                    get: { pages[key] ?? ReadingMode() },
                    set: { pages[key] = $0 }
                )) { link = WebLink(url: $0) }
                .id(key)
            }
            pager
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar { toolbar }
        .onAppear { if current == nil { current = route.start } }
        .onChange(of: current, initial: true) { _, id in
            if let id { model.setRead(true, id) }
            // Keep adjacent documents loaded when swiping back, without retaining the whole feed.
            if let index = route.ids.firstIndex(of: id ?? route.start) {
                let nearby = route.ids[max(0, index - 1)...min(route.ids.count - 1, index + 1)]
                pages = pages.filter { nearby.contains($0.key.articleID) }
            }
        }
        .sheet(item: $sheet) { $0 }
        .sheet(item: $link) { SafariView(url: $0.url, usesReader: safariReader).ignoresSafeArea() }
    }

    private var pager: some View {
        ScrollView(.horizontal) {
            LazyHStack(spacing: 0) {
                ForEach(route.ids, id: \.self) { id in
                    let selected = (current ?? route.start) == id
                    ReaderPage(articleId: id, mode: model.article(id).flatMap { pages[DocumentID($0)] }) { link = WebLink(url: $0) }
                        .containerRelativeFrame([.horizontal, .vertical])
                        .accessibilityHidden(!selected)
                        .id(id)
                }
            }
            .scrollTargetLayout()
        }
        .scrollTargetBehavior(.paging)
        .scrollIndicators(.hidden)
        .scrollPosition(id: $current)
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu("Text Options", systemImage: "textformat.size") {
                Section("Text size: \(scale.formatted(.percent.precision(.fractionLength(0))))") {
                    Button("Larger", systemImage: "textformat.size.larger") { scale = min(scale + 0.1, 1.6) }
                        .disabled(scale > 1.55)
                    Button("Smaller", systemImage: "textformat.size.smaller") { scale = max(scale - 0.1, 0.8) }
                        .disabled(scale < 0.85)
                }
                Picker("Font", selection: $font) {
                    ForEach(ReaderFont.allCases) { Text($0.title).tag($0) }
                }
            }
            .menuActionDismissBehavior(.disabled)
        }
        if let article {
            ToolbarItemGroup(placement: .bottomBar) {
                Button(
                    article.isSaved ? "Remove from Read Later" : "Read Later",
                    systemImage: article.isSaved ? "bookmark.fill" : "bookmark"
                ) {
                    model.toggleSaved(article.id)
                }
                Spacer()
                Button(article.isRead ? "Mark as Unread" : "Mark as Read", systemImage: article.isRead ? "circle" : "circle.fill")
                {
                    model.setRead(!article.isRead, article.id)
                }
                Spacer()
                Button("Boards", systemImage: article.boardIds.isEmpty ? "rectangle.stack.badge.plus" : "rectangle.stack.fill") {
                    sheet = .boards(article.id)
                }
                Spacer()
                Button("Note and Highlights", systemImage: article.isAnnotated ? "note.text" : "square.and.pencil") {
                    sheet = .note(article.id)
                }
                if let url = article.url {
                    Spacer()
                    ShareLink(item: url, subject: Text(article.title))
                    Spacer()
                    Button("Open Website", systemImage: "safari") { link = WebLink(url: url) }
                }
            }
        }
    }
}

private struct WebLink: Identifiable {
    var url: URL
    var id: URL { url }
}

// Publisher links can change without the article ID changing.
private struct DocumentID: Hashable {
    let articleID: String
    let link: String

    init(_ article: Article) {
        articleID = article.id
        link = article.link
    }
}

private struct ReadingMode {
    var fullText: FullText?
    var savedOffline = true
    var showFeed = false
}

private struct ReaderPage: View {
    var articleId: String
    var mode: ReadingMode?
    var open: (URL) -> Void

    @Environment(AppModel.self) private var model

    var body: some View {
        if let article = model.article(articleId) {
            let document = DocumentID(article)
            if model.library.downloadsIssues(article.subscriptionId) {
                NewsletterPage(article: article, open: open)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .id(document)
            } else {
                ReaderBody(article: article, fullHTML: mode?.showFeed == true ? nil : mode?.fullText?.html, open: open)
                    .id(document)
            }
        } else {
            ContentUnavailableView(
                "Article Removed", systemImage: "doc", description: Text("Its feed is no longer followed."))
        }
    }
}

private struct ReaderBody: View {
    var article: Article
    var fullHTML: String?
    var open: (URL) -> Void
    private var articleId: String { article.id }

    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.readerScale) private var scale = 1.0
    @AppStorage(SettingsKey.readerFont) private var font = ReaderFont.system
    @ScaledMetric(relativeTo: .body) private var bodySize = 17.0
    @State private var content: String?
    @State private var failure: String?

    var body: some View {
        readingArea(article)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task { if content == nil { await load() } }
    }

    @ViewBuilder
    private func readingArea(_ article: Article) -> some View {
        if let content = fullHTML ?? content {
            ArticleWebView(
                html: document(article, content), baseURL: article.url, highlights: article.highlights, open: open,
                highlight: { model.addHighlight($0, articleId) })
        } else if let failure {
            ContentUnavailableView {
                Label("Article Text Not Downloaded", systemImage: "arrow.down.circle.dotted")
            } description: {
                Text("\(article.summary)\n\n\(failure)")
            } actions: {
                Button("Try Again") { Task { await load() } }.buttonStyle(.borderedProminent).tint(.deepGreen)
                if let url = article.url { Button("Open Website") { open(url) } }
            }
        } else {
            ProgressView()
        }
    }

    private func load() async {
        failure = nil
        do {
            let html = try await model.content(of: articleId)
            try Task.checkCancellation()
            content = html
        } catch is CancellationError {
        } catch {
            failure = error.localizedDescription
        }
    }

    private func document(_ article: Article, _ content: String) -> String {
        ReaderDocument(
            article: article, contentHTML: content, fontSize: (bodySize * scale).rounded(), font: font,
            accentLight: "#0f6b4f", accentDark: "#5fcea6"
        ).html(nonce: "reader")
    }
}

private struct FullTextBar: View {
    var article: Article
    var url: URL
    @Binding var mode: ReadingMode
    var open: (URL) -> Void

    @Environment(AppModel.self) private var model
    @State private var loadingFullText = false
    @State private var fullTextError: String?
    @State private var manualRequest: FullTextRequest?

    private enum FullTextRequest: Equatable {
        case open(always: Bool, version: String?)
        case load(UUID, refresh: Bool)
    }

    var body: some View {
        let feed = model.library.subscription(article.subscriptionId)
        let always = feed?.alwaysFetchFullText == true
        let request = manualRequest ?? .open(always: always, version: article.fullTextVersion)
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                if loadingFullText {
                    ProgressView("Loading Full Article…")
                } else if mode.fullText != nil {
                    Button(mode.showFeed ? "Show Full Article" : "Show Feed Text") {
                        mode.showFeed.toggle()
                        fullTextError = nil
                    }
                } else {
                    Button("Load Full Article") { manualRequest = .load(UUID(), refresh: false) }
                }
                Spacer()
                Menu("Full Article Options", systemImage: "ellipsis.circle") {
                    if let feed {
                        Toggle("Always for This Feed", isOn: Binding {
                            feed.alwaysFetchFullText
                        } set: { enabled in
                            manualRequest = nil
                            if enabled { mode.showFeed = false }
                            model.setAlwaysFetchFullText(enabled, for: feed.id)
                        })
                    }
                    if mode.fullText != nil {
                        Button("Refresh Full Article", systemImage: "arrow.clockwise") {
                            manualRequest = .load(UUID(), refresh: true)
                        }
                        .disabled(loadingFullText)
                    }
                    Button("Open Website", systemImage: "safari") { open(url) }
                }
                .labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
            }
            if !mode.savedOffline && !mode.showFeed {
                Text("This version couldn’t be saved for offline reading.").foregroundStyle(.secondary)
            }
            if let fullTextError {
                Text(fullTextError).foregroundStyle(.secondary)
                Button("Open Website") { open(url) }
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 20)
        .fixedSize(horizontal: false, vertical: true)
        .task(id: request) {
            await loadFullText(article, request: request)
        }
    }

    private func loadFullText(_ article: Article, request: FullTextRequest) async {
        fullTextError = nil
        loadingFullText = false
        let cacheOnly: Bool
        let refresh: Bool
        switch request {
        case .open(let always, let version):
            let saved = await model.savedFullText(of: article)
            guard !Task.isCancelled else { return }
            // Reopening a page must not replace a newer in-memory result with the old disk copy.
            if let saved, mode.savedOffline || saved == mode.fullText || saved.extractedAt > (mode.fullText?.extractedAt ?? 0) {
                mode.fullText = saved
                mode.savedOffline = true
            }
            if let version {
                guard saved?.version != version else { return }
                cacheOnly = true
            } else {
                guard saved == nil, always else { return }
                cacheOnly = false
            }
            refresh = false
        case .load(_, let force):
            cacheOnly = false
            refresh = force
        }
        loadingFullText = true
        defer { if !Task.isCancelled { loadingFullText = false } }
        do {
            let result = try await model.fullText(of: article, cacheOnly: cacheOnly, refresh: refresh)
            try Task.checkCancellation()
            mode.fullText = result.text
            mode.savedOffline = result.savedOffline
            if case .load = request { mode.showFeed = false }
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled { fullTextError = error.localizedDescription }
        }
    }
}

private struct ArticleWebView: UIViewRepresentable {
    var html: String
    var baseURL: URL?
    var highlights: [String]
    var open: (URL) -> Void
    var highlight: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(open: open) }

    func makeUIView(context: Context) -> HighlightingWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        // Pages from every publisher render here, so none of them get to keep cookies.
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        let view = HighlightingWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.allowsLinkPreview = true
        return view
    }

    func updateUIView(_ view: HighlightingWebView, context: Context) {
        context.coordinator.open = open
        view.onHighlight = highlight
        if view.highlights != highlights {
            view.highlights = highlights
            view.showHighlights()
        }
        guard context.coordinator.loaded != html else { return }
        context.coordinator.loaded = html
        view.loadHTMLString(html, baseURL: baseURL)
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var open: (URL) -> Void
        var loaded: String?

        init(open: @escaping (URL) -> Void) { self.open = open }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            (webView as? HighlightingWebView)?.showHighlights()
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.navigationType == .linkActivated, let url = action.request.url else {
                return action.navigationType == .other ? .allow : .cancel
            }
            if url.fragment != nil, let page = webView.url, url.isSamePage(as: page) { return .allow }
            if ["http", "https"].contains(url.scheme?.lowercased()) {
                open(url)
            } else {
                await UIApplication.shared.open(url)
            }
            return .cancel
        }
    }
}

/// Adds Highlight to the text selection menu.
private final class HighlightingWebView: WKWebView {
    var highlights: [String] = []
    var onHighlight: (String) -> Void = { _ in }

    override func buildMenu(with builder: any UIMenuBuilder) {
        super.buildMenu(with: builder)
        guard builder.system == .context else { return }
        let action = UIAction(title: "Highlight", image: UIImage(systemName: "highlighter")) { [weak self] _ in
            self?.highlightSelection()
        }
        builder.insertChild(UIMenu(options: .displayInline, children: [action]), atStartOfMenu: .root)
    }

    private func highlightSelection() {
        evaluateJavaScript(HighlightScript.selection, in: nil, in: .defaultClient) { [weak self] result in
            if case .success(let value) = result, let text = value as? String { self?.onHighlight(text) }
        }
    }

    func showHighlights() {
        evaluateJavaScript(HighlightScript.show(highlights), in: nil, in: .defaultClient) { _ in }
    }
}

extension URL {
    fileprivate func isSamePage(as other: URL) -> Bool {
        absoluteString.prefix { $0 != "#" } == other.absoluteString.prefix { $0 != "#" }
    }
}

private struct SafariView: UIViewControllerRepresentable {
    var url: URL
    var usesReader: Bool

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let configuration = SFSafariViewController.Configuration()
        configuration.entersReaderIfAvailable = usesReader
        return SFSafariViewController(url: url, configuration: configuration)
    }

    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}

private struct NewsletterPage: View {
    @State private var cachedText: String?
    @State private var showingFeedText = false
    let article: Article
    let open: (URL) -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        let issue = model.library.newsletterIssue(article.id)
        let read = model.library.readNewsletterLinks
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                Text(article.feedTitle).font(.subheadline).foregroundStyle(.secondary)
                Text(article.title).font(.title.bold())
                if let url = article.url {
                    Button("Open Original Issue", systemImage: "safari") { open(url) }
                }
                if model.loadingIssues.contains(article.id) {
                    ProgressView("Downloading issue…")
                } else if issue?.partial != false {
                    Label(issue == nil ? "Full issue unavailable. Try again or open the original." :
                        "Some stories are missing. Open the original for the full issue.",
                        systemImage: "exclamationmark.triangle")
                    if issue == nil, !article.summary.isEmpty { Text(article.summary) }
                    Button("Try Again") { Task { await model.loadIssue(article, retry: true) } }
                    if cachedText != nil {
                        Button("Read Downloaded Feed Text") { showingFeedText = true }
                    }
                } else {
                    if model.issueFailures[article.id] != nil {
                        Text("Refresh incomplete. Showing the downloaded issue.")
                    }
                    Button("Refresh Issue") { Task { await model.loadIssue(article, retry: true) } }
                }
                if let issue {
                    ForEach(issue.sections.indices, id: \.self) { index in
                        let section = issue.sections[index]
                        if !section.title.isEmpty { Text(section.title).font(.title2.bold()) }
                        ForEach(section.stories.indices, id: \.self) { position in
                            let story = section.stories[position]
                            NewsletterStoryRow(story: story, read: read.contains(story.id), open: open)
                            Divider()
                        }
                    }
                }
            }
            .padding()
        }
        .task(id: article.id) {
            cachedText = await model.cachedFeedText(article.id)
            await model.loadIssue(article)
            if cachedText == nil { cachedText = await model.cachedFeedText(article.id) }
        }
        .sheet(isPresented: $showingFeedText) {
            if let cachedText {
                let page = ReaderDocument(article: article, contentHTML: cachedText, fontSize: 17, font: .system,
                    accentLight: "#0f6b4f", accentDark: "#5fcea6")
                ArticleWebView(html: page.html(allowRemoteMedia: false), baseURL: article.url,
                    highlights: article.highlights, open: open, highlight: { model.addHighlight($0, article.id) })
            }
        }
    }
}

struct NewsletterStoryRow: View {
    let story: NewsletterStory
    let read: Bool
    var open: ((URL) -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @ScaledMetric(relativeTo: .body) private var size = 17.0
    @AppStorage(SettingsKey.readerScale) private var scale = 1.0
    @AppStorage(SettingsKey.readerFont) private var font = ReaderFont.system

    private var design: Font.Design {
        switch font {
        case .system: .default
        case .serif: .serif
        case .rounded: .rounded
        case .monospaced: .monospaced
        }
    }

    var body: some View {
        let saved = model.library.savedNewsletterStories.contains { $0.id == story.id }
        VStack(alignment: .leading, spacing: 8) {
            if story.sponsored { Text("Sponsored").font(.subheadline.bold()) }
            Text(story.title).font(.headline)
            if !story.readingTime.isEmpty { Text(story.readingTime).font(.caption).foregroundStyle(.secondary) }
            Text(story.summary).font(.system(size: size * scale, design: design)).textSelection(.enabled)
            if let references = story.references {
                ForEach(references.indices, id: \.self) { index in
                    let reference = references[index]
                    if let url = reference.url {
                        Button(reference.label, systemImage: "arrow.up.right") {
                            if let open { open(url) } else { openURL(url) }
                        }
                    }
                }
            }
            if read { Label("Read", systemImage: "checkmark").font(.caption).foregroundStyle(.secondary) }
            HStack {
                if let url = story.url {
                    Button(url.host() ?? "Open Source", systemImage: "arrow.up.right") {
                        model.openedNewsletterStory(story)
                        if let open { open(url) } else { openURL(url) }
                    }
                }
                Spacer()
                Button(saved ? "Remove Saved Story" : "Save Story on This Device",
                       systemImage: saved ? "bookmark.fill" : "bookmark") {
                    model.toggleNewsletterSave(story)
                }
                .labelStyle(.iconOnly)
                .frame(minWidth: 44, minHeight: 44)
            }
        }
    }
}
