import OpenRevKit
import SwiftUI

/// The dashboard's map, drawn here: nobody else gets to know that it's looked at.
nonisolated enum World {
    /// For each country's code, rings of x, y, x, y… in thousandths of the projection's units.
    static let countries: [String: [[Double]]] = {
        guard let url = Bundle.main.url(forResource: "World", withExtension: "json"), let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: [[Double]]].self, from: data)) ?? [:]
    }()
    static let land = Array(countries.values.joined())

    static func path(_ rings: [[Double]], in rect: CGRect) -> Path {
        var path = Path()
        for ring in rings where ring.count >= 6 {
            path.addLines(stride(from: 0, to: ring.count - 1, by: 2).map { index in
                let point = WorldMap.unit(x: ring[index] / 1000, y: ring[index + 1] / 1000)
                return CGPoint(x: rect.minX + point.x * rect.width, y: rect.minY + point.y * rect.height)
            })
            path.closeSubpath()
        }
        return path
    }

    struct Land: Shape {
        func path(in rect: CGRect) -> Path { World.path(World.land, in: rect) }
    }
}

/// Where people are right now.
struct LiveMap: View {
    let sessions: [LiveSession]

    private struct Spot {
        let x: Double
        let y: Double
        var count = 0
    }

    /// One dot per place, larger where more people are.
    private var spots: [Spot] {
        var spots: [String: Spot] = [:]
        for session in sessions {
            guard let latitude = session.latitude, let longitude = session.longitude, let point = WorldMap.point(latitude: latitude, longitude: longitude) else { continue }
            spots["\((point.x * 200).rounded())/\((point.y * 100).rounded())", default: Spot(x: point.x, y: point.y)].count += 1
        }
        return spots.values.sorted { $0.count > $1.count }
    }

    var body: some View {
        World.Land().fill(Color.secondary.opacity(0.22), style: FillStyle(eoFill: true))
            .overlay {
                GeometryReader { space in
                    ForEach(Array(spots.enumerated()), id: \.offset) { _, spot in
                        let size = 10 + min(14, Double(spot.count) * 2)
                        Circle().fill(Color.brand.opacity(0.85)).overlay(Circle().strokeBorder(Color.card, lineWidth: 1.5)).frame(width: size, height: size)
                            .position(x: spot.x * space.size.width, y: spot.y * space.size.height)
                    }
                }
            }
            .aspectRatio(WorldMap.aspectRatio, contentMode: .fit)
            .accessibilityElement()
            .accessibilityLabel(Text("Map of where people are"))
            .accessibilityIdentifier("map")
    }
}

/// Countries, darker the more visitors came from them.
struct CountryMap: View {
    let rows: [BreakdownRow]

    var body: some View {
        let most = Double(rows.map(\.visitors).max() ?? 1)
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size)
            context.fill(World.path(World.land, in: rect), with: .color(.secondary.opacity(0.18)), style: FillStyle(eoFill: true))
            for row in rows where row.visitors > 0 {
                guard let rings = World.countries[row.value], !row.value.isEmpty else { continue }
                let path = World.path(rings, in: rect)
                context.fill(path, with: .color(.card), style: FillStyle(eoFill: true))
                context.fill(path, with: .color(.brand.opacity(0.18 + 0.82 * (Double(row.visitors) / max(1, most)).squareRoot())), style: FillStyle(eoFill: true))
                context.stroke(path, with: .color(.card), lineWidth: 0.5)
            }
        }
        .aspectRatio(WorldMap.aspectRatio, contentMode: .fit)
        .frame(maxWidth: 760).frame(maxWidth: .infinity)
        // The list below says the same in words.
        .accessibilityHidden(true)
    }
}
