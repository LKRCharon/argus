import Foundation

/// Invoke only the installed Argus skill. Never run a script from the project
/// being reviewed or forward an MCP request to the desktop control plane.
enum ChatGPTCommand: CLISubcommand {
    static func run(args: [String]) -> Int32 {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        let configured = env["CODEX_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let codex = configured.isEmpty
            ? fm.homeDirectoryForCurrentUser.appendingPathComponent(".codex")
            : URL(fileURLWithPath: configured, isDirectory: true)
        let homes = [fm.homeDirectoryForCurrentUser.appendingPathComponent(".agents"), codex]
        guard let entry = homes.map({ $0.appendingPathComponent("skills/argus-chatgpt/scripts/chatgpt.js") })
            .first(where: { fm.isReadableFile(atPath: $0.path) }) else {
            let instructions = "Install Argus ChatGPT from the Argus checkout with cd agentlink && bun install --frozen-lockfile && bun run chatgpt install"
            if args == ["--help"] || args == ["-h"] {
                print(instructions)
                return 0
            }
            CLIStderr.print(instructions)
            return 1
        }

        let candidates = [fm.homeDirectoryForCurrentUser.appendingPathComponent(".bun/bin/bun").path,
                          "/opt/homebrew/bin/bun", "/usr/local/bin/bun"]
        let executable = candidates.first(where: { fm.isExecutableFile(atPath: $0) })
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable ?? "/usr/bin/env")
        process.arguments = (executable == nil ? ["bun"] : []) +
            ["--no-env-file", "--no-install", entry.path] + args
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        } catch {
            CLIStderr.print("Unable to launch Bun for Argus ChatGPT: \(error.localizedDescription)")
            return 1
        }
    }
}
