import Foundation
import OpenRevKit

// Usage: openrev-demo-data [seconds ahead] > rows.ndjson
let ahead = CommandLine.arguments.dropFirst().first.flatMap(Double.init) ?? 0
var buffer = Data()
try DemoExport.rows(now: .now, ahead: ahead) { row in
    buffer.append(row)
    buffer.append(0x0A)
    if buffer.count > 1 << 20 {
        try FileHandle.standardOutput.write(contentsOf: buffer)
        buffer.removeAll(keepingCapacity: true)
    }
}
try FileHandle.standardOutput.write(contentsOf: buffer)
