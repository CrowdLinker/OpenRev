import Accessibility
import OpenRevKit
import SwiftUI

// Sections that a server brings along. Everything they say is shown as text, never as anything that runs or leads out of
// the app, and nothing of them is kept on the device.

extension ServerSection {
    var symbol: String {
        switch icon {
        case .star: "star"
        case .chat: "bubble.left"
        case .check: "checkmark.circle"
        case .chart: "chart.line.uptrend.xyaxis"
        case .search: "magnifyingglass"
        case .person: "person"
        case .globe: "globe"
        case .bell: "bell"
        case .list: "list.bullet"
        case .bulb: "lightbulb"
        case nil: "square.stack"
        }
    }
    var route: Route { .section(to, title: title) }
}

extension SectionTone {
    var color: Color {
        switch self {
        case .needs: .brand
        case .good: .money
        case .bad: .red
        case .quiet: .secondary
        }
    }
}

struct SectionScreen: View {
    let path: SectionPath
    let title: String
    @Environment(\.site) private var site
    @Environment(WindowModel.self) private var window
    @State private var reading = Reading<SectionPage>()
    @State private var said: Said?

    /// What the server said to a button.
    struct Said: Equatable {
        let text: String
        let isProblem: Bool
    }

    private var name: String { reading.value.flatMap { $0.title.isEmpty ? nil : $0.title } ?? title }

    var body: some View {
        ReportPage(reading: reading, title: "\(name)") {
            if let said { SaidNote(said: said) { self.said = nil } }
            if let page = reading.value {
                let groups = page.groups
                if groups.isEmpty { Card { EmptyNote("Nothing here right now.") } }
                ForEach(groups.indices, id: \.self) { index in
                    GroupCard(group: groups[index]) { answer in
                        said = answer
                        // Also after a problem: it can be different by now.
                        window.refresh()
                    }
                }
            } else {
                Card { CardContent(reading: reading, height: 320) { _ in EmptyView() } }
            }
        }
        .reading(reading, .sectionPage(path, websiteID: site.websiteID))
        .hiddenInSwitcher()
        .accessibilityIdentifier("section")
    }
}

private struct SaidNote: View {
    let said: SectionScreen.Said
    let close: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: said.isProblem ? "exclamationmark.triangle.fill" : "checkmark.circle.fill").foregroundStyle(said.isProblem ? Color.orange : .money).accessibilityHidden(true)
            Text(verbatim: said.text).frame(maxWidth: .infinity, alignment: .leading).accessibilityIdentifier("section-said")
            Button("Close", systemImage: "xmark", action: close).labelStyle(.iconOnly).foregroundStyle(.secondary).buttonStyle(.plain)
        }
        .font(.subheadline)
        .padding(14)
        .background((said.isProblem ? Color.orange : .money).opacity(0.12), in: .rect(cornerRadius: 14, style: .continuous))
        .onAppear { AccessibilityNotification.Announcement(said.text).post() }
        .onChange(of: said) { _, said in AccessibilityNotification.Announcement(said.text).post() }
    }
}

/// What goes together, on a card like the reports'.
private struct GroupCard: View {
    let group: SectionPage.Group
    let answered: (SectionScreen.Said) -> Void

    private var edge: Color? {
        guard case .card(let card)? = group.blocks.first, card.tone == .needs || card.tone == .bad else { return nil }
        return card.tone.color
    }

    var body: some View {
        Card(spacing: 14) {
            if let title = group.title { Text(verbatim: title).font(.headline).accessibilityAddTraits(.isHeader) }
            ForEach(group.blocks.indices, id: \.self) { index in BlockView(block: group.blocks[index], answered: answered) }
        }
        .overlay { if let edge { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(edge.opacity(0.5), lineWidth: 1) } }
    }
}

private struct BlockView: View {
    let block: SectionBlock
    let answered: (SectionScreen.Said) -> Void

