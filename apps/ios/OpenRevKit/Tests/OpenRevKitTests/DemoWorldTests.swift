import Foundation
import Testing

@testable import OpenRevKit

@Suite struct DemoWorldTests {
    let now = Date(timeIntervalSince1970: 1_797_964_800)  // 22 December 2026, 19:00 UTC

    @Test func isABelievableBusiness() {
        let start = ContinuousClock.now
        let world = DemoWorld(.lumen, now: now)
        let took = ContinuousClock.now - start
        let cut = DemoWorld.milliseconds(now)
        let sales = world.sales.filter { $0.time < cut }
        let month = sales.filter { $0.time >= cut - 30 * DemoWorld.dayLength }
        let visitsMonth = world.visits.filter { $0.start < cut && $0.start >= cut - 30 * DemoWorld.dayLength }
        let visitors = Set(visitsMonth.map(\.visitor)).count
        let new = month.filter { $0.kind == .new && $0.visitor != nil }
        print("visits \(world.visits.count) visitors \(world.visitorCount) sales \(sales.count) took \(took); month: visitors \(visitors) new \(new.count) renewals \(month.filter { $0.kind == .renewal }.count) refunds \(month.filter { $0.kind == .refund }.count) revenue \(month.reduce(0) { $0 + $1.revenue } / 100)")
        #expect((0.005...0.04).contains(Double(new.count) / Double(visitors)))
        #expect(new.count > 80)
        #expect(sales.contains { $0.visitor == nil })
        #expect(world.visits.allSatisfy { $0.pageCount >= 1 && $0.pageCount <= 8 && $0.duration > 0 })
        #expect(world.sales.allSatisfy { $0.visitor == nil || $0.touchVisit >= 0 })
        print("shop", DemoWorld(.fable, now: now).sales.filter { $0.time >= cut - 30 * DemoWorld.dayLength }.count)
    }

    @Test func daysStayTheSame() {
        let world = DemoWorld(.fable, now: now)
        let later = DemoWorld(.fable, now: now.addingTimeInterval(5 * 86_400))
        #expect(world.visits.elementsEqual(DemoWorld(.fable, now: now).visits) { $0.start == $1.start && $0.visitor == $1.visitor && $0.pages == $1.pages })
        // The same number of visits on a day a week ago, give or take growth: the curve is stretched over more days.
        func visits(_ world: DemoWorld) -> Int {
            let from = DemoWorld.milliseconds(now) - 7 * DemoWorld.dayLength
            return world.firstVisit(from: from + DemoWorld.dayLength) - world.firstVisit(from: from)
        }
        #expect(abs(visits(world) - visits(later)) < visits(world) / 8)
    }

    @Test func someoneIsAlwaysOnline() async throws {
        // Every hour of a day, the small ones too.
        for hour in 0..<24 {
            let date = Date(timeIntervalSince1970: 1_790_000_000 + Double(hour) * 3600)
            let client = Client(address: DemoTransport.address, token: DemoTransport.token, transport: DemoTransport(clock: { date }))
            for website in DemoTransport.websites {
                let live = try await client.load(.realtime(websiteID: website.id)).value
                #expect(live.visitors >= 3 && live.sessions.count >= 3, "\(website.name) at \(hour)")
                #expect(Set(live.sessions.map(\.id)).count == live.sessions.count)
            }
        }
    }
}

#if DEBUG
/// The App Store's pictures show a day like this.
@Suite struct GoodDayTests {
    @Test func areLate() {
        for minute in stride(from: 0, to: 1440, by: 37) {
            let now = Date(timeIntervalSince1970: 1_797_897_600 + Double(minute) * 60), days = DemoCatalog.lumen.lateDays(now)
            #expect(Set(days.map(\.variant)).count == 21)
            let time = Calendar.gregorian(days[0].timeZone).dateComponents([.hour, .minute], from: now)
            #expect(time.hour == 18 && time.minute == 38)
        }
    }

    /// Only a few: each takes a while, and other tests measure time.
    @Test func choosesTheBest() {
        let now = Date(timeIntervalSince1970: 1_797_897_600), days = Array(DemoCatalog.lumen.lateDays(now).prefix(3))
        #expect(DemoCatalog.best(of: days, now).progress(now) == days.map { $0.progress(now) }.max())
    }
}
#endif
