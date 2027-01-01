import Foundation

// Sections that a server brings along. The app doesn't know what they're about: it shows what the server sends, as text,
// and leaves out what it can't read. Nothing of them is kept on the device.

/// Where a page, picture or button of a section is, below the connected server's own `/api/v1/sections`. Anything that
/// could lead elsewhere isn't one, so the key never goes to another address.
public struct SectionPath: Hashable, Sendable, Decodable {
    /// Escaped, and beginning with a slash.
    private let escaped: String

    public init?(_ text: String) {
        guard text.hasPrefix("/"), text.utf8.count <= 1000, !text.contains(where: { $0 == "?" || $0 == "#" || $0 == "\\" }) else { return nil }
        var parts: [String] = []
        for part in text.dropFirst().split(separator: "/", omittingEmptySubsequences: false) {
            guard let name = String(part).removingPercentEncoding, !name.isEmpty, name != ".", name != "..", !name.contains(where: { $0 == "/" || $0 == "\\" }),
                !name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 })
            else { return nil }
            parts.append(Endpoint<SectionPage>.segment(name))
        }
        guard !parts.isEmpty else { return nil }
        escaped = "/" + parts.joined(separator: "/")
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        guard let path = SectionPath(try container.decode(String.self)) else { throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a path of a section") }
        self = path
    }

    var apiPath: String { "sections" + escaped }
}

/// A section, as it's listed.
public struct ServerSection: Decodable, Sendable, Hashable, Identifiable {
    public enum Icon: String, Sendable, Hashable, CaseIterable { case star, chat, check, chart, search, person, globe, bell, list, bulb }

    public let id: String
    public let title: String
    public let to: SectionPath
    public let icon: Icon?
    /// How many things are there to do.
    public let badge: Int
    /// What Today says about it.
    public let today: SectionCard?

    enum CodingKeys: String, CodingKey { case id, title, to, icon, badge, today }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        to = try c.decode(SectionPath.self, forKey: .to)
        icon = c.text(.icon).flatMap(Icon.init)
        badge = max(0, c.count(.badge) ?? 0)
        today = c.part(.today)
    }
}

public enum SectionTone: String, Sendable, Hashable { case needs, good, bad, quiet }

public struct SectionCard: Decodable, Sendable, Hashable {
    public let tone: SectionTone
    public let label: String?
    public let title: String
    public let text: String?
    public let to: SectionPath?
    /// What the way there says.
    public let button: String?
    /// The website it's about, when there are several.
    public let about: String?

    enum CodingKeys: String, CodingKey { case tone, label, title, text, to, button, about }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tone = c.text(.tone).flatMap(SectionTone.init) ?? .quiet
        label = c.text(.label)
        title = try c.decode(String.self, forKey: .title)
        text = c.text(.text)
        to = c.part(.to)
        button = c.text(.button)
        about = c.text(.about)
    }
}

/// A button, and what it asks for.
public struct SectionAction: Decodable, Sendable, Hashable {
    public enum Style: String, Sendable, Hashable { case main, plain, danger }

    public struct Question: Decodable, Sendable, Hashable {
        public let title: String
        public let text: String?
        /// What the button that does it says.
        public let yes: String?
    }

    public struct Option: Decodable, Sendable, Hashable, Identifiable {
        public let value: String
        public let label: String
        public let hint: String?
        public var id: String { value }
    }

    public struct Field: Decodable, Sendable, Hashable, Identifiable {
        public enum Kind: String, Sendable, Hashable { case text, date, choice, `switch` }
        public let name: String
        public let kind: Kind
        public let label: String
        /// What it starts with.
        public let value: String?
        /// The longest text, in characters.
        public let longest: Int?
        /// The last day.
        public let latest: CalendarDay?
        public let options: [Option]
        public var id: String { name }