    var body: some View {
        switch block {
        case .card(let card): CardBlock(card: card)
        // A group has its heading already.
        case .heading(let text): Text(verbatim: text).font(.headline)
        case .numbers(let numbers):
            AdaptiveGrid(minimum: 120, spacing: 12, lineSpacing: 14) {
                ForEach(numbers.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: numbers[index].label).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        Text(verbatim: numbers[index].value).font(.title3.weight(.semibold)).monospacedDigit().lineLimit(1).minimumScaleFactor(0.6)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        case .text(let text, let style):
            Text(verbatim: text)
                .font(style == .quiet ? Font.footnote : Font.subheadline).fontWeight(style == .strong ? .semibold : .regular)
                .foregroundStyle(style == .quiet ? .secondary : .primary)
                .fixedSize(horizontal: false, vertical: true)
        case .list(let items, let isNumbered):
            VStack(alignment: .leading, spacing: 8) {
                ForEach(items.indices, id: \.self) { index in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: isNumbered ? "\(index + 1)." : "•").foregroundStyle(.secondary).monospacedDigit().accessibilityHidden(!isNumbered)
                        Text(verbatim: items[index]).fixedSize(horizontal: false, vertical: true)
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        case .copy(let label, let text): CopyBlock(label: label, text: text)
        case .rows(let rows):
            VStack(alignment: .leading, spacing: 12) {
                ForEach(rows.indices, id: \.self) { index in
                    if index > 0 { Divider() }
                    if let to = rows[index].to { LinkRow(route: .section(to, title: rows[index].title)) { RowBlock(row: rows[index]) } } else { RowBlock(row: rows[index]) }
                }
            }
        case .picture(let picture): PictureBlock(picture: picture)
        case .actions(let actions):
            VStack(spacing: 10) { ForEach(actions.indices, id: \.self) { ActionBlock(action: actions[$0], answered: answered) } }.frame(maxWidth: 420).frame(maxWidth: .infinity)
        }
    }
}

private struct CardBlock: View {
    let card: SectionCard

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if card.label != nil || card.about != nil {
                HStack(spacing: 8) {
                    if let label = card.label { Badge(verbatim: label, color: card.tone.color) }
                    if let about = card.about { Text(verbatim: about).font(.footnote).foregroundStyle(.secondary).lineLimit(1) }
                }
            }
            Text(verbatim: card.title).font(.title3.weight(.semibold)).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            if let text = card.text { Text(verbatim: text).font(.subheadline).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            if let to = card.to {
                NavigationLink(value: Route.section(to, title: card.title)) {
                    HStack(spacing: 6) {
                        if let button = card.button { Text(verbatim: button) } else { Text("Open") }
                        Image(systemName: "chevron.forward").font(.footnote.weight(.semibold)).accessibilityHidden(true)
                    }
                    .font(.subheadline.weight(.medium))
                }
                .padding(.top, 2)
            }
        }
    }
}

private struct RowBlock: View {
    let row: SectionRow

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: row.title).font(.subheadline.weight(.medium))
            if let label = row.label { Badge(verbatim: label.text, color: label.tone.color) }
            if let text = row.text { Text(verbatim: text).font(.footnote).foregroundStyle(.secondary) }
        }
        .multilineTextAlignment(.leading)
        .accessibilityElement(children: .combine)
    }
}

private struct CopyBlock: View {
    let label: String?
    let text: String
    @State private var copies = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let label { Text(verbatim: label).font(.footnote).foregroundStyle(.secondary) }
            Text(verbatim: text).font(.subheadline).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            Button {
                UIPasteboard.general.string = text
                copies += 1
            } label: {
                Label(copies > 0 ? "Copied" : "Copy", systemImage: copies > 0 ? "checkmark" : "doc.on.doc")
            }
            .buttonStyle(.bordered).controlSize(.small)
            .sensoryFeedback(.success, trigger: copies)
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.08), in: .rect(cornerRadius: 12, style: .continuous))
        .task(id: copies) {
            guard copies > 0 else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            copies = 0
        }
    }
}

/// A picture, or the part of it that matters, with a frame around what it's about.
private struct PictureBlock: View {
    let picture: SectionPicture
    @Environment(\.site) private var site
    @Environment(WindowModel.self) private var window
    @State private var image: UIImage?
    @State private var hasFailed = false

    var body: some View {
        Color.secondary.opacity(0.08)
            .aspectRatio(picture.shown.width / picture.shown.height, contentMode: .fit)
            .overlay {
                if let image {
                    GeometryReader { box in
                        let scale = box.size.width / picture.shown.width
                        ZStack(alignment: .topLeading) {
                            Image(uiImage: image).resizable().frame(width: picture.width * scale, height: picture.height * scale)
                            if let mark = picture.mark {
                                RoundedRectangle(cornerRadius: 6).strokeBorder(Color.red, lineWidth: 3)
                                    .frame(width: mark.width * scale + 12, height: mark.height * scale + 12)
                                    .offset(x: mark.x * scale - 6, y: mark.y * scale - 6)
                            }
                        }
                        .offset(x: -picture.shown.x * scale, y: -picture.shown.y * scale)
                    }
                } else if hasFailed {
                    Text("The picture couldn't be loaded.").font(.footnote).foregroundStyle(.secondary).padding()
                } else {
                    ProgressView()
                }
            }
            .clipShape(.rect(cornerRadius: 12, style: .continuous))
            // What's cut off can't be seen, but would still catch the taps on what's above and below.
            .allowsHitTesting(false)
            .frame(maxWidth: 640)
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(picture.label.map { Text(verbatim: $0) } ?? Text("Picture"))
            .accessibilityAddTraits(.isImage)
            .task(id: "\(picture.hashValue) \(window.refreshes)") {
                guard let data = try? await site.client.picture(picture, websiteID: site.websiteID), let found = UIImage(data: data) else {
                    if !Task.isCancelled { hasFailed = image == nil }
                    return
                }
                image = found
            }
    }
}

// MARK: - Buttons

private struct ActionBlock: View {
    let action: SectionAction
    let answered: (SectionScreen.Said) -> Void
    @Environment(\.site) private var site
    @State private var isAsking = false
    @State private var isFilling = false
    @State private var isBusy = false

