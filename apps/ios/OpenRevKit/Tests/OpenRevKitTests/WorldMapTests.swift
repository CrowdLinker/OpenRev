import Foundation
import Testing
@testable import OpenRevKit

@Suite struct WorldMapTests {
    @Test func placesPeople() throws {
        let origin = try #require(WorldMap.point(latitude: 0, longitude: 0))
        #expect(abs(origin.x - 0.5) < 1e-9)
        let newYork = try #require(WorldMap.point(latitude: 40.7, longitude: -74)), tokyo = try #require(WorldMap.point(latitude: 35.7, longitude: 139.7))
        let sydney = try #require(WorldMap.point(latitude: -33.9, longitude: 151.2))
        #expect(newYork.x < origin.x && origin.x < tokyo.x && newYork.y < origin.y && sydney.y > origin.y)
        for place in [(83.0, -30.0), (-55.9, -67.3), (0, 180), (0, -180)] {
            let point = try #require(WorldMap.point(latitude: place.0, longitude: place.1))
            #expect((0...1).contains(point.x) && (0...1).contains(point.y))
        }
        #expect(WorldMap.point(latitude: -80, longitude: 0) == nil)
        #expect(WorldMap.point(latitude: 200, longitude: 0) == nil)
        #expect(WorldMap.point(latitude: .nan, longitude: 0) == nil)
    }
}
