import { resolve, join } from "node:path";
import { readdirSync } from "node:fs";
import { PairingSession, generateKeyPair, b64encode, b64decode, deriveLongTermKey, dh } from "../packages/wire/src";

const root = resolve(import.meta.dir, "../.."), output = join(root, "build/kotlin-interop");
const java = "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/java";
const cache = process.env.ARGUS_GRADLE_CACHE ?? join(process.env.HOME!, ".gradle/caches/modules-2/files-2.1");
function jars(path: string): string[] { return readdirSync(path, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? jars(join(path, entry.name)) : entry.name.endsWith(".jar") ? [join(path, entry.name)] : []); }
const compiler = jars(join(cache, "org.jetbrains.kotlin/kotlin-compiler-embeddable"))[0];
const stdlib = jars(join(cache, "org.jetbrains.kotlin/kotlin-stdlib"))[0];
const compilerCp = [compiler, stdlib, ...jars(join(cache, "org.jetbrains.kotlin/kotlin-reflect")), ...jars(join(cache, "org.jetbrains.intellij.deps/trove4j")), ...jars(join(cache, "org.jetbrains/annotations")), ...jars(join(cache, "org.jetbrains.kotlinx/kotlinx-coroutines-core-jvm"))].join(":");
const cp = [stdlib, join(output, "json.jar"), join(output, "bcprov.jar")].join(":");
const source = join(root, "android/app/src/main/java/com/kairong/argus/crypto");
const compile = Bun.spawnSync([java, "-cp", compilerCp, "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler", "-no-stdlib", "-no-reflect", "-jvm-target", "17", "-classpath", cp, "-d", join(output, "classes"), ...["Codec.kt", "Crypto.kt", "PairingResponder.kt"].map(file => join(source, file)), join(import.meta.dir, "PairingInterop.kt")], { stdout: "inherit", stderr: "inherit" });
if (compile.exitCode) throw new Error("Kotlin compilation failed");
for (const secret of ["AAAAAA", "BBBBBB"]) {
  const child = Bun.spawn([java, "-cp", cp + ":" + join(output, "classes"), "PairingInteropKt", secret], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader(); let buffered = "";
  const exchange = async (message: unknown): Promise<any> => {
    child.stdin.write(JSON.stringify(message) + "\n"); child.stdin.flush();
    while (!buffered.includes("\n")) { const part = await reader.read(); if (part.done) throw new Error("Kotlin exited"); buffered += new TextDecoder().decode(part.value); }
    const at = buffered.indexOf("\n"), line = buffered.slice(0, at); buffered = buffered.slice(at + 1); return JSON.parse(line);
  };
  try {
    const identity = generateKeyPair();
    const ts = new PairingSession({ role: "A", secret: "AAAAAA", identity, device: { name: "TS fixture", platform: "test" } });
    const first = await exchange(ts.start());
    const hello = await ts.handle(first.replies[0]);
    const confirm = await exchange(hello.replies[0]);
    if (secret !== "AAAAAA") {
      if (!confirm.error) throw new Error("Kotlin accepted wrong code");
      let rejected = false; try { await ts.handle(first.replies[1]); } catch { rejected = true; }
      if (!rejected) throw new Error("TS accepted wrong code");
      console.log("PASS wrong code rejected by both actual implementations");
    } else {
      const authenticated = await ts.handle(first.replies[1]);
      const kotlinDone = await exchange(authenticated.replies[0]);
      const tsDone = await ts.handle(confirm.replies[0]);
      if (!tsDone.result || kotlinDone.result?.peerIdentityPub !== b64encode(identity.publicKey) || b64encode(tsDone.result.peerIdentityPub) !== first.identityPub || kotlinDone.result.longTermKey !== b64encode(deriveLongTermKey(dh(identity.secretKey, b64decode(first.identityPub))))) throw new Error("Cross-language key/identity mismatch");
      console.log("PASS TS/Kotlin handshake, identity and long-term key agreement");
    }
  } finally { child.stdin.end(); await child.exited; }
}
