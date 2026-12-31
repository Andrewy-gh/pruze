import FeedCore
import SwiftUI

struct AddFeedView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var folder = ""
    @State private var results: [FeedCandidate]?
    @State private var searchTask: Task<Void, Never>?
    @State private var adding: String?
    @State private var problem: String?
    @FocusState private var isFocused: Bool

    var body: some View {
        Form {
            Section {
                TextField("example.com", text: $address)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($isFocused)
                    .onSubmit(find)
                Button("Find Feeds", action: find)
                    .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || searchTask != nil)
            } header: {
                Text("Website or feed address")
            } footer: {
                if let problem { Text(problem).foregroundStyle(.red) }
            }

            if searchTask != nil {
                ProgressView("Looking for feeds")
            } else if let results, !results.isEmpty {
                Section { FolderField(folder: $folder) }
                Section("Feeds") { ForEach(results) { resultRow($0) } }
            }
        }
        .navigationTitle("Add Feed")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
        }
        .onAppear {
            isFocused = true
            if folder.isEmpty { folder = model.library.folders.first?.title ?? "Uncategorized" }
        }
        .onDisappear { searchTask?.cancel() }
    }

    private func resultRow(_ feed: FeedCandidate) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(feed.title)
                Text(feed.xmlUrl).font(.footnote).foregroundStyle(.secondary)
            }
            Spacer()
            if adding == feed.id {
                ProgressView()
            } else if let existing = model.library.subscriptions.first(where: { $0.xmlUrl == feed.xmlUrl }) {
                VStack(alignment: .trailing) {
                    Text("In \(existing.folders.joined(separator: ", "))").font(.footnote).foregroundStyle(.secondary)
                    if !existing.folders.contains(destination) {
                        Button("Add to \(destination)") { follow(feed) }.buttonStyle(.bordered).disabled(adding != nil)
                    }
                }
            } else {
                Button("Follow") { follow(feed) }.buttonStyle(.bordered).disabled(adding != nil)
            }
        }
    }

    private func find() {
        guard searchTask == nil, let client = model.client else { return }
        problem = nil
        results = nil
        isFocused = false
        searchTask = Task {
            defer { searchTask = nil }
            do {
                let found = try await client.discover(address)
                results = found
                if found.isEmpty { problem = "No feed was found there. If you know the exact feed address, enter that instead." }
            } catch is CancellationError {
            } catch {
                problem = error.localizedDescription
            }
        }
    }

    private var destination: String {
        let name = folder.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? "Uncategorized" : name
    }

    private func follow(_ feed: FeedCandidate) {
        let folder = destination
        adding = feed.id
        problem = nil
        Task {
            defer { adding = nil }
            do {
                try await model.editSubscriptions {
                    try await $0.subscribe(to: feed, folder: folder)
                }
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}

struct EditFeedView: View {
    var feed: Subscription
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var folder = ""
    @State private var isSaving = false
    @State private var failure: String?
    @State private var band: FeedBand?
    @State private var favorite = false
    @State private var initialFavorite = false

    var body: some View {
        Form {
            Section("Name") { TextField("Name", text: $title) }
            Section { FolderField(folder: $folder) }
            if feed.folders.count > 1 {
                Section("Also in") {
                    ForEach(feed.folders.dropFirst(), id: \.self) { Text($0) }
                }
            }
            Section {
                Toggle("Favorite", isOn: $favorite)
                LabeledContent("Automatic estimate", value: model.library.activity(of: feed).title)
                Picker("Posting frequency", selection: $band) {
                    Text("Automatic").tag(nil as FeedBand?)
                    ForEach(FeedBand.allCases, id: \.self) { value in
                        Text(value.rawValue).tag(Optional(value))
                    }
                }
            } footer: {
                Text("Based on up to 90 days of posts. Occasional feeds appear in Quiet feeds. Frequency changes apply on this device.")
            }
            Section("Feed address") { Text(feed.xmlUrl).font(.footnote).textSelection(.enabled) }
            if !feed.error.isEmpty {
                Section("Last problem") { Text(feed.error) }
            }
        }
        .navigationTitle("Edit Feed")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            ToolbarItem(placement: .confirmationAction) {
                Button("Save", action: save).disabled(isSaving || title.isBlank || folder.isBlank)
            }
        }
        .onAppear {
            title = feed.title
            folder = feed.folder
            band = model.library.bandOverride(for: feed.id)
            favorite = model.library.favorites.contains(.feed(feed.id))
            initialFavorite = favorite
        }
        .failureAlert($failure)
    }

    private func save() {
        isSaving = true
        Task {
            defer { isSaving = false }
            do {
                if title != feed.title || folder != feed.folder {
                    try await model.editSubscriptions {
                        try await $0.update(feed.id, title: title, folder: folder == feed.folder ? nil : folder)
                    }
                }
                if favorite != initialFavorite, favorite != model.library.favorites.contains(.feed(feed.id)) {
                    model.toggleFavorite(.feed(feed.id))
                }
                model.setBandOverride(band, for: feed.id)
                dismiss()
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}

/// Picks an existing folder or names a new one.
private struct FolderField: View {
    @Binding var folder: String
    @Environment(AppModel.self) private var model

    var body: some View {
        LabeledContent("Folder") {
            HStack {
                TextField("Folder", text: $folder).multilineTextAlignment(.trailing)
                Menu("Choose Folder", systemImage: "folder") {
                    ForEach(model.library.folders) { item in Button(item.title) { folder = item.title } }
                }
                .labelStyle(.iconOnly)
            }
        }
    }
}

extension String {
    fileprivate var isBlank: Bool { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
