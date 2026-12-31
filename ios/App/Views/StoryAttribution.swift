import FeedCore
import SwiftUI

struct StoryAttribution: View {
    let story: Story
    let onSeparate: () -> Void
    @Environment(AppModel.self) private var model

    var body: some View {
        if story.sources.count > 1 {
            DisclosureGroup("\(story.sources.count) sources") {
                ForEach(story.sources) { source in
                    VStack(alignment: .leading, spacing: 4) {
                        if let url = source.url {
                            Link(source.feedTitle.isEmpty ? source.title : source.feedTitle, destination: url)
                        }
                        if let link = source.discussionUrl, let url = URL(string: link),
                            ["http", "https"].contains(url.scheme?.lowercased()), url.host() != nil,
                            url.user() == nil, url.password() == nil
                        {
                            Link("Discussion", destination: url)
                                .accessibilityLabel("Discussion on \(source.feedTitle)")
                        }
                    }
                }
                Button("Keep these articles separate", systemImage: "rectangle.split.2x1") {
                    model.separateStory(story.id)
                    onSeparate()
                }
            }
            .font(.subheadline)
            .buttonStyle(.borderless)
        }
    }
}
