import OpenRevKit
import SwiftUI

/// The first screen, for people without a server on this device.
struct WelcomeScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                Image("Logo").resizable().scaledToFit().frame(width: 92, height: 92).accessibilityHidden(true)
                VStack(spacing: 10) {
                    Text("OpenRev").font(.system(.largeTitle, design: .rounded, weight: .bold))
                    Text("See how today is going, and where that sale came from.").font(.title3).foregroundStyle(.secondary).multilineTextAlignment(.center)
                }
                // Connected, but its last website was deleted, or this person was taken out of it.
                if let account = app.accounts.first(where: { $0.kind != .demo }) {
                    VStack(spacing: 6) {
                        Text("\(account.title) is connected, but has no websites that you can see.").multilineTextAlignment(.center)
                        Button("Settings") { window.sheet = .settings }
                    }
                    .font(.subheadline)
                }
                VStack(spacing: 12) {
                    Button { window.sheet = .connect } label: { Text("Connect your OpenRev").frame(maxWidth: .infinity).padding(.vertical, 6) }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("connect")
                    Button {
                        if let site = app.addDemo() { window.open(site) }
                    } label: {
                        Text("Look around in the demo").frame(maxWidth: .infinity).padding(.vertical, 6)
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("demo")
                }
                .controlSize(.large).fontWeight(.semibold)
                Text("The app sends your data only to your OpenRev. When you watch a recording, the recorded page's pictures, styles and fonts load from that website and the services it uses.")
                    .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
            }
            .padding(28)
            .frame(maxWidth: 460)
            .containerRelativeFrame([.horizontal, .vertical], alignment: .center) { size, axis in axis == .horizontal ? size : max(size, 0) }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Color.page)
    }
}

/// Connects by code, or by address and token.
struct ConnectScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(\.dismiss) private var dismiss

    @State private var address = ""
    @State private var token = ""
    @State private var server: ServerInfo?
    @State private var problem: ConnectionProblem?
    @State private var isWorking = false
    @State private var isScanning = false
    /// Ends with the screen: "Cancel" must not leave something connected.
    @State private var work: Task<Void, Never>?
    @FocusState private var focus: Field?

    private enum Field { case address, token }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button { isScanning = true } label: { Label("Scan a code", systemImage: "qrcode.viewfinder") }
                        .accessibilityIdentifier("scan")
                } footer: {
                    Text("In your OpenRev on a computer, open /account#phone-app and scan the code there. If there is none, update OpenRev or type its address here.")
                }
                addressSection
                if let server { tokenSection(server) }
                if let problem {
                    Section { Label(problem.text, systemImage: "exclamationmark.triangle").foregroundStyle(.red).accessibilityIdentifier("connection-problem") }
                }
                Section {
                    Button {
                        work = Task { if let server { await connect(server) } else { await find() } }
                    } label: {
                        HStack {
                            Spacer()
                            if isWorking { ProgressView() } else { Text(server == nil ? "Continue" : "Connect").fontWeight(.semibold) }
                            Spacer()
                        }
                    }
                    .disabled(isWorking || (server == nil ? address.isEmpty : token.isEmpty))
                    .accessibilityIdentifier("continue")
                }
            }
            .navigationTitle("Connect your OpenRev")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .sheet(isPresented: $isScanning) {
                ScannerScreen { link in
                    isScanning = false
                    window.sheet = .pair(link)
                }
            }
        }
        .interactiveDismissDisabled(isWorking)
        .onDisappear { work?.cancel() }
    }

    private var addressSection: some View {
        Section {
            TextField("stats.example.com", text: $address)
                .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($focus, equals: .address).submitLabel(.continue)
                .onSubmit { work = Task { await find() } }
                .onChange(of: address) { server = nil; problem = nil }
                .accessibilityIdentifier("address")
            if let server {
                Label("OpenRev \(server.version.description) at \(server.address.displayName)", systemImage: "checkmark.circle.fill")
                    .font(.subheadline).foregroundStyle(Color.money).accessibilityIdentifier("found")
            }
        } header: {
            Text("Or type its address")
        }
    }

    private func tokenSection(_ server: ServerInfo) -> some View {
        Section {
            SecureField("ort_…", text: $token)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($focus, equals: .token).submitLabel(.go)
                .onSubmit { work = Task { await connect(server) } }
                .onChange(of: token) { problem = nil }
                .accessibilityIdentifier("token")
            Link("Make a token in the dashboard", destination: server.address.url.appending(path: "account"))
        } header: {
            Text("Token")
        } footer: {
            Text("An account token shows all your websites. A website's own key (or_…) works too.")
        }
    }

    private func find() async {
        guard !isWorking else { return }
        // The dashboard's "Copy link" can be pasted here too.
        if let link = PairingLink(text: address) {
            window.sheet = .pair(link)
            return
        }
        isWorking = true
        defer { isWorking = false }
        do {
            server = try await Connector().find(address)
            problem = nil
            focus = .token
        } catch let found as ConnectionProblem { problem = found } catch {}
    }

    private func connect(_ server: ServerInfo) async {
        guard !isWorking else { return }
        guard let token = Connector.token(from: token) else {
            problem = .notAToken
            return
        }
        isWorking = true
        defer { isWorking = false }
        do {
            let site = try await app.connect(to: server.address, token: token, isPaired: false)
            if let site { window.open(site) }
            dismiss()
        } catch let found as ConnectionProblem { problem = found } catch is CancellationError {} catch { problem = .unreachable(host: server.address.displayName) }
    }
}

