import Foundation

@main
struct WorkbenchRouteTests {
    static func main() throws {
        let fixture = """
        {"revision":"r1","routes":[{"current":"a","tool":"codex","name":"review","scope":"s1"},
          {"current":"a","tool":"claude"}],"providers":[
          {"id":"a","name":"Alpha","model":"m1","host":"a.example","protocol":"responses"},
          {"id":"b","name":"Beta","model":"m2","host":"b.example","protocol":"anthropic"}]}
        """
        let menu = try JSONDecoder().decode(WorkbenchRoutes.self, from: Data(fixture.utf8))
        precondition(menu.choice(menu.routes[0], menu.providers[0]) == nil)
        for route in menu.routes {
            let choice = menu.choice(route, menu.providers[1])!
            let bytes = try JSONEncoder().encode(choice.change)
            let fields = try JSONSerialization.jsonObject(with: bytes) as! [String:String]
            precondition(fields["scope"] == route.scope)
            precondition(fields["tool"] == route.tool && fields["revision"] == "r1")
            precondition(fields["id"] == "b" && fields.count == (route.scope == nil ? 3 : 4))
        }
        var policy = WorkbenchRecovery()
        precondition(policy.nextDelay() == 1)
        precondition(policy.nextDelay() == 3)
        precondition(policy.nextDelay() == 9)
        precondition(policy.nextDelay() == nil)
        policy.reset()
        precondition(policy.nextDelay() == 1)
        print("Workbench menu, private commands and recovery OK")
    }
}
