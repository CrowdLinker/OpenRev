#if os(iOS) || os(macOS) || os(visionOS)
import SwiftUI

extension View {
    /// Shows a form from your dashboard in a sheet when `isPresented` becomes true, and sets it back afterwards.
    ///
    ///     Button("Give feedback") { asking = true }
    ///         .openRevForm("FORM_ID", isPresented: $asking)
    ///
    /// Nothing opens if they answered it before, if the form isn't live, without a network, or after opting out.
    /// `onDone` says what happened.
    public func openRevForm(_ id: String, isPresented: Binding<Bool>, onDone: @escaping (OpenRev.FormResult) -> Void = { _ in }) -> some View {
        modifier(FormModifier(id: id, isPresented: isPresented, onDone: onDone))
    }
}

private struct FormModifier: ViewModifier {
    let id: String
    @Binding var isPresented: Bool
    let onDone: (OpenRev.FormResult) -> Void
    /// What the sheet shows, and the same for when it's gone.
    @State private var open: FormProgress?
    @State private var last: FormProgress?

    func body(content: Content) -> some View {
        content
            .task(id: isPresented) { await change() }
            // However it goes away: its button, a swipe, or the app.
            .sheet(item: $open, onDismiss: { dismissed() }) { progress in FormSheet(progress: progress) { open = nil } }
    }

    @MainActor private func change() async {
        guard isPresented else {
            open = nil
            return
        }
        let answer = await OpenRev.findForm(id)
        // The app changed its mind meanwhile, or SwiftUI started this task again and the other one opens the form.
        guard !Task.isCancelled, isPresented, open == nil else { return }
        switch answer {
        case .show(let form):
            OpenRev.client?.countForm(form)
            let progress = FormProgress(form)
            last = progress
            open = progress
        case .answered: finish(.alreadyAnswered)
        case .unavailable: finish(.unavailable)
        }
    }

    @MainActor private func dismissed() {
        guard let progress = last else { return }
        last = nil
        finish(progress.close())
    }

    @MainActor private func finish(_ result: OpenRev.FormResult) {
        isPresented = false
        onDone(result)
    }
}

/// How far somebody got in a form.
@MainActor
final class FormProgress: ObservableObject, Identifiable {
    nonisolated let id = UUID()
    let form: OpenRev.Form
    @Published private(set) var step = 0
    private var given: [OpenRev.FormAnswer] = []
    private var sent = false

    init(_ form: OpenRev.Form) { self.form = form }

    /// Nil at the thank-you.
    var question: OpenRev.Form.Question? { step < form.questions.count ? form.questions[step] : nil }
    var isLast: Bool { step + 1 == form.questions.count }

    func next(_ answer: OpenRev.FormAnswer?) {
        if let answer { given.append(answer) }
        if isLast { send(completed: true) }
        step += 1
    }

    func close() -> OpenRev.FormResult {
        guard question != nil else { return .answered }
        send(completed: false)
        return .closed
    }

    private func send(completed: Bool) {
        guard !sent, !given.isEmpty else { return }
        sent = true
        OpenRev.client?.answer(form.id, given, completed: completed) { _ in }
    }
}

struct FormSheet: View {
    @ObservedObject var progress: FormProgress
    let close: () -> Void
    @Environment(\.colorScheme) private var system

