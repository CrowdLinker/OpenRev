import Foundation
import Testing
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import OpenRevKit

/// The app and an OpenRev are updated by different people at different times.
@Suite struct OtherVersionTests {
    static let now = Date(timeIntervalSince1970: 1_797_964_800)
    static let demo = DemoTransport(clock: { now })

    /// An OpenRev from the future: the demo's answers, with fields this app has never heard of in every object.
    private struct Newer: Transport {
        func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
            let (data, response) = try await OtherVersionTests.demo.send(request)
            return (try JSONSerialization.data(withJSONObject: Self.extended(try JSONSerialization.jsonObject(with: data))), response)
        }

        static func extended(_ value: Any) -> Any {
            if let list = value as? [Any] { return list.map(extended) }
            guard let object = value as? [String: Any] else { return value }
            var more = object.mapValues(extended)
            more["zz_list"] = [["a": 1], ["b": NSNull()]]
            more["zz_object"] = ["rate": 0.5]
            more["match_method"] = more["match_method"] ?? ["set_by": "hand"]
            return more
        }
    }

    /// OpenRev 0.3.0 says what a report covers when it no longer has every visit.
    @Test func readsWhatAReportCovers() throws {
        func range(_ more: String) throws -> RangeInfo {
            try JSONDecoder().decode(RangeInfo.self, from: Data(#"{"period":"90d","from":1,"to":2,"interval":"day","timezone":"UTC"\#(more)}"#.utf8))
        }
        #expect(try range("").limitedFrom == nil)
        #expect(try !range("").isEstimated)
        #expect(try range(#","estimated":true"#).isEstimated)
        #expect(try range(#","limitedFrom":"2026-10-01""#).limitedFrom == "2026-10-01")
    }

    private func same<Value>(_ endpoint: Endpoint<Value>) async throws {
        func load(_ transport: any Transport) async throws -> Report<Value> {
            try await Client(address: DemoTransport.address, token: DemoTransport.token, transport: transport).load(endpoint).report
        }
        let (known, newer) = (try await load(Self.demo), try await load(Newer()))
        #expect(ParityFields.of(known) == ParityFields.of(newer), "\(endpoint.path)")
        #expect(ParityFields.of(known).count > 3, "\(endpoint.path) has nothing to compare")
    }

    private enum ParityFields {
        static func of(_ value: Any) -> [String] {
            let mirror = Mirror(reflecting: value)
            if let properties = value as? [String: String] { return properties.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" } }
            return mirror.children.isEmpty || value is Date ? ["\(value)"] : mirror.children.flatMap { child in of(child.value).map { "\(child.label ?? "").\($0)" } }
        }
    }

    @Test func readsANewerServer() async throws {
        let scope = Scope(websiteID: "demo-lumen", period: .last30Days)
        try await same(.websites())
        try await same(.overview(scope))
        try await same(.timeseries(scope))
        for dimension in ReportDimension.allCases { try await same(.breakdown(dimension, scope)) }
        try await same(.mrr(scope))
        try await same(.mrrBreakdown(scope, by: .source))
        try await same(.lifetimeValue(scope, by: .source))
        try await same(.funnels(websiteID: "demo-lumen"))
        try await same(.funnel("demo-funnel-paid", scope))
        try await same(.visitors(scope))
        try await same(.payments(scope))
        try await same(.realtime(websiteID: "demo-lumen"))
        try await same(.notes(scope))
        try await same(.goalProperties("signup", scope))
        try await same(.searchKeywords(scope))
        try await same(.crawlers(scope))
        try await same(.social(scope))
        let customers = try await Client(address: DemoTransport.address, token: DemoTransport.token, transport: Self.demo).load(.visitors(scope, customersOnly: true)).value.items
        try await same(.visitor(try #require(customers.first).id, websiteID: "demo-lumen"))
    }

    /// Kinds of events and payments that don't exist yet.
    @Test func newKinds() throws {
        func read<T: Decodable>(_ json: String) throws -> T { try JSONDecoder().decode(T.self, from: Data(json.utf8)) }
        let event: VisitorEvent = try read(#"{"id":"e","ts":1,"type":"web_vital","path":"/"}"#)
        #expect(event.kind == .other)
        let dispute: Payment = try read(#"{"id":"d","ts":1,"type":"dispute","revenue":-4900,"match_method":"set_by_hand"}"#)
        let topUp: Payment = try read(#"{"id":"t","ts":1,"type":"top_up","revenue":4900}"#)
        #expect(dispute.kind == .refund && topUp.kind == .new)
    }

    /// OpenRev 0.2.3 answers like this to what it doesn't know: the reports are left out, and the key stays good.
    @Test func missingReports() async throws {
        struct Older: Transport {
            func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
                let path = request.url!.path()
                guard path.hasSuffix("/notes") || path.hasSuffix("/properties") else { return try await OtherVersionTests.demo.send(request) }
                return (Data("404 Not Found".utf8), HTTPURLResponse(url: request.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!)
            }
        }
        let client = Client(address: DemoTransport.address, token: DemoTransport.token, transport: Older()), scope = Scope(websiteID: "demo-lumen", period: .last30Days)
        await #expect(throws: LoadProblem.unreachable) { try await client.load(.notes(scope)) }
        await #expect(throws: LoadProblem.unreachable) { try await client.load(.goalProperties("signup", scope)) }
        #expect(try await client.load(.overview(scope)).value.visitors > 0)
    }
}
