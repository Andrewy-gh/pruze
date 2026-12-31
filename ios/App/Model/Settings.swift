import FeedCore
import SwiftUI

enum SettingsKey {
    static let appearance = "appearance"
    static let layout = "layout"
    static let unreadOnly = "unreadOnly"
    static let oldestFirst = "oldestFirst"
    static let markOnScroll = "markOnScroll"
    static let readerScale = "readerScale"
    static let readerFont = "readerFont"
    static let compactRows = "compactRows"
    static let startPage = "startPage"
    static let swipeRightFull = "swipeRightFull"
    static let swipeRightHalf = "swipeRightHalf"
    static let swipeLeftFull = "swipeLeftFull"
    static let swipeLeftHalf = "swipeLeftHalf"
    static let safariReader = "safariReader"
    static let hideShorts = "hideShorts"
    static let showShortsFeeds = "showShortsFeeds"
    static let serverAddress = "serverAddress"
}

enum Appearance: String, CaseIterable, Identifiable {
    case system, light, dark

    var id: Self { self }
    var title: String { rawValue.capitalized }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

enum StartPage: String, CaseIterable, Identifiable {
    case all, today, feeds, readLater

    var id: Self { self }
    var title: String {
        switch self {
        case .all: "All Articles"
        case .today: "Today"
        case .feeds: "Feeds"
        case .readLater: "Read Later"
        }
    }
}

/// What swiping an article can do. Each direction has a full swipe and an extra button that a
/// half swipe reveals next to it.
enum SwipeAction: String, CaseIterable, Identifiable {
    case none, read, save, boards, note, readAbove, website

    var id: Self { self }
    var title: String {
        switch self {
        case .none: "None"
        case .read: "Mark Read or Unread"
        case .save: "Read Later"
        case .boards: "Add to Board"
        case .note: "Note"
        case .readAbove: "Mark Above as Read"
        case .website: "Open Website"
        }
    }

    func symbol(for article: Article) -> String {
        switch self {
        case .none: ""
        case .read: article.isRead ? "circle.fill" : "checkmark"
        case .save: article.isSaved ? "bookmark.slash" : "bookmark"
        case .boards: "rectangle.stack.badge.plus"
        case .note: "note.text"
        case .readAbove: "arrow.up.to.line"
        case .website: "safari"
        }
    }

    func label(for article: Article) -> String {
        switch self {
        case .none: ""
        case .read: article.isRead ? "Unread" : "Read"
        case .save: article.isSaved ? "Unsave" : "Save"
        case .boards: "Board"
        case .note: "Note"
        case .readAbove: "Read Above"
        case .website: "Website"
        }
    }

    var tint: Color {
        switch self {
        case .read: .deepGreen
        case .save: .indigo
        case .none, .boards, .note, .readAbove, .website: Color(red: 0.3, green: 0.3, blue: 0.34)
        }
    }
}

enum ListLayout: String, CaseIterable, Identifiable {
    case titles, magazine, cards

    var id: Self { self }
    var title: String {
        switch self {
        case .titles: "Titles Only"
        case .magazine: "Magazine"
        case .cards: "Cards"
        }
    }
    var symbol: String {
        switch self {
        case .titles: "list.bullet"
        case .magazine: "list.bullet.below.rectangle"
        case .cards: "rectangle.grid.1x2"
        }
    }
}
