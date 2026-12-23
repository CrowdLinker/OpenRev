import OpenRevKit
import SwiftUI

/// Every website on every server, with how today is going.
struct WebsitesScreen: View {
    @Environment(AppModel.self) private var app
    @Environment(WindowModel.self) private var window
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(app.accounts) { account in
                    Section(account.title) {
                        ForEach(app.sites.filter { $0.account.id == account.id }) { site in
                            Button {
                                window.open(site)
                                dismiss()
                            } label: {
                                WebsiteRow(isSelected: window.siteID == site.id).environment(\.site, site)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("website-\(site.website.id)")
                        }
                    }
                }
                Section {
                    Button("Connect another OpenRev", systemImage: "plus") {
                        window.sheet = .connect
                    }
                }
            }
            .navigationTitle("Websites")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable {
                await app.refreshWebsites()
                await window.pulled()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Settings", systemImage: "gearshape") {
                        window.sheet = .settings
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .task { await app.refreshWebsites() }
    }
}

extension Account {
    var title: String { kind == .demo ? String(localized: "Demo") : address.displayName }
}

/// A website with today's figures.
struct WebsiteRow: View {
    var isSelected = false
    var isCompact = false
    @Environment(\.site) private var site
    @Environment(\.formats) private var formats
    @Environment(AppModel.self) private var app
    @State private var overview = Reading<Metrics>()

    var body: some View {
        HStack(spacing: 12) {
            SiteIcon(domain: site.website.domain, name: site.website.name, size: isCompact ? 28 : 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(site.website.name).font(isCompact ? .subheadline.weight(.medium) : .headline).lineLimit(1)
                if isCompact { today.font(.footnote) } else { Text(site.website.domain).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 8)
            if !isCompact { VStack(alignment: .trailing, spacing: 2) { today.font(.subheadline) }.layoutPriority(1) }
            if isSelected { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(.tint) }
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .reading(overview, .overview(site.scope(.today)))
        .onChange(of: overview.value) { _, value in if let value { app.learned(value, about: site) } }
    }

    @ViewBuilder private var today: some View {
        if let now = overview.value {
            let visitors = Text(Phrase.visitors(now.visitors, formats)).foregroundStyle(.secondary)
            if isCompact {
                let revenue = now.revenue.map { Text(formats.money($0, overview.currency ?? site.currency)).foregroundStyle(Color.money).fontWeight(.medium) }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { revenue; visitors }
                    VStack(alignment: .leading) { revenue; visitors }
                }
                .monospacedDigit().lineLimit(1)
            } else {
                if let revenue = now.revenue { Text(formats.money(revenue, overview.currency ?? site.currency)).foregroundStyle(Color.money).fontWeight(.semibold).monospacedDigit() }
                visitors.font(.footnote).monospacedDigit()
            }
        } else if let problem = overview.problem {
            Label(problem.title, systemImage: problem.symbol).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
        } else {
            Text("0,000 visitors").redacted(reason: .placeholder)
        }
    }
}