    private var role: ButtonRole? { action.style == .danger ? .destructive : nil }

    var body: some View {
        Group {
            if action.style == .main { button.buttonStyle(.borderedProminent) } else { button.buttonStyle(.bordered) }
        }
        .controlSize(.large)
        .disabled(isBusy)
        .accessibilityIdentifier("section-action")
        .modifier(Asking(action: action, isShown: $isAsking) { press([:]) })
        .sheet(isPresented: $isFilling) { FieldsSheet(action: action) { press($0) }.environment(\.site, site) }
    }

    private var button: some View {
        Button(role: role) {
            if !action.fields.isEmpty { isFilling = true } else if action.asks { isAsking = true } else { press([:]) }
        } label: {
            HStack(spacing: 8) {
                if isBusy { ProgressView() }
                Text(verbatim: action.label)
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func press(_ values: [String: String]) {
        guard !isBusy else { return }
        isBusy = true
        Task {
            var said = SectionScreen.Said(text: String(localized: "Done."), isProblem: false)
            do {
                if let message = try await site.client.press(action, filledIn: values, websiteID: site.websiteID), !message.isEmpty { said = .init(text: message, isProblem: false) }
            } catch {
                let problem = error as? LoadProblem ?? .unreachable
                said = .init(text: problem.message ?? [problem.title, problem.advice].joined(separator: ". "), isProblem: true)
            }
            isBusy = false
            answered(said)
        }
    }
}

extension SectionAction {
    /// Nothing that's marked as dangerous happens with one tap, even when the server forgot to ask.
    fileprivate var asks: Bool { ask != nil || style == .danger }
}

/// The question before a button does something.
private struct Asking: ViewModifier {
    let action: SectionAction
    @Binding var isShown: Bool
    let go: () -> Void
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content.alert(Text(verbatim: action.ask?.title ?? action.label), isPresented: $isShown) {
            Button(role: action.style == .danger ? .destructive : nil, action: go) { Text(verbatim: action.ask?.yes ?? action.label) }
            Button("Cancel", role: .cancel) {}
        } message: {
            if let ask = action.ask { if let text = ask.text { Text(verbatim: text) } } else { Text("Do you want to go on?") }
        }
        // Nothing can cover a question in the picture iOS makes of an app that's left, so it's asked again.
        .onChange(of: phase) { if phase != .active { isShown = false } }
    }
}

/// What a button needs to know first.
private struct FieldsSheet: View {
    let action: SectionAction
    let go: ([String: String]) -> Void
    @Environment(\.site) private var site
    @Environment(\.dismiss) private var dismiss
    @State private var values: [String: String] = [:]
    @State private var isAsking = false

    private func value(_ field: SectionAction.Field) -> Binding<String> {
        Binding { values[field.name] ?? "" } set: { new in values[field.name] = field.longest.map { String(new.prefix($0)) } ?? new }
    }

    private func day(_ field: SectionAction.Field) -> Binding<Date> {
        Binding { CalendarDay(values[field.name] ?? "")?.date(in: .current) ?? .now } set: { values[field.name] = CalendarDay($0, in: .current).description }
    }

    private func finish() {
        let filled = values
        dismiss()
        go(filled)
    }

    var body: some View {
        NavigationStack {
            Form { ForEach(action.fields) { field in Section { view(field) } } }
                .navigationTitle(Text(verbatim: action.label))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button { if action.asks { isAsking = true } else { finish() } } label: { Text("Go on") }.accessibilityIdentifier("section-go")
                    }
                }
                .modifier(Asking(action: action, isShown: $isAsking, go: finish))
        }
        .hiddenInSwitcher()
        .presentationDetents([.medium, .large])
        .onAppear { if values.isEmpty { values = action.startingValues(today: CalendarDay(.now, in: site.timeZone)) } }
    }

    @ViewBuilder private func view(_ field: SectionAction.Field) -> some View {
        switch field.kind {
        case .text:
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: field.label).font(.footnote).foregroundStyle(.secondary)
                TextField(text: value(field), axis: .vertical) { Text(verbatim: "") }.lineLimit(2...8).accessibilityLabel(Text(verbatim: field.label))
            }
        case .date:
            if let latest = field.latest?.date(in: .current) {
                DatePicker(selection: day(field), in: ...latest, displayedComponents: .date) { Text(verbatim: field.label) }
            } else {
                DatePicker(selection: day(field), displayedComponents: .date) { Text(verbatim: field.label) }
            }
        case .choice:
            Picker(selection: value(field)) {
                ForEach(field.options) { option in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: option.label)
                        if let hint = option.hint { Text(verbatim: hint).font(.footnote).foregroundStyle(.secondary) }
                    }
                    .tag(option.value)
                }
            } label: {
                Text(verbatim: field.label)
            }
            .pickerStyle(.inline)
        case .switch:
            Toggle(isOn: Binding { values[field.name] == "on" } set: { values[field.name] = $0 ? "on" : "off" }) { Text(verbatim: field.label) }
        }
    }
}