    var body: some View {
        let form = progress.form
        let dark = form.look.theme == "dark" || (form.look.theme == "auto" && system == .dark)
        let colors = FormColors(form.paint, dark: dark)
        ZStack(alignment: .topTrailing) {
            VStack(spacing: 0) {
                if let question = progress.question {
                    if form.questions.count > 1 {
                        ProgressView(value: Double(progress.step + 1), total: Double(form.questions.count))
                            .tint(colors.area)
                            .accessibilityLabel(Text(verbatim: "\(progress.step + 1) / \(form.questions.count)"))
                            .accessibilityValue(Text(verbatim: ""))
                            .padding(.trailing, 48)
                            .padding([.top, .leading], 20)
                    }
                    ScrollView {
                        FormQuestion(question: question, words: form.words, colors: colors, isLast: progress.isLast, next: { progress.next($0) })
                            .id(question.id)
                            .padding(20)
                    }
                } else {
                    VStack(spacing: 14) {
                        Image(systemName: "checkmark").font(.largeTitle).foregroundColor(colors.accent).accessibilityHidden(true)
                        Text(verbatim: form.words.thanks).font(.headline).multilineTextAlignment(.center)
                    }
                    .padding(40)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                if form.look.credit { Text(verbatim: "Made with OpenRev").font(.footnote).foregroundColor(.secondary).padding(8) }
            }
            Button(action: close) { Image(systemName: "xmark").font(.body.weight(.medium)).frame(width: 44, height: 44).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .foregroundColor(.secondary)
                .accessibilityLabel(Text(verbatim: form.words.close))
                .padding(8)
        }
        .foregroundColor(dark ? Color(hex: "#f4f4f5") : Color(hex: "#18181b"))
        .background(Color(hex: dark ? "#1c1c1f" : "#ffffff").ignoresSafeArea())
        .environment(\.colorScheme, dark ? .dark : .light)
        .modifier(FormSize())
        .task(id: progress.question == nil) {
            guard progress.question == nil else { return }
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if !Task.isCancelled { close() }
        }
    }
}

/// Half of the screen where the system can do that, and all of it for a long question.
private struct FormSize: ViewModifier {
    func body(content: Content) -> some View {
        #if os(macOS)
        content.frame(width: 440, height: 460)
        #else
        if #available(iOS 16, *) { content.presentationDetents([.medium, .large]) } else { content }
        #endif
    }
}

struct FormColors {
    /// For lines and signs, for areas, and to write on those.
    let accent, area, ink: Color

    init(_ paint: OpenRev.Form.Paint, dark: Bool) {
        let colors = dark ? paint.dark : paint.light
        func color(_ i: Int) -> Color { Color(hex: i < colors.count ? colors[i] : "") }
        (accent, area, ink) = (color(0), color(1), color(2))
    }
}

extension Color {
    /// #rrggbb
    fileprivate init(hex: String) {
        let value = Int(hex.dropFirst(), radix: 16) ?? 0
        self.init(.sRGB, red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255, opacity: 1)
    }
}

/// The plain style pales the text of a disabled button by itself, and the whole button is pale already.
private struct NextStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.8 : 1)
    }
}

private struct FormQuestion: View {
    let question: OpenRev.Form.Question
    let words: OpenRev.Form.Words
    let colors: FormColors
    let isLast: Bool
    let next: (OpenRev.FormAnswer?) -> Void
    /// Mixed once, not again with every tap.
    @State private var options: [OpenRev.Form.Option]
    @State private var picked: [String] = []
    @State private var text = ""

    init(question: OpenRev.Form.Question, words: OpenRev.Form.Words, colors: FormColors, isLast: Bool, next: @escaping (OpenRev.FormAnswer?) -> Void) {
        self.question = question
        self.words = words
        self.colors = colors
        self.isLast = isLast
        self.next = next
        _options = State(initialValue: question.offered(other: words.other))
    }

