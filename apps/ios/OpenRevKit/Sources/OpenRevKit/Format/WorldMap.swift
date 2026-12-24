import Foundation

/// The dashboard's map projection (Equal Earth), and the part of it that has people.
public enum WorldMap {
    /// The map's edges, in the projection's units: all longitudes, without Antarctica.
    public static let left = -2.707, right = 2.707, top = 1.32, bottom = -1.13

    public static var aspectRatio: Double { (right - left) / (top - bottom) }

    /// Where a place is, from 0, 0 at the top left to 1, 1 at the bottom right. Nil for what isn't a place on the map.
    public static func point(latitude: Double, longitude: Double) -> (x: Double, y: Double)? {
        guard abs(latitude) <= 90, abs(longitude) <= 180 else { return nil }
        let m = 3.0.squareRoot() / 2
        let t = asin(m * sin(latitude * .pi / 180)), t2 = t * t, t6 = t2 * t2 * t2
        let x = longitude * .pi / 180 * cos(t) / (m * (1.340264 - 3 * 0.081106 * t2 + t6 * (7 * 0.000893 + 9 * 0.003796 * t2)))
        let y = t * (1.340264 - 0.081106 * t2 + t6 * (0.000893 + 0.003796 * t2))
        guard y >= bottom, y <= top else { return nil }
        return unit(x: x, y: y)
    }

    /// From the projection's units.
    public static func unit(x: Double, y: Double) -> (x: Double, y: Double) { ((x - left) / (right - left), (top - y) / (top - bottom)) }
}
