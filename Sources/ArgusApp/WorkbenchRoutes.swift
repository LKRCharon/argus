import Foundation

/// The private parent/child pipe carries display metadata and opaque IDs only
/// after the launch handshake. Never send a provider key back to the child.
struct WorkbenchRoutes: Decodable {
    struct Provider: Decodable {
        let id: String
        let name: String
        let host: String
        let model: String
        let `protocol`: String

        var title: String { "\(name) · \(model)" }
    }
    struct Route: Decodable {
        let tool: String
        let current: String
        let scope: String?
        let name: String?

        var title: String {
            let client = ["codex": "Codex", "claude": "Claude Code", "agy": "agy", "dsh": "dsh"][tool] ?? tool
            return name.map { "\(client) · \($0)" } ?? client
        }
    }
    struct Change: Encodable {
        let revision: String
        let tool: String
        let scope: String?
        let id: String
    }
    struct Choice {
        let change: Change
        let route: Route
        let provider: Provider
        let previous: Provider
    }
    let revision: String?
    let providers: [Provider]
    let routes: [Route]

    func choice(_ route: Route, _ provider: Provider) -> Choice? {
        guard let revision, route.current != provider.id,
              let previous = providers.first(where: { $0.id == route.current }) else { return nil }
        let change = Change(revision: revision, tool: route.tool, scope: route.scope, id: provider.id)
        return Choice(change: change, route: route, provider: provider, previous: previous)
    }
}

struct WorkbenchRecovery {
    private var attempts = 0
    mutating func nextDelay() -> Double? {
        guard attempts < 3 else { return nil }
        defer { attempts += 1 }
        return [1.0, 3.0, 9.0][attempts]
    }
    mutating func reset() { attempts = 0 }
}
