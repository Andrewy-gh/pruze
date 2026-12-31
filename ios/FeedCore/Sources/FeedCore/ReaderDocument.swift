import Foundation

public enum ReaderFont: String, CaseIterable, Identifiable, Sendable {
    case system, serif, rounded, monospaced

    public var id: Self { self }
    public var title: String { rawValue.capitalized }

    var css: String {
        switch self {
        case .system: "-apple-system, system-ui, sans-serif"
        case .serif: "ui-serif, Georgia, serif"
        case .rounded: "ui-rounded, system-ui, sans-serif"
        case .monospaced: "ui-monospace, monospace"
        }
    }
}

/// Builds the page shown in the reader. The page runs no scripts, and its content
/// security policy also blocks frames, plugins and the publisher's own styles.
public struct ReaderDocument: Sendable {
    public var article: Article
    public var contentHTML: String
    /// Body text size in points, already scaled for Dynamic Type.
    public var fontSize: Double
    public var font: ReaderFont
    public var accentLight: String
    public var accentDark: String

    public init(
        article: Article, contentHTML: String, fontSize: Double, font: ReaderFont, accentLight: String, accentDark: String
    ) {
        self.article = article
        self.contentHTML = contentHTML
        self.fontSize = fontSize
        self.font = font
        self.accentLight = accentLight
        self.accentDark = accentDark
    }

    public func html(nonce: String = UUID().uuidString, allowRemoteMedia: Bool = true) -> String {
        let mediaPolicy = allowRemoteMedia ? "img-src https: http: data:; media-src https: http:;" : "img-src data:;"
        let byline = [article.author == article.feedTitle ? "" : article.author, formattedDate].filter { !$0.isEmpty }
        let body = contentHTML.isEmpty ? "<p>\(Self.escape(article.summary))</p>" : contentHTML
        let showsHero = !article.image.isEmpty && !contentHTML.localizedCaseInsensitiveContains("<img")
        let hero =
            showsHero ? article.imageURL.map { "<img class=\"hero\" alt=\"\" src=\"\(Self.escape($0.absoluteString))\">" } : nil
        let source = article.url.map {
            "<p class=\"source\"><a href=\"\(Self.escape($0.absoluteString))\">Read on \(Self.escape(Self.host(of: $0)))</a></p>"
        }

        return """
            <!doctype html><html lang="und"><head><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; \(mediaPolicy) style-src 'nonce-\(nonce)'">
            <style nonce="\(nonce)">\(css)</style></head><body>
            <header><p class="feed">\(Self.escape(article.feedTitle))</p>
            <h1 dir="auto">\(Self.escape(article.title))</h1>
            \(byline.isEmpty ? "" : "<p class=\"byline\">\(byline.map(Self.escape).joined(separator: " · "))</p>")</header>
            \(hero ?? "")
            <main dir="auto">\(body)</main>
            \(source ?? "")
            </body></html>
            """
    }

    private var formattedDate: String {
        article.date?.formatted(date: .abbreviated, time: .shortened) ?? ""
    }

    private var css: String {
        """
        :root { color-scheme: light dark; --text: #1c1c1e; --muted: #5f5f66; --line: #d8d8dc; --accent: \(accentLight); }
        @media (prefers-color-scheme: dark) { :root { --text: #ececee; --muted: #a3a3ab; --line: #3a3a3e; --accent: \(accentDark); } }
        * { max-width: 100%; box-sizing: border-box; }
        html { -webkit-text-size-adjust: none; background: Canvas; }
        body { margin: 0 auto; padding: 16px 20px 96px; max-width: 42em; color: var(--text); overflow-wrap: anywhere;
          font: \(fontSize)px/1.6 \(font.css); }
        header, .source { font-family: -apple-system, system-ui, sans-serif; }
        h1 { font-size: 1.6em; line-height: 1.2; letter-spacing: -0.015em; margin: 4px 0 10px; }
        h2, h3, h4 { line-height: 1.3; margin: 1.6em 0 0.5em; }
        h2 { font-size: 1.25em; } h3, h4 { font-size: 1.1em; }
        .feed, .byline { margin: 0; font-size: 0.82em; line-height: 1.4; color: var(--muted); }
        .feed { font-weight: 600; }
        header { margin-bottom: 24px; }
        a { color: var(--accent); text-underline-offset: 0.15em; }
        img, video { display: block; height: auto; border-radius: 8px; margin: 1em auto; }
        figure { margin: 1.5em 0; }
        figcaption { font-size: 0.82em; color: var(--muted); }
        blockquote { margin: 1.4em 0; padding-left: 1em; border-left: 3px solid var(--line); color: var(--muted); }
        pre { overflow-x: auto; padding: 12px; border: 1px solid var(--line); border-radius: 8px; overflow-wrap: normal; }
        code { font: 0.88em ui-monospace, monospace; }
        table { display: block; overflow-x: auto; border-collapse: collapse; }
        td, th { padding: 6px 10px; border: 1px solid var(--line); }
        hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
        ::highlight(saved) { background-color: #ffe08a; color: #1c1c1e; }
        .source { margin-top: 2.5em; padding-top: 1em; border-top: 1px solid var(--line); }
        .source a { display: inline-block; padding: 10px 0; font-weight: 600; text-decoration: none; }
        """
    }

    static func host(of url: URL) -> String {
        let host = url.host() ?? url.absoluteString
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }
}

/// App-owned scripts for highlights. They run in an isolated world, so publishers' pages can't
/// see them, and page scripts stay off.
public enum HighlightScript {
    public static let selection = "window.getSelection().toString()"

    /// Marks each passage without changing the page. Whitespace is ignored because a selection
    /// that crosses paragraphs contains line breaks the page's text does not.
    public static func show(_ passages: [String]) -> String {
        let json = (try? JSONEncoder().encode(passages)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
        return """
            (() => {
              const main = document.querySelector("main");
              if (!main || !CSS.highlights) return 0;
              let text = ""; const at = [];
              const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
              for (let node; (node = walker.nextNode());)
                for (let i = 0; i < node.data.length; i++)
                  if (/\\S/.test(node.data[i])) { text += node.data[i]; at.push([node, i]); }
              const ranges = [];
              for (const passage of \(json)) {
                const wanted = passage.replace(/\\s+/g, "");
                const start = wanted ? text.indexOf(wanted) : -1;
                if (start < 0) continue;
                const range = new Range(), end = at[start + wanted.length - 1];
                range.setStart(...at[start]); range.setEnd(end[0], end[1] + 1);
                ranges.push(range);
              }
              CSS.highlights.set("saved", new Highlight(...ranges));
              return ranges.length;
            })()
            """
    }
}
