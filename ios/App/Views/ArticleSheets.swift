import FeedCore
import SwiftUI

enum ArticleSheet: View, Identifiable {
    case boards(String)
    case note(String)

    nonisolated var id: String {
        switch self {
        case .boards(let id): "boards-\(id)"
        case .note(let id): "note-\(id)"
        }
    }

    var body: some View {
        NavigationStack {
            switch self {
            case .boards(let id): BoardPicker(articleId: id)
            case .note(let id): NoteEditor(articleId: id)
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct BoardPicker: View {
    var articleId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var newTitle = ""

    var body: some View {
        List {
            if let article = model.article(articleId) {
                Section {
                    ForEach(model.library.boards) { board in
                        Toggle(
                            board.title,
                            isOn: Binding {
                                article.boardIds.contains(board.id)
                            } set: {
                                model.setBoard(board.id, articleId, included: $0)
                            })
                    }
                } header: {
                    Text(article.title).textCase(nil)
                }
            }
            Section {
                HStack {
                    TextField("New board", text: $newTitle).onSubmit(create)
                    Button("Add", action: create).disabled(newTitle.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .navigationTitle("Boards")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { Button("Done") { dismiss() } }
    }

    private func create() {
        guard let board = model.createBoard(newTitle) else { return }
        model.setBoard(board, articleId, included: true)
        newTitle = ""
    }
}

private struct NoteEditor: View {
    var articleId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @FocusState private var isFocused: Bool

    private var saved: String { model.article(articleId)?.note ?? "" }

    var body: some View {
        Form {
            Section("Note") {
                TextEditor(text: $text).focused($isFocused).frame(minHeight: 120).accessibilityLabel("Note")
            }
            if let highlights = model.article(articleId)?.highlights, !highlights.isEmpty {
                Section("Highlights") {
                    ForEach(highlights, id: \.self) { Text($0) }
                        .onDelete { offsets in
                            for index in offsets { model.removeHighlight(highlights[index], articleId) }
                        }
                }
            }
        }
        .navigationTitle("Annotations")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") {
                    model.setNote(text, articleId)
                    dismiss()
                }
                .disabled(text == saved)
            }
        }
        // A stray swipe must not throw away writing.
        .interactiveDismissDisabled(text != saved)
        .onAppear {
            text = saved
            isFocused = model.article(articleId)?.highlights.isEmpty ?? true
        }
    }
}
