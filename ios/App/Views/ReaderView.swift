import FeedCore
import SafariServices
import SwiftUI
import WebKit

/// Reads one article, with the rest of the list a sideways swipe away.
struct ReaderView: View {
    var route: ReaderRoute

    @Environment(AppModel.self) private var model
    @State private var current: String?
    @State private var sheet: ArticleSheet?
    @State private var link: WebLink?
    @AppStorage(SettingsKey.readerScale) private var scale = 1.0
    @AppStorage(SettingsKey.readerFont) private var font = ReaderFont.system
    @AppStorage(SettingsKey.safariReader) private var safariReader = true

    private var article: Article? { model.article(current ?? route.start) }

    var body: some View {
        ScrollView(.horizontal) {
            LazyHStack(spacing: 0) {
                ForEach(route.ids, id: \.self) { id in
                    let selected = (current ?? route.start) == id
                    ReaderPage(articleId: id, isCurrent: selected) { link = WebLink(url: $0) }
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
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar { toolbar }
        .onAppear { if current == nil { current = route.start } }
        .onChange(of: current, initial: true) { _, id in
            if let id { model.setRead(true, id) }
        }
        .sheet(item: $sheet) { $0 }
        .sheet(item: $link) { SafariView(url: $0.url, usesReader: safariReader).ignoresSafeArea() }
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

private struct ReaderPage: View {
    var articleId: String
    var isCurrent: Bool
    var open: (URL) -> Void

    @Environment(AppModel.self) private var model

    // Reset the document when a publisher changes the link, without introducing a
    // second String scroll target that can be mistaken for an article ID.
    private struct DocumentID: Hashable {
        let articleID: String
        let link: String
    }

    var body: some View {
        if let article = model.article(articleId) {
            ReaderBody(article: article, isCurrent: isCurrent, open: open)
                .id(DocumentID(articleID: article.id, link: article.link))
        } else {
            ContentUnavailableView(
                "Article Removed", systemImage: "doc", description: Text("Its feed is no longer followed."))
        }
    }
}

private struct ReaderBody: View {
    var article: Article
    var isCurrent: Bool
    var open: (URL) -> Void
    private var articleId: String { article.id }

    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.readerScale) private var scale = 1.0
    @AppStorage(SettingsKey.readerFont) private var font = ReaderFont.system
    @ScaledMetric(relativeTo: .body) private var bodySize = 17.0
    @State private var content: String?
    @State private var failure: String?
    @State private var fullText: FullText?
    @State private var showFeed = false
    @State private var loadingFullText = false
    @State private var fullTextError: String?
    @State private var manualRequest: FullTextRequest?

    private enum FullTextRequest: Equatable {
        case open(always: Bool, version: String?)
        case load(UUID, refresh: Bool)
    }

    var body: some View {
        VStack(spacing: 0) {
            if let url = article.url, model.supportsFullText {
                fullTextControls(article, url: url)
            }
            readingArea(article)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onDisappear { manualRequest = nil }
        .onChange(of: isCurrent) { if !isCurrent { manualRequest = nil } }
        .task { if content == nil { await load() } }
    }

    @ViewBuilder
    private func readingArea(_ article: Article) -> some View {
        if let content = showFeed ? content : (fullText?.html ?? content) {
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

    private func fullTextControls(_ article: Article, url: URL) -> some View {
        let feed = model.library.subscription(article.subscriptionId)
        let always = feed?.alwaysFetchFullText == true
        // LazyHStack can instantiate the next page before it is selected.
        let request: FullTextRequest? = isCurrent
            ? (manualRequest ?? .open(always: always, version: article.fullTextVersion)) : nil
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                if loadingFullText {
                    ProgressView("Loading Full Article…")
                } else if fullText != nil {
                    Button(showFeed ? "Show Full Article" : "Show Feed Text") {
                        showFeed.toggle()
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
                            if enabled { showFeed = false }
                            model.setAlwaysFetchFullText(enabled, for: feed.id)
                        })
                    }
                    if fullText != nil {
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
            if let fullTextError {
                Text(fullTextError).foregroundStyle(.secondary)
                Button("Open Website") { open(url) }
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 20)
        .task(id: request) {
            guard let request else { return }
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
            fullText = saved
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
            let text = try await model.fullText(of: article, cacheOnly: cacheOnly, refresh: refresh)
            try Task.checkCancellation()
            fullText = text
            showFeed = false
        } catch is CancellationError {
        } catch {
            if !Task.isCancelled { fullTextError = error.localizedDescription }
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