        enum CodingKeys: String, CodingKey {
            case name, label, value, max, options
            case kind = "type"
        }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            guard let kind = Kind(rawValue: try c.decode(String.self, forKey: .kind)) else {
                throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "A field this app doesn't know")
            }
            self.kind = kind
            label = c.text(.label) ?? ""
            value = c.text(.value)
            longest = kind == .text ? c.count(.max).flatMap { $0 > 0 ? $0 : nil } : nil
            latest = kind == .date ? c.text(.max).flatMap { CalendarDay($0) } : nil
            options = kind == .choice ? try c.decode([Option].self, forKey: .options) : []
            guard kind != .choice || !options.isEmpty else { throw DecodingError.dataCorruptedError(forKey: .options, in: c, debugDescription: "Nothing to choose from") }
        }
    }

    public let to: SectionPath
    public let label: String
    public let style: Style
    public let send: [String: String]
    public let fields: [Field]
    public let ask: Question?

    enum CodingKeys: String, CodingKey { case to, label, style, send, fields, ask }

    /// All of it or nothing: a button that leaves something out would do something else than it says.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        to = try c.decode(SectionPath.self, forKey: .to)
        label = try c.decode(String.self, forKey: .label)
        style = c.text(.style).flatMap(Style.init) ?? .plain
        send = try c.decodeIfPresent([String: String].self, forKey: .send) ?? [:]
        fields = try c.decodeIfPresent([Field].self, forKey: .fields) ?? []
        ask = try c.decodeIfPresent(Question.self, forKey: .ask)
    }

    /// What the fields start with.
    public func startingValues(today: CalendarDay) -> [String: String] {
        Dictionary(
            fields.map { field in
                switch field.kind {
                case .text: (field.name, field.value ?? "")
                case .date: (field.name, (field.value.flatMap { CalendarDay($0) } ?? min(today, field.latest ?? today)).description)
                case .choice: (field.name, field.options.first { $0.value == field.value }?.value ?? field.options[0].value)
                case .switch: (field.name, field.value == "on" ? "on" : "off")
                }
            }, uniquingKeysWith: { _, last in last })
    }
}

/// A picture of the server's, and which part of it matters.
public struct SectionPicture: Decodable, Sendable, Hashable {
    /// Measured like the picture's width and height, whatever the file's own size is.
    public struct Area: Decodable, Sendable, Hashable {
        public let x, y, width, height: Double

        enum CodingKeys: String, CodingKey { case x, y, width, height }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            (x, y, width, height) = (try c.decode(Double.self, forKey: .x), try c.decode(Double.self, forKey: .y), try c.decode(Double.self, forKey: .width), try c.decode(Double.self, forKey: .height))
            guard [x, y, width, height].allSatisfy({ $0.isFinite && abs($0) < 100_000 }), width >= 1, height >= 1 else {
                throw DecodingError.dataCorruptedError(forKey: .width, in: c, debugDescription: "Not an area")
            }
        }

        init(x: Double, y: Double, width: Double, height: Double) { (self.x, self.y, self.width, self.height) = (x, y, width, height) }
    }

    public let source: SectionPath
    public let width: Double
    public let height: Double
    /// What it shows, in words.
    public let label: String?
    /// The part to show: all of it, or a part that's inside.
    public let shown: Area
    /// What to draw a frame around.
    public let mark: Area?

    enum CodingKeys: String, CodingKey {
        case width, height, label, show, mark
        case source = "src"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = try c.decode(SectionPath.self, forKey: .source)
        (width, height) = (c.number(.width) ?? 0, c.number(.height) ?? 0)
        guard (1...100_000).contains(width), (1...100_000).contains(height) else { throw DecodingError.dataCorruptedError(forKey: .width, in: c, debugDescription: "No size") }
        let whole = Area(x: 0, y: 0, width: width, height: height)
        label = c.text(.label)
        let part: Area? = c.part(.show)
        shown = part.flatMap { $0.x >= 0 && $0.y >= 0 && $0.x + $0.width <= whole.width + 1 && $0.y + $0.height <= whole.height + 1 ? $0 : nil } ?? whole
        mark = c.part(.mark)
    }
}

