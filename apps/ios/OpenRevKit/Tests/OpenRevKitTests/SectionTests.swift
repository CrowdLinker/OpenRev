import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// Sections that a server brings along.
struct SectionTests {
    private func decode<Value: Decodable & Sendable>(_ type: Value.Type, _ json: String) throws -> Value {
        try Client.decode(Report<Value>.self, Data(#"{"status":"success","data":\#(json)}"#.utf8)).data
    }

    /// The key must only ever go to the server it belongs to.
    @Test(arguments: [
        "https://evil.example/a", "//evil.example/a", "a/b", "", "/", "/a//b", "/../account", "/a/../../account", "/%2e%2e/account", "/a/%2E%2E/b", "/a%2f..%2fb", "/a?x=1", "/a#b", "/a\\b", "/a/", "/%00", "/a%0d%0ab", "/.",
        "/a/%5c%5cevil",
    ]) func refusesPaths(text: String) { #expect(SectionPath(text) == nil) }

    @Test func paths() throws {
        #expect(SectionPath("/news")?.apiPath == "sections/news")
        #expect(SectionPath("/news/2026-12 a")?.apiPath == "sections/news/2026-12%20a")
        #expect(SectionPath("/news/a%20b") == SectionPath("/news/a b"))
        #expect(SectionPath("/" + String(repeating: "a", count: 1001)) == nil)
        let address = try #require(ServerAddress.candidates(for: "https://stats.example/open/rev").first)
        let client = Client(address: address, token: "ort_x", transport: Recorder())
        #expect(client.address.appending("api/v1/" + (SectionPath("/news/a b")?.apiPath ?? ""), query: []).absoluteString == "https://stats.example/open/rev/api/v1/sections/news/a%20b")
    }

    @Test func list() throws {
        let sections = try decode(
            Rows<ServerSection>.self,
            """
            [{"id":"a","title":"News","to":"/news","icon":"bell","badge":2,"today":{"type":"card","tone":"needs","label":"New","title":"Something to read","text":"…","to":"/news/1","button":"Read"}},
            {"id":"b","title":"Plain","to":"/plain","icon":"a-new-one","today":{"tone":"odd","title":"Quiet","to":"https://evil.example"}},
            {"id":"c","title":"Elsewhere","to":"https://evil.example/"},{"id":"d","to":"/untitled"}]
            """
        ).items
        #expect(sections.map(\.id) == ["a", "b"])
        #expect(sections[0].icon == .bell && sections[0].badge == 2 && sections[0].today?.tone == .needs && sections[0].today?.to == SectionPath("/news/1"))
        #expect(sections[1].icon == nil && sections[1].today?.tone == .quiet && sections[1].today?.to == nil)
    }

    private static let page = """
        {"title":"News","blocks":[
        {"type":"card","tone":"good","title":"All read"},{"type":"actions","items":[{"to":"/read","label":"Again"}]},
        {"type":"text","text":"Before any heading"},
        {"type":"heading","text":"Numbers"},{"type":"numbers","items":[{"label":"Read","value":"12"}]},{"type":"hologram","text":"?"},
        {"type":"text","text":"<b>Only text</b>","style":"loud"},{"type":"list","items":["One","Two"],"numbered":true},
        {"type":"copy","label":"Code","text":"a\\nb"},{"type":"rows","items":[{"title":"Row","label":{"text":"New","tone":"needs"},"to":"/news/1"},{"text":"No title"}]},
        {"type":"picture","src":"/news/1.jpg","width":1000,"height":4000,"label":"The page","show":{"x":0,"y":100,"width":1000,"height":500},"mark":{"x":10,"y":120,"width":100,"height":40}},
        {"type":"picture","src":"https://evil.example/1.jpg","width":10,"height":10},{"type":"list","items":[]}]}
        """

    @Test func blocks() throws {
        let page = try decode(SectionPage.self, Self.page)
        #expect(page.groups.map(\.title) == [nil, nil, "Numbers"])
        #expect(page.groups.map(\.blocks.count) == [2, 1, 6], "What can't be read is left out")
        #expect(page.groups[2].blocks[1] == .text("<b>Only text</b>", .normal))
        guard case .rows(let rows) = page.groups[2].blocks[4], case .picture(let picture) = page.groups[2].blocks[5] else { return #expect(Bool(false)) }
        #expect(rows.count == 1 && rows[0].label?.tone == .needs)
        #expect(picture.shown.height == 500 && picture.mark?.width == 100)
    }

    @Test func pictureParts() throws {
        func picture(_ show: String) throws -> SectionPicture { try decode(SectionPicture.self, #"{"src":"/p","width":100,"height":200,"show":\#(show)}"#) }
        #expect(try picture(#"{"x":0,"y":150,"width":100,"height":51}"#).shown.y == 150)
        for outside in [#"{"x":0,"y":150,"width":100,"height":100}"#, #"{"x":-5,"y":0,"width":10,"height":10}"#, #"{"x":0,"y":0,"width":0,"height":0}"#, "null"] {
            #expect(try picture(outside).shown.height == 200, "All of it")
        }
        #expect(throws: DecodingError.self) { try decode(SectionPicture.self, #"{"src":"/p","width":0,"height":200}"#) }
    }

    @Test func actions() throws {
        func actions(_ json: String) throws -> [SectionAction] {
            guard case .actions(let all)? = try decode(SectionPage.self, #"{"title":"","blocks":[{"type":"actions","items":\#(json)}]}"#).blocks.first else { return [] }
            return all
        }
        let fields = """
            [{"name":"why","type":"text","label":"Why","max":300},{"name":"day","type":"date","label":"Day","max":"2026-12-20"},
            {"name":"kind","type":"choice","label":"Kind","value":"b","options":[{"value":"a","label":"A"},{"value":"b","label":"B","hint":"Better"}]},{"name":"mail","type":"switch","label":"Mail me","value":"on"}]
            """
        let action = try #require(actions(#"[{"to":"/do","label":"Do it","style":"danger","send":{"id":"7"},"ask":{"title":"Sure?"},"fields":\#(fields)}]"#).first)
        #expect(action.style == .danger && action.ask?.title == "Sure?" && action.ask?.yes == nil && action.fields[0].longest == 300)
        let start = action.startingValues(today: CalendarDay(year: 2026, month: 12, day: 22))
        #expect(start == ["why": "", "day": "2026-12-20", "kind": "b", "mail": "on"])
        // A button that would leave something out isn't shown at all.
        for broken in [
            #"[{"to":"/do","label":"Do it","fields":[{"name":"x","type":"file","label":"X"}]}]"#, #"[{"to":"/do","label":"Do it","fields":[{"name":"x","type":"choice","label":"X"}]}]"#,
            #"[{"to":"//evil.example","label":"Do it"}]"#, #"[{"to":"/do","label":"Do it","send":{"id":7}}]"#, #"[{"to":"/do","label":"Do it","ask":"Sure?"}]"#,
        ] { #expect(try actions(broken).isEmpty, "\(broken)") }
    }

    final class Recorder: Transport, @unchecked Sendable {
        var requests: [URLRequest] = []
        var status = 200
        var body = #"{"status":"success","data":{"message":"Done."}}"#
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            requests.append(request)
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }
    }

    @Test func presses() async throws {
        let recorder = Recorder()
        let client = Client(address: DemoTransport.address, token: "t", transport: recorder)
        let action = try decode(SectionAction.self, #"{"to":"/do/1","label":"Do it","send":{"id":"7"},"fields":[{"name":"why","type":"text","label":"Why"}]}"#)
        #expect(try await client.press(action, filledIn: ["why": "Because"], websiteID: "s1") == "Done.")
        let request = recorder.requests[0]
        #expect(request.httpMethod == "POST" && request.url?.absoluteString.hasSuffix("/api/v1/sections/do/1?websiteId=s1") == true)
        #expect(try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data()) == ["id": "7", "why": "Because"])
        recorder.body = ""
        #expect(try await client.press(action, websiteID: nil) == nil)
        (recorder.status, recorder.body) = (409, #"{"status":"error","error":{"code":409,"message":"Somebody was faster."}}"#)
        await #expect(throws: LoadProblem.server(message: "Somebody was faster.")) { try await client.press(action, websiteID: nil) }
    }
}
