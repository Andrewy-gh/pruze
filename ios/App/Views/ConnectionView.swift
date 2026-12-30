import FeedCore
import SwiftUI

/// Connects the app to the user's own feed server.
struct ConnectionView: View {
    var isSetup: Bool

    @Environment(AppModel.self) private var model
    @State private var address = ""
    @State private var token = ""
    @State private var isConnecting = false
    @State private var problem: String?
    @State private var confirmsDisconnect = false

    var body: some View {
        Form {
            Section {
                TextField("Server address", text: $address, prompt: Text("my-mac.local:4173"))
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField("Access token", text: $token)
            } header: {
                Text("Your server")
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if let problem { Text(problem).foregroundStyle(.red) }
                    Text(
                        "The server fetches your feeds and keeps your reading state in sync. The token is the PRUZE_TOKEN you started it with."
                    )
                }
            }
            if !isSetup, model.library.pendingChangeCount > 0 {
                Text("\(model.library.pendingChangeCount) changes haven’t been sent yet. They are lost if you move to a different server.")
                    .font(.footnote)
            }
            Section {
                Button(action: connect) {
                    HStack {
                        Text(isConnecting ? "Connecting" : isSetup ? "Connect" : "Save")
                        if isConnecting {
                            Spacer()
                            ProgressView()
                        }
                    }
                }
                .disabled(isConnecting || address.isEmpty)
            }
            if !isSetup {
                Section {
                    Button("Disconnect…", role: .destructive) { confirmsDisconnect = true }
                }
            }
        }
        .navigationTitle(isSetup ? "Welcome" : "Connection")
        .onAppear {
            guard address.isEmpty, let connection = model.connection else { return }
            address = connection.url.absoluteString
            token = connection.token
        }
        .confirmationDialog("Disconnect from this server?", isPresented: $confirmsDisconnect, titleVisibility: .visible) {
            Button("Disconnect", role: .destructive) { Task { await model.disconnect() } }
        } message: {
            Text(disconnectMessage)
        }
    }

    private var disconnectMessage: String {
        let waiting = model.library.pendingChangeCount
        let base = "Downloaded articles are removed from this device. The server keeps your feeds and reading state."
        return waiting == 0 ? base : "\(base) \(waiting) changes that haven’t been sent yet will be lost."
    }

    private func connect() {
        guard let connection = ServerConnection(address: address, token: token) else {
            problem = "That address isn’t valid. Try something like my-mac.local:4173."
            return
        }
        isConnecting = true
        problem = nil
        Task {
            defer { isConnecting = false }
            do { try await model.connect(to: connection) } catch { problem = error.localizedDescription }
        }
    }
}
