import Foundation

/// A search with the operators for feed readers: every word must match unless joined by
/// `OR`; `"quotes"` match a phrase; `-word` or `NOT word` excludes; `site:` limits the source.
public struct SearchQuery: Equatable, Sendable {
    public enum Place: String, CaseIterable, Identifiable, Sendable {
        case everywhere, boards, readLater, annotated, recentlyRead
        public var id: Self { self }
        public var title: String {
            switch self {
            case .everywhere: "Everywhere"
            case .boards: "Boards"
            case .readLater: "Read Later"
            case .annotated: "Annotated"
            case .recentlyRead: "Recently Read"
            }
        }
    }

    struct Term: Equatable, Sendable {
        var text: String
        var isSite = false
        var isExcluded = false
    }

    public var place: Place
    public var titleOnly: Bool
    public var maxAge: TimeInterval?
    /// Each group needs one matching term, and every group must match.
    private(set) var groups: [[Term]] = []

    public init(_ text: String, place: Place = .everywhere, titleOnly: Bool = false, maxAge: TimeInterval? = nil) {
        self.place = place
        self.titleOnly = titleOnly
        self.maxAge = maxAge

        var joinsPrevious = false
        var excludesNext = false
        for token in Self.tokens(in: text) {
            if !token.isQuoted {
                switch token.text {
                case "AND": continue
                case "OR":
                    joinsPrevious = !groups.isEmpty
                    continue
                case "NOT":
                    excludesNext = true
                    continue
                default: break
                }
            }
            var term = Term(text: token.text, isExcluded: excludesNext || token.isExcluded)
            if !token.isQuoted, term.text.lowercased().hasPrefix("site:") {
                term.text = String(term.text.dropFirst(5))
                term.isSite = true
            }
            excludesNext = false
            guard !term.text.isEmpty else { continue }
            if joinsPrevious { groups[groups.count - 1].append(term) } else { groups.append([term]) }
            joinsPrevious = false
        }
    }

    public var isEmpty: Bool { groups.isEmpty }

    func matches(_ article: Article) -> Bool {
        groups.allSatisfy { group in group.contains { contains($0, in: article) != $0.isExcluded } }
    }

    private func contains(_ term: Term, in article: Article) -> Bool {
        if term.isSite { return article.isFrom(site: term.text) }
        if article.title.localizedStandardContains(term.text) { return true }
        guard !titleOnly else { return false }
        return ([article.feedTitle, article.summary, article.author, article.note] + article.highlights)
            .contains { $0.localizedStandardContains(term.text) }
    }

    private static func tokens(in text: String) -> [(text: String, isQuoted: Bool, isExcluded: Bool)] {
        var tokens: [(text: String, isQuoted: Bool, isExcluded: Bool)] = []
        // The keyboard inserts curly quotes by default.
        var rest = Substring(text.replacing("“", with: "\"").replacing("”", with: "\""))
        while true {
            rest = rest.drop(while: \.isWhitespace)
            guard !rest.isEmpty else { return tokens }
            var isExcluded = false
            if rest.count > 1, rest.first == "-" || rest.first == "+" {
                isExcluded = rest.first == "-"
                rest = rest.dropFirst()
            }
            let isQuoted = rest.first == "\""
            if isQuoted { rest = rest.dropFirst() }
            let word = rest.prefix { isQuoted ? $0 != "\"" : !$0.isWhitespace }
            rest = rest.dropFirst(word.count)
            if isQuoted { rest = rest.dropFirst() }
            tokens.append((String(word), isQuoted, isExcluded))
        }
    }
}
