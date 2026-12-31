import FeedCore
import SwiftUI

struct ArticleRow: View {
    var article: Article
    var layout: ListLayout
    /// Hidden where every row has the same source.
    var showsSource = true

    @Environment(AppModel.self) private var model
    @AppStorage(SettingsKey.compactRows) private var compact = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var thumbnail = 76.0

    var body: some View {
        Group {
            switch layout {
            case .titles:
                VStack(alignment: .leading, spacing: 4) {
                    title(.body)
                    metadata
                }
            case .magazine:
                HStack(alignment: .top, spacing: 12) {
                    text
                    // At accessibility sizes the words need the width more than the picture does.
                    if !model.library.downloadsIssues(article.subscriptionId), let url = article.imageURL, !typeSize.isAccessibilitySize {
                        ArticleImage(url: url).frame(width: min(thumbnail, 110), height: min(thumbnail, 110))
                    }
                }
            case .cards:
                VStack(alignment: .leading, spacing: 12) {
                    if !model.library.downloadsIssues(article.subscriptionId), let url = article.imageURL {
                        ArticleImage(url: url).aspectRatio(16 / 9, contentMode: .fit)
                    }
                    text
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, compact ? 0 : 6)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityValue(article.isRead ? "Read" : "Unread")
    }

    private var text: some View {
        VStack(alignment: .leading, spacing: 4) {
            title(.headline)
            if !article.summary.isEmpty {
                Text(article.summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(compact ? 1 : 2)
            }
            metadata
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Titles always wrap in full: two similar headlines often differ only at the end.
    private func title(_ font: Font) -> some View {
        Text(article.title)
            .font(font)
            .fontWeight(article.isRead ? .regular : .semibold)
            .foregroundStyle(article.isRead ? .secondary : .primary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var metadata: some View {
        // Side by side, a long source name would lose its end at accessibility sizes.
        let row =
            typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 6))
        return row {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if !article.isRead {
                    Image(systemName: "circle.fill").font(.system(size: 7)).foregroundStyle(.tint).accessibilityHidden(true)
                }
                if showsSource, !article.feedTitle.isEmpty {
                    Text(article.feedTitle).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                }
            }
            if let date = article.date {
                Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow)).layoutPriority(1)
            }
            if article.isSaved {
                Image(systemName: "bookmark.fill").accessibilityLabel("Saved")
            }
            if article.isAnnotated {
                Image(systemName: "highlighter").accessibilityLabel("Annotated")
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }
}

/// Keeps its space while loading so rows never jump.
struct ArticleImage: View {
    var url: URL

    var body: some View {
        Rectangle()
            .fill(.quaternary)
            .overlay {
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else if phase.error != nil {
                        Image(systemName: "photo").foregroundStyle(.secondary)
                    }
                }
            }
            .clipShape(.rect(cornerRadius: 10))
            .accessibilityHidden(true)
    }
}

/// A row that opens the reader, with the swipe and long-press actions every list shares.
struct ArticleLink: View {
    var article: Article
    var ids: [String]
    var layout: ListLayout
    var showsSource = true

    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var sheet: ArticleSheet?
    @AppStorage(SettingsKey.swipeRightFull) private var rightFull = SwipeAction.save
    @AppStorage(SettingsKey.swipeRightHalf) private var rightHalf = SwipeAction.none
    @AppStorage(SettingsKey.swipeLeftFull) private var leftFull = SwipeAction.read
    @AppStorage(SettingsKey.swipeLeftHalf) private var leftHalf = SwipeAction.none

    var body: some View {
        NavigationLink(value: ReaderRoute(ids: ids, start: article.id)) {
            ArticleRow(article: article, layout: layout, showsSource: showsSource)
        }
        .navigationLinkIndicatorVisibility(.hidden)
        .swipeActions(edge: .leading, allowsFullSwipe: rightFull != .none) {
            swipeButton(rightFull)
            swipeButton(rightHalf)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: leftFull != .none) {
            swipeButton(leftFull)
            swipeButton(leftHalf)
        }
        .contextMenu {
            Button(article.isRead ? "Mark as Unread" : "Mark as Read", systemImage: article.isRead ? "circle.fill" : "checkmark")
            {
                model.setRead(!article.isRead, article.id)
            }
            Button(
                article.isSaved ? "Remove from Read Later" : "Read Later",
                systemImage: article.isSaved ? "bookmark.slash" : "bookmark"
            ) {
                model.toggleSaved(article.id)
            }
            Button("Add to Board…", systemImage: "rectangle.stack.badge.plus") { sheet = .boards(article.id) }
            Button("Note…", systemImage: "note.text") { sheet = .note(article.id) }
            if let url = article.url {
                ShareLink(item: url, subject: Text(article.title))
            }
            Divider()
            Button("Mark Above as Read", systemImage: "arrow.up.to.line") { markRead(above: true) }
            Button("Mark Below as Read", systemImage: "arrow.down.to.line") { markRead(above: false) }
        }
        .sheet(item: $sheet) { $0 }
    }

    @ViewBuilder
    private func swipeButton(_ action: SwipeAction) -> some View {
        if action != .none, action != .website || article.url != nil {
            Button(action.label(for: article), systemImage: action.symbol(for: article)) { perform(action) }.tint(action.tint)
        }
    }

    private func perform(_ action: SwipeAction) {
        switch action {
        case .none: break
        case .read: model.setRead(!article.isRead, article.id)
        case .save: model.toggleSaved(article.id)
        case .boards: sheet = .boards(article.id)
        case .note: sheet = .note(article.id)
        case .readAbove: markRead(above: true)
        case .website: if let url = article.url { openURL(url) }
        }
    }

    private func markRead(above: Bool) {
        guard let index = ids.firstIndex(of: article.id) else { return }
        let range = above ? ids[..<index] : ids[(index + 1)...]
        model.markRead(range.compactMap(model.article))
    }
}

extension Color {
    /// Dark enough for white labels in both appearances, unlike the lighter dark-mode accent.
    static let deepGreen = Color(red: 0x0f / 255, green: 0x6b / 255, blue: 0x4f / 255)
}