extension AppModel {
    /// Checks a key and adds what it opens.
    func connect(to address: ServerAddress, token: String, isPaired: Bool) async throws -> Site? {
        let websites: [Website]
        do {
            websites = try await Connector().websites(at: address, token: token)
            if websites.isEmpty { throw ConnectionProblem.noWebsites }
            try Task.checkCancellation()
        } catch {
            // Nothing will use the token a code was just exchanged for.
            if isPaired {
                store.signOutLater(token, at: address)
                Task { [store] in await store.finishSigningOut() }
            }
            throw error
        }
        let account = Account(address: address, kind: token.hasPrefix("ort_") ? .person : .website, isPaired: isPaired, websites: websites)
        let old = await outdated(by: account, token: token)
        return try add(account, token: token, replacing: old)
    }

    /// The account a new key takes the place of: the same websites on the same server, or a key that stopped working.
    /// Someone else's working key on that server stays.
    private func outdated(by new: Account, token: String) async -> Account? {
        let ids = Set(new.websites.map(\.id))
        for old in accounts where old.address == new.address && old.kind == new.kind {
            if Set(old.websites.map(\.id)) == ids { return old }
            guard new.kind == .person, let key = store.token(of: old) else { continue }
            if key == token { return old }
            do { _ = try await Connector().websites(at: old.address, token: key) } catch ConnectionProblem.tokenRefused { return old } catch {}
        }
        return nil
    }
}

/// Asks before connecting to what a code or link says.
struct PairScreen: View {
    let link: PairingLink
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(\.dismiss) private var dismiss
    @State private var problem: ConnectionProblem?
    @State private var isWorking = false
    @State private var work: Task<Void, Never>?

    private var host: String { (try? ServerAddress.candidates(for: link.address).first?.displayName) ?? link.address }

    var body: some View {
        VStack(spacing: 20) {
            // What went wrong needs the room on a small phone.
            if problem == nil { Image("Logo").resizable().scaledToFit().frame(width: 68, height: 68).accessibilityHidden(true) }
            Text("Connect to \(host)?").font(.title2.weight(.bold)).multilineTextAlignment(.center)
            Text("Only go on if this is your OpenRev.").foregroundStyle(.secondary)
            if let problem { Text(problem.text).font(.subheadline).foregroundStyle(.red).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true) }
            VStack(spacing: 10) {
                switch problem {
                // The code is still good.
                case nil, .offline, .unreachable:
                    Button { work = Task { await pair() } } label: {
                        Group { if isWorking { ProgressView() } else { Text("Connect") } }.frame(maxWidth: .infinity).padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent).disabled(isWorking).accessibilityIdentifier("pair")
                case .pairingUnknown:
                    Button { window.sheet = .connect } label: { Text("Use an address and a token").frame(maxWidth: .infinity).padding(.vertical, 6) }
                        .buttonStyle(.borderedProminent)
                case .pairingFailed, .tokenRefused:
                    Button { window.sheet = .scan } label: { Text("Scan a new code").frame(maxWidth: .infinity).padding(.vertical, 6) }
                        .buttonStyle(.borderedProminent).accessibilityIdentifier("scan-again")
                default: EmptyView()
                }
                Button("Cancel", role: .cancel) { dismiss() }.padding(.top, 4)
            }
            .controlSize(.large)
        }
        .padding(28)
        .frame(maxWidth: 460)
        .presentationDetents([.medium, .large])
        .onDisappear { work?.cancel() }
    }

    private func pair() async {
        isWorking = true
        defer { isWorking = false }
        do {
            let connector = Connector()
            let server = try await connector.find(link.address)
            let token = try await connector.pair(at: server.address, code: link.code, device: UIDevice.current.model)
            if let site = try await app.connect(to: server.address, token: token, isPaired: true) { window.open(site) }
            dismiss()
        } catch let found as ConnectionProblem { problem = found } catch is CancellationError {} catch { problem = .pairingFailed(message: "") }
    }
}