public struct SectionRow: Decodable, Sendable, Hashable {
    public struct Label: Decodable, Sendable, Hashable {
        public let text: String
        public let tone: SectionTone

        enum CodingKeys: String, CodingKey { case text, tone }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            text = try c.decode(String.self, forKey: .text)
            tone = c.text(.tone).flatMap(SectionTone.init) ?? .quiet
        }
    }

    public let title: String
    public let text: String?
    public let label: Label?
    public let to: SectionPath?

    enum CodingKeys: String, CodingKey { case title, text, label, to }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = try c.decode(String.self, forKey: .title)
        text = c.text(.text)
        label = c.part(.label)
        to = c.part(.to)
    }
}

public struct SectionNumber: Decodable, Sendable, Hashable {
    public let label: String
    public let value: String
}

/// A part of a page. Others that a newer server sends are left out.
public enum SectionBlock: Decodable, Sendable, Hashable {
    public enum TextStyle: String, Sendable, Hashable { case normal, strong, quiet }

    case card(SectionCard)
    case heading(String)
    case numbers([SectionNumber])
    case text(String, TextStyle)
    case list([String], isNumbered: Bool)
    case copy(label: String?, text: String)
    case rows([SectionRow])
    case picture(SectionPicture)
    case actions([SectionAction])

    enum CodingKeys: String, CodingKey { case type, text, style, items, numbered, label }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func some<T>(_ items: [T]) throws -> [T] {
            guard !items.isEmpty else { throw DecodingError.dataCorruptedError(forKey: .items, in: c, debugDescription: "Nothing to show") }
            return items
        }
        switch try c.decode(String.self, forKey: .type) {
        case "card": self = .card(try SectionCard(from: decoder))
        case "heading": self = .heading(try c.decode(String.self, forKey: .text))
        case "numbers": self = .numbers(try some(c.list(.items)))
        case "text": self = .text(try c.decode(String.self, forKey: .text), c.text(.style).flatMap(TextStyle.init) ?? .normal)
        case "list": self = .list(try some(c.list(.items)), isNumbered: c.flag(.numbered))
        case "copy": self = .copy(label: c.text(.label), text: try c.decode(String.self, forKey: .text))
        case "rows": self = .rows(try some(c.list(.items)))
        case "picture": self = .picture(try SectionPicture(from: decoder))
        case "actions": self = .actions(try some(c.list(.items)))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "A block this app doesn't know")
        }
    }
}

public struct SectionPage: Decodable, Sendable, Hashable {
    /// What goes together on one card of the app.
    public struct Group: Sendable, Hashable {
        public var title: String?
        public var blocks: [SectionBlock] = []
    }

    public let title: String
    public let blocks: [SectionBlock]

    enum CodingKeys: String, CodingKey { case title, blocks }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = c.text(.title) ?? ""
        blocks = Array((c.list(.blocks) as [SectionBlock]).prefix(200))
    }

    /// A heading starts a group, and a card is one of its own, with its buttons.
    public var groups: [Group] {
        var groups: [Group] = []
        var isOpen = false
        for block in blocks {
            switch block {
            case .heading(let title):
                groups.append(Group(title: title))
                isOpen = true
            case .card:
                groups.append(Group(blocks: [block]))
                isOpen = false
            case .actions where !isOpen && !groups.isEmpty: groups[groups.count - 1].blocks.append(block)
            default:
                if !isOpen { groups.append(Group()) }
                groups[groups.count - 1].blocks.append(block)
                isOpen = true
            }
        }
        return groups
    }
}

extension Client {
    public func picture(_ picture: SectionPicture, websiteID: String?) async throws -> Data { try await file(picture.source.apiPath, websiteID: websiteID) }
}
