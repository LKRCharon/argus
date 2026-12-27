import Foundation

/// The GUI and CLI share the packaged entry point. Do not look for an
/// executable script in the user's current working directory.
enum WorkbenchCommand: CLISubcommand {
    static func process(arguments: [String], gui: Bool) -> Process? {
        let fm = FileManager.default
        guard let root = Bundle.main.resourceURL?.appendingPathComponent("Workbench"),
              fm.isReadableFile(atPath: root.appendingPathComponent("serve.js").path) else { return nil }
        let bun = AgentlinkBridge.bunPath()
        if gui && bun == nil { return nil }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: bun ?? "/usr/bin/env")
        if arguments.first != "run" { child.currentDirectoryURL = root }
        child.arguments = (bun == nil ? ["bun"] : []) +
            ["--no-env-file", "--no-install", root.appendingPathComponent("serve.js").path] + arguments
        return child
    }

    static func run(args: [String]) -> Int32 {
        if args == ["-h"] || args == ["--help"] {
            print("argus workbench [--demo | --check | run <tool> [--session name] [-- client args]]")
            return 0
        }
        guard args.isEmpty || args == ["--demo"] || args == ["--check"] || args.first == "run" else {
            CLIStderr.print("usage: argus workbench [--demo | --check | run <tool> [--session name] [-- client args]]")
            return 1
        }
        guard let child = process(arguments: args, gui: false) else {
            CLIStderr.print("Rebuild Argus after running bun install --frozen-lockfile in agentlink.")
            return 1
        }
        do {
            try child.run()
            child.waitUntilExit()
            return child.terminationStatus
        } catch {
            CLIStderr.print("Could not start Argus Workbench. Check the Bun installation.")
            return 1
        }
    }
}
