import OpenRevKit
import SwiftUI

struct SettingsScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(\.dismiss) private var dismiss
    @State private var leaving: Account?

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "") (\(info?["CFBundleVersion"] as? String ?? ""))"
    }

    var body: some View {
        NavigationStack {
            Form {
                ForEach(app.accounts) { account in
                    section(account)
                }
                Section { Button("Connect another OpenRev", systemImage: "plus") { window.sheet = .connect } }
                if !app.accounts.contains(where: { $0.kind == .demo }) {
                    Section { Button("Look around in the demo", systemImage: "sparkles") { if let site = app.addDemo() { window.open(site) }; dismiss() } }
                }
                Section {
                    LabeledContent("Version", value: version)
                    Link("Privacy policy", destination: URL(string: "https://openrev.si/privacy/app")!)
                    Link("Write to us", destination: URL(string: "mailto:hello@crowdlinker.com?subject=OpenRev%20app")!)
                } header: {
                    Text("About")
                } footer: {
                    Text("The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses. Keys are in this device's Keychain.")
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog(
                "Disconnect \(leaving?.title ?? "")?", isPresented: Binding { leaving != nil } set: { if !$0 { leaving = nil } }, titleVisibility: .visible, presenting: leaving
            ) { account in
                Button(account.kind == .demo ? "Leave the demo" : "Disconnect", role: .destructive) {
                    app.remove(account)
                    if app.accounts.isEmpty { dismiss() }
                }
            } message: { account in
                Text(account.kind == .demo ? "You can come back to it any time." : "Its key and saved figures are deleted from this device. Your OpenRev keeps everything.")
            }
        }
    }

    private func section(_ account: Account) -> some View {
        Section {
            LabeledContent("Websites", value: account.websites.count.formatted())
            if account.kind != .demo {
                LabeledContent("Signed in with") {
                    Text(account.isPaired ? "Code from the dashboard" : account.kind == .website ? "Website key" : "Account token")
                }
                Link("Open the dashboard", destination: account.address.url)
            }
            Button(account.kind == .demo ? "Leave the demo" : "Disconnect", role: .destructive) { leaving = account }
        } header: {
            Text(account.title)
        }
    }
}