    var body: some View {
        let answer = question.answer(picked: picked, text: text)
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: question.title).font(.headline).padding(.trailing, 36).accessibilityAddTraits(.isHeader)
            if !question.hint.isEmpty { Text(verbatim: question.hint).font(.subheadline).foregroundColor(.secondary) }
            fields
            if question.type == .stars || question.type == .score, !(question.low + question.high).isEmpty {
                HStack(alignment: .top) {
                    Text(verbatim: question.low)
                    Spacer()
                    Text(verbatim: question.high).multilineTextAlignment(.trailing)
                }
                .font(.subheadline)
                .foregroundColor(.secondary)
            }
            HStack(spacing: 12) {
                if question.optional {
                    Button { next(nil) } label: { Text(verbatim: words.skip).frame(minHeight: 46).padding(.horizontal, 12).contentShape(Rectangle()) }
                        .foregroundColor(.secondary)
                }
                Button { next(answer) } label: {
                    Text(verbatim: isLast ? words.send : words.next)
                        .fontWeight(.semibold)
                        .foregroundColor(colors.ink)
                        .frame(maxWidth: .infinity, minHeight: 46)
                        .background(RoundedRectangle(cornerRadius: 10).fill(colors.area))
                }
                .buttonStyle(NextStyle())
                .disabled(answer == nil)
                .compositingGroup() // the button pales as one, not its text on top of that
                .opacity(answer == nil ? 0.45 : 1)
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private var fields: some View {
        switch question.type {
        case .short: field(question.title)
        case .long:
            TextEditor(text: $text)
                .frame(minHeight: 110)
                .padding(6)
                .overlay(border(false))
                .accessibilityLabel(Text(verbatim: question.title))
        case .stars:
            let score = picked.first.flatMap(Int.init) ?? 0
            HStack(spacing: 8) {
                ForEach(options) { option in
                    let on = (Int(option.id) ?? 0) <= score
                    pick(option, label: "\(option.label) / 5") {
                        Image(systemName: on ? "star.fill" : "star").font(.title).foregroundColor(on ? colors.accent : .secondary).frame(width: 46, height: 46)
                    }
                }
            }
            .frame(maxWidth: .infinity)
        case .score:
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 46), spacing: 6)], spacing: 6) {
                ForEach(options) { option in
                    let on = picked.contains(option.id)
                    pick(option, label: option.label) {
                        Text(verbatim: option.label)
                            .fontWeight(on ? .semibold : .regular)
                            .foregroundColor(on ? colors.ink : nil)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .background(RoundedRectangle(cornerRadius: 10).fill(on ? colors.area : .clear))
                            .overlay(border(on))
                    }
                }
            }
        case .one, .many:
            let signs = question.type == .many ? ("checkmark.square.fill", "square") : ("largecircle.fill.circle", "circle")
            VStack(spacing: 8) {
                ForEach(options) { option in
                    let on = picked.contains(option.id)
                    pick(option, label: option.label) {
                        HStack(spacing: 10) {
                            Image(systemName: on ? signs.0 : signs.1).foregroundColor(on ? colors.accent : .secondary)
                            Text(verbatim: option.label).multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                        }
                        .padding(12)
                        .frame(minHeight: 46)
                        .overlay(border(on))
                    }
                }
                if picked.contains(OpenRev.Form.Question.otherId) { field(words.other) }
            }
        }
    }

    private func field(_ label: String) -> some View {
        TextField("", text: $text).textFieldStyle(.plain).padding(12).overlay(border(false)).accessibilityLabel(Text(verbatim: label))
    }

    private func border(_ on: Bool) -> some View {
        RoundedRectangle(cornerRadius: 10).strokeBorder(on ? colors.accent : Color.secondary.opacity(0.7), lineWidth: on ? 2 : 1)
    }

    private func pick<Label: View>(_ option: OpenRev.Form.Option, label: String, @ViewBuilder content: () -> Label) -> some View {
        Button { toggle(option.id) } label: { content().contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityAddTraits(picked.contains(option.id) ? .isSelected : [])
    }

    private func toggle(_ id: String) {
        guard question.type == .many else { return picked = [id] }
        if let i = picked.firstIndex(of: id) { picked.remove(at: i) } else { picked.append(id) }
    }
}
#endif

#if os(iOS) || os(visionOS)
import UIKit

extension OpenRev {
    /// Shows a form from your dashboard in a sheet over a view controller, for apps without SwiftUI. `onDone` says what
    /// happened.
    @MainActor
    public static func showForm(_ id: String, from controller: UIViewController, onDone: @escaping @MainActor (FormResult) -> Void = { _ in }) {
        Task { @MainActor in
            switch await findForm(id) {
            case .answered: onDone(.alreadyAnswered)
            case .unavailable: onDone(.unavailable)
            case .show(let form):
                // They left that screen meanwhile, or it shows something else: UIKit wouldn't open the form.
                guard controller.viewIfLoaded?.window != nil, controller.presentedViewController == nil else { return onDone(.unavailable) }
                client?.countForm(form)
                controller.present(FormController(FormProgress(form), onDone), animated: true)
            }
        }
    }
}

private final class FormController: UIHostingController<AnyView> {
    private let progress: FormProgress
    private var onDone: (@MainActor (OpenRev.FormResult) -> Void)?

    init(_ progress: FormProgress, _ onDone: @escaping @MainActor (OpenRev.FormResult) -> Void) {
        self.progress = progress
        self.onDone = onDone
        super.init(rootView: AnyView(EmptyView()))
        rootView = AnyView(FormSheet(progress: progress) { [weak self] in self?.dismiss(animated: true) })
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) isn't used") }

    /// Its button, a swipe, or the controller below it goes away too.
    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isBeingDismissed || presentingViewController == nil, let onDone else { return }
        self.onDone = nil
        onDone(progress.close())
    }
}
#endif
